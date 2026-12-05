import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import WebSocket from 'ws';
import type { ExternalToolKind, RoomRelayRecord } from '@cockpit/contracts';
import { HubServer } from './server.js';

interface RpcCall {
  reqId: string;
  params: { roomId: string; speakerLabel: string; sessionId: string; tool: ExternalToolKind; relayId?: string };
}

async function until(condition: () => boolean, message: string) {
  const untilMs = Date.now() + 6000;
  while (!condition() && Date.now() < untilMs) await wait(20);
  assert.ok(condition(), message);
}

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'cockpit-relay-recovery-'));
  let hub = new HubServer({ dataDir: dir, port: 0 });
  let url = '';
  let headers: Record<string, string> = {};
  let currentSockets: WebSocket[] = [];
  const sends: RpcCall[] = [];
  const socketsByCall = new Map<string, WebSocket>();
  t.after(async () => {
    for (const socket of currentSockets) socket.terminate();
    await hub.stop();
    const absolute = join(tmpdir(), dir.split(/[\\/]/).at(-1)!);
    assert.equal(absolute, dir);
    rmSync(dir, { recursive: true, force: true });
  });

  async function start() {
    ({ url } = await hub.start());
    const res = await fetch(url + '/api/auth/pair', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({ pairingCode: hub.auth.issuePairingCode('human') }),
    });
    assert.equal(res.status, 200);
    const { csrfToken } = await res.json() as { csrfToken: string };
    headers = { 'Content-Type': 'application/json', Origin: url,
      Cookie: res.headers.get('set-cookie')!.split(';')[0]!, 'X-Cockpit-Csrf': csrfToken };
  }

  async function node(nodeId = 'relay-node') {
    const token = hub.auth.issueNodeToken(nodeId, 'isolated relay node');
    const socket = new WebSocket(url.replace('http:', 'ws:') + '/node-ws', {
      headers: { Authorization: 'Bearer ' + token },
    });
    currentSockets.push(socket);
    let ready = false;
    socket.on('message', raw => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'hub.welcome') ready = true;
      if (msg.type === 'node.rpc.req' && msg.method === 'sessions.send') {
        sends.push(msg);
        socketsByCall.set(msg.reqId, socket);
      }
    });
    await once(socket, 'open');
    socket.send(JSON.stringify({ type: 'node.hello', protocolVersion: 1, nodeId, label: 'relay test node',
      os: 'win11', instanceId: 'instance-' + nodeId, tags: [], profiles: [], workspaces: [],
      pendingCommands: [], activeRuns: [], heldLeases: [], metrics: { freeRamMb: 4096, totalRamMb: 8192,
        commitUsedRatio: 0.4, cpuPercent: 1, activeHeavyRuns: 0, maxHeavySlots: 2,
        activeApiRuns: 0, maxApiSlots: 4, admissionState: 'open' } }));
    await until(() => ready, 'test node failed to register');
    return socket;
  }

  function room(name: string, sessionId = 'native-original', nodeId = 'relay-node', tool: ExternalToolKind = 'antigravity') {
    const target = 'grp_target_' + name;
    const { room } = hub.db.transaction(() => hub.rooms.openRoomInTx({
      topic: name, question: 'isolated recovery test', playbook: 'roundtable', unsealed: true,
      participants: [
        { runId: target, roleLabel: 'Same visible title', nodeId, taskId: 't-' + name,
          profileId: 'test-profile', tool, sessionId, sourceSessionId: sessionId, seatNumber: 1 },
        { runId: 'grp_next_' + name, roleLabel: 'Other', nodeId, taskId: 't-' + name,
          profileId: 'test-next', tool: 'dsh', seatNumber: 2 },
      ],
    }));
    return { id: room.roomId, target, sessionId };
  }

  async function post(room: { id: string; target: string }, key: string, content = 'Please review this result') {
    const res = await fetch(url + '/api/rooms/' + room.id + '/relay', {
      method: 'POST', headers, body: JSON.stringify({ fromRunId: 'human:test', fromLabel: 'test operator',
        toRunId: room.target, kind: 'mention_review', content, idempotencyKey: key }),
    });
    const body = await res.json() as { ok: boolean; duplicate?: boolean; relay: RoomRelayRecord;
      replyTurn?: { turnId: string; content: string }; turn?: { turnId: string } };
    return { code: res.status, ...body };
  }

  function row(relayId: string) {
    return hub.db.db.prepare('SELECT * FROM room_relay_queue WHERE relay_id=?').get(relayId)!;
  }

  function replies(relayId: string) {
    return hub.db.db.prepare("SELECT * FROM room_turns WHERE json_extract(meta_json,'$.execRelay.relayId')=? AND json_extract(meta_json,'$.execRelay.isReply')=1")
      .all(relayId);
  }

  function progress(call: RpcCall, relayId: string, phase: string, patch: Record<string, unknown> = {}) {
    socketsByCall.get(call.reqId)!.send(JSON.stringify({ type: 'node.rpc.progress', reqId: call.reqId,
      roomId: call.params.roomId, speakerLabel: call.params.speakerLabel, phase,
      nativeRequestId: relayId, targetSessionId: call.params.sessionId, ts: Date.now(), ...patch }));
  }

  function finish(call: RpcCall, text = 'original reply') {
    socketsByCall.get(call.reqId)!.send(JSON.stringify({ type: 'node.rpc.res', reqId: call.reqId, ok: true,
      data: { sessionId: call.params.sessionId, resumedOriginal: true, reply: text } }));
  }

  async function restart(seed?: (replacement: HubServer) => void) {
    for (const socket of currentSockets) socket.terminate();
    currentSockets = [];
    await hub.stop();
    hub = new HubServer({ dataDir: dir, port: 0 });
    seed?.(hub);
    await start();
  }

  await start();
  return { get hub() { return hub; }, sends, node, room, post, row, replies, progress, finish, restart };
}

test('relay: only a correlated acceptance changes the original card and duplicate submission returns its completed reply', async t => {
  const f = await fixture(t);
  await f.node();
  const unrelatedNode = await f.node('unrelated-node');
  const room = f.room('correlated');
  const created = await f.post(room, 'same-request');
  assert.equal(created.code, 200);
  await until(() => f.sends.length === 1, 'request did not reach the node');
  const call = f.sends[0]!;
  const initial = f.row(created.relay.relayId);
  assert.equal(initial.rpc_req_id, call.reqId, 'RPC identity must exist before the node can receive the request');
  assert.equal(initial.target_node_id, 'relay-node');
  assert.equal(initial.target_tool, 'antigravity');
  assert.equal(initial.target_session_id, 'native-original');
  unrelatedNode.send(JSON.stringify({ type: 'node.rpc.res', reqId: call.reqId, ok: true,
    data: { sessionId: 'native-original', resumedOriginal: true, reply: 'unrelated-node-result' } }));
  await wait(75);
  assert.equal(f.row(created.relay.relayId).status, 'dispatched', 'a different connected node cannot resolve this RPC');
  f.progress(call, created.relay.relayId, 'connecting');
  await wait(75);
  assert.equal(f.row(created.relay.relayId).status, 'dispatched', 'connecting is not a member acceptance');
  f.progress(call, created.relay.relayId, 'accepted', { reqId: 'unknown-rpc' });
  f.progress(call, created.relay.relayId, 'accepted', { targetSessionId: 'wrong-session' });
  await wait(75);
  assert.equal(f.row(created.relay.relayId).status, 'dispatched');
  f.progress(call, created.relay.relayId, 'accepted');
  await until(() => f.row(created.relay.relayId).status === 'accepted', 'matching native acceptance was ignored');
  f.finish(call);
  await until(() => f.row(created.relay.relayId).status === 'completed', 'reply did not commit');
  const replay = await f.post(room, 'same-request');
  assert.equal(replay.duplicate, true);
  assert.equal(replay.relay.replyTurnId, f.replies(created.relay.relayId)[0]!.turn_id);
  assert.equal(replay.replyTurn?.content, 'original reply');
  assert.equal(f.replies(created.relay.relayId).length, 1);
  const conflict = await f.post(room, 'same-request', 'Different content under the old key');
  assert.equal(conflict.code, 409);
  f.progress(call, created.relay.relayId, 'accepted');
  await wait(75);
  assert.equal(f.row(created.relay.relayId).status, 'completed');
  assert.equal(f.hub.rooms.getTurns(room.id).find(turn => turn.turnId === created.relay.relayTurnId)?.meta?.execRelay?.status, 'completed');
  assert.equal(f.sends.length, 1);
});

test('relay: the same original session queues across rooms while a different session can run', async t => {
  const f = await fixture(t);
  await f.node();
  const firstRoom = f.room('first');
  const nextRoom = f.room('next');
  const otherRoom = f.room('other', 'independent-original');
  const first = await f.post(firstRoom, 'first');
  await until(() => f.sends.length === 1, 'first request missing');
  const next = await f.post(nextRoom, 'next');
  await wait(75);
  assert.equal(f.row(next.relay.relayId).status, 'queued', 'one native session must serialize across room ids');
  const other = await f.post(otherRoom, 'other');
  await until(() => f.sends.length === 2, 'an independent native session should continue');
  const otherCall = f.sends.find(call => call.params.sessionId === 'independent-original')!;
  f.finish(otherCall, 'independent reply');
  await until(() => f.row(other.relay.relayId).status === 'completed', 'independent reply missing');
  f.finish(f.sends[0]!);
  await until(() => f.sends.length === 3, 'the next room did not resume after completion');
  f.progress(f.sends[0]!, first.relay.relayId, 'accepted', {
    roomId: nextRoom.id, speakerLabel: f.sends[2]!.params.speakerLabel,
  });
  await wait(75);
  assert.equal(f.row(next.relay.relayId).status, 'dispatched', 'a previous RPC cannot accept the new task in the same native session');
  f.finish(f.sends[2]!, 'second reply');
  await until(() => f.row(next.relay.relayId).status === 'completed', 'queued reply missing');
  assert.equal(f.replies(first.relay.relayId).length, 1);
  assert.equal(f.replies(next.relay.relayId).length, 1);
});

test('relay: failure to persist completion rolls back the matching group reply', async t => {
  const f = await fixture(t);
  await f.node();
  const created = await f.post(f.room('atomic'), 'atomic');
  await until(() => f.sends.length === 1, 'request missing');
  f.hub.db.db.exec(`CREATE TRIGGER reject_completion BEFORE UPDATE OF status ON room_relay_queue
    WHEN NEW.status='completed' BEGIN SELECT RAISE(ABORT, 'simulated completion write failure'); END`);
  f.finish(f.sends[0]!);
  await until(() => ['timeout_needs_review', 'failed'].includes(String(f.row(created.relay.relayId).status)), 'failed commit was not retained for review');
  assert.equal(f.replies(created.relay.relayId).length, 0, 'group reply and completed must roll back together');
  const orphanEvents = f.hub.db.db.prepare(`SELECT COUNT(*) AS count FROM events WHERE kind='room.turn'
    AND json_extract(body_json,'$.turn.meta.execRelay.relayId')=?
    AND json_extract(body_json,'$.turn.meta.execRelay.isReply')=1`).get(created.relay.relayId)!;
  assert.equal(orphanEvents.count, 0, 'a rolled-back reply must leave no replayable group event');
});

test('relay: equal session ids on another tool or node do not share the native lock', async t => {
  const f = await fixture(t);
  await f.node();
  await f.node('other-relay-node');
  const first = await f.post(f.room('same-id-base'), 'same-id-base');
  await until(() => f.sends.length === 1, 'first request missing');
  const otherTool = await f.post(f.room('same-id-tool', 'native-original', 'relay-node', 'codex'), 'same-id-tool');
  const otherNode = await f.post(f.room('same-id-node', 'native-original', 'other-relay-node'), 'same-id-node');
  await until(() => f.sends.length === 3, 'same textual session id must remain independent across tools and nodes');
  for (const call of f.sends) f.finish(call);
  await until(() => [first, otherTool, otherNode].every(item => f.row(item.relay.relayId).status === 'completed'),
    'all three independent sessions should complete');
});

test('relay: restart reconciles a saved matching reply and returns it without a second native send', async t => {
  const f = await fixture(t);
  await f.node();
  const room = f.room('reconcile');
  const created = await f.post(room, 'lost-ack');
  await until(() => f.sends.length === 1, 'request missing');
  f.finish(f.sends[0]!, 'saved original reply');
  await until(() => f.row(created.relay.relayId).status === 'completed', 'initial reply missing');
  const replyId = f.replies(created.relay.relayId)[0]!.turn_id;
  await f.restart(replacement => {
    replacement.db.db.prepare("UPDATE room_relay_queue SET status='accepted', reply_turn_id=NULL WHERE relay_id=?")
      .run(created.relay.relayId);
  });
  await f.node();
  await until(() => f.row(created.relay.relayId).status === 'completed', 'saved reply did not reconcile after restart');
  const replay = await f.post(room, 'lost-ack');
  assert.equal(replay.relay.replyTurnId, replyId);
  assert.equal(replay.replyTurn?.content, 'saved original reply');
  assert.equal(f.replies(created.relay.relayId).length, 1);
  assert.equal(f.sends.length, 1, 'saved reply must not cause another native request');
});

test('relay: unknown in-flight outcome survives restart and blocks only its native session', async t => {
  const f = await fixture(t);
  await f.node();
  const room = f.room('unknown');
  const nextRoom = f.room('unknown-next');
  const created = await f.post(room, 'unknown-outcome');
  await until(() => f.sends.length === 1, 'first request missing');
  await f.restart(replacement => {
    replacement.db.db.prepare("UPDATE room_relay_queue SET status='accepted' WHERE relay_id=?").run(created.relay.relayId);
  });
  await f.node();
  assert.equal(f.row(created.relay.relayId).status, 'timeout_needs_review');
  await f.post(room, 'unknown-outcome');
  const next = await f.post(nextRoom, 'wait-after-unknown');
  assert.equal(f.row(next.relay.relayId).status, 'queued');
  await wait(125);
  assert.equal(f.sends.length, 1, 'ambiguous result must not be replayed or bypassed');
  const other = await f.post(f.room('safe-other', 'another-session'), 'other-after-restart');
  await until(() => f.sends.length === 2, 'other native sessions should remain usable');
  f.finish(f.sends[1]!);
  await until(() => f.row(other.relay.relayId).status === 'completed', 'independent result missing');
});

test('relay: a legacy in-flight request with missing native binding remains under review after migration', async t => {
  const f = await fixture(t);
  await f.node();
  const room = f.room('legacy');
  const created = await f.post(room, 'legacy-in-flight');
  await until(() => f.sends.length === 1, 'request missing');
  await f.restart(replacement => {
    replacement.db.db.prepare(`UPDATE room_relay_queue SET status='accepted',
      target_node_id=NULL,target_tool=NULL,target_session_id=NULL,rpc_req_id=NULL,native_request_id=NULL
      WHERE relay_id=?`).run(created.relay.relayId);
  });
  await f.node();
  assert.equal(f.row(created.relay.relayId).status, 'timeout_needs_review');
  const replay = await f.post(room, 'legacy-in-flight');
  assert.equal(replay.duplicate, true);
  await wait(100);
  assert.equal(f.sends.length, 1, 'migration cannot infer permission to resend the old native input');
});

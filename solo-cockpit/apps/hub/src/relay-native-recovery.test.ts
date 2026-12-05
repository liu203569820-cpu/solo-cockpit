import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type { RoomRelayRecord } from '@cockpit/contracts';
import WebSocket from 'ws';
import { HubServer } from './server.js';

interface Call {
  reqId: string;
  params: { relayId: string; roomId: string; speakerLabel: string; sessionId: string };
}

async function until(condition: () => boolean, message: string) {
  const deadline = Date.now() + 7000;
  while (!condition() && Date.now() < deadline) await wait(20);
  assert.ok(condition(), message);
}

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-native-recovery-'));
  const receipts = join(root, 'receipts');
  mkdirSync(receipts);
  const options = { dataDir: join(root, 'hub'), port: 0, antigravityReceiptsDir: receipts };
  let hub = new HubServer(options);
  let url = '';
  let headers: Record<string, string> = {};
  let socket: WebSocket | undefined;
  const sends: Call[] = [];
  const sessionId = 'native-recovery-original';

  t.after(async () => {
    socket?.terminate();
    await hub.stop();
    rmSync(root, { recursive: true, force: true });
  });

  async function start() {
    ({ url } = await hub.start());
    const pair = await fetch(url + '/api/auth/pair', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({ pairingCode: hub.auth.issuePairingCode('human') }),
    });
    assert.equal(pair.status, 200);
    const { csrfToken } = await pair.json() as { csrfToken: string };
    headers = { 'Content-Type': 'application/json', Origin: url,
      Cookie: pair.headers.get('set-cookie')!.split(';')[0]!, 'X-Cockpit-Csrf': csrfToken };
  }

  async function node() {
    const token = hub.auth.issueNodeToken('local-win11', 'isolated recovery node');
    socket = new WebSocket(url.replace('http:', 'ws:') + '/node-ws', {
      headers: { Authorization: 'Bearer ' + token },
    });
    let ready = false;
    socket.on('message', raw => {
      const message = JSON.parse(String(raw));
      if (message.type === 'hub.welcome') ready = true;
      if (message.type === 'node.rpc.req' && message.method === 'sessions.send') sends.push(message);
    });
    await once(socket, 'open');
    socket.send(JSON.stringify({ type: 'node.hello', protocolVersion: 1, nodeId: 'local-win11',
      label: 'isolated recovery node', os: 'win11', instanceId: 'test-native-recovery', tags: [],
      profiles: [], workspaces: [], pendingCommands: [], activeRuns: [], heldLeases: [],
      metrics: { freeRamMb: 4096, totalRamMb: 8192, commitUsedRatio: 0.4, cpuPercent: 0,
        activeHeavyRuns: 0, maxHeavySlots: 2, activeApiRuns: 0, maxApiSlots: 4, admissionState: 'open' } }));
    await until(() => ready, 'isolated node did not register');
  }

  function room(name: string) {
    const runId = 'grp_native_' + name;
    const { room } = hub.db.transaction(() => hub.rooms.openRoomInTx({
      topic: name, question: 'reconcile this native request', playbook: 'roundtable', unsealed: true,
      participants: [
        { runId, roleLabel: 'Anti', nodeId: 'local-win11', taskId: name, profileId: 'test',
          tool: 'antigravity', sessionId, sourceSessionId: sessionId, seatNumber: 1 },
        { runId: 'grp_next_' + name, roleLabel: 'Other', nodeId: 'local-win11', taskId: name,
          profileId: 'test', tool: 'dsh', seatNumber: 2 },
      ],
    }));
    return { id: room.roomId, runId };
  }

  async function post(room: { id: string; runId: string }, key: string) {
    const res = await fetch(url + '/api/rooms/' + room.id + '/relay', {
      method: 'POST', headers, body: JSON.stringify({ fromRunId: 'human:test', fromLabel: 'operator',
        toRunId: room.runId, kind: 'mention_review', content: 'Native recovery request ' + key, idempotencyKey: key }),
    });
    assert.equal(res.status, 200);
    return await res.json() as { relay: RoomRelayRecord; duplicate?: boolean; replyTurn?: { turnId: string; content: string } };
  }

  function row(relayId: string) {
    return hub.db.db.prepare('SELECT * FROM room_relay_queue WHERE relay_id=?').get(relayId)!;
  }

  function replies(relayId: string) {
    return hub.db.db.prepare("SELECT turn_id FROM room_turns WHERE json_extract(meta_json,'$.execRelay.relayId')=? AND json_extract(meta_json,'$.execRelay.isReply')=1")
      .all(relayId);
  }

  function accepted(call: Call, nativeRequestId: string) {
    socket!.send(JSON.stringify({ type: 'node.rpc.progress', reqId: call.reqId, roomId: call.params.roomId,
      speakerLabel: call.params.speakerLabel, phase: 'accepted', nativeRequestId, targetSessionId: sessionId, ts: Date.now() }));
  }

  function reply(call: Call, text: string) {
    socket!.send(JSON.stringify({ type: 'node.rpc.res', reqId: call.reqId, ok: true,
      data: { reply: text, sessionId, resumedOriginal: true } }));
  }

  function fail(call: Call) {
    socket!.send(JSON.stringify({ type: 'node.rpc.res', reqId: call.reqId, ok: false,
      error: '[NEEDS_REVIEW] simulated transport receipt lost' }));
  }

  function saveReceipt(nativeRequestId: string, conversationId = sessionId) {
    writeFileSync(join(receipts, nativeRequestId + '.json'), JSON.stringify({
      requestId: nativeRequestId, conversationId, status: 'ok', terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true, dispatchedAt: Date.now(), completedAt: Date.now(), reply: '    recovered original reply\n',
    }));
  }

  async function restart() {
    socket?.terminate();
    await hub.stop();
    hub = new HubServer(options);
    await start();
    await node();
  }

  await start();
  await node();
  return { sends, room, post, row, replies, accepted, reply, fail, saveReceipt, restart };
}

test('native recovery: a matching Stop Hook receipt completes the original request after restart and releases its queued successor once', async t => {
  const f = await fixture(t);
  const firstRoom = f.room('original');
  const nextRoom = f.room('successor');
  const first = await f.post(firstRoom, 'lost-transport-reply');
  await until(() => f.sends.length === 1, 'initial request was not sent');
  const nativeId = 'dshreq_1000_native_recovery';
  f.accepted(f.sends[0]!, nativeId);
  await until(() => f.row(first.relay.relayId).native_request_id === nativeId, 'native acceptance was not persisted');
  const next = await f.post(nextRoom, 'queued-successor');
  assert.equal(f.row(next.relay.relayId).status, 'queued');
  await f.restart();
  assert.equal(f.row(first.relay.relayId).status, 'timeout_needs_review');
  assert.equal(f.sends.length, 1);

  f.saveReceipt(nativeId);
  await until(() => f.row(first.relay.relayId).status === 'completed', 'native response was not reconciled');
  await until(() => f.sends.length === 2, 'verified completion did not release the queued successor');
  assert.equal(f.sends.filter(call => call.params.relayId === first.relay.relayId).length, 1);
  const replay = await f.post(firstRoom, 'lost-transport-reply');
  assert.equal(replay.duplicate, true);
  assert.equal(replay.replyTurn?.content, '    recovered original reply\n');
  assert.equal(f.replies(first.relay.relayId).length, 1);
  f.reply(f.sends[1]!, 'queued successor reply');
  await until(() => f.row(next.relay.relayId).status === 'completed', 'successor did not finish');
  assert.equal(f.replies(next.relay.relayId).length, 1);
});

test('native recovery: a receipt for another conversation leaves the original and successor blocked', async t => {
  const f = await fixture(t);
  const first = await f.post(f.room('wrong-receipt'), 'wrong-receipt');
  await until(() => f.sends.length === 1, 'initial request missing');
  const nativeId = 'dshreq_2000_wrong_conversation';
  f.accepted(f.sends[0]!, nativeId);
  await until(() => f.row(first.relay.relayId).status === 'accepted', 'native acceptance missing');
  f.fail(f.sends[0]!);
  await until(() => f.row(first.relay.relayId).status === 'timeout_needs_review', 'uncertain send was not retained');
  const next = await f.post(f.room('waiting'), 'still-waiting');
  f.saveReceipt(nativeId, 'another-conversation');
  await wait(2300);
  assert.equal(f.row(first.relay.relayId).status, 'timeout_needs_review');
  assert.equal(f.row(next.relay.relayId).status, 'queued');
  assert.equal(f.replies(first.relay.relayId).length, 0);
  assert.equal(f.sends.length, 1);
});

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import WebSocket from 'ws';
import { HubServer } from './server.js';

interface Rpc {
  reqId: string;
  params: { relayId: string; sessionId: string };
}

async function until(condition: () => boolean, message: string) {
  const end = Date.now() + 5000;
  while (!condition() && Date.now() < end) await wait(15);
  assert.ok(condition(), message);
}

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'cockpit-room-lifecycle-'));
  const hub = new HubServer({ port: 0, dataDir: dir });
  const { url } = await hub.start();
  let socket: WebSocket | undefined;
  t.after(async () => {
    socket?.terminate();
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const pair = await fetch(url + '/api/auth/pair', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url },
    body: JSON.stringify({ pairingCode: hub.auth.issuePairingCode('human') }),
  });
  assert.equal(pair.status, 200);
  const { csrfToken } = await pair.json() as { csrfToken: string };
  const headers = { 'Content-Type': 'application/json', Origin: url,
    Cookie: pair.headers.get('set-cookie')!.split(';')[0]!, 'X-Cockpit-Csrf': csrfToken };
  const token = hub.auth.issueNodeToken('lifecycle-node', 'isolated lifecycle node');
  socket = new WebSocket(url.replace('http:', 'ws:') + '/node-ws', {
    headers: { Authorization: 'Bearer ' + token },
  });
  const sends: Rpc[] = [];
  let ready = false;
  socket.on('message', raw => {
    const message = JSON.parse(String(raw));
    if (message.type === 'hub.welcome') ready = true;
    if (message.type === 'node.rpc.req' && message.method === 'sessions.send') sends.push(message);
  });
  await once(socket, 'open');
  socket.send(JSON.stringify({ type: 'node.hello', protocolVersion: 1, nodeId: 'lifecycle-node',
    label: 'isolated lifecycle node', os: 'win11', instanceId: 'test-lifecycle', tags: [], profiles: [],
    workspaces: [], pendingCommands: [], activeRuns: [], heldLeases: [], metrics: {
      freeRamMb: 4096, totalRamMb: 8192, commitUsedRatio: 0.4, cpuPercent: 0,
      activeHeavyRuns: 0, maxHeavySlots: 2, activeApiRuns: 0, maxApiSlots: 4, admissionState: 'open',
    } }));
  await until(() => ready, 'test node failed to register');
  const { room } = hub.db.transaction(() => hub.rooms.openRoomInTx({
    topic: 'room lifecycle', question: 'keep in-flight evidence intact', playbook: 'roundtable', unsealed: true,
    participants: [
      { runId: 'grp_lifecycle_a', roleLabel: 'Anti A', taskId: 'lifecycle-a', nodeId: 'lifecycle-node',
        tool: 'antigravity', profileId: 'test', sessionId: 'native-a', sourceSessionId: 'native-a', cwd: dir, seatNumber: 1 },
      { runId: 'grp_lifecycle_b', roleLabel: 'Anti B', taskId: 'lifecycle-b', nodeId: 'lifecycle-node',
        tool: 'antigravity', profileId: 'test', sessionId: 'native-b', sourceSessionId: 'native-b', cwd: dir, seatNumber: 2 },
    ],
  }));
  const studio = hub.studio.startStudioGroup({ roomId: room.roomId, actorId: 'human:test',
    tasks: [{ title: 'preserved task', deliverable: 'result.txt', ownerRunId: 'grp_lifecycle_a', initialStep: 'developing',
      authScope: { allowWrite: [dir], allowCmd: [] } }] });
  async function request(path: string, method: string, body?: unknown) {
    return fetch(url + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  }
  const roomPath = '/api/rooms/' + room.roomId;
  function row(id: string) {
    return hub.db.db.prepare('SELECT * FROM room_relay_queue WHERE relay_id=?').get(id)!;
  }
  function finish(call: Rpc) {
    socket!.send(JSON.stringify({ type: 'node.rpc.res', reqId: call.reqId, ok: true,
      data: { reply: 'task response', sessionId: call.params.sessionId, resumedOriginal: true } }));
  }
  function fail(call: Rpc) {
    socket!.send(JSON.stringify({ type: 'node.rpc.res', reqId: call.reqId, ok: false, error: '[NEEDS_REVIEW] response lost' }));
  }
  return { hub, room, studio, roomPath, sends, request, row, finish, fail };
}

test('room deletion preserves the entire Studio and relay transaction until the native request completes', async t => {
  const f = await fixture(t);
  const posted = await f.request(f.roomPath + '/relay', 'POST', {
    fromRunId: 'human:test', fromLabel: 'operator', toRunId: 'grp_lifecycle_a',
    content: 'review lifecycle result', kind: 'mention_review', idempotencyKey: 'lifecycle-pending',
  });
  assert.equal(posted.status, 200);
  const { relay } = await posted.json() as { relay: { relayId: string } };
  await until(() => f.sends.length === 1, 'native request missing');
  const beforeTasks = f.hub.db.db.prepare('SELECT * FROM studio_tasks WHERE room_id=?').all(f.room.roomId);
  const beforeTurns = f.hub.rooms.getTurns(f.room.roomId);
  const blocked = await f.request(f.roomPath, 'DELETE');
  assert.equal(blocked.status, 409);
  assert.ok(f.hub.rooms.getRoom(f.room.roomId));
  assert.deepEqual(f.hub.db.db.prepare('SELECT * FROM studio_tasks WHERE room_id=?').all(f.room.roomId), beforeTasks);
  assert.deepEqual(f.hub.rooms.getTurns(f.room.roomId), beforeTurns);
  assert.equal(f.row(relay.relayId).status, 'dispatched');
  assert.equal(f.hub.studio.getGroup(f.studio.group.groupId)?.groupId, f.studio.group.groupId);

  f.finish(f.sends[0]!);
  await until(() => f.row(relay.relayId).status === 'completed', 'completion missing');
  const deleted = await f.request(f.roomPath, 'DELETE');
  assert.equal(deleted.status, 200);
  assert.equal(f.hub.rooms.getRoom(f.room.roomId), undefined);
  for (const table of ['studio_tasks', 'studio_groups', 'room_turns', 'room_relay_queue']) {
    assert.equal(f.hub.db.db.prepare('SELECT COUNT(*) AS count FROM ' + table + ' WHERE room_id=?').get(f.room.roomId)!.count, 0);
  }
});

test('room deletion also preserves requests with an unknown native outcome', async t => {
  const f = await fixture(t);
  await f.request(f.roomPath + '/dispatch', 'POST', { targetRunId: 'grp_lifecycle_a', instruction: 'review result', dispatchId: 'unknown' });
  await until(() => f.sends.length === 1, 'native request missing');
  const call = f.sends[0]!;
  f.fail(call);
  await until(() => f.row(call.params.relayId).status === 'timeout_needs_review', 'unknown outcome missing');
  assert.equal((await f.request(f.roomPath, 'DELETE')).status, 409);
  assert.ok(f.hub.rooms.getRoom(f.room.roomId));
  assert.ok(f.hub.studio.getTask(f.studio.tasks[0]!.taskId));
  assert.equal(f.row(call.params.relayId).status, 'timeout_needs_review');

  // 人类显式带 force=1 可清理历史待核对僵尸单并彻底删除讨论组（含主脑请求表）
  const blockedRes = await f.request(f.roomPath, 'DELETE');
  assert.equal(blockedRes.status, 409);
  const blockedJson = (await blockedRes.json()) as { blocked?: boolean; canForceDelete?: boolean; needsReviewCount?: number };
  assert.equal(blockedJson.blocked, true);
  assert.equal(blockedJson.canForceDelete, true);
  assert.equal(blockedJson.needsReviewCount, 1);

  const forced = await f.request(f.roomPath + '?force=1', 'DELETE');
  assert.equal(forced.status, 200);
  assert.equal(f.hub.rooms.getRoom(f.room.roomId), undefined);
  for (const table of ['studio_tasks', 'studio_groups', 'room_turns', 'room_relay_queue', 'room_brain_requests']) {
    assert.equal(f.hub.db.db.prepare('SELECT COUNT(*) AS count FROM ' + table + ' WHERE room_id=?').get(f.room.roomId)!.count, 0);
  }
});

test('direct dispatch conflicts on a reused request with changed scope and preserves a single natural-language operator line', async t => {
  const f = await fixture(t);
  const body = { targetRunId: 'grp_lifecycle_a', instruction: 'review result', dispatchId: 'direct-id' };
  const first = await f.request(f.roomPath + '/dispatch', 'POST', body);
  assert.equal(first.status, 200);
  const firstBody = await first.json() as { turn: { turnId: string; meta: { cardType: string } } };
  assert.equal(firstBody.turn.meta.cardType, 'dispatch_receipt');
  await until(() => f.sends.length === 1, 'first direct request missing');
  const duplicate = await f.request(f.roomPath + '/dispatch', 'POST', body);
  const duplicateBody = await duplicate.json() as { duplicate: boolean; turn: { turnId: string } };
  assert.equal(duplicate.status, 200);
  assert.equal(duplicateBody.duplicate, true);
  assert.equal(duplicateBody.turn.turnId, firstBody.turn.turnId);
  assert.equal((await f.request(f.roomPath + '/dispatch', 'POST', { ...body, instruction: 'another instruction' })).status, 409);
  assert.equal((await f.request(f.roomPath + '/dispatch', 'POST', { ...body, targetRunId: 'grp_lifecycle_b' })).status, 409);
  assert.equal(f.sends.length, 1);
  f.finish(f.sends[0]!);
  await until(() => f.row(f.sends[0]!.params.relayId).status === 'completed', 'direct request did not finish');

  const text = '@Anti A 执行一次自然语言派单验证';
  const command = { commandId: 'natural-dispatch-id', kind: 'room.intervene', targetId: f.room.roomId, payload: { text } };
  const natural = await f.request('/api/commands', 'POST', command);
  assert.equal(natural.status, 200);
  const replay = await f.request('/api/commands', 'POST', command);
  assert.equal(replay.status, 200);
  assert.equal((await replay.json() as { duplicate: boolean }).duplicate, true);
  await until(() => f.sends.length === 2, 'natural dispatch did not reach the original conversation');
  const humanLines = f.hub.rooms.getTurns(f.room.roomId).filter(turn => turn.content === text);
  assert.equal(humanLines.length, 1);
  assert.equal(humanLines[0]!.speakerLabel, '你（操作者）');
  assert.equal(f.hub.rooms.getRoom(f.room.roomId)?.currentRound, f.room.currentRound);
  f.finish(f.sends[1]!);
  await until(() => f.row(f.sends[1]!.params.relayId).status === 'completed', 'natural dispatch did not finish');
});

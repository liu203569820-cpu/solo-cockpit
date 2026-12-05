import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type { RoomTurnRequestRecord } from '@cockpit/contracts';
import WebSocket from 'ws';
import { HubServer } from './server.js';

const nodeId = 'local-win11';
const sessionId = 'wb-test-original';

async function until(condition: () => boolean, description: string) {
  const deadline = Date.now() + 8_000;
  while (!condition() && Date.now() < deadline) await wait(20);
  assert.ok(condition(), description);
}

async function startFixture(t: TestContext, initialState: 'idle' | 'unknown' = 'idle', autoDispatchWorkBuddy = false) {
  const dir = mkdtempSync(join(tmpdir(), 'cockpit-wb-delivery-'));
  const wbConfigDir = join(dir, 'wb');
  const project = join(wbConfigDir, 'projects', 'test');
  mkdirSync(project, { recursive: true });
  const log = join(project, sessionId + '.jsonl');
  const hub = new HubServer({ host: '127.0.0.1', port: 0, dataDir: join(dir, 'hub'), wbConfigDir, autoDispatchWorkBuddy });
  const { url } = await hub.start();
  let ws: WebSocket | undefined;
  t.after(async () => {
    ws?.terminate();
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const pairing = await fetch(url + '/api/auth/pair', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url },
    body: JSON.stringify({ pairingCode: hub.auth.issuePairingCode('human') }),
  });
  assert.equal(pairing.status, 200);
  const { csrfToken } = await pairing.json() as { csrfToken: string };
  const headers = { 'Content-Type': 'application/json', Origin: url, 'X-Cockpit-Csrf': csrfToken,
    Cookie: pairing.headers.get('set-cookie')!.split(';')[0]! };

  const token = hub.auth.issueNodeToken(nodeId, 'WB test node');
  const socket = new WebSocket(url.replace('http:', 'ws:') + '/node-ws', {
    headers: { Authorization: 'Bearer ' + token },
  });
  ws = socket;
  const sends: { reqId: string; params: { message: string; tool: string; sessionId: string } }[] = [];
  let registered = false;
  socket.on('message', raw => {
    const msg = JSON.parse(String(raw));
    if (msg.type === 'hub.welcome') registered = true;
    if (msg.type === 'node.rpc.req' && msg.method === 'sessions.send') sends.push(msg);
  });
  await once(socket, 'open');
  socket.send(JSON.stringify({
    type: 'node.hello', protocolVersion: 1, nodeId, label: 'WB test node', os: 'win11',
    instanceId: 'wb-test', tags: [], profiles: [], workspaces: [], pendingCommands: [],
    activeRuns: [], heldLeases: [], metrics: { freeRamMb: 4096, totalRamMb: 8192,
      commitUsedRatio: 0.4, cpuPercent: 0, activeHeavyRuns: 0, maxHeavySlots: 2,
      activeApiRuns: 0, maxApiSlots: 4, admissionState: 'open' },
  }));
  await until(() => registered, 'mock Runner must register before dispatch');

  function openRequest(name: string) {
    const seat = 'grp_wb_' + name;
    const { room } = hub.db.transaction(() => hub.rooms.openRoomInTx({
      topic: name, question: 'test', playbook: 'roundtable', unsealed: true,
      participants: [
        { runId: seat, taskId: 't-wb', nodeId, profileId: 'workbuddy-headless',
          roleLabel: '你好', seatNumber: 1, tool: 'workbuddy', sessionId, sourceSessionId: sessionId },
        { runId: 'grp_next_' + name, taskId: 't-next', nodeId, profileId: 'dsh',
          roleLabel: 'next', seatNumber: 2, tool: 'dsh' },
      ],
    }));
    const request = hub.rooms.getActiveTurnRequest(room.roomId, seat);
    assert.ok(request);
    return request;
  }
  async function dispatch(req: RoomTurnRequestRecord) {
    const path = '/api/rooms/' + req.roomId + '/turn-requests/' + req.requestId + '/dispatch';
    const res = await fetch(url + path, { method: 'POST', headers, body: '{}' });
    await res.text();
    return res.status;
  }
  function current(req: RoomTurnRequestRecord) {
    return hub.rooms.listTurnRequests(req.roomId).find(r => r.requestId === req.requestId)!;
  }
  function logMessage(role: 'assistant' | 'user', text: string) {
    appendFileSync(log, JSON.stringify({ type: 'message', role, status: 'completed',
      timestamp: Date.now(), content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }],
    }) + '\n', 'utf8');
  }
  if (initialState === 'idle') logMessage('assistant', 'Previous desktop turn completed');
  function finish(req: RoomTurnRequestRecord, index: number) {
    const reply = [req.requestId, req.verifyCode, 'WB-OK', '[SIGNAL: AGREE]'].join('\n');
    logMessage('assistant', reply);
    socket.send(JSON.stringify({ type: 'node.rpc.res', reqId: sends[index]!.reqId, ok: true,
      data: { reply, sessionId, resumedOriginal: true } }));
  }
  function fail(index: number, error: string) {
    socket.send(JSON.stringify({ type: 'node.rpc.res', reqId: sends[index]!.reqId, ok: false, error }));
  }
  return { hub, sends, current, openRequest, dispatch, finish, fail, logMessage };
}

test('WB dispatch: an unrelated manual desktop turn owns the session until its final answer', async t => {
  const f = await startFixture(t);
  f.logMessage('user', 'Existing manual conversation in progress');
  const req = f.openRequest('manual-busy');
  await f.dispatch(req);
  await wait(2250);
  assert.equal(f.current(req).deliveryStatus, 'queued');
  assert.equal(f.sends.length, 0, 'the desktop is busy outside the Hub');
  f.logMessage('assistant', 'Finished the manual turn');
  await until(() => f.sends.length === 1, 'the queue must drain when the real desktop becomes idle');
  f.finish(req, 0);
  await until(() => f.current(req).status === 'done', 'missing completed Hub reply');
  assert.equal(f.sends.length, 1);
});

test('WB dispatch: missing original transcript keeps the request queued', async t => {
  const f = await startFixture(t, 'unknown');
  const req = f.openRequest('unknown-activity');
  await f.dispatch(req);
  await wait(2250);
  assert.equal(f.current(req).deliveryStatus, 'queued');
  assert.equal(f.sends.length, 0);
  assert.match(f.current(req).deliveryNote ?? '', /未知|未确认|无法确认|无法判定/);
});

test('WB dispatch: opting in schedules the first WB turn without a second dispatch action', async t => {
  const f = await startFixture(t, 'idle', true);
  const req = f.openRequest('one-click');
  assert.equal(f.current(req).deliveryStatus, 'queued');
  await until(() => f.sends.length === 1, 'a new WB seat must receive its first request automatically');
  f.finish(req, 0);
  await until(() => f.current(req).status === 'done', 'the original session answer must commit automatically');
  assert.equal(f.sends.length, 1);
  assert.equal(f.hub.rooms.getTurns(req.roomId).filter(turn => turn.content === 'WB-OK').length, 1);
});

test('WB dispatch: duplicate clicks and two rooms sharing one busy original session send exactly once per request', async t => {
  const f = await startFixture(t);
  const first = f.openRequest('first');
  const next = f.openRequest('second');
  assert.equal(f.current(first).deliveryStatus, 'manual');
  assert.ok((await f.dispatch(first)) < 300);
  await until(() => f.sends.length === 1, 'first request did not reach the Runner');
  assert.equal(f.sends[0]!.params.sessionId, sessionId);
  assert.equal(f.sends[0]!.params.tool, 'workbuddy');
  assert.ok(f.sends[0]!.params.message.includes(first.requestId));
  await Promise.all([f.dispatch(first), f.dispatch(next), f.dispatch(next)]);
  assert.equal(f.current(next).deliveryStatus, 'queued');
  assert.equal(f.sends.length, 1);

  f.finish(first, 0);
  await until(() => f.current(first).status === 'done', 'first request did not verify and commit');
  await until(() => f.sends.length === 2, 'queued request did not reach the now idle original session');
  assert.ok(f.sends[1]!.params.message.includes(next.requestId));
  assert.equal(f.sends[1]!.params.sessionId, sessionId);
  f.finish(next, 1);
  await until(() => f.current(next).status === 'done', 'second request did not commit');
  await f.dispatch(next);
  assert.equal(f.current(next).status, 'done');
  assert.equal(f.current(next).deliveryStatus, 'delivered');
  assert.equal(f.sends.length, 2);
  assert.equal(f.hub.rooms.getTurns(first.roomId).filter(turn => turn.content === 'WB-OK').length, 1);
  assert.equal(f.hub.rooms.getTurns(next.roomId).filter(turn => turn.content === 'WB-OK').length, 1);
});

test('WB dispatch: auth error after the Runner logged the user message leaves the request under review', async t => {
  const f = await startFixture(t);
  const req = f.openRequest('auth');
  assert.ok((await f.dispatch(req)) < 300);
  await until(() => f.sends.length === 1, 'missing first send');
  f.logMessage('user', f.sends[0]!.params.message);
  f.fail(0, '[WB_AUTH_REQUIRED] Authentication required');
  await until(() => f.current(req).deliveryStatus === 'needs_review', 'post-start failure should be ambiguous');
  await f.dispatch(req);
  const next = f.openRequest('after-unknown');
  assert.ok((await f.dispatch(next)) < 300);
  assert.equal(f.current(req).deliveryStatus, 'needs_review');
  assert.equal(f.current(next).deliveryStatus, 'queued', 'an unknown outcome must not release this native session');
  assert.equal(f.sends.length, 1);
  assert.equal(f.hub.rooms.getTurns(req.roomId).length, 0);
});

test('WB dispatch: a proven pre-start failure stays available for manual delivery without spawning again', async t => {
  const f = await startFixture(t);
  const req = f.openRequest('spawn');
  assert.ok((await f.dispatch(req)) < 300);
  await until(() => f.sends.length === 1, 'missing first send');
  f.fail(0, '[WB_NOT_STARTED] spawn ENOENT');
  await until(() => f.current(req).deliveryStatus === 'not_started', 'missing pre-start classification');
  await f.dispatch(req);
  assert.equal(f.current(req).deliveryStatus, 'not_started');
  assert.equal(f.sends.length, 1);
  assert.equal(f.hub.rooms.getTurns(req.roomId).length, 0);
});

test('WB dispatch: legacy pending request without delivery history is never sent automatically', async t => {
  const f = await startFixture(t);
  const legacy = f.openRequest('legacy');
  // This is how the additive migration represents an existing task whose delivery outcome is unknown.
  f.hub.db.db.prepare('UPDATE room_turn_requests SET delivery_status = NULL WHERE request_id = ?')
    .run(legacy.requestId);
  const status = await f.dispatch(legacy);
  assert.equal(status, 409);
  assert.equal(f.sends.length, 0);
  assert.equal(f.hub.rooms.getTurns(legacy.roomId).length, 0);
});

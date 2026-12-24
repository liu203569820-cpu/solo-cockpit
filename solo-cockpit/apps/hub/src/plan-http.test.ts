import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import WebSocket from 'ws';
import type { StudioGroupRecord, StudioTaskRecord } from '@cockpit/contracts';
import { HubServer } from './server.js';

interface RecordedSend {
  taskId: string;
  relayId: string;
  sessionId: string;
}

async function until(condition: () => boolean, description: string) {
  const deadline = Date.now() + 8000;
  while (!condition() && Date.now() < deadline) await wait(20);
  assert.ok(condition(), description);
}

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'cockpit-plan-http-'));
  const nodeId = 'plan-http-node';
  const reviewer = 'grp_plan_reviewer';
  const hub = new HubServer({ dataDir: join(dir, 'hub'), port: 0 });
  const { url } = await hub.start();
  let socket: WebSocket | undefined;
  t.after(async () => {
    socket?.terminate();
    await hub.stop();
    assert.equal(join(tmpdir(), dir.split(/[\\/]/).at(-1)!), dir);
    rmSync(dir, { recursive: true, force: true });
  });

  const pairing = await fetch(url + '/api/auth/pair', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url },
    body: JSON.stringify({ pairingCode: hub.auth.issuePairingCode('human') }),
  });
  assert.equal(pairing.status, 200);
  const { csrfToken } = await pairing.json() as { csrfToken: string };
  const headers = {
    'Content-Type': 'application/json', Origin: url,
    Cookie: pairing.headers.get('set-cookie')!.split(';')[0]!, 'X-Cockpit-Csrf': csrfToken,
  };

  async function request<T>(path: string, body: unknown = {}, method = 'POST'): Promise<T> {
    const response = await fetch(url + path, { method, headers, body: JSON.stringify(body) });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result as T;
  }

  const sends: RecordedSend[] = [];
  const token = hub.auth.issueNodeToken(nodeId, 'isolated plan node');
  socket = new WebSocket(url.replace('http:', 'ws:') + '/node-ws', {
    headers: { Authorization: 'Bearer ' + token },
  });
  const ws = socket;
  let registered = false;
  ws.on('message', raw => {
    const message = JSON.parse(String(raw));
    if (message.type === 'hub.welcome') registered = true;
    if (message.type !== 'node.rpc.req' || message.method !== 'sessions.send' || !message.params.relayId) return;
    const relay = hub.db.db.prepare('SELECT task_id FROM room_relay_queue WHERE relay_id=?')
      .get(message.params.relayId) as { task_id: string };
    sends.push({ taskId: relay.task_id, relayId: message.params.relayId, sessionId: message.params.sessionId });
    ws.send(JSON.stringify({ type: 'node.rpc.progress', reqId: message.reqId,
      roomId: message.params.roomId, phase: 'accepted', nativeRequestId: message.params.relayId,
      targetSessionId: message.params.sessionId, ts: Date.now() }));
    ws.send(JSON.stringify({ type: 'node.rpc.res', reqId: message.reqId, ok: true,
      data: { sessionId: message.params.sessionId, resumedOriginal: true, reply: 'Transport reply for ' + relay.task_id } }));
  });
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'node.hello', protocolVersion: 1, nodeId, label: 'plan test node',
    os: 'win11', instanceId: 'plan-http-instance', tags: [], profiles: [], workspaces: [],
    pendingCommands: [], activeRuns: [], heldLeases: [], metrics: {
      freeRamMb: 4096, totalRamMb: 8192, commitUsedRatio: 0.4, cpuPercent: 1,
      activeHeavyRuns: 0, maxHeavySlots: 4, activeApiRuns: 0, maxApiSlots: 4, admissionState: 'open',
    } }));
  await until(() => registered, 'isolated node did not register');

  const { room } = hub.db.transaction(() => hub.rooms.openRoomInTx({
    topic: 'HTTP plan acceptance', question: 'Verify task acceptance and dependent dispatch',
    playbook: 'roundtable', maxRounds: 3, unsealed: true,
    participants: [
      { runId: reviewer, roleLabel: 'Reviewer', nodeId, taskId: 'room-reviewer',
        profileId: 'dsh', tool: 'dsh', cwd: dir, seatNumber: 1 },
      ...['A', 'B', 'C'].map((name, index) => ({
        runId: 'grp_plan_' + name, roleLabel: name, nodeId, taskId: 'room-' + name,
        profileId: 'test-anti', tool: 'antigravity' as const, cwd: dir,
        sessionId: 'original-' + name, sourceSessionId: 'original-' + name, seatNumber: index + 2,
      })),
    ],
  }));
  const base = '/api/rooms/' + room.roomId + '/studio';
  const started = await request<{ group: StudioGroupRecord; tasks: StudioTaskRecord[] }>(base + '/start', {
    title: 'Independent tasks', integratorRunId: reviewer,
    tasks: ['A', 'B', 'C'].map(name => ({
      title: name, deliverable: name + '.txt', ownerRunId: 'grp_plan_' + name,
      reviewerRunId: reviewer, executionInstruction: 'Produce artifact ' + name,
      inputVersion: 'input-v1', acceptanceCriteria: 'Reviewer approves the delivered artifact',
      authScope: { allowWrite: [dir] }, initialStep: 'developing',
    })),
  });
  const [a, b, c] = started.tasks as [StudioTaskRecord, StudioTaskRecord, StudioTaskRecord];
  const taskPath = (task: StudioTaskRecord) => base + '/tasks/' + task.taskId;
  await request(taskPath(b) + '/definition', {
    dependsOn: [{ taskId: a.taskId, handoffRev: 1 }],
  }, 'PATCH');

  const count = (task: StudioTaskRecord) => sends.filter(send => send.taskId === task.taskId).length;
  const current = (task: StudioTaskRecord) => hub.studio.getTask(task.taskId)!;
  const plan = (task: StudioTaskRecord) => current(task).planDispatches!
    .find(record => record.idempotencyKey === current(task).activePlanDispatchKey)!;
  async function dispatch() {
    return request(base + '/dispatch-plan', { groupId: started.group.groupId });
  }
  async function deliver(task: StudioTaskRecord) {
    writeFileSync(join(dir, task.title + '.txt'), 'Artifact ' + task.title);
    return request(taskPath(task) + '/deliver', {
      actorLabel: task.ownerLabel, cwd: dir, relPath: task.title + '.txt', submitForReview: true,
    });
  }
  async function review(task: StudioTaskRecord, verdict: 'approved' | 'rejected') {
    return request(taskPath(task) + '/review', {
      handoffRev: current(task).handoffRev, expectedTaskRevision: current(task).revision, reviewerRunId: reviewer, reviewerLabel: 'Reviewer', verdict,
      ...(verdict === 'rejected' ? { reproSteps: 'The delivered output does not meet the task acceptance criteria' } : {}),
    });
  }
  async function initialDispatch() {
    await dispatch();
    await until(() => count(a) === 1 && count(c) === 1, 'A and independent C were not dispatched');
    await until(() => hub.listRoomRelays(room.roomId).filter(relay => relay.status === 'completed').length === 2,
      'transport replies did not commit');
    assert.equal(count(b), 0);
    assert.equal(plan(b).status, 'waiting_dependency');
    assert.equal(current(a).currentStep, 'developing', 'transport completion cannot approve the task');
  }
  return { a, b, c, hub, sends, count, current, plan, request, taskPath, dispatch, deliver, review, initialDispatch };
}

test('HTTP plan dispatch keeps B waiting after A is rejected, runs C, and releases B only after acceptance', async t => {
  const f = await fixture(t);
  await f.initialDispatch();
  await f.deliver(f.a);
  await f.review(f.a, 'rejected');
  await wait(2300);
  assert.equal(f.count(f.b), 0);
  assert.equal(f.plan(f.b).status, 'waiting_dependency');
  assert.match(f.plan(f.b).reason!, /验收未通过/);
  assert.equal(f.count(f.c), 1);

  await f.review(f.a, 'approved');
  await until(() => f.count(f.b) === 1, 'the approved upstream did not release B automatically');
  await f.dispatch();
  const planTaskRelaysA = f.hub.listRoomRelays(f.a.roomId).filter(r => r.taskId === f.a.taskId && r.kind === 'plan_task');
  assert.equal(planTaskRelaysA.length, 1, 'plan_task dispatch for A must remain idempotent at 1');
  assert.equal(f.count(f.a), 2, 'A receives 1 initial plan_task + 1 automatic rework wakeup after rejection');
  assert.equal(f.count(f.b), 1);
  assert.equal(f.count(f.c), 1);
});

test('HTTP cancellation keeps B cancelled when upstream acceptance arrives and the plan is clicked again', async t => {
  const f = await fixture(t);
  await f.initialDispatch();
  await f.request(f.taskPath(f.b) + '/dispatch/cancel', { reason: 'B is no longer needed' });
  assert.equal(f.plan(f.b).status, 'cancelled');
  await f.deliver(f.a);
  await f.review(f.a, 'approved');
  await f.dispatch();
  await wait(2300);
  assert.equal(f.plan(f.b).status, 'cancelled');
  assert.equal(f.count(f.b), 0);
  assert.equal(f.count(f.c), 1);
});

test('HTTP task definition update dispatches revised B once while keeping accepted A and unchanged C', async t => {
  const f = await fixture(t);
  await f.initialDispatch();
  const originalAKey = f.plan(f.a).idempotencyKey;
  const originalBKey = f.plan(f.b).idempotencyKey;
  await f.deliver(f.a);
  await f.review(f.a, 'approved');
  await until(() => f.count(f.b) === 1, 'original B was not released');
  await until(() => f.hub.listRoomRelays(f.a.roomId).filter(relay => relay.taskId === f.b.taskId && relay.status === 'completed').length === 1,
    'original B transport did not finish');

  await f.request(f.taskPath(f.b) + '/definition', { executionInstruction: 'Revised handoff instructions for B' }, 'PATCH');
  await f.dispatch();
  await until(() => f.count(f.b) === 2, 'revised B was not dispatched');
  await f.dispatch();
  assert.equal(f.current(f.a).currentStep, 'done');
  assert.equal(f.plan(f.a).status, 'completed');
  assert.equal(f.plan(f.a).idempotencyKey, originalAKey);
  assert.notEqual(f.plan(f.b).idempotencyKey, originalBKey);
  assert.equal(f.count(f.a), 1, 'an unchanged accepted task must not run again');
  assert.equal(f.count(f.b), 2, 'B must have one send per approved task definition');
  assert.equal(f.count(f.c), 1, 'independent unchanged C must not run again');
});

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import WebSocket from 'ws';
import type { RoomRelayReconciliationResult, RoomRelayRecord, StudioGroupRecord, StudioTaskRecord } from '@cockpit/contracts';
import {
  AgentRoomStore,
  callStudioDeliverTool,
  callStudioIntegrateTool,
  callStudioReviewTool,
} from './agent-room-mcp.js';
import { HubServer } from './server.js';

interface RecordedRpc {
  reqId: string;
  params: {
    tool: string;
    relayId: string;
    roomId: string;
    speakerLabel: string;
    sessionId: string;
    message: string;
    approvedCodexTaskScope?: { taskId: string; writableRoots: string[] };
  };
}

async function legacyScopeFailure(t: TestContext) {
  const f = await createV19Fixture(t);
  const base = `/api/rooms/${f.room.roomId}/studio`;
  const started = await f.req(`${base}/start`, 'POST', { tasks: [{ title: 'Legacy command-ban task',
    deliverable: 'result.txt', ownerRunId: f.seat1.runId,
    authScope: { allowWrite: [f.workDir], allowWriteDefault: true, allowCmdDefault: false } }] });
  assert.equal(started.status, 200);
  const [task] = started.json.tasks as StudioTaskRecord[];
  // Reproduce an old release's incomplete preflight, while retaining the real final dispatch guard.
  const original = f.hub.studio.preflightStudioGroup.bind(f.hub.studio);
  const incomplete = t.mock.method(f.hub.studio, 'preflightStudioGroup', (...args: Parameters<typeof original>) => {
    const report = original(...args);
    return { ...report, readyCount: report.items.length, blockedCount: 0,
      items: report.items.map(item => ({ ...item, ready: true, mode: 'direct_exec' as const, blockReasons: [] })) };
  });
  assert.equal((await f.req(`${base}/dispatch-plan`, 'POST', { groupId: task!.groupId })).status, 200);
  await until(() => f.hub.listRoomRelays(f.room.roomId)[0]?.status === 'failed', 'legacy guard did not reject before native submission');
  incomplete.mock.restore();
  const old = f.hub.listRoomRelays(f.room.roomId)[0]!;
  assert.equal(old.nativeRequestId, undefined);
  assert.equal(f.sends.length, 0);
  const current = f.hub.studio.getTask(task!.taskId)!;
  return { ...f, task: current, old, retryPath: `/api/rooms/${f.room.roomId}/relays/${old.relayId}/retry`,
    grant: { commandScopeApproval: { allowSandboxedCommands: true, expectedTaskRevision: current.revision,
      expectedActivePlanDispatchKey: current.activePlanDispatchKey! } } };
}

test('command scope preflight blocks only the incompatible task while an independent task dispatches', async (t) => {
  const f = await createV19Fixture(t);
  const base = `/api/rooms/${f.room.roomId}/studio`;
  const started = await f.req(`${base}/start`, 'POST', { tasks: [
    { title: 'Blocked Codex', deliverable: 'a.txt', ownerRunId: f.seat1.runId,
      authScope: { allowWrite: [f.workDir], allowWriteDefault: true, allowCmdDefault: false } },
    { title: 'Independent Anti', deliverable: 'b.txt', ownerRunId: f.seat2.runId },
  ] });
  const tasks = started.json.tasks as StudioTaskRecord[];
  const out = await f.req(`${base}/dispatch-plan`, 'POST', { groupId: tasks[0]!.groupId });
  assert.equal(out.status, 200);
  assert.equal((out.json.blocked as unknown[]).length, 1);
  assert.equal((out.json.dispatched as unknown[]).length, 1);
  await until(() => f.sends.length === 1, 'independent task should still run');
  assert.equal(f.sends[0]!.params.tool, 'antigravity');
  f.sendReply(f.sends[0]!, 'independent reply');
});

test('unchanged incompatible retry preserves the old failure and creates no new records', async (t) => {
  const f = await legacyScopeFailure(t);
  const before = JSON.stringify(f.hub.studio.getTask(f.task.taskId));
  const old = JSON.stringify(f.hub.db.db.prepare('SELECT * FROM room_relay_queue WHERE relay_id=?').get(f.old.relayId));
  const out = await f.req(f.retryPath, 'POST', {});
  assert.equal(out.status, 409);
  assert.match(String(out.json.error), /命令/);
  assert.equal(JSON.stringify(f.hub.studio.getTask(f.task.taskId)), before);
  assert.equal(JSON.stringify(f.hub.db.db.prepare('SELECT * FROM room_relay_queue WHERE relay_id=?').get(f.old.relayId)), old);
  assert.equal(f.hub.listRoomRelays(f.room.roomId).length, 1);
  assert.equal(f.sends.length, 0);
});

test('only explicit current human approval can correct one task scope and retry once', async (t) => {
  const f = await legacyScopeFailure(t);
  const activeBefore = f.hub.studio.getTask(f.task.taskId)!.activePlanDispatchKey;
  assert.equal((await f.req(`/api/rooms/${f.room.roomId}/studio/dispatch-plan`, 'POST', { groupId: f.task.groupId })).status, 200);
  assert.equal(f.hub.studio.getTask(f.task.taskId)!.activePlanDispatchKey, activeBefore,
    'whole-plan dispatch must not orphan an unchanged failed scope batch');
  f.grant.commandScopeApproval.expectedTaskRevision = f.hub.studio.getTask(f.task.taskId)!.revision;
  const old = JSON.stringify(f.hub.db.db.prepare('SELECT * FROM room_relay_queue WHERE relay_id=?').get(f.old.relayId));
  const before = f.hub.studio.getTask(f.task.taskId)!;
  const foreign = await f.req(f.retryPath, 'POST', f.grant,
    { 'Content-Type': 'application/json', Authorization: `Bearer ${f.mcpToken}` });
  assert.equal(foreign.status, 403);
  const stale = structuredClone(f.grant); stale.commandScopeApproval.expectedTaskRevision--;
  assert.equal((await f.req(f.retryPath, 'POST', stale)).status, 409);
  assert.equal(f.hub.studio.getTask(f.task.taskId)!.authScope.allowCmdDefault, false);
  const out = await f.req(f.retryPath, 'POST', f.grant);
  assert.equal(out.status, 200, JSON.stringify(out.json));
  await until(() => f.sends.length === 1, 'approved new batch did not dispatch');
  const after = f.hub.studio.getTask(f.task.taskId)!;
  assert.deepEqual(after.authScope, { ...before.authScope, allowCmdDefault: true, allowCmd: [] });
  assert.equal(after.reviewerRunId, before.reviewerRunId);
  assert.equal(after.planDispatches!.length, before.planDispatches!.length + 1);
  assert.ok(after.timeline.some(entry => entry.refId === f.old.relayId && entry.detail?.includes('allowCmdDefault')));
  assert.equal(JSON.stringify(f.hub.db.db.prepare('SELECT * FROM room_relay_queue WHERE relay_id=?').get(f.old.relayId)), old);
  assert.notEqual((out.json.relay as RoomRelayRecord).relayId, f.old.relayId);
  assert.equal((await f.req(f.retryPath, 'POST', f.grant)).status, 409, 'double click must not mint another batch');
  assert.equal((await f.req(f.retryPath, 'POST', {})).status, 409, 'plain click on old failure must not mint another batch');
  assert.equal(f.hub.listRoomRelays(f.room.roomId).length, 2);
  assert.equal(f.sends.length, 1);
  f.sendReply(f.sends[0]!, 'approved new batch completed');
});

test('a never-dispatched blocked task has a human-only scoped recovery without widening siblings', async (t) => {
  const f = await createV19Fixture(t);
  const base = `/api/rooms/${f.room.roomId}/studio`;
  const started = await f.req(`${base}/start`, 'POST', { tasks: ['A', 'B'].map(title => ({
    title, deliverable: `${title}.txt`, ownerRunId: f.seat1.runId,
    authScope: { allowWrite: [f.workDir], allowWriteDefault: true, allowCmdDefault: false },
  })) });
  const initial = started.json.tasks as StudioTaskRecord[];
  await f.req(`${base}/dispatch-plan`, 'POST', { groupId: initial[0]!.groupId });
  const task = f.hub.studio.getTask(initial[0]!.taskId)!;
  const sibling = JSON.stringify(f.hub.studio.getTask(initial[1]!.taskId));
  const body = { allowSandboxedCommands: true, expectedTaskRevision: task.revision,
    expectedActivePlanDispatchKey: task.activePlanDispatchKey };
  const path = `${base}/tasks/${task.taskId}/command-scope`;
  assert.equal((await f.req(path, 'POST', body, { 'Content-Type': 'application/json', Authorization: `Bearer ${f.mcpToken}` })).status, 403);
  const out = await f.req(path, 'POST', body);
  assert.equal(out.status, 200, JSON.stringify(out.json));
  await until(() => f.sends.length === 1, 'newly approved blocked task did not send');
  assert.equal(f.hub.studio.getTask(task.taskId)!.authScope.allowCmdDefault, true);
  assert.equal(JSON.stringify(f.hub.studio.getTask(initial[1]!.taskId)), sibling);
  assert.equal((await f.req(path, 'POST', body)).status, 409);
  assert.equal(f.hub.listRoomRelays(f.room.roomId).length, 1);
  f.sendReply(f.sends[0]!, 'first blocked task recovered');
});

test('read-only or rootless Codex plan tasks never inherit a writable original session', async (t) => {
  const f = await createV19Fixture(t);
  const base = `/api/rooms/${f.room.roomId}/studio`;
  const started = await f.req(`${base}/start`, 'POST', { tasks: [
    { title: 'Read only', deliverable: 'report', ownerRunId: f.seat1.runId,
      authScope: { allowWrite: [], allowWriteDefault: false, allowCmdDefault: true } },
    { title: 'No commands read only', deliverable: 'report', ownerRunId: f.seat1.runId,
      authScope: { allowWrite: [], allowWriteDefault: false, allowCmdDefault: false } },
  ] });
  const tasks = started.json.tasks as StudioTaskRecord[];
  const out = await f.req(`${base}/dispatch-plan`, 'POST', { groupId: tasks[0]!.groupId });
  assert.equal((out.json.blocked as unknown[]).length, 2);
  assert.equal(f.hub.listRoomRelays(f.room.roomId).length, 0);
  assert.equal(f.sends.length, 0);
});

test('replaying a denied draft cannot approve or dispatch a later broadened task scope', async (t) => {
  const f = await createV19Fixture(t);
  const base = `/api/rooms/${f.room.roomId}/studio`;
  const draft = f.hub.studio.proposeDivisionDraft({ roomId: f.room.roomId, proposedByRunId: 'human:owner',
    allowManualTasks: true, tasks: [{ title: 'Draft scope', deliverable: 'scope.txt', ownerRunId: f.seat1.runId }] }).draft!;
  const body = { draftId: draft.draftId, expectedHostTerm: draft.hostTerm, allowLocalCommands: false };
  assert.equal((await f.req(`${base}/dispatch-plan`, 'POST', body)).status, 200);
  const task = f.hub.studio.listTasks(f.room.roomId)[0]!;
  assert.equal((await f.req(`${base}/tasks/${task.taskId}/command-scope`, 'POST', {
    allowSandboxedCommands: true, expectedTaskRevision: task.revision, expectedActivePlanDispatchKey: task.activePlanDispatchKey,
  })).status, 200);
  const before = JSON.stringify(f.hub.studio.getTask(task.taskId));
  const repeated = await f.req(`${base}/dispatch-plan`, 'POST', body);
  assert.equal(repeated.status, 409);
  assert.match(String(repeated.json.error), /权限.*变更/);
  assert.equal(JSON.stringify(f.hub.studio.getTask(task.taskId)), before);
  await until(() => f.sends.length === 1, 'approved batch should remain one');
  f.sendReply(f.sends[0]!, 'done');
});

test('Codex local preflight uses the same explicit worktree intersection as the Runner', async (t) => {
  const f = await createV19Fixture(t);
  const base = `/api/rooms/${f.room.roomId}/studio`;
  const unrelated = join(f.root, 'unrelated'); mkdirSync(unrelated);
  const started = await f.req(`${base}/start`, 'POST', { tasks: [join(f.root, 'missing-worktree'), unrelated].map((worktreePath, i) => ({
    title: `Explicit worktree ${i}`, deliverable: 'result.txt', ownerRunId: f.seat1.runId,
    authScope: { allowWrite: [f.workDir], allowCmdDefault: true, worktreePath },
  })) });
  const tasks = started.json.tasks as StudioTaskRecord[];
  const out = await f.req(`${base}/dispatch-plan`, 'POST', { groupId: tasks[0]!.groupId });
  assert.equal((out.json.blocked as unknown[]).length, 2);
  assert.equal(f.hub.listRoomRelays(f.room.roomId).length, 0);
  assert.equal(f.sends.length, 0);
});

test('malformed retry JSON and paused topics cannot approve permissions or mint a batch', async (t) => {
  const f = await legacyScopeFailure(t);
  const before = JSON.stringify(f.hub.studio.getTask(f.task.taskId));
  for (const body of [null, [], 5, 'retry']) assert.equal((await f.req(f.retryPath, 'POST', body)).status, 400);
  f.hub.db.transaction(() => f.hub.rooms.applyRoomActionInTx({ roomId: f.room.roomId, action: 'pause', actorLabel: 'user', actorId: 'human:owner' }));
  assert.equal((await f.req(f.retryPath, 'POST', f.grant)).status, 409);
  assert.equal(JSON.stringify(f.hub.studio.getTask(f.task.taskId)), before);
  assert.equal(f.hub.listRoomRelays(f.room.roomId).length, 1);
});

test('scope approval rolls back with the new batch when another preflight prerequisite fails', async (t) => {
  const f = await legacyScopeFailure(t);
  rmSync(f.workDir, { recursive: true });
  const before = JSON.stringify(f.hub.studio.getTask(f.task.taskId));
  const eventCount = f.hub.db.db.prepare('SELECT count(*) n FROM events').get()!.n;
  const out = await f.req(f.retryPath, 'POST', f.grant);
  assert.equal(out.status, 409);
  assert.match(String(out.json.error), /目录/);
  assert.equal(JSON.stringify(f.hub.studio.getTask(f.task.taskId)), before);
  assert.equal(f.hub.db.db.prepare('SELECT count(*) n FROM events').get()!.n, eventCount);
  assert.equal(f.hub.listRoomRelays(f.room.roomId).length, 1);
  assert.equal(f.sends.length, 0);
});

async function until(cond: () => boolean, msg: string, timeoutMs = 8000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond() && Date.now() < end) await wait(20);
  assert.ok(cond(), msg);
}

async function createV19Fixture(t: TestContext, codexSessionId: string | null = 'codex-orig-v19-01') {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-v19-closure-'));
  const hubDir = join(root, 'hub');
  const receiptsDir = join(root, 'anti-receipts');
  const codexDir = join(root, 'codex-sessions');
  const workDir = join(root, 'workspace');
  mkdirSync(receiptsDir, { recursive: true });
  mkdirSync(codexDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  const hub = new HubServer({
    port: 0,
    dataDir: hubDir,
    antigravityReceiptsDir: receiptsDir,
    codexSessionsDir: codexDir,
  });
  const { url } = await hub.start();
  let socket: WebSocket | undefined;

  t.after(async () => {
    socket?.terminate();
    await hub.stop();
    rmSync(root, { recursive: true, force: true });
  });

  const pair = await fetch(`${url}/api/auth/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: url },
    body: JSON.stringify({ pairingCode: hub.auth.issuePairingCode('human') }),
  });
  assert.equal(pair.status, 200);
  const { csrfToken } = (await pair.json()) as { csrfToken: string };
  const humanHeaders = {
    'Content-Type': 'application/json',
    Origin: url,
    Cookie: pair.headers.get('set-cookie')!.split(';')[0]!,
    'X-Cockpit-Csrf': csrfToken,
  };
  const mcpToken = hub.auth.issueMcpToken('mcp:v19-agent', ['read', 'propose', 'dispatch_confirmed']);

  const nodeId = 'local-win11';
  const nodeToken = hub.auth.issueNodeToken(nodeId, 'isolated v19 node');
  socket = new WebSocket(`${url.replace('http:', 'ws:')}/node-ws`, {
    headers: { Authorization: `Bearer ${nodeToken}` },
  });
  const ws = socket;
  const sends: RecordedRpc[] = [];
  let registered = false;
  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw));
    if (msg.type === 'hub.welcome') registered = true;
    if (msg.type === 'node.rpc.req' && msg.method === 'sessions.send') {
      sends.push(msg as RecordedRpc);
    }
  });
  await once(ws, 'open');
  ws.send(
    JSON.stringify({
      type: 'node.hello',
      protocolVersion: 1,
      nodeId,
      label: 'isolated v19 node',
      os: 'win11',
      instanceId: 'inst-v19',
      tags: [],
      profiles: [],
      workspaces: [],
      pendingCommands: [],
      activeRuns: [],
      heldLeases: [],
      metrics: {
        freeRamMb: 4096,
        totalRamMb: 8192,
        commitUsedRatio: 0.4,
        cpuPercent: 1,
        activeHeavyRuns: 0,
        maxHeavySlots: 4,
        activeApiRuns: 0,
        maxApiSlots: 4,
        admissionState: 'open',
      },
    })
  );
  await until(() => registered, 'isolated node did not register');

  const seat1 = {
    runId: 'grp_v19_codex',
    roleLabel: '① Codex',
    taskId: 'v19-codex',
    nodeId,
    tool: 'codex' as const,
    profileId: 'codex-app-server',
    sessionId: codexSessionId ?? '',
    sourceSessionId: codexSessionId ?? '',
    cwd: workDir,
    seatNumber: 1,
  };
  const seat2 = {
    runId: 'grp_v19_anti',
    roleLabel: '② Anti',
    taskId: 'v19-anti',
    nodeId,
    tool: 'antigravity' as const,
    profileId: 'antigravity-acp',
    sessionId: 'anti-orig-v19-02',
    sourceSessionId: 'anti-orig-v19-02',
    cwd: workDir,
    seatNumber: 2,
  };

  const { room } = hub.db.transaction(() =>
    hub.rooms.openRoomInTx({
      topic: 'V19 一键执行闭环验收',
      question: '验证一键下发、忙闲排队、超时核清不重发与原群互审结案',
      playbook: 'roundtable',
      maxRounds: 4,
      unsealed: true,
      participants: [codexSessionId === null ? { ...seat1, sessionId: undefined, sourceSessionId: undefined } : seat1, seat2],
    })
  );

  async function req(path: string, method = 'GET', body?: unknown, extraHeaders?: Record<string, string>) {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: extraHeaders ?? humanHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, json };
  }

  const nativeIds = new Map<string, string>();
  function sendAccepted(call: RecordedRpc, nativeRequestId: string) {
    nativeIds.set(call.reqId, nativeRequestId);
    ws.send(
      JSON.stringify({
        type: 'node.rpc.progress',
        reqId: call.reqId,
        roomId: call.params.roomId,
        speakerLabel: call.params.speakerLabel,
        phase: 'accepted',
        nativeRequestId,
        targetSessionId: call.params.sessionId,
        ts: Date.now(),
      })
    );
  }

  function sendReply(call: RecordedRpc, reply: string) {
    if (call.params.approvedCodexTaskScope) {
      const nativeId = nativeIds.get(call.reqId) ?? `turn-${call.reqId}`;
      if (!nativeIds.has(call.reqId)) sendAccepted(call, nativeId);
      sendSandboxRestore(call, 'restored', nativeId);
    }
    ws.send(
      JSON.stringify({
        type: 'node.rpc.res',
        reqId: call.reqId,
        ok: true,
        data: { reply, sessionId: call.params.sessionId, resumedOriginal: true },
      })
    );
  }

  function sendTimeoutFail(call: RecordedRpc, errText = 'Codex 回复超时 (10 分钟)') {
    ws.send(
      JSON.stringify({
        type: 'node.rpc.res',
        reqId: call.reqId,
        ok: false,
        error: errText,
      })
    );
  }

  function sendSandboxRestore(call: RecordedRpc, sandboxRestoreStatus: 'restored' | 'failed', nativeRequestId: string) {
    ws.send(JSON.stringify({
      type: 'node.rpc.progress', reqId: call.reqId, phase: 'sandbox_restore',
      sandboxRestoreStatus, nativeRequestId, targetSessionId: call.params.sessionId, ts: Date.now(),
    }));
  }

  return {
    root,
    hubDir,
    workDir,
    codexDir,
    receiptsDir,
    hub,
    url,
    room,
    seat1,
    seat2,
    mcpToken,
    sends,
    req,
    sendAccepted,
    sendReply,
    sendTimeoutFail,
    sendSandboxRestore,
  };
}

test('V19-1: consensus auto-prepares draft, one-click dispatch enters executing atomically, queues busy seat while running idle seat, and routes @mention directly to relay', async (t) => {
  const f = await createV19Fixture(t);

  // Reach consensus via 2 AGREE turns -> consensus auto-prepares division draft
  f.hub.rooms.recordTurn({
    roomId: f.room.roomId,
    speakerRunId: f.seat1.runId,
    speakerLabel: f.seat1.roleLabel,
    nodeId: f.seat1.nodeId,
    artifactRevision: 'v1',
    content: '同意 V19 方案',
    signal: 'AGREE',
  });
  const r2 = f.hub.rooms.recordTurn({
    roomId: f.room.roomId,
    speakerRunId: f.seat2.runId,
    speakerLabel: f.seat2.roleLabel,
    nodeId: f.seat2.nodeId,
    artifactRevision: 'v1',
    content: '同意 V19 方案',
    signal: 'AGREE',
  });
  assert.equal(r2.room.status, 'consensus');

  // GET /studio auto-prepares a pending_review division draft with distinct owner != reviewer
  const studioBefore = await f.req(`/api/rooms/${f.room.roomId}/studio`);
  assert.equal(studioBefore.status, 200);
  assert.ok((studioBefore.json.drafts as Array<{blockedReason?: string}>)[0]!.blockedReason, 'no task evidence must not generate seat templates');
  f.hub.studio.proposeDivisionDraft({ roomId: f.room.roomId, proposedByRunId: 'human:owner', allowManualTasks: true, tasks: [
    { title: 'Codex fixture task', deliverable: 'fixture-a', ownerRunId: f.seat1.runId },
    { title: 'Anti fixture task', deliverable: 'fixture-b', ownerRunId: f.seat2.runId },
  ] });
  const readyStudio = await f.req(`/api/rooms/${f.room.roomId}/studio`);
  const drafts = (readyStudio.json.drafts as Array<{status: string}>).filter(d => d.status === 'pending_review') as Array<{
    draftId: string;
    status: string;
    hostTerm: number;
    tasks: Array<{ ownerRunId: string; reviewerRunId?: string }>;
  }>;
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0]!.status, 'pending_review');
  for (const dt of drafts[0]!.tasks) {
    assert.ok(dt.reviewerRunId && dt.reviewerRunId !== dt.ownerRunId, 'auto draft must assign distinct reviewer (anti-self-review)');
  }

  // Occupy seat1 (Codex) so seat1 is BUSY while seat2 (Anti) is IDLE
  const busyPost = await f.req(`/api/rooms/${f.room.roomId}/relay`, 'POST', {
    fromRunId: 'human:owner',
    fromLabel: '你（操作者）',
    toRunId: f.seat1.runId,
    kind: 'mention_qa',
    content: '占席先跑一条在途任务',
    idempotencyKey: 'busy-seat1-prefill',
  });
  assert.equal(busyPost.status, 200);
  await until(() => f.sends.length === 1, 'busy prefill was not dispatched');
  f.sendAccepted(f.sends[0]!, 'turn_busy_prefill');
  await until(() => f.hub.listRoomRelays(f.room.roomId).some((r) => r.status === 'accepted'), 'prefill did not reach accepted');

  // Single click dispatch-plan with draftId: atomically approves draft, enters executing, enqueues both tasks
  const disp = await f.req(`/api/rooms/${f.room.roomId}/studio/dispatch-plan`, 'POST', {
    draftId: drafts[0]!.draftId,
    expectedHostTerm: drafts[0]!.hostTerm,
    allowLocalCommands: true,
  });
  assert.equal(disp.status, 200);
  assert.equal(disp.json.roomStatus, 'executing');
  assert.equal(disp.json.approvedDraftId, drafts[0]!.draftId);
  assert.equal(f.hub.studio.getRoomDrafts(f.room.roomId).find(d => d.draftId === drafts[0]!.draftId)?.allowLocalCommands, true);
  assert.equal(f.hub.studio.listTasks(f.room.roomId).find(task => task.ownerRunId === f.seat1.runId)?.authScope.allowCmdDefault, true);
  assert.equal(f.hub.rooms.getRoom(f.room.roomId)?.status, 'executing');
  assert.equal((await f.req(`/api/rooms/${f.room.roomId}/studio/dispatch-plan`, 'POST', {
    draftId: drafts[0]!.draftId, allowLocalCommands: false,
  })).status, 409);

  // Seat2 (idle Anti) dispatches immediately; seat1 (busy Codex) stays queued!
  await until(() => f.sends.some((s) => s.params.tool === 'antigravity'), 'idle seat2 did not dispatch immediately');
  assert.equal(f.sends.filter((s) => s.params.tool === 'codex').length, 1, 'busy seat1 must NOT receive second send while occupied');
  const seat1Queued = f.hub
    .listRoomRelays(f.room.roomId)
    .filter((r) => r.toRunId === f.seat1.runId && r.kind === 'plan_task' && r.status === 'queued');
  assert.equal(seat1Queued.length, 1, 'seat1 plan task must be queued durably');

  // Re-clicking dispatch-plan is strictly idempotent (zero extra sends)
  const disp2 = await f.req(`/api/rooms/${f.room.roomId}/studio/dispatch-plan`, 'POST', {
    groupId: disp.json.groupId,
  });
  assert.equal(disp2.status, 200);
  assert.equal(f.sends.length, 2);

  // In executing mode, human typing "@② Anti 请汇报当前联调字段" routes straight to @relay without leaving executing mode
  const antiPlanSend = f.sends.find((s) => s.params.tool === 'antigravity')!;
  f.sendAccepted(antiPlanSend, 'dshreq_v19_anti_plan');
  f.sendReply(antiPlanSend, 'Anti 已接手计划任务并开始实现');
  await until(() => f.hub.listRoomRelays(f.room.roomId).some((r) => r.relayId === antiPlanSend.params.relayId && r.status === 'completed'), 'anti plan reply did not commit');

  const roundBeforeMention = f.hub.rooms.getRoom(f.room.roomId)!.currentRound;
  const cmdRes = await f.req('/api/commands', 'POST', {
    commandId: 'cmd_exec_mention_1',
    kind: 'room.action',
    targetId: f.room.roomId,
    payload: { action: 'intervene', text: `@${f.seat2.roleLabel} 请汇报当前接口字段` },
  });
  assert.equal(cmdRes.status, 200);
  assert.equal(cmdRes.json.relayed, true);
  assert.equal(f.hub.rooms.getRoom(f.room.roomId)?.status, 'executing');
  assert.equal(f.hub.rooms.getRoom(f.room.roomId)?.currentRound, roundBeforeMention);
  await until(() => f.sends.length === 3 && f.sends[2]!.params.tool === 'antigravity', 'executing @mention did not dispatch to idle seat2');

  // Complete seat1's earlier busy relay -> queued plan task for seat1 auto-drains ONCE!
  f.sendReply(f.sends[0]!, '占席任务完成');
  await until(() => f.sends.filter((s) => s.params.tool === 'codex').length === 2, 'seat1 queued plan task did not auto-drain after busy cleared');
  const codexPlanSend = f.sends.find((s) => s.params.tool === 'codex' && s.params.relayId === seat1Queued[0]!.relayId)!;
  assert.ok(codexPlanSend, 'drained relay must be the exact queued plan task');
  f.sendReply(codexPlanSend, 'Codex 已收到排队计划任务');
  f.sendReply(f.sends[2]!, 'Anti 接口字段已汇报');
  await until(() => f.hub.listRoomRelays(f.room.roomId).every((r) => r.status === 'completed'), 'all relays did not finish cleanly');
});

test('V19-2: Codex read-only reconciliation detects turn_aborted & task_complete; human resolve releases queued successor without resending old relay while other seat runs unblocked', async (t) => {
  const f = await createV19Fixture(t);

  // Relay 1 to Codex times out after accepted -> timeout_needs_review
  const r1Res = await f.req(`/api/rooms/${f.room.roomId}/relay`, 'POST', {
    fromRunId: 'human:owner',
    fromLabel: '你（操作者）',
    toRunId: f.seat1.runId,
    kind: 'mention_handoff',
    content: '第一条派单（模拟中断超时）',
    idempotencyKey: 'v19-timeout-1',
  });
  const relay1 = (r1Res.json.relay as RoomRelayRecord).relayId;
  await until(() => f.sends.length === 1, 'relay 1 not dispatched');
  f.sendAccepted(f.sends[0]!, 'turn_codex_aborted_01');
  await until(() => f.hub.listRoomRelays(f.room.roomId).find((r) => r.relayId === relay1)?.status === 'accepted', 'relay 1 not accepted');
  f.sendTimeoutFail(f.sends[0]!, 'Codex 回复超时 (10 分钟)');
  await until(() => f.hub.listRoomRelays(f.room.roomId).find((r) => r.relayId === relay1)?.status === 'timeout_needs_review', 'relay 1 not marked timeout_needs_review');

  // Relay 2 queued behind Relay 1 on seat1 (Codex)
  const r2Res = await f.req(`/api/rooms/${f.room.roomId}/relay`, 'POST', {
    fromRunId: 'human:owner',
    fromLabel: '你（操作者）',
    toRunId: f.seat1.runId,
    kind: 'mention_handoff',
    content: '第二条排队续单（等待核清后放行）',
    idempotencyKey: 'v19-queued-2',
  });
  const relay2 = (r2Res.json.relay as RoomRelayRecord).relayId;
  assert.equal((r2Res.json.relay as RoomRelayRecord).status, 'queued');

  // Seat2 (Anti) must continue unobstructed even while seat1 is locked in timeout_needs_review!
  const otherSeatRes = await f.req(`/api/rooms/${f.room.roomId}/relay`, 'POST', {
    fromRunId: 'human:owner',
    fromLabel: '你（操作者）',
    toRunId: f.seat2.runId,
    kind: 'mention_qa',
    content: '另一席位照常推进',
    idempotencyKey: 'v19-other-seat-unblocked',
  });
  assert.equal(otherSeatRes.status, 200);
  await until(() => f.sends.length === 2 && f.sends[1]!.params.tool === 'antigravity', 'other seat was wrongly blocked');
  f.sendReply(f.sends[1]!, 'Anti 席位未受影响，已完成');
  await until(() => f.hub.listRoomRelays(f.room.roomId).some((r) => r.toRunId === f.seat2.runId && r.status === 'completed'), 'other seat reply not committed');

  // Write real-schema Codex rollout JSONL with turn_aborted (interrupted) for turn_codex_aborted_01
  const rolloutPath = join(f.codexDir, `rollout-2026-11-28T08-00-00-${f.seat1.sessionId}.jsonl`);
  writeFileSync(
    rolloutPath,
    [
      JSON.stringify({ timestamp: new Date().toISOString(), type: 'session_meta', payload: { id: f.seat1.sessionId } }),
      JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn_codex_aborted_01' } }),
      JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 'turn_codex_aborted_01', reason: 'interrupted' } }),
    ].join('\n') + '\n',
    'utf8'
  );

  // Read-only reconcile identifies turn_aborted(interrupted), does NOT auto-resend, keeps relay1 timeout_needs_review & relay2 queued
  const recRes = await f.req(`/api/rooms/${f.room.roomId}/relays/${relay1}/reconcile`, 'POST', {});
  assert.equal(recRes.status, 200);
  const probe = recRes.json.probe as RoomRelayReconciliationResult;
  assert.equal(probe.probeStatus, 'aborted');
  assert.equal(probe.abortedReason, 'interrupted');
  assert.equal(recRes.json.autoCompleted, false);
  assert.equal(f.sends.filter((s) => s.params.relayId === relay1).length, 1, 'reconcile must NEVER resend old relay');

  // Human resolves relay1 via supported /resolve API -> preserves failure audit, NEVER resends relay1, drains relay2 ONCE!
  const resolveRes = await f.req(`/api/rooms/${f.room.roomId}/relays/${relay1}/resolve`, 'POST', {
    action: 'mark_failed',
    reason: '原 Codex 会话确认为 turn_aborted(interrupted)，保留失败记录并放行后续队列',
  });
  assert.equal(resolveRes.status, 200);
  assert.equal(resolveRes.json.drained, true);
  const resolvedR1 = resolveRes.json.relay as RoomRelayRecord;
  assert.equal(resolvedR1.status, 'failed');
  assert.equal(resolvedR1.resolutionAudit?.action, 'mark_failed');
  assert.equal(resolvedR1.resolutionAudit?.previousStatus, 'timeout_needs_review');
  assert.match(resolvedR1.errorReason ?? '', /Codex 回复超时/);

  // Relay 2 automatically drains and sends ONCE; Relay 1 stays at send count === 1
  await until(() => f.sends.some((s) => s.params.relayId === relay2), 'queued relay 2 was not released after resolve');
  assert.equal(f.sends.filter((s) => s.params.relayId === relay1).length, 1, 'resolved relay 1 must NEVER be resent');
  assert.equal(f.sends.filter((s) => s.params.relayId === relay2).length, 1, 'relay 2 must be sent strictly once');

  // Complete relay 2 normally, then test Codex task_complete auto-reconciliation on Relay 3 -> releases Relay 4!
  const r2Call = f.sends.find((s) => s.params.relayId === relay2)!;
  f.sendAccepted(r2Call, 'turn_codex_ok_02');
  f.sendReply(r2Call, '第二条续单已成功处理');
  await until(() => f.hub.listRoomRelays(f.room.roomId).find((r) => r.relayId === relay2)?.status === 'completed', 'relay 2 did not complete');

  const r3Res = await f.req(`/api/rooms/${f.room.roomId}/relay`, 'POST', {
    fromRunId: 'human:owner',
    fromLabel: '你（操作者）',
    toRunId: f.seat1.runId,
    kind: 'mention_handoff',
    content: '第三条派单（模拟传输丢回执但原会话实际完成）',
    idempotencyKey: 'v19-recover-complete-3',
  });
  const relay3 = (r3Res.json.relay as RoomRelayRecord).relayId;
  await until(() => f.sends.some((s) => s.params.relayId === relay3), 'relay 3 not dispatched');
  const r3Call = f.sends.find((s) => s.params.relayId === relay3)!;
  f.sendAccepted(r3Call, 'turn_codex_complete_03');
  await until(() => f.hub.listRoomRelays(f.room.roomId).find((r) => r.relayId === relay3)?.status === 'accepted', 'relay 3 not accepted');
  f.sendTimeoutFail(r3Call, '模拟传输超时');
  await until(() => f.hub.listRoomRelays(f.room.roomId).find((r) => r.relayId === relay3)?.status === 'timeout_needs_review', 'relay 3 not timeout_needs_review');

  const r4Res = await f.req(`/api/rooms/${f.room.roomId}/relay`, 'POST', {
    fromRunId: 'human:owner',
    fromLabel: '你（操作者）',
    toRunId: f.seat1.runId,
    kind: 'mention_qa',
    content: '第四条排队单（等待第三条对账补录后放行）',
    idempotencyKey: 'v19-queued-4',
  });
  const relay4 = (r4Res.json.relay as RoomRelayRecord).relayId;

  // Append real task_complete for turn_codex_complete_03 to rollout file -> reconcile auto-completes & releases relay4!
  writeFileSync(
    rolloutPath,
    [
      JSON.stringify({ timestamp: new Date().toISOString(), type: 'session_meta', payload: { id: f.seat1.sessionId } }),
      JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn_codex_complete_03' } }),
      JSON.stringify({
        timestamp: new Date().toISOString(),
        type: 'event_msg',
        payload: {
          type: 'task_complete',
          turn_id: 'turn_codex_complete_03',
          last_agent_message: 'Codex 原会话真实完成回执（对账自动补录）',
          completed_at: Date.now(),
        },
      }),
    ].join('\n') + '\n',
    'utf8'
  );

  const rec3 = await f.req(`/api/rooms/${f.room.roomId}/relays/${relay3}/reconcile`, 'POST', {});
  assert.equal(rec3.status, 200);
  assert.equal(rec3.json.autoCompleted, true);
  assert.equal((rec3.json.relay as RoomRelayRecord).status, 'completed');
  await until(() => f.sends.some((s) => s.params.relayId === relay4), 'relay 4 not released after Codex task_complete reconcile');
  assert.equal(f.sends.filter((s) => s.params.relayId === relay3).length, 1, 'reconciled relay 3 must NEVER be resent');
});

test('an approved reassignment reaches both execution and review in the original sessions', async (t) => {
  const f = await createV19Fixture(t);
  const source = f.hub.rooms.recordTurn({
    roomId: f.room.roomId, speakerRunId: f.seat1.runId, speakerLabel: f.seat1.roleLabel,
    nodeId: f.seat1.nodeId, artifactRevision: 'v1', content: '建议落盘核对清单', signal: 'AGREE',
  }).turn;
  const adoption = f.hub.rooms.recordTurn({
    roomId: f.room.roomId, speakerRunId: f.seat2.runId, speakerLabel: f.seat2.roleLabel, nodeId: f.seat2.nodeId,
    artifactRevision: 'v1', content: '同意采纳核对清单', signal: 'AGREE', replyToTurnId: source.turnId,
  }).turn;
  const draft = f.hub.studio.proposeDivisionDraft({
    roomId: f.room.roomId, proposedByRunId: f.seat1.runId, proposalVersion: 1,
    tasks: [{ title: '落盘核对清单', deliverable: 'checklist.txt', acceptanceCriteria: '一致的清单与来源',
      source: { turnId: source.turnId, quote: source.content }, adoption: { turnId: adoption.turnId, quote: adoption.content } }],
  }).draft!;
  const rationale = '原提议人独立验收，第二席执行';
  const dispatch = await f.req(`/api/rooms/${f.room.roomId}/studio/dispatch-plan`, 'POST', {
    draftId: draft.draftId, expectedHostTerm: draft.hostTerm,
    taskOverrides: [{ draftTaskKey: draft.tasks[0]!.draftTaskKey, ownerRunId: f.seat2.runId, rationale }],
  });
  assert.equal(dispatch.status, 200, JSON.stringify(dispatch.json));
  const task = f.hub.studio.listTasks(f.room.roomId)[0]!;
  assert.equal(task.ownerRunId, f.seat2.runId);
  assert.equal(task.reviewerRunId, f.seat1.runId);
  const assertApproval = (message: string) => {
    assert.match(message, /【人审改派】/);
    assert.ok(message.includes(`原负责人：${f.seat1.roleLabel}（${f.seat1.runId}） → 当前负责人：${f.seat2.roleLabel}（${f.seat2.runId}）`));
    assert.ok(message.includes(`独立验收人：${f.seat1.roleLabel}（${f.seat1.runId}）`));
    assert.ok(message.includes(`批准来源：人审分工草案（${task.provenance?.ownerOverride?.approvedBy}）`));
    assert.ok(message.includes(`批准理由：${rationale}`));
    assert.ok(message.includes(`原提议：V1 ${source.shortId}`));
  };

  await until(() => f.sends.length === 1, 'approved execution did not reach its owner');
  const execution = f.sends[0]!;
  assert.equal(execution.params.sessionId, f.seat2.sessionId);
  assertApproval(execution.params.message);
  f.sendReply(execution, '已收到执行卡');
  await until(() => f.hub.listRoomRelays(f.room.roomId).some(r => r.relayId === execution.params.relayId && r.status === 'completed'), 'execution relay did not complete');

  const relPath = 'checklist.txt';
  const cwd = task.authScope.allowWrite[0]!;
  writeFileSync(join(cwd, relPath), 'checklist');
  const delivered = await f.req(`/api/rooms/${f.room.roomId}/studio/tasks/${task.taskId}/deliver`, 'POST', {
    actorRunId: f.seat2.runId, cwd, relPath, submitForReview: true, enforceApprovedRole: true,
  });
  assert.equal(delivered.status, 200, JSON.stringify(delivered.json));
  await until(() => f.sends.length === 2, 'review notification did not reach the original proposer');
  const review = f.sends[1]!;
  assert.equal(review.params.sessionId, f.seat1.sessionId);
  assertApproval(review.params.message);
  f.sendReply(review, '已收到独立验收通知');
});

test('legacy same-owner history keeps an accepted original-session dispatch idempotent', async (t) => {
  const f = await createV19Fixture(t);
  const source = f.hub.rooms.recordTurn({
    roomId: f.room.roomId, speakerRunId: f.seat1.runId, speakerLabel: f.seat1.roleLabel,
    nodeId: f.seat1.nodeId, artifactRevision: 'v1', content: '建议核查输出', signal: 'AGREE',
  }).turn;
  const adoption = f.hub.rooms.recordTurn({
    roomId: f.room.roomId, speakerRunId: f.seat2.runId, speakerLabel: f.seat2.roleLabel, nodeId: f.seat2.nodeId,
    artifactRevision: 'v1', content: '同意核查输出', signal: 'AGREE', replyToTurnId: source.turnId,
  }).turn;
  const draft = f.hub.studio.proposeDivisionDraft({
    roomId: f.room.roomId, proposedByRunId: f.seat1.runId, proposalVersion: 1,
    tasks: [{ title: '核查输出', deliverable: 'verified.txt', acceptanceCriteria: '核对实际输出',
      source: { turnId: source.turnId, quote: source.content }, adoption: { turnId: adoption.turnId, quote: adoption.content } }],
  }).draft!;
  const base = `/api/rooms/${f.room.roomId}/studio`;
  const first = await f.req(`${base}/dispatch-plan`, 'POST', {
    draftId: draft.draftId, expectedHostTerm: draft.hostTerm,
    taskOverrides: [{ draftTaskKey: draft.tasks[0]!.draftTaskKey, ownerRunId: f.seat2.runId, rationale: '原提议人复核' }],
  });
  assert.equal(first.status, 200, JSON.stringify(first.json));
  const task = f.hub.studio.listTasks(f.room.roomId)[0]!;
  const key = task.activePlanDispatchKey;
  await until(() => f.sends.length === 1, 'plan did not send to its original session');
  const execution = f.sends[0]!;
  f.sendAccepted(execution, 'legacy-native-accepted');
  const readRelay = () => f.hub.listRoomRelays(f.room.roomId).find(r => r.relayId === execution.params.relayId);
  await until(() => readRelay()?.status === 'accepted', 'native acceptance did not persist');

  const reassignSameOwner = () => f.req(`${base}/tasks/${task.taskId}/reassign`, 'POST', { ownerRunId: task.ownerRunId });
  assert.equal((await reassignSameOwner()).status, 200);
  const legacy = { ...f.hub.studio.getTask(task.taskId)!, ownerOverrideSuperseded: undefined };
  f.hub.db.db.prepare('UPDATE studio_tasks SET state_json = ? WHERE task_id = ?').run(JSON.stringify(legacy), task.taskId);
  assert.equal(f.hub.studio.reconcileDispatchPlan({ roomId: f.room.roomId })[0]?.status, 'dispatched');
  assert.equal((await reassignSameOwner()).status, 200);
  assert.equal((await f.req(`${base}/dispatch-plan`, 'POST', { groupId: task.groupId })).status, 200);
  const current = f.hub.studio.getTask(task.taskId)!;
  assert.equal(current.ownerOverrideSuperseded, undefined);
  assert.equal(current.activePlanDispatchKey, key);
  assert.equal(current.planDispatches?.length, 1);
  assert.equal(current.planDispatches?.[0]?.status, 'dispatched');
  assert.equal(readRelay()?.status, 'accepted');
  assert.equal(f.sends.length, 1);
  f.sendReply(execution, '保留原接收记录');
});

test('only an approved Codex plan relay supplies task write roots to the runner', async (t) => {
  const f = await createV19Fixture(t);
  const scopedDir = join(f.workDir, 'approved-root');
  mkdirSync(scopedDir);
  const studioPath = `/api/rooms/${f.room.roomId}/studio`;
  const started = await f.req(`${studioPath}/start`, 'POST', {
    tasks: [{ title: 'Write result', deliverable: 'result.txt', ownerRunId: f.seat1.runId,
      authScope: { allowWrite: [scopedDir], allowWriteDefault: true, allowCmdDefault: true } }],
  });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  const task = (started.json.tasks as StudioTaskRecord[])[0]!;
  const fakeScope = { taskId: task.taskId, writableRoots: [f.root] };
  const batch = await f.req(`${studioPath}/dispatch-plan`, 'POST', { groupId: task.groupId });
  assert.equal(batch.status, 200);
  await until(() => f.sends.length === 1, 'approved relay did not reach the runner');
  assert.equal(f.sends[0]!.params.sessionId, f.seat1.sourceSessionId);
  assert.deepEqual(f.sends[0]!.params.approvedCodexTaskScope, {
    taskId: task.taskId, writableRoots: [scopedDir], allowSandboxedCommands: true,
  });
  assert.equal(f.hub.listRoomRelays(f.room.roomId).find(r => r.relayId === f.sends[0]?.params.relayId)?.sandboxRestoreStatus, 'pending');
  f.sendReply(f.sends[0]!, 'Task delivered to original session');
  await until(() => f.hub.listRoomRelays(f.room.roomId).some(relay => relay.status === 'completed'), 'task relay did not complete');

  const publicBody = { nodeId: f.seat1.nodeId, tool: 'codex', sessionId: f.seat1.sessionId, message: 'ordinary send',
    approvedCodexTaskScope: fakeScope };
  for (const headers of [undefined, { 'Content-Type': 'application/json', Authorization: `Bearer ${f.mcpToken}` }]) {
    const next = f.sends.length + 1;
    const send = f.req('/api/sessions/send', 'POST', publicBody, headers);
    await until(() => f.sends.length === next, 'public send did not reach runner');
    const call = f.sends.at(-1)!;
    assert.equal(call.params.approvedCodexTaskScope, undefined);
    f.sendReply(call, 'unscoped reply');
    assert.equal((await send).status, 200);
  }
  const direct = await f.req(`/api/rooms/${f.room.roomId}/relay`, 'POST', {
    kind: 'plan_task', toRunId: f.seat1.runId, taskId: task.taskId, content: 'ad hoc relay',
    approvedCodexTaskScope: fakeScope, specDigest: 'untrusted',
  });
  assert.equal(direct.status, 200);
  await until(() => f.sends.length === 4, 'ad hoc relay did not reach runner');
  assert.equal(f.sends.at(-1)?.params.approvedCodexTaskScope, undefined);
  f.sendReply(f.sends.at(-1)!, 'unscoped reply');
});

test('a group redispatch flag cannot allow commands for an existing disabled or allowlisted Codex task', async (t) => {
  const f = await createV19Fixture(t);
  const studioPath = `/api/rooms/${f.room.roomId}/studio`;
  const started = await f.req(`${studioPath}/start`, 'POST', {
    tasks: [
      { title: 'No commands', deliverable: 'a.txt', ownerRunId: f.seat1.runId,
        authScope: { allowWrite: [f.workDir], allowWriteDefault: true, allowCmdDefault: false } },
      { title: 'Allowlisted commands', deliverable: 'b.txt', ownerRunId: f.seat1.runId,
        authScope: { allowWrite: [f.workDir], allowWriteDefault: true, allowCmdDefault: true,
          allowCmd: [{ executable: process.execPath, subcommands: ['--version'] }] } },
    ],
  });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  const { groupId } = (started.json.tasks as StudioTaskRecord[])[0]!;
  assert.equal((await f.req(`${studioPath}/dispatch-plan`, 'POST', { groupId, allowLocalCommands: true })).status, 200);
  const read = () => f.hub.listRoomRelays(f.room.roomId);
  assert.equal(read().length, 0, 'unsupported policies must be blocked before creating a delivery');
  assert.equal(f.sends.length, 0);
  const report = f.hub.studio.preflightStudioGroup({ roomId: f.room.roomId, groupId });
  assert.equal(report.blockedCount, 2);
  assert.ok(report.items.every(item => item.blockReasons.some(reason => reason.includes('命令'))));
});

test('an approved Codex write task with a missing or blank original session never reaches the runner', async (t) => {
  for (const sessionId of [null, ' \t ']) {
    const f = await createV19Fixture(t, sessionId);
    const studioPath = `/api/rooms/${f.room.roomId}/studio`;
    const started = await f.req(`${studioPath}/start`, 'POST', {
      tasks: [{ title: 'Write result', deliverable: 'result.txt', ownerRunId: f.seat1.runId,
        authScope: { allowWrite: [f.workDir], allowWriteDefault: true, allowCmdDefault: true } }],
    });
    assert.equal(started.status, 200);
    const [task] = started.json.tasks as StudioTaskRecord[];
    assert.equal((await f.req(`${studioPath}/dispatch-plan`, 'POST', { groupId: task!.groupId })).status, 200);
    const read = () => f.hub.listRoomRelays(f.room.roomId).find(relay => relay.taskId === task!.taskId);
    assert.equal(read(), undefined, 'missing session must be blocked before enqueue');
    assert.equal(f.sends.length, 0);
    assert.ok(f.hub.studio.preflightStudioGroup({ roomId: f.room.roomId, groupId: task!.groupId })
      .items[0]?.blockReasons.some(reason => reason.includes('原会话')));
  }
});

test('a native final cannot release a scoped relay whose sandbox restoration failed', async (t) => {
  const f = await createV19Fixture(t, '00000000-0000-4000-8000-000000000003');
  const studioPath = `/api/rooms/${f.room.roomId}/studio`;
  const started = await f.req(`${studioPath}/start`, 'POST', {
    tasks: [{ title: 'Scoped task', deliverable: 'result.txt', ownerRunId: f.seat1.runId,
      authScope: { allowWrite: [f.workDir], allowWriteDefault: true, allowCmdDefault: true } }],
  });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  const task = (started.json.tasks as StudioTaskRecord[])[0]!;
  assert.equal((await f.req(`${studioPath}/dispatch-plan`, 'POST', { groupId: task.groupId })).status, 200);
  await until(() => f.sends.length === 1, 'scoped task did not reach runner');
  const call = f.sends[0]!;
  const nativeId = 'turn-unrestored-sandbox';
  const first = () => f.hub.listRoomRelays(f.room.roomId).find(r => r.relayId === call.params.relayId);
  const sourceCard = () => f.hub.rooms.getTurns(f.room.roomId).find(turn => turn.turnId === first()?.relayTurnId);
  assert.equal(sourceCard()?.meta?.execRelay?.sandboxRestoreStatus, 'pending');
  const mcpHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${f.mcpToken}` };
  const ordinaryBody = { nodeId: f.seat1.nodeId, tool: 'codex', sessionId: `  ${f.seat1.sessionId.toUpperCase()}  `, message: 'ordinary send' };
  async function assertSendBlocked(headers?: Record<string, string>, sessionId = ordinaryBody.sessionId) {
    let finished = false;
    const send = f.req('/api/sessions/send', 'POST', { ...ordinaryBody, sessionId }, headers).finally(() => { finished = true; });
    await until(() => finished || f.sends.length > 1, 'public send was neither blocked nor forwarded');
    if (!finished && f.sends.length > 1) f.sendReply(f.sends[1]!, 'unexpected send');
    assert.equal((await send).status, 409);
    assert.equal(f.sends.length, 1);
  }
  await assertSendBlocked(mcpHeaders);
  await assertSendBlocked(mcpHeaders, f.seat1.sessionId.replaceAll('-', ''));
  await assertSendBlocked(mcpHeaders, `{${f.seat1.sessionId}}`);
  await assertSendBlocked(mcpHeaders, `urn:uuid:${f.seat1.sessionId}`);
  f.sendAccepted(call, nativeId);
  f.sendSandboxRestore(call, 'failed', nativeId);
  f.sendTimeoutFail(call, '[CODEX_SCOPE_NOT_STARTED] 与已登记原生回合冲突的回执');
  await until(() => first()?.status === 'timeout_needs_review', 'failed restoration did not hold the relay');
  assert.equal(first()?.nativeRequestId, nativeId);
  assert.equal(first()?.sandboxRestoreStatus, 'failed');
  await assertSendBlocked();

  const queued = await f.req(`/api/rooms/${f.room.roomId}/relay`, 'POST', {
    toRunId: f.seat1.runId, kind: 'mention_qa', content: 'queued behind the failed scoped turn',
  });
  assert.equal(queued.status, 200);
  const queuedId = (queued.json.relay as RoomRelayRecord).relayId;
  writeFileSync(join(f.codexDir, `rollout-2026-11-28T08-00-00-${f.seat1.sessionId}.jsonl`), [
    JSON.stringify({ timestamp: new Date().toISOString(), type: 'session_meta', payload: { id: f.seat1.sessionId } }),
    JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'task_started', turn_id: nativeId } }),
    JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg',
      payload: { type: 'task_complete', turn_id: nativeId, last_agent_message: 'actual native reply', completed_at: Date.now() } }),
  ].join('\n') + '\n', 'utf8');

  (f.hub as unknown as { reconcileNativeRelayReceipts(): void }).reconcileNativeRelayReceipts();
  assert.equal(first()?.status, 'timeout_needs_review');
  const probed = await f.req(`/api/rooms/${f.room.roomId}/relays/${call.params.relayId}/reconcile`, 'POST', {});
  assert.equal((probed.json.probe as RoomRelayReconciliationResult).probeStatus, 'completed');
  assert.equal(probed.json.autoCompleted, false);
  assert.equal(first()?.reconciliation?.reply, 'actual native reply');
  assert.equal(f.hub.listRoomRelays(f.room.roomId).find(r => r.relayId === queuedId)?.status, 'queued');
  assert.equal(f.sends.length, 1);
  assert.equal(sourceCard()?.meta?.execRelay?.sandboxRestoreStatus, 'failed');
  assert.equal(f.hub.listRoomRelays(f.room.roomId).find(r => r.relayId === queuedId)?.seatBlocker?.sandboxRestoreStatus, 'failed');
  const resolve = `/api/rooms/${f.room.roomId}/relays/${call.params.relayId}/resolve`;
  for (const action of ['mark_completed', 'mark_failed', 'mark_cancelled']) {
    assert.equal((await f.req(resolve, 'POST', { action, reason: '一般终态原因' })).status, 409);
  }
  assert.equal((await f.req(resolve, 'POST', {
    action: 'mark_failed', reason: '保留失败', confirmSandboxRestored: true, sandboxRestoreReason: '   ',
  })).status, 409);
  assert.equal((await f.req(resolve, 'POST', {
    action: 'mark_failed', reason: '保留失败', confirmSandboxRestored: true, sandboxRestoreReason: '独立核实权限已恢复',
  }, mcpHeaders)).status, 403);
  const unrelated = f.req('/api/sessions/send', 'POST', { ...ordinaryBody, sessionId: 'different-codex-session' });
  await until(() => f.sends.length === 2, 'restoration blocker affected a different session');
  f.sendReply(f.sends[1]!, 'unrelated original session');
  assert.equal((await unrelated).status, 200);
  const confirmed = await f.req(resolve, 'POST', {
    action: 'mark_failed', reason: '保留失败', confirmSandboxRestored: true, sandboxRestoreReason: '独立核实权限已恢复',
  });
  assert.equal(confirmed.status, 200);
  assert.equal(first()?.sandboxRestoreStatus, 'restored_by_operator');
  assert.equal(first()?.resolutionAudit?.sandboxRestoreConfirmation?.reason, '独立核实权限已恢复');
  await until(() => f.sends.length === 3, 'operator confirmation did not release the successor');
});

test('a proven pre-start scope denial clears only its own restoration lock', async (t) => {
  const f = await createV19Fixture(t);
  const studioPath = `/api/rooms/${f.room.roomId}/studio`;
  const started = await f.req(`${studioPath}/start`, 'POST', {
    tasks: [{ title: 'Scoped task', deliverable: 'result.txt', ownerRunId: f.seat1.runId,
      authScope: { allowWrite: [f.workDir], allowWriteDefault: true, allowCmdDefault: true } }],
  });
  assert.equal(started.status, 200);
  const task = (started.json.tasks as StudioTaskRecord[])[0]!;
  assert.equal((await f.req(`${studioPath}/dispatch-plan`, 'POST', { groupId: task.groupId })).status, 200);
  await until(() => f.sends.length === 1, 'scoped task did not reach runner');
  const call = f.sends[0]!;
  const first = () => f.hub.listRoomRelays(f.room.roomId).find(r => r.relayId === call.params.relayId);
  assert.equal(first()?.sandboxRestoreStatus, 'pending');
  f.sendTimeoutFail(call, '[CODEX_SCOPE_NOT_STARTED] 无法确认原生会话权限基线');
  await until(() => first()?.status === 'failed', 'pre-start failure did not become terminal');
  assert.equal(first()?.sandboxRestoreStatus, undefined);
  assert.equal(first()?.nativeRequestId, undefined);
});

test('V19-3: controlled MCP studio tools enforce approved plan, role binding, anti-self-review, auto @reviewer, auto integration prompt, and INTEGRATED 1/1 closure', async (t) => {
  const f = await createV19Fixture(t);

  // Create approved studio group: ② Anti is owner, ① Codex is independent reviewer & integrator (per M136 Gate #2)
  const started = await f.req(`/api/rooms/${f.room.roomId}/studio/start`, 'POST', {
    title: 'V19 独立互审闭环组',
    integratorRunId: f.seat1.runId,
    tasks: [
      {
        title: '全栈实现改造',
        deliverable: 'artifact.txt 与测试报告',
        ownerRunId: f.seat2.runId,
        reviewerRunId: f.seat1.runId,
        authScope: { allowWrite: [f.workDir], allowCmd: [] },
        initialStep: 'developing',
      },
    ],
  });
  assert.equal(started.status, 200);
  const group = started.json.group as StudioGroupRecord;
  const task = (started.json.tasks as StudioTaskRecord[])[0]!;

  // Attempting to create a self-reviewed task must fail closed!
  const selfAssignBad = await f.req(`/api/rooms/${f.room.roomId}/studio/start`, 'POST', {
    title: '非法自审组',
    integratorRunId: f.seat1.runId,
    tasks: [
      {
        title: '自审任务',
        deliverable: 'bad.txt',
        ownerRunId: f.seat2.runId,
        reviewerRunId: f.seat2.runId,
        authScope: { allowWrite: [f.workDir], allowCmd: [] },
      },
    ],
  });
  assert.equal(selfAssignBad.status, 400);
  assert.match(String(selfAssignBad.json.error ?? ''), /禁止自审/);

  const store = new AgentRoomStore(f.hubDir);
  try {
    const hubOpts = { hubUrl: f.url, mcpToken: f.mcpToken };

  const artifactRel = 'v19-delivery.txt';
  writeFileSync(join(f.workDir, artifactRel), 'V19 verified delivery content\n', 'utf8');

  // 1. Wrong actor (① Codex) cannot deliver ② Anti's task!
  await assert.rejects(
    () =>
      callStudioDeliverTool(
        store,
        {
          roomRef: f.room.roomId,
          agentName: f.seat1.roleLabel,
          actorRunId: f.seat1.runId,
          taskId: task.taskId,
          cwd: f.workDir,
          relPath: artifactRel,
        },
        hubOpts
      ),
    /无权代交/
  );

  // 2. Owner (② Anti) delivers via controlled MCP tool -> succeeds & automatically enqueues @reviewer (① Codex) relay!
  const delOut = await callStudioDeliverTool(
    store,
    {
      roomRef: f.room.roomId,
      agentName: f.seat2.roleLabel,
      actorRunId: f.seat2.runId,
      taskId: task.taskId,
      cwd: f.workDir,
      relPath: artifactRel,
      summary: 'V19 全栈改造与测试证据落盘',
      expectedHandoffRev: 0,
    },
    hubOpts
  );
  assert.equal(delOut.ok, true);
  assert.ok(delOut.reviewRelay, 'delivery must auto-enqueue @reviewer relay');
  await until(
    () => f.sends.some((s) => s.params.tool === 'codex' && s.params.message.includes(task.taskId)),
    'auto @reviewer relay did not reach reviewer seat'
  );
  f.sendReply(f.sends[0]!, '① 已收到自动复核通知，正在独立复核');
  await until(() => f.hub.listRoomRelays(f.room.roomId).every((r) => r.status === 'completed'), 'review relay did not finish');

  // 3. Anti-self-review: ② Anti tries to approve own task -> MUST BE REJECTED!
  await assert.rejects(
    () =>
      callStudioReviewTool(
        store,
        {
          roomRef: f.room.roomId,
          agentName: f.seat2.roleLabel,
          actorRunId: f.seat2.runId,
          taskId: task.taskId,
          handoffRev: 1,
          verdict: 'approved',
          comment: '尝试自审通过',
        },
        hubOpts
      ),
    /禁止自审/
  );

  // 4. Integration before independent approval must fail (409 / unapprovedTasks)
  const prematureInt = await f.req(`/api/rooms/${f.room.roomId}/studio/integrate`, 'POST', {
    groupId: group.groupId,
    testSummary: '尚未互审尝试提前结案',
    passed: true,
  });
  assert.equal(prematureInt.status, 409);
  assert.equal(prematureInt.json.blockedByClosure, true);

  // 5. Wrong handoffRev review must fail closed!
  await assert.rejects(
    () =>
      callStudioReviewTool(
        store,
        {
          roomRef: f.room.roomId,
          agentName: f.seat1.roleLabel,
          actorRunId: f.seat1.runId,
          taskId: task.taskId,
          handoffRev: 2,
          verdict: 'approved',
        },
        hubOpts
      ),
    /版本不匹配/
  );

  // 6. Designated independent reviewer (① Codex) approves V1 -> task DONE + auto-enqueues integration notification!
  const revOut = await callStudioReviewTool(
    store,
    {
      roomRef: f.room.roomId,
      agentName: f.seat1.roleLabel,
      actorRunId: f.seat1.runId,
      taskId: task.taskId,
      handoffRev: 1,
      verdict: 'approved',
      comment: '独立复核哈希与单测全部一致',
    },
    hubOpts
  );
  assert.equal(revOut.ok, true);
  assert.equal((revOut.task as StudioTaskRecord).displayStatus, 'done');
  assert.ok(revOut.integrationRelay, 'all tasks approved must auto-enqueue integration notification');
  await until(() => f.sends.length === 2, 'auto integration notification did not dispatch');
  f.sendReply(f.sends[1]!, '① 已收到联测通知，开始组合联测');

  // 7. Unauthorized owner (② Anti, neither integrator nor reviewer) cannot call studio_run_integration
  await assert.rejects(
    () =>
      callStudioIntegrateTool(
        store,
        {
          roomRef: f.room.roomId,
          agentName: f.seat2.roleLabel,
          actorRunId: f.seat2.runId,
          groupId: group.groupId,
          testSummary: '无权联测',
          passed: true,
        },
        hubOpts
      ),
    /无权执行联测结案/
  );

  // 8. Integrator (① Codex) submits passing integration via controlled MCP tool -> INTEGRATED 1/1 in original room!
  const intOut = await callStudioIntegrateTool(
    store,
    {
      roomRef: f.room.roomId,
      agentName: f.seat1.roleLabel,
      actorRunId: f.seat1.runId,
      groupId: group.groupId,
      testSummary: '构建、单测与隔离端口真机联测全部通过',
      passed: true,
    },
    hubOpts
  );
  assert.equal(intOut.ok, true);
  assert.equal((intOut.group as StudioGroupRecord).status, 'integrated');
  assert.equal((intOut.group as StudioGroupRecord).finalReportCount, 1);

  // Idempotent re-run does NOT duplicate final report
  const intOut2 = await callStudioIntegrateTool(
    store,
    {
      roomRef: f.room.roomId,
      agentName: f.seat1.roleLabel,
      actorRunId: f.seat1.runId,
      groupId: group.groupId,
      testSummary: '重复联测',
      passed: true,
    },
    hubOpts
  );
  assert.equal(intOut2.alreadyIntegrated, true);
  assert.equal((intOut2.group as StudioGroupRecord).finalReportCount, 1);

  const finalStudio = await f.req(`/api/rooms/${f.room.roomId}/studio`);
  assert.deepEqual(finalStudio.json.summary, {
    integratedGroups: 1,
    totalGroups: 1,
    doneTasks: 1,
    totalTasks: 1,
    blockedTasks: 0,
  });
  } finally {
    store.close();
  }
});

test('V19-4: Cross-room timeout_needs_review seat lock exposes seatBlocker on new room queued cards; cancelling stale queued item prevents fire and resolving old blocker releases remaining task', async (t) => {
  const f = await createV19Fixture(t);

  // Room A (f.room) locks Codex seat in timeout_needs_review
  const rOldRes = await f.req(`/api/rooms/${f.room.roomId}/relay`, 'POST', {
    fromRunId: 'human:owner',
    fromLabel: '你（操作者）',
    toRunId: f.seat1.runId,
    kind: 'mention_handoff',
    content: '旧群超时锁席请求',
    idempotencyKey: 'v19-4-old-lock',
  });
  const oldRelayId = (rOldRes.json.relay as RoomRelayRecord).relayId;
  await until(() => f.sends.length === 1, 'old relay not dispatched');
  f.sendAccepted(f.sends[0]!, 'turn_old_lock_01');
  await until(() => f.hub.listRoomRelays(f.room.roomId).find((r) => r.relayId === oldRelayId)?.status === 'accepted', 'old relay not accepted');
  f.sendTimeoutFail(f.sends[0]!, '旧群超时未回执');
  await until(() => f.hub.listRoomRelays(f.room.roomId).find((r) => r.relayId === oldRelayId)?.status === 'timeout_needs_review', 'old relay not timeout_needs_review');

  // Create Room B sharing the exact same Codex original session
  const { room: roomB } = f.hub.db.transaction(() =>
    f.hub.rooms.openRoomInTx({
      topic: 'V19-4 新讨论室跨群阻塞验证',
      question: '验证跨群锁席显性提示与撤销过期排队单',
      playbook: 'roundtable',
      maxRounds: 4,
      unsealed: true,
      participants: [
        { ...f.seat1, runId: 'run_roomB_codex' },
        { ...f.seat2, runId: 'run_roomB_anti' },
      ],
    })
  );

  // Enqueue stale duplicate queued relay + real new relay in Room B on the locked Codex session
  const dupRes = await f.req(`/api/rooms/${roomB.roomId}/relay`, 'POST', {
    fromRunId: 'human:owner',
    fromLabel: '你（操作者）',
    toRunId: 'run_roomB_codex',
    kind: 'mention_handoff',
    content: '误点重复单（应先撤销）',
    idempotencyKey: 'v19-4-dup',
  });
  const dupRelay = dupRes.json.relay as RoomRelayRecord;
  assert.equal(dupRelay.status, 'queued');
  assert.equal(dupRelay.seatBlocker?.relayId, oldRelayId);
  assert.equal(dupRelay.seatBlocker?.roomId, f.room.roomId);
  assert.equal(dupRelay.seatBlocker?.status, 'timeout_needs_review');

  const realRes = await f.req(`/api/rooms/${roomB.roomId}/relay`, 'POST', {
    fromRunId: 'human:owner',
    fromLabel: '你（操作者）',
    toRunId: 'run_roomB_codex',
    kind: 'plan_task',
    content: '新群真正要执行的任务单',
    idempotencyKey: 'v19-4-real',
  });
  const realRelay = realRes.json.relay as RoomRelayRecord;
  assert.equal(realRelay.status, 'queued');
  assert.equal(realRelay.seatBlocker?.relayId, oldRelayId);

  // Room B's turn card metadata also exposes seatBlocker immediately
  const roomBTurns = f.hub.rooms.getTurns(roomB.roomId);
  const realTurn = roomBTurns.find((x) => x.meta?.execRelay?.relayId === realRelay.relayId);
  assert.equal(realTurn?.meta?.execRelay?.seatBlocker?.relayId, oldRelayId);
  assert.equal(realTurn?.meta?.execRelay?.seatBlocker?.roomId, f.room.roomId);

  // Human cancels the stale duplicate queued relay first
  const cancelRes = await f.req(`/api/rooms/${roomB.roomId}/relays/${dupRelay.relayId}/resolve`, 'POST', {
    action: 'mark_cancelled',
    reason: '撤销重复排队单',
  });
  assert.equal(cancelRes.status, 200);
  assert.equal((cancelRes.json.relay as RoomRelayRecord).status, 'cancelled');

  // Human resolves Room A's cross-room blocker -> ONLY realRelay drains to Codex (never dupRelay, never oldRelay)!
  const unblockRes = await f.req(`/api/rooms/${f.room.roomId}/relays/${oldRelayId}/resolve`, 'POST', {
    action: 'mark_failed',
    reason: '核清旧群超时锁席',
  });
  assert.equal(unblockRes.status, 200);
  await until(() => f.sends.some((s) => s.params.relayId === realRelay.relayId), 'Room B real relay did not drain after cross-room unblock');
  assert.equal(f.sends.filter((s) => s.params.relayId === dupRelay.relayId).length, 0, 'cancelled queued relay must NEVER be sent');
  assert.equal(f.sends.filter((s) => s.params.relayId === oldRelayId).length, 1, 'resolved old blocker must NEVER be resent');
  const clearedTurn = f.hub.rooms.getTurns(roomB.roomId).find((x) => x.meta?.execRelay?.relayId === realRelay.relayId);
  assert.equal(clearedTurn?.meta?.execRelay?.seatBlocker, undefined, 'seatBlocker must clear once dispatched');
});

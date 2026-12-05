import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RoomWorkflowGraph, StudioTaskRecord } from '@cockpit/contracts';
import { HubServer } from './server.js';
import { buildThreeScenarioWorkflowShowcase } from './workflow-graph.js';

async function createV21Fixture(t: test.TestContext) {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cockpit-v21-'));
  const dataDir = join(tempRoot, 'hub-data');
  const workDir = join(tempRoot, 'work');
  mkdirSync(workDir, { recursive: true });

  const hub = new HubServer({ port: 0, dataDir });
  t.after(async () => {
    await hub.stop();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  const { url } = await hub.start();
  const pairingCode = hub.auth.issuePairingCode('human');
  const pair = await fetch(`${url}/api/auth/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: url },
    body: JSON.stringify({ pairingCode }),
  });
  const { csrfToken } = (await pair.json()) as { csrfToken: string };
  const humanHeaders = {
    'Content-Type': 'application/json',
    Origin: url,
    Cookie: pair.headers.get('set-cookie')!.split(';')[0]!,
    'X-Cockpit-Csrf': csrfToken,
  };
  const mcpToken = hub.auth.issueMcpToken('mcp:v21-agent', ['read', 'propose', 'dispatch_confirmed']);

  const req = async (path: string, method = 'GET', body?: unknown, headers?: Record<string, string>) => {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: headers ?? humanHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, json };
  };

  const openTeamRoom = (topic: string) =>
    hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic,
        question: topic,
        playbook: 'roundtable',
        maxRounds: 4,
        unsealed: true,
        participants: [
          { runId: 'r_codex', roleLabel: '① Codex', taskId: 'tc', nodeId: 'local-win11', tool: 'codex', profileId: 'codex-app-server', sessionId: 'v21-c1', sourceSessionId: 'v21-c1', cwd: workDir, seatNumber: 1 },
          { runId: 'r_anti', roleLabel: '② Anti', taskId: 'ta', nodeId: 'local-win11', tool: 'antigravity', profileId: 'antigravity-acp', sessionId: 'v21-a2', sourceSessionId: 'v21-a2', cwd: workDir, seatNumber: 2 },
        ],
      })
    ).room;

  return { hub, url, workDir, humanHeaders, mcpToken, req, openTeamRoom };
}

test('V21-1: Unified workflow model projects single-node simple task cleanly without spurious edges and verifies 3 canonical scenarios API', async (t) => {
  const f = await createV21Fixture(t);
  const room = f.openTeamRoom('简单单节点工作流');
  const started = f.hub.studio.startStudioGroup({
    roomId: room.roomId,
    title: '简单任务',
    actorId: 'human:owner',
    tasks: [
      {
        title: '补 CSV BOM 头',
        deliverable: 'export.ts + 单测',
        acceptanceCriteria: 'Excel 打开无乱码',
        ownerRunId: 'r_anti',
        reviewerRunId: 'r_codex',
        authScope: { allowWrite: [f.workDir], allowCmd: [] },
      },
    ],
  });
  f.hub.db.transaction(() =>
    f.hub.rooms.enterExecutionModeInTx({ roomId: room.roomId, groupId: started.group.groupId, actorId: 'human:owner', events: [] })
  );

  const gRes = await f.req(`/api/rooms/${room.roomId}/workflow-graph`);
  assert.equal(gRes.status, 200);
  const graph = gRes.json.graph as RoomWorkflowGraph;
  assert.equal(graph.mode, 'single_node');
  assert.equal(graph.nodes.length, 1);
  assert.equal(graph.edges.length, 0);
  assert.equal(graph.nodes[0]!.acceptanceCriteria, 'Excel 打开无乱码');
  assert.equal(graph.integrationGate.currentComboVerified, false);

  const scRes = await f.req('/api/workflow-scenarios');
  assert.equal(scRes.status, 200);
  const scenarios = scRes.json.scenarios as ReturnType<typeof buildThreeScenarioWorkflowShowcase>;
  assert.deepEqual(
    scenarios.map((s) => s.id),
    ['simple_single_node', 'parallel_dag', 'partial_rework_stop_loss']
  );
  assert.equal(scenarios[0]!.graph.mode, 'single_node');
  assert.equal(scenarios[1]!.graph.mode, 'dag');
  assert.equal(scenarios[2]!.graph.nodes.find((n) => n.taskId === 'st_s3_api')?.state, 'internal_stop_loss');
  assert.equal(scenarios[2]!.graph.nodes.find((n) => n.taskId === 'st_s3_ui')?.needsIncrementalReverify, true);
  assert.equal(scenarios[2]!.graph.nodes.find((n) => n.taskId === 'st_s3_indep')?.state, 'verified');
  assert.equal(scenarios[2]!.graph.customerDigest.pendingDecisions.length, 0, 'internal stop-loss alone MUST NOT add a customer pending decision');
});

test('V21-2: Reject >= 2 triggers internal stop-loss without disturbing customer approvals; owner/reviewer internal_resume unblocks; escalate_human requires explicit category', async (t) => {
  const f = await createV21Fixture(t);
  const room = f.openTeamRoom('返工内部止损与升级边界验证');
  const started = f.hub.studio.startStudioGroup({
    roomId: room.roomId,
    title: '止损测试组',
    actorId: 'human:owner',
    tasks: [
      {
        title: '核心状态机 (A)',
        deliverable: 'state.ts',
        acceptanceCriteria: '零竞态',
        ownerRunId: 'r_anti',
        reviewerRunId: 'r_codex',
        authScope: { allowWrite: [f.workDir], allowCmd: [] },
      },
      {
        title: '独立日志模块 (C)',
        deliverable: 'logger.ts',
        acceptanceCriteria: '脱敏写入',
        ownerRunId: 'r_codex',
        reviewerRunId: 'r_anti',
        authScope: { allowWrite: [f.workDir], allowCmd: [] },
      },
    ],
  });
  f.hub.db.transaction(() =>
    f.hub.rooms.enterExecutionModeInTx({ roomId: room.roomId, groupId: started.group.groupId, actorId: 'human:owner', events: [] })
  );
  const [taskA, taskC] = started.tasks;

  // Reject A twice -> triggers internal_stop_loss (NOT customer escalation!)
  f.hub.studio.deliverTask({ roomId: room.roomId, taskId: taskA!.taskId, actorRunId: 'r_anti', actorLabel: '② Anti', cwd: f.workDir, relPath: 'state.ts', contentHash: 'h1' });
  f.hub.studio.reviewTask({ roomId: room.roomId, taskId: taskA!.taskId, handoffRev: 1, verdict: 'rejected', reviewerRunId: 'r_codex', reviewerLabel: '① Codex', reproSteps: '并发锁竞态 #1' });
  f.hub.studio.deliverTask({ roomId: room.roomId, taskId: taskA!.taskId, actorRunId: 'r_anti', actorLabel: '② Anti', cwd: f.workDir, relPath: 'state.ts', contentHash: 'h2' });
  const rev2 = f.hub.studio.reviewTask({ roomId: room.roomId, taskId: taskA!.taskId, handoffRev: 2, verdict: 'rejected', reviewerRunId: 'r_codex', reviewerLabel: '① Codex', reproSteps: '异常回滚缺清理 #2' });
  assert.equal(rev2.task.stopLoss?.status, 'internal_paused');

  // Blind re-delivery while internal_paused MUST be blocked
  assert.throws(
    () => f.hub.studio.deliverTask({ roomId: room.roomId, taskId: taskA!.taskId, actorRunId: 'r_anti', actorLabel: '② Anti', cwd: f.workDir, relPath: 'state.ts', contentHash: 'h3' }),
    /内部止损暂停/
  );

  // Independent sibling C continues and passes completely unobstructed!
  f.hub.studio.deliverTask({ roomId: room.roomId, taskId: taskC!.taskId, actorRunId: 'r_codex', actorLabel: '① Codex', cwd: f.workDir, relPath: 'logger.ts', contentHash: 'hc1' });
  f.hub.studio.reviewTask({ roomId: room.roomId, taskId: taskC!.taskId, handoffRev: 1, verdict: 'approved', reviewerRunId: 'r_anti', reviewerLabel: '② Anti', comment: '独立分支通过' });

  const gStop = (await f.req(`/api/rooms/${room.roomId}/workflow-graph`)).json.graph as RoomWorkflowGraph;
  assert.equal(gStop.nodes.find((n) => n.taskId === taskA!.taskId)?.state, 'internal_stop_loss');
  assert.equal(gStop.nodes.find((n) => n.taskId === taskC!.taskId)?.state, 'verified');
  assert.equal(gStop.customerDigest.pendingDecisions.length, 0, 'reject count alone MUST NOT disturb customer approvals');

  // Escalate without valid category MUST fail (400)
  const badEsc = await f.req(`/api/rooms/${room.roomId}/studio/tasks/${taskA!.taskId}/stop-loss`, 'POST', {
    action: 'escalate_human',
    actorRunId: 'r_anti',
    escalationReason: '次数多了想找客户',
  });
  assert.equal(badEsc.status, 400);

  // Escalate WITH explicit acceptance_criteria category -> appears in customerDigest.pendingDecisions
  const goodEsc = await f.req(`/api/rooms/${room.roomId}/studio/tasks/${taskA!.taskId}/stop-loss`, 'POST', {
    action: 'escalate_human',
    actorRunId: 'r_codex',
    actorLabel: '① Codex',
    escalationCategory: 'acceptance_criteria',
    escalationReason: '需要客户确认是否放宽回滚延迟上限',
  });
  assert.equal(goodEsc.status, 200);
  const gEsc = goodEsc.json.graph as RoomWorkflowGraph;
  assert.equal(gEsc.nodes.find((n) => n.taskId === taskA!.taskId)?.state, 'escalated_human');
  assert.equal(gEsc.customerDigest.pendingDecisions.length, 1);
  assert.equal(gEsc.customerDigest.pendingDecisions[0]!.escalationCategory, 'acceptance_criteria');

  // Owner + reviewer resolve via internal_resume -> unblocks A cleanly and allows V3 delivery
  const resStop = await f.req(`/api/rooms/${room.roomId}/studio/tasks/${taskA!.taskId}/stop-loss`, 'POST', {
    action: 'internal_resume',
    actorRunId: 'r_anti',
    actorLabel: '② Anti',
    resolutionNote: '负责人与验收人已对齐原子回滚设计，无需改验收标准',
  });
  assert.equal(resStop.status, 200);
  assert.equal((resStop.json.task as StudioTaskRecord).stopLoss?.status, 'internal_resumed');

  const d3 = f.hub.studio.deliverTask({ roomId: room.roomId, taskId: taskA!.taskId, actorRunId: 'r_anti', actorLabel: '② Anti', cwd: f.workDir, relPath: 'state.ts', contentHash: 'h3' });
  assert.equal(d3.task.handoffRev, 3);
});

test('V21-3: Partial rework only flags affected downstream subgraph for incremental re-verify, leaves independent branch verified, and requires whole-combo integration before delivery', async (t) => {
  const f = await createV21Fixture(t);
  const room = f.openTeamRoom('局部返工增量复验与组合集成底线');
  const started = f.hub.studio.startStudioGroup({
    roomId: room.roomId,
    title: 'DAG 组合验收组',
    actorId: 'human:owner',
    tasks: [
      { title: '上游契约 (A)', deliverable: 'a.ts', ownerRunId: 'r_anti', reviewerRunId: 'r_codex', authScope: { allowWrite: [f.workDir], allowCmd: [] } },
      { title: '下游界面 (B)', deliverable: 'b.ts', ownerRunId: 'r_codex', reviewerRunId: 'r_anti', authScope: { allowWrite: [f.workDir], allowCmd: [] } },
      { title: '独立文档 (C)', deliverable: 'c.md', ownerRunId: 'r_anti', reviewerRunId: 'r_codex', authScope: { allowWrite: [f.workDir], allowCmd: [] } },
    ],
  });
  const [taskA, taskB, taskC] = started.tasks;
  // Bind B -> dependsOn A@v1
  f.hub.db.transaction(() => {
    f.hub.rooms.enterExecutionModeInTx({ roomId: room.roomId, groupId: started.group.groupId, actorId: 'human:owner', events: [] });
  });

  // Deliver & independently approve A@v1, B@v1 (depending on A@v1), C@v1
  f.hub.studio.deliverTask({ roomId: room.roomId, taskId: taskA!.taskId, actorRunId: 'r_anti', actorLabel: '② Anti', cwd: f.workDir, relPath: 'a.ts', contentHash: 'ha1' });
  f.hub.studio.reviewTask({ roomId: room.roomId, taskId: taskA!.taskId, handoffRev: 1, verdict: 'approved', reviewerRunId: 'r_codex', reviewerLabel: '① Codex', comment: 'A v1 OK' });

  f.hub.studio.deliverTask({ roomId: room.roomId, taskId: taskB!.taskId, actorRunId: 'r_codex', actorLabel: '① Codex', cwd: f.workDir, relPath: 'b.ts', contentHash: 'hb1', dependsOn: [{ taskId: taskA!.taskId, handoffRev: 1 }] });
  f.hub.studio.reviewTask({ roomId: room.roomId, taskId: taskB!.taskId, handoffRev: 1, verdict: 'approved', reviewerRunId: 'r_anti', reviewerLabel: '② Anti', comment: 'B v1 OK' });

  f.hub.studio.deliverTask({ roomId: room.roomId, taskId: taskC!.taskId, actorRunId: 'r_anti', actorLabel: '② Anti', cwd: f.workDir, relPath: 'c.md', contentHash: 'hc1' });
  f.hub.studio.reviewTask({ roomId: room.roomId, taskId: taskC!.taskId, handoffRev: 1, verdict: 'approved', reviewerRunId: 'r_codex', reviewerLabel: '① Codex', comment: 'C v1 OK' });

  // Pass whole-combo integration for (A@v1, B@v1, C@v1)
  const int1 = f.hub.studio.runGroupIntegration({
    roomId: room.roomId,
    groupId: started.group.groupId,
    actorRunId: 'r_codex',
    integratorLabel: '① Codex',
    testSummary: '组合 V1 联测通过',
    passed: true,
  });
  assert.equal(int1.ok, true);
  const g1 = (await f.req(`/api/rooms/${room.roomId}/workflow-graph`)).json.graph as RoomWorkflowGraph;
  assert.equal(g1.integrationGate.currentComboVerified, true);

  // Now rework ONLY A -> V2!
  f.hub.studio.deliverTask({ roomId: room.roomId, taskId: taskA!.taskId, actorRunId: 'r_anti', actorLabel: '② Anti', cwd: f.workDir, relPath: 'a.ts', contentHash: 'ha2' });
  f.hub.studio.reviewTask({ roomId: room.roomId, taskId: taskA!.taskId, handoffRev: 2, verdict: 'approved', reviewerRunId: 'r_codex', reviewerLabel: '① Codex', comment: 'A v2 OK' });

  // Check graph: ONLY B is flagged needsIncrementalReverify; C stays verified; currentComboVerified MUST flip FALSE (cannot reuse old V1 combo pass!)
  const g2 = (await f.req(`/api/rooms/${room.roomId}/workflow-graph`)).json.graph as RoomWorkflowGraph;
  assert.equal(g2.nodes.find((n) => n.taskId === taskA!.taskId)?.state, 'verified');
  assert.equal(g2.nodes.find((n) => n.taskId === taskB!.taskId)?.needsIncrementalReverify, true);
  assert.equal(g2.nodes.find((n) => n.taskId === taskC!.taskId)?.state, 'verified');
  assert.equal(g2.nodes.find((n) => n.taskId === taskC!.taskId)?.needsIncrementalReverify, false);
  assert.equal(g2.integrationGate.currentComboVerified, false, 'historical combo pass MUST NOT satisfy reworked combo');

  // Re-verify ONLY affected downstream B against A@v2 (C untouched!), still not delivered until whole-combo integration re-runs
  f.hub.studio.deliverTask({ roomId: room.roomId, taskId: taskB!.taskId, actorRunId: 'r_codex', actorLabel: '① Codex', cwd: f.workDir, relPath: 'b.ts', contentHash: 'hb2', dependsOn: [{ taskId: taskA!.taskId, handoffRev: 2 }] });
  f.hub.studio.reviewTask({ roomId: room.roomId, taskId: taskB!.taskId, handoffRev: 2, verdict: 'approved', reviewerRunId: 'r_anti', reviewerLabel: '② Anti', comment: 'B v2 增量复验 OK' });

  const g3 = (await f.req(`/api/rooms/${room.roomId}/workflow-graph`)).json.graph as RoomWorkflowGraph;
  assert.equal(g3.nodes.every((n) => n.state === 'verified'), true);
  assert.equal(g3.integrationGate.currentComboVerified, false, 'all individual nodes verified STILL requires current-combo integration!');

  // Re-run integration for new combo (A@v2, B@v2, C@v1) -> NOW currentComboVerified becomes true!
  const int2 = f.hub.studio.runGroupIntegration({
    roomId: room.roomId,
    groupId: started.group.groupId,
    actorRunId: 'r_codex',
    integratorLabel: '① Codex',
    testSummary: '新组合 (A@v2, B@v2, C@v1) 集成验收通过',
    passed: true,
  });
  assert.equal(int2.ok, true);
  const g4 = (await f.req(`/api/rooms/${room.roomId}/workflow-graph`)).json.graph as RoomWorkflowGraph;
  assert.equal(g4.integrationGate.currentComboVerified, true);
  assert.notEqual(g4.integrationGate.currentComboDigest, g1.integrationGate.currentComboDigest);
});

test('V21-4: Executing room auto-routes non-@ human message to coordinator and allows new-batch retry of failed plan_task while preserving failed record', async (t) => {
  const f = await createV21Fixture(t);
  const WebSocketMod = await import('ws');
  const nodeToken = f.hub.auth.issueNodeToken('local-win11', 'Test Node');
  const wsUrl = f.url.replace(/^http/, 'ws') + '/node-ws';
  const nodeWs = new WebSocketMod.default(wsUrl, { headers: { Authorization: `Bearer ${nodeToken}` } });
  const rpcCalls: Array<{ reqId: string; method: string; params: Record<string, unknown> }> = [];
  let registered = false;
  nodeWs.on('message', (raw) => {
    const msg = JSON.parse(String(raw)) as { type?: string; reqId?: string; method?: string; params?: Record<string, unknown> };
    if (msg.type === 'hub.welcome') registered = true;
    if (msg.type === 'node.rpc.req' && msg.reqId && msg.method === 'sessions.send') {
      rpcCalls.push({ reqId: msg.reqId, method: msg.method, params: msg.params ?? {} });
    }
  });
  await new Promise<void>((resolve, reject) => {
    nodeWs.once('open', () => {
      nodeWs.send(
        JSON.stringify({
          type: 'node.hello',
          protocolVersion: 1,
          nodeId: 'local-win11',
          label: 'Win11',
          os: 'win11',
          instanceId: 'inst-v21',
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
      resolve();
    });
    nodeWs.once('error', reject);
  });
  t.after(() => nodeWs.terminate());
  for (let i = 0; i < 30 && !registered; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(registered, true, 'test node must register');

  const room = f.openTeamRoom('执行协作防卡死与新批次重派');
  const started = f.hub.studio.startStudioGroup({
    roomId: room.roomId,
    title: '重派验证组',
    actorId: 'human:owner',
    tasks: [
      { title: '任务A', deliverable: 'a.ts', ownerRunId: 'r_anti', reviewerRunId: 'r_codex', authScope: { allowWrite: [f.workDir], allowCmd: [] } },
      { title: '任务B', deliverable: 'b.ts', ownerRunId: 'r_codex', reviewerRunId: 'r_anti', authScope: { allowWrite: [f.workDir], allowCmd: [], allowCmdDefault: true } },
    ],
  });
  const disp = await f.req(`/api/rooms/${room.roomId}/studio/dispatch-plan`, 'POST', { groupId: started.group.groupId });
  assert.equal(disp.status, 200);
  for (let i = 0; i < 30 && rpcCalls.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(rpcCalls.length, 2, 'initial plan dispatch sends 2 tasks');

  // Simulate first plan_task interrupting -> timeout_needs_review -> human resolves mark_failed -> status becomes 'failed'
  const firstCall = rpcCalls[0]!;
  const failedRelayId = String(firstCall.params.relayId);
  nodeWs.send(JSON.stringify({ type: 'node.rpc.res', reqId: firstCall.reqId, ok: false, error: '模拟会话中断失败' }));
  for (let i = 0; i < 30; i++) {
    if (f.hub.listRoomRelays(room.roomId).find((r) => r.relayId === failedRelayId)?.status === 'timeout_needs_review') break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const resolveFailRes = await f.req(`/api/rooms/${room.roomId}/relays/${failedRelayId}/resolve`, 'POST', {
    action: 'mark_failed',
    reason: '确认原会话中断，保留失败记录并准备以新批次重派',
  });
  assert.equal(resolveFailRes.status, 200);
  assert.equal(f.hub.listRoomRelays(room.roomId).find((r) => r.relayId === failedRelayId)?.status, 'failed');

  // Also finish second call so seat 2 is idle for coordinator routing
  const secondCall = rpcCalls[1]!;
  if (secondCall.params.approvedCodexTaskScope) {
    const progress = { type: 'node.rpc.progress', reqId: secondCall.reqId, nativeRequestId: 'turn_v21',
      targetSessionId: secondCall.params.sessionId, ts: Date.now() };
    nodeWs.send(JSON.stringify({ ...progress, phase: 'accepted' }));
    nodeWs.send(JSON.stringify({ ...progress, phase: 'sandbox_restore', sandboxRestoreStatus: 'restored' }));
  }
  nodeWs.send(JSON.stringify({ type: 'node.rpc.res', reqId: secondCall.reqId, ok: true, data: { reply: '任务B已启动', sessionId: secondCall.params.sessionId, resumedOriginal: true } }));
  await new Promise((r) => setTimeout(r, 60));

  // 1) Human sends plain "进度汇报" WITHOUT @mention in executing mode -> routes to DSH Flash Master Brain (Option A unified routing)!
  const cmdAsk = await f.req('/api/commands', 'POST', {
    commandId: 'cmd_exec_plain_progress',
    kind: 'room.action',
    targetId: room.roomId,
    payload: { action: 'intervene', text: '进度汇报' },
  });
  assert.equal(cmdAsk.status, 200);
  assert.equal(cmdAsk.json.routedToMasterBrain, true);
  assert.ok((cmdAsk.json.brainRequest as { requestId?: string })?.requestId);
  assert.equal(f.hub.rooms.getRoom(room.roomId)?.status, 'executing');

  // 2) Human clicks retry on failed plan_task -> preserves old failed relay intact and enqueues a brand-new plan_task relay!
  const retryRes = await f.req(`/api/rooms/${room.roomId}/relays/${failedRelayId}/retry`, 'POST', {});
  assert.equal(retryRes.status, 200);
  assert.equal(retryRes.json.previousRelayId, failedRelayId);
  const retriedRelay = retryRes.json.relay as { relayId: string; status: string };
  assert.notEqual(retriedRelay.relayId, failedRelayId);

  for (let i = 0; i < 30 && !rpcCalls.some((c) => c.params.relayId === retriedRelay.relayId); i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const allRelays = f.hub.listRoomRelays(room.roomId);
  assert.equal(allRelays.find((r) => r.relayId === failedRelayId)?.status, 'failed', 'original failed relay MUST remain preserved');
  assert.ok(rpcCalls.some((c) => c.params.relayId === retriedRelay.relayId), 'new retry batch must actually dispatch to seat');

  // 3) Direct one-click quick-complete closes out the room straight into 'delivered' without red tape!
  const qcRes = await f.req(`/api/rooms/${room.roomId}/studio/quick-complete`, 'POST', {
    summary: '结果已确认可用，直接完成交付',
  });
  assert.equal(qcRes.status, 200);
  assert.equal(qcRes.json.ok, true);
  assert.equal(f.hub.rooms.getRoom(room.roomId)?.topicStage, 'delivered');
});

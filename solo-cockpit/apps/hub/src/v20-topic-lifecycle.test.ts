import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import type { RoomRecord, RoomRelayRecord, RoomTopicWithdrawImpact } from '@cockpit/contracts';
import { HubServer } from './server.js';

interface RecordedRpc {
  reqId: string;
  method: string;
  params: Record<string, unknown>;
}

async function until(pred: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timeout waiting for: ${label}`);
}

async function createV20Fixture(t: test.TestContext) {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cockpit-v20-'));
  const dataDir = join(tempRoot, 'hub-data');
  const workDir = join(tempRoot, 'work');
  mkdirSync(workDir, { recursive: true });

  const hub = new HubServer({ port: 0, dataDir });
  let socket: WebSocket | null = null;
  t.after(async () => {
    socket?.terminate();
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
  const mcpToken = hub.auth.issueMcpToken('mcp:v20-agent', ['read', 'propose', 'dispatch_confirmed']);

  const nodeId = 'local-win11';
  const nodeToken = hub.auth.issueNodeToken(nodeId, 'v20 test node');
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
      label: 'v20 test node',
      os: 'win11',
      instanceId: 'inst-v20',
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
  await until(() => registered, 'node registered');

  const req = async (path: string, method = 'GET', body?: unknown, headers?: Record<string, string>) => {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: headers ?? humanHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, json };
  };

  const sendAccepted = (call: RecordedRpc, nativeRequestId: string) => {
    ws.send(
      JSON.stringify({
        type: 'node.rpc.progress',
        reqId: call.reqId,
        roomId: call.params.roomId,
        speakerLabel: call.params.speakerLabel,
        phase: 'accepted',
        nativeRequestId,
        targetSessionId: call.params.sessionId,
      })
    );
  };

  const sendReply = (call: RecordedRpc, reply: string) => {
    ws.send(
      JSON.stringify({
        type: 'node.rpc.res',
        reqId: call.reqId,
        ok: true,
        data: {
          reply,
          sessionId: call.params.sessionId,
          resumedOriginal: true,
        },
      })
    );
  };

  return { hub, url, workDir, nodeId, humanHeaders, mcpToken, sends, req, sendAccepted, sendReply };
}

test('V20-1: Group -> Topic model inherits fixed roster via sourceRoomId, links teamGroupId, and exposes GET /api/rooms/:id/topics & snapshot', async (t) => {
  const f = await createV20Fixture(t);

  // Create Topic 1 (standalone group -> auto teamGroupId)
  const r1Res = await f.req('/api/rooms/group', 'POST', {
    topic: '重构后端契约',
    question: '梳理群话题底层模型',
    maxRounds: 3,
    teamGroupName: '核心联调小队',
    members: [
      { tool: 'codex', nodeId: f.nodeId, sessionId: 'codex-v20-s1', cwd: f.workDir, roleLabel: '① Codex' },
      { tool: 'antigravity', nodeId: f.nodeId, sessionId: 'anti-v20-s2', cwd: f.workDir, roleLabel: '② Anti' },
    ],
  });
  assert.equal(r1Res.status, 200);
  const topic1 = r1Res.json.room as RoomRecord;
  assert.ok(topic1.teamGroupId, 'new group must allocate a teamGroupId');
  assert.equal(topic1.teamGroupName, '核心联调小队');
  assert.equal(topic1.topicStage, 'discussing');

  // Create Topic 2 inside the SAME group using ONLY sourceRoomId (no members repeated!)
  const r2Res = await f.req('/api/rooms/group', 'POST', {
    topic: '极简前端瘦身',
    question: '折叠诊断与移除重复按钮',
    sourceRoomId: topic1.roomId,
  });
  assert.equal(r2Res.status, 200);
  const topic2 = r2Res.json.room as RoomRecord;
  assert.equal(topic2.teamGroupId, topic1.teamGroupId);
  assert.equal(topic2.teamGroupName, '核心联调小队');
  assert.equal(topic2.sourceRoomId, topic1.roomId);
  assert.equal(topic2.participants.length, 2);
  assert.equal(topic2.participants[0]!.sourceSessionId, 'codex-v20-s1');
  assert.equal(topic2.participants[1]!.sourceSessionId, 'anti-v20-s2');

  const topicsRes = await f.req(`/api/rooms/${topic2.roomId}/topics`);
  assert.equal(topicsRes.status, 200);
  assert.equal(topicsRes.json.teamGroupId, topic1.teamGroupId);
  const topicIds = (topicsRes.json.topics as RoomRecord[]).map((x) => x.roomId);
  assert.ok(topicIds.includes(topic1.roomId));
  assert.ok(topicIds.includes(topic2.roomId));

  const snapRes = await f.req('/api/snapshot');
  assert.equal(snapRes.status, 200);
  const snapRooms = snapRes.json.rooms as RoomRecord[];
  const snapT2 = snapRooms.find((r) => r.roomId === topic2.roomId);
  assert.equal(snapT2?.teamGroupId, topic1.teamGroupId);
  assert.equal(snapT2?.topicStage, 'discussing');
});

test('V20-2: Honest topicStage derivation NEVER maps closed/withdrawn without delivery to delivered; only real integrated delivery becomes delivered', async (t) => {
  const f = await createV20Fixture(t);

  const openPair = (topic: string) =>
    f.hub.db.transaction(() =>
      f.hub.rooms.openRoomInTx({
        topic,
        question: topic,
        playbook: 'roundtable',
        maxRounds: 4,
        unsealed: true,
        participants: [
          { runId: 'r_c', roleLabel: '① Codex', taskId: 'tc', nodeId: f.nodeId, tool: 'codex', profileId: 'codex-app-server', sessionId: 'c-s1', sourceSessionId: 'c-s1', cwd: f.workDir, seatNumber: 1 },
          { runId: 'r_a', roleLabel: '② Anti', taskId: 'ta', nodeId: f.nodeId, tool: 'antigravity', profileId: 'antigravity-acp', sessionId: 'a-s2', sourceSessionId: 'a-s2', cwd: f.workDir, seatNumber: 2 },
        ],
      })
    ).room;

  // Case A: Closing a discussion via converge (NO delivery) must stay 'discussing', NEVER 'delivered'!
  const roomDisc = openPair('普通讨论手动关闭');
  const convRes = await f.req('/api/commands', 'POST', {
    commandId: 'cmd_v20_conv',
    kind: 'room.action',
    targetId: roomDisc.roomId,
    payload: { action: 'converge', text: '暂不实施，先结束讨论' },
  });
  assert.equal(convRes.status, 202);
  const closedDisc = f.hub.rooms.getRoom(roomDisc.roomId)!;
  assert.equal(closedDisc.status, 'closed');
  assert.equal(closedDisc.topicStage, 'discussing', 'closed discussion without delivery MUST NOT be delivered');
  const snapA = (await f.req('/api/snapshot')).json.rooms as RoomRecord[];
  assert.equal(snapA.find((r) => r.roomId === roomDisc.roomId)?.topicStage, 'discussing');

  // Case B: Consensus -> 'confirm_plan'; withdrawing from confirm_plan preserves 'confirm_plan' + topicWithdrawn=true!
  const roomPlan = openPair('共识后撤回不伪装交付');
  await f.req(`/api/rooms/${roomPlan.roomId}/turns`, 'POST', {
    speakerRunId: 'r_c',
    speakerLabel: '① Codex',
    nodeId: f.nodeId,
    artifactRevision: 'v1',
    content: '同意方案',
    signal: 'AGREE',
  });
  await f.req(`/api/rooms/${roomPlan.roomId}/turns`, 'POST', {
    speakerRunId: 'r_a',
    speakerLabel: '② Anti',
    nodeId: f.nodeId,
    artifactRevision: 'v1',
    content: '同意方案',
    signal: 'AGREE',
  });
  // Confirm_plan follows an explicit complete summary, not a regex fallback.
  f.hub.rooms.commitHostSummary({ roomId: roomPlan.roomId, watermark: f.hub.rooms.beginHostSummary(roomPlan.roomId), triggerReason: 'consensus', decided: '采用当前方案', dissent: '无', nextStep: '确认分工', causedBy: 'test:model-summary-fixture' });
  assert.equal(f.hub.rooms.getRoom(roomPlan.roomId)?.topicStage, 'confirm_plan');

  const wdPlanRes = await f.req('/api/commands', 'POST', {
    commandId: 'cmd_v20_wd_plan',
    kind: 'room.action',
    targetId: roomPlan.roomId,
    payload: { action: 'withdraw', text: '需求临时取消，不再开工' },
  });
  assert.equal(wdPlanRes.status, 202);
  const afterWdPlan = f.hub.rooms.getRoom(roomPlan.roomId)!;
  assert.equal(afterWdPlan.status, 'closed');
  assert.equal(afterWdPlan.topicWithdrawn, true);
  assert.equal(afterWdPlan.topicStage, 'confirm_plan', 'withdrawn confirm_plan MUST preserve confirm_plan, NEVER delivered');
  const snapB = (await f.req('/api/snapshot')).json.rooms as RoomRecord[];
  assert.equal(snapB.find((r) => r.roomId === roomPlan.roomId)?.topicStage, 'confirm_plan');

  // Case C: Real delivery (studio group integrated) -> 'delivered'!
  const roomDeliv = openPair('真实交付闭环验证');
  const started = f.hub.studio.startStudioGroup({
    roomId: roomDeliv.roomId,
    title: '真实交付组',
    actorId: 'human:owner',
    tasks: [
      {
        title: '核心实现',
        deliverable: '契约与单测',
        ownerRunId: 'r_c',
        reviewerRunId: 'r_a',
        authScope: { allowWrite: [f.workDir], allowCmd: [] },
      },
    ],
  });
  f.hub.db.transaction(() =>
    f.hub.rooms.enterExecutionModeInTx({
      roomId: roomDeliv.roomId,
      groupId: started.group.groupId,
      actorId: 'human:owner',
      events: [],
    })
  );
  assert.equal(f.hub.rooms.getRoom(roomDeliv.roomId)?.topicStage, 'executing');

  const taskId = started.tasks[0]!.taskId;
  f.hub.studio.deliverTask({
    roomId: roomDeliv.roomId,
    taskId,
    actorRunId: 'r_c',
    actorLabel: '① Codex',
    cwd: f.workDir,
    relPath: 'src/demo.ts',
    contentHash: 'sha256:abc123',
    summary: '实现完成',
  });
  f.hub.studio.reviewTask({
    roomId: roomDeliv.roomId,
    taskId,
    handoffRev: 1,
    verdict: 'approved',
    reviewerRunId: 'r_a',
    reviewerLabel: '② Anti',
    comment: '独立验收通过',
  });
  f.hub.studio.runGroupIntegration({
    roomId: roomDeliv.roomId,
    groupId: started.group.groupId,
    actorRunId: 'r_c',
    integratorLabel: '① Codex',
    testSummary: '全量通过',
    passed: true,
  });
  assert.equal(f.hub.rooms.getRoom(roomDeliv.roomId)?.topicStage, 'delivered');
  const snapC = (await f.req('/api/snapshot')).json.rooms as RoomRecord[];
  assert.equal(snapC.find((r) => r.roomId === roomDeliv.roomId)?.topicStage, 'delivered');
});

test('V20-3: Executing-mode pause stops queued drain, resume drains cleanly, and human-only withdraw cancels queued relays with honest impact summary', async (t) => {
  const f = await createV20Fixture(t);
  const { room } = f.hub.db.transaction(() =>
    f.hub.rooms.openRoomInTx({
      topic: '执行态暂停恢复与撤回验证',
      question: '验证 pause/resume/withdraw 诚实边界',
      playbook: 'roundtable',
      maxRounds: 4,
      unsealed: true,
      participants: [
        { runId: 'r_c', roleLabel: '① Codex', taskId: 'tc', nodeId: f.nodeId, tool: 'codex', profileId: 'codex-app-server', sessionId: 'c-exec-1', sourceSessionId: 'c-exec-1', cwd: f.workDir, seatNumber: 1 },
        { runId: 'r_a', roleLabel: '② Anti', taskId: 'ta', nodeId: f.nodeId, tool: 'antigravity', profileId: 'antigravity-acp', sessionId: 'a-exec-2', sourceSessionId: 'a-exec-2', cwd: f.workDir, seatNumber: 2 },
      ],
    })
  );
  const started = f.hub.studio.startStudioGroup({ roomId: room.roomId, title: '执行组', actorId: 'human:owner', tasks: [{ title: '执行暂停验证', deliverable: '暂停与恢复行为核验', ownerRunId: 'r_c', reviewerRunId: 'r_a' }] });
  f.hub.db.transaction(() =>
    f.hub.rooms.enterExecutionModeInTx({ roomId: room.roomId, groupId: started.group.groupId, actorId: 'human:owner', events: [] })
  );

  // 1. Pause executing topic -> enqueue relay -> must stay queued while paused!
  const pauseRes = await f.req('/api/commands', 'POST', {
    commandId: 'cmd_v20_pause_exec',
    kind: 'room.action',
    targetId: room.roomId,
    payload: { action: 'pause' },
  });
  assert.equal(pauseRes.status, 202);
  assert.equal(f.hub.rooms.getRoom(room.roomId)?.topicPaused, true);
  assert.equal(f.hub.rooms.getRoom(room.roomId)?.status, 'executing');

  const r1Res = await f.req(`/api/rooms/${room.roomId}/relay`, 'POST', {
    fromRunId: 'human:owner',
    fromLabel: '你（操作者）',
    toRunId: 'r_c',
    kind: 'plan_task',
    content: '暂停期间入队的任务 1',
    idempotencyKey: 'v20-p-1',
  });
  const relay1Id = (r1Res.json.relay as RoomRelayRecord).relayId;
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(f.sends.length, 0, 'paused executing topic must NOT dispatch queued relays');

  // 2. Resume executing topic -> relay1 drains immediately and completes
  const resumeRes = await f.req('/api/commands', 'POST', {
    commandId: 'cmd_v20_resume_exec',
    kind: 'room.action',
    targetId: room.roomId,
    payload: { action: 'resume' },
  });
  assert.equal(resumeRes.status, 202);
  assert.equal(f.hub.rooms.getRoom(room.roomId)?.topicPaused, false);
  await until(() => f.sends.some((s) => s.params.relayId === relay1Id), 'resume did not drain relay1');
  f.sendReply(f.sends[0]!, '任务 1 已完成');
  await until(() => f.hub.listRoomRelays(room.roomId).find((r) => r.relayId === relay1Id)?.status === 'completed', 'relay1 completed');

  // 3. Dispatch relay2 (in-flight accepted) + enqueue relay3 (queued behind relay2)
  const r2Res = await f.req(`/api/rooms/${room.roomId}/relay`, 'POST', {
    fromRunId: 'human:owner',
    fromLabel: '你（操作者）',
    toRunId: 'r_c',
    kind: 'plan_task',
    content: '在途执行任务 2',
    idempotencyKey: 'v20-p-2',
  });
  const relay2Id = (r2Res.json.relay as RoomRelayRecord).relayId;
  await until(() => f.sends.some((s) => s.params.relayId === relay2Id), 'relay2 dispatched');
  f.sendAccepted(f.sends.find((s) => s.params.relayId === relay2Id)!, 'turn_v20_inflight_2');
  await until(() => f.hub.listRoomRelays(room.roomId).find((r) => r.relayId === relay2Id)?.status === 'accepted', 'relay2 accepted');

  const r3Res = await f.req(`/api/rooms/${room.roomId}/relay`, 'POST', {
    fromRunId: 'human:owner',
    fromLabel: '你（操作者）',
    toRunId: 'r_c',
    kind: 'plan_task',
    content: '待投递任务 3（应被撤回取消）',
    idempotencyKey: 'v20-p-3',
  });
  const relay3Id = (r3Res.json.relay as RoomRelayRecord).relayId;
  assert.equal((r3Res.json.relay as RoomRelayRecord).status, 'queued');

  // Non-human MCP token MUST be blocked from withdrawing (403)
  const mcpWd = await f.req(
    '/api/commands',
    'POST',
    {
      commandId: 'cmd_v20_mcp_wd',
      kind: 'room.action',
      targetId: room.roomId,
      payload: { action: 'withdraw', text: '越权撤回' },
    },
    { 'Content-Type': 'application/json', Authorization: `Bearer ${f.mcpToken}` }
  );
  assert.equal(mcpWd.status, 403);

  // 4. Human withdraws topic -> cancels relay3, reports relay2 in-flight & relay1 completed, NEVER maps to delivered!
  const wdRes = await f.req('/api/commands', 'POST', {
    commandId: 'cmd_v20_human_wd',
    kind: 'room.action',
    targetId: room.roomId,
    payload: { action: 'withdraw', text: '终止剩余派单' },
  });
  assert.equal(wdRes.status, 202);
  const data = wdRes.json.data as { room: RoomRecord; withdrawImpact: RoomTopicWithdrawImpact };
  assert.equal(data.room.status, 'closed');
  assert.equal(data.room.topicWithdrawn, true);
  assert.equal(data.room.topicStage, 'executing', 'withdrawn executing topic MUST stay executing, NEVER delivered');
  assert.deepEqual(data.withdrawImpact.cancelledRelayIds, [relay3Id]);
  assert.deepEqual(data.withdrawImpact.inFlightRelayIds, [relay2Id]);
  assert.equal(data.withdrawImpact.completedCount, 1);
  assert.match(data.withdrawImpact.impactSummary, /不承诺自动回滚/);

  // Even when relay2 finishes later, cancelled relay3 must NEVER be dispatched!
  f.sendReply(f.sends.find((s) => s.params.relayId === relay2Id)!, '任务 2 收尾');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(f.sends.filter((s) => s.params.relayId === relay3Id).length, 0, 'withdrawn queued relay3 must NEVER fire');
  assert.equal(f.hub.listRoomRelays(room.roomId).find((r) => r.relayId === relay3Id)?.status, 'cancelled');
});

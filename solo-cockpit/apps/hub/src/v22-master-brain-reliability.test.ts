import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import type { RoomBrainRequestRecord, RoomParticipant, RoomRelayRecord, StudioTaskRecord } from '@cockpit/contracts';
import { HubServer } from './server.js';
import {
  classifyChannelFailure,
  parseAllMembersMention,
  parseMasterBrainMention,
  parseMentionRelayIntent,
} from './rooms.js';
import { parseBrainReplyAndActions } from './room-brain.js';

async function createV22Fixture(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'cockpit-v22-'));
  const workDir = join(dir, 'repo');
  const codexSessionsDir = join(dir, 'codex-sessions');
  const antigravityReceiptsDir = join(dir, 'anti-receipts');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(codexSessionsDir);
  mkdirSync(antigravityReceiptsDir);
  writeFileSync(join(workDir, 'a.ts'), 'export const a = 1;\n', 'utf8');
  writeFileSync(join(workDir, 'b.ts'), 'export const b = 2;\n', 'utf8');

  const hub = new HubServer({ port: 0, dataDir: join(dir, 'hub'), codexSessionsDir, antigravityReceiptsDir });
  hub.transientRetryDelayMs = 10;
  const started = await hub.start();
  const url = started.url;
  t.after(async () => {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const code = hub.auth.issuePairingCode('human');
  const pairRes = await fetch(`${url}/api/auth/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: url },
    body: JSON.stringify({ pairingCode: code }),
  });
  const cookie = pairRes.headers.get('set-cookie')!.split(';')[0]!;
  const { csrfToken } = (await pairRes.json()) as { csrfToken: string };

  const req = async (path: string, method = 'GET', body?: unknown) => {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: {
        Origin: url,
        Cookie: cookie,
        ...(body !== undefined ? { 'Content-Type': 'application/json', 'X-Cockpit-Csrf': csrfToken } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };

  const openRoom = (topic: string) => {
    const participants: RoomParticipant[] = [
      {
        runId: 'grp_codex',
        taskId: 't_v22',
        nodeId: 'local-win11',
        profileId: 'codex-app-server',
        roleLabel: '示例应用 · 架构评审',
        seatNumber: 1,
        tool: 'codex',
        sessionId: 'sess-codex-v22',
        sourceSessionId: 'sess-codex-v22',
        model: 'gpt-5.4',
        cwd: workDir,
      },
      {
        runId: 'grp_anti',
        taskId: 't_v22',
        nodeId: 'local-win11',
        profileId: 'antigravity-acp',
        roleLabel: '示例应用 · 主实现',
        seatNumber: 2,
        tool: 'antigravity',
        sessionId: 'sess-anti-v22',
        sourceSessionId: 'sess-anti-v22',
        model: 'gemini-4-neon-xhigh',
        cwd: workDir,
      },
    ];
    return hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic,
        question: topic,
        playbook: 'roundtable',
        participants,
        unsealed: true,
      })
    ).room;
  };

  const connectMockNode = async () => {
    const nodeToken = hub.auth.issueNodeToken('local-win11', 'Test Node');
    const ws = new WebSocket(`${url.replace('http://', 'ws://')}/node-ws`, {
      headers: { Authorization: `Bearer ${nodeToken}` },
    });
    t.after(() => ws.terminate());
    let registered = false;
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as { type?: string };
      if (msg.type === 'hub.welcome') registered = true;
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => {
        ws.send(
          JSON.stringify({
            type: 'node.hello',
            protocolVersion: 1,
            nodeId: 'local-win11',
            label: 'Win11',
            os: 'win11',
            instanceId: 'inst-v22',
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
      ws.once('error', reject);
    });
    for (let i = 0; i < 30 && !registered; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(registered, true, 'test node must register');
    return ws;
  };

  return { hub, url, workDir, codexSessionsDir, antigravityReceiptsDir, req, openRoom, connectMockNode };
}

const locationFailure = 'transport error (InvalidArgument, HTTP 400): User location is not supported for the API use.';

async function waitFor(check: () => boolean, message: string, timeoutMs = 1_500) {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(check(), message);
}

type RelayFixture = Awaited<ReturnType<typeof createV22Fixture>>;
type MockRelayRpc = { reqId: string; params: { relayId: string; sessionId: string; roomId: string } };

function listenForRelays(ws: WebSocket, handle: (call: MockRelayRpc) => void) {
  ws.on('message', (raw) => {
    const message = JSON.parse(String(raw));
    if (message.type === 'node.rpc.req' && message.method === 'sessions.send') handle(message as MockRelayRpc);
  });
}

function sendAccepted(ws: WebSocket, call: MockRelayRpc, nativeRequestId: string) {
  ws.send(JSON.stringify({
    type: 'node.rpc.progress', reqId: call.reqId, phase: 'accepted', roomId: call.params.roomId,
    nativeRequestId, targetSessionId: call.params.sessionId, ts: Date.now(),
  }));
}

function sendFailure(ws: WebSocket, call: MockRelayRpc, error: string) {
  ws.send(JSON.stringify({ type: 'node.rpc.res', reqId: call.reqId, ok: false, error }));
}

function sendReply(ws: WebSocket, call: MockRelayRpc) {
  ws.send(JSON.stringify({
    type: 'node.rpc.res', reqId: call.reqId, ok: true,
    data: { reply: '已处理当前接力', sessionId: call.params.sessionId, resumedOriginal: true },
  }));
}

function enqueueRelay(f: RelayFixture, roomId: string, toRunId: string, content: string) {
  const result = f.hub.enqueueRoomRelay({
    roomId, toRunId, content, fromRunId: 'human:owner', fromLabel: '你（操作者）', kind: 'mention_qa', actorKind: 'human',
  });
  assert.ok(result.relay, result.error);
  return result.relay;
}

function currentRelay(f: RelayFixture, roomId: string, relayId: string) {
  const relay = f.hub.listRoomRelays(roomId).find((row) => row.relayId === relayId);
  assert.ok(relay, `missing relay ${relayId}`);
  return relay;
}

function writeCodexRollout(f: RelayFixture, events: Array<{ type: string; payload: object }>) {
  const timestamp = new Date().toISOString();
  const records = [{ type: 'session_meta', payload: { id: 'sess-codex-v22' } }, ...events];
  writeFileSync(join(f.codexSessionsDir, 'rollout-sess-codex-v22.jsonl'),
    records.map((record) => JSON.stringify({ timestamp, ...record })).join('\n') + '\n', 'utf8');
}

function brainActionBody(action: object) {
  return { rawReply: `已核查原会话。\n\`\`\`cockpit-actions\n${JSON.stringify([action])}\n\`\`\`` };
}

function brainRepairRequest(f: RelayFixture, roomId: string) {
  return f.hub.enqueueRoomBrainRequest({ roomId, triggerKind: 'watchdog_stall' }).request;
}

async function finishBrainRepair(f: RelayFixture, roomId: string, action: object) {
  const request = brainRepairRequest(f, roomId);
  const result = await f.req(`/api/rooms/${roomId}/brain-requests/${request.requestId}/complete`, 'POST', brainActionBody(action));
  assert.equal(result.status, 200);
  const receipts = result.json.actions as Array<{ type: string; ok: boolean; targetId?: string }>;
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0]?.type, (action as { type: string }).type);
  return receipts[0]!;
}

async function createAcceptedCodexTimeout(f: RelayFixture, roomId: string) {
  const node = await f.connectMockNode();
  const calls: MockRelayRpc[] = [];
  const nativeRequestId = 'turn-v22-accepted';
  listenForRelays(node, (call) => {
    calls.push(call);
    if (calls.length === 1) {
      sendAccepted(node, call, nativeRequestId);
      sendFailure(node, call, 'Codex 回复超时 (10 分钟)');
    } else {
      sendReply(node, call);
    }
  });
  const relay = enqueueRelay(f, roomId, 'grp_codex', '核清原任务');
  await waitFor(() => currentRelay(f, roomId, relay.relayId).status === 'timeout_needs_review', 'accepted relay must remain under review');
  assert.equal(currentRelay(f, roomId, relay.relayId).nativeRequestId, nativeRequestId);
  return { relay, calls, nativeRequestId };
}

test('V22-1: Transient HTTP 400/transport error retries cleanly & mention parser supports @Anti/@Codex/@所有人/@主脑', () => {
  const f1 = classifyChannelFailure('transport error (InvalidArgument, HTTP 400): User location is not supported for the API use.');
  assert.equal(f1.reason, 'disconnected');
  assert.equal(f1.maxRetries, 2);

  const f2 = classifyChannelFailure('HTTP 503 Service Unavailable upstream overloaded');
  assert.equal(f2.reason, 'disconnected');
  assert.equal(f2.maxRetries, 2);

  const participants: RoomParticipant[] = [
    { runId: 'r1', taskId: 't', nodeId: 'n', profileId: 'p', roleLabel: '演示项目 · 评审', seatNumber: 1, tool: 'codex' },
    { runId: 'r2', taskId: 't', nodeId: 'n', profileId: 'p', roleLabel: '演示项目 · 开发', seatNumber: 2, tool: 'antigravity' },
  ];

  const mAnti = parseMentionRelayIntent('@Anti，任务卡 st_123 的交付包已就绪，待你独立验收', participants, 'r1');
  assert.equal(mAnti?.participant.runId, 'r2');
  assert.equal(mAnti?.kind, 'mention_handoff');

  const mCodex = parseMentionRelayIntent('@Codex 这个字段请核对一下', participants, 'r1');
  assert.equal(mCodex?.participant.runId, 'r1');
  assert.equal(mCodex?.kind, 'mention_qa');

  assert.deepEqual(parseAllMembersMention('@所有人 大家按新方案同步一下'), { content: '大家按新方案同步一下' });
  assert.deepEqual(parseAllMembersMention('@all check now'), { content: 'check now' });
  assert.deepEqual(parseMasterBrainMention('@主脑 现在卡在哪了？'), { content: '现在卡在哪了？' });

  const parsed = parseBrainReplyAndActions(
    '当前任务 A 卡在退回未唤醒，我马上帮你通知 Anti 返工。\n```cockpit-actions\n[{"type":"relay_member","toRunId":"r2","content":"请修复"}]\n```'
  );
  assert.equal(parsed.replyText, '当前任务 A 卡在退回未唤醒，我马上帮你通知 Anti 返工。');
  assert.equal(parsed.actions.length, 1);
  assert.equal(parsed.actions[0]!.type, 'relay_member');
});

test('V22-2: Reject auto-wakes owner; 2nd reject wakes Master Brain to mediate & auto-resume; 3rd reject escalates to human', async (t) => {
  const f = await createV22Fixture(t);
  const room = f.openRoom('退回闭环与二次止损主脑调解测试');
  const started = f.hub.studio.startStudioGroup({
    roomId: room.roomId,
    title: '闭环测试组',
    actorId: 'human:owner',
    tasks: [
      {
        title: '核心任务 A',
        deliverable: 'a.ts',
        ownerRunId: 'grp_anti',
        reviewerRunId: 'grp_codex',
        authScope: { allowWrite: [f.workDir], allowCmd: [] },
      },
    ],
  });
  const taskA = started.tasks[0]!;
  f.hub.db.transaction(() => {
    f.hub.rooms.enterExecutionModeInTx({ roomId: room.roomId, groupId: started.group.groupId, actorId: 'human:owner', events: [] });
  });

  // Deliver V1 & Reject #1 -> MUST immediately enqueue rework relay back to owner (grp_anti)
  f.hub.studio.deliverTask({ roomId: room.roomId, taskId: taskA.taskId, actorRunId: 'grp_anti', actorLabel: 'Anti', cwd: f.workDir, relPath: 'a.ts' });
  const r1 = await f.req(`/api/rooms/${room.roomId}/studio/tasks/${taskA.taskId}/review`, 'POST', {
    handoffRev: 1,
    reviewerRunId: 'grp_codex',
    reviewerLabel: 'Codex',
    verdict: 'rejected',
    reproSteps: '缺少边界校验 #1',
  });
  assert.equal(r1.status, 200);
  const rework1 = r1.json.reworkRelay as RoomRelayRecord | undefined;
  assert.ok(rework1?.relayId, '1st reject MUST immediately auto-enqueue rework relay to owner');
  assert.equal(rework1!.toRunId, 'grp_anti');
  assert.ok(rework1!.content.includes('缺少边界校验 #1'));

  // Deliver V2 & Reject #2 -> hits internal_paused -> MUST immediately wake Master Brain (stop_loss_mediate) instead of silent freeze!
  writeFileSync(join(f.workDir, 'a.ts'), 'export const a = 2;\n', 'utf8');
  f.hub.studio.deliverTask({ roomId: room.roomId, taskId: taskA.taskId, actorRunId: 'grp_anti', actorLabel: 'Anti', cwd: f.workDir, relPath: 'a.ts' });
  const r2 = await f.req(`/api/rooms/${room.roomId}/studio/tasks/${taskA.taskId}/review`, 'POST', {
    handoffRev: 2,
    reviewerRunId: 'grp_codex',
    reviewerLabel: 'Codex',
    verdict: 'rejected',
    reproSteps: '边界校验仍不一致 #2',
  });
  assert.equal(r2.status, 200);
  assert.equal((r2.json.task as StudioTaskRecord).stopLoss?.status, 'internal_paused');
  const medReq = r2.json.stopLossBrainRequest as RoomBrainRequestRecord | undefined;
  assert.ok(medReq?.requestId, '2nd reject MUST immediately wake Master Brain for mediation');
  assert.equal(medReq!.triggerKind, 'stop_loss_mediate');
  assert.equal(medReq!.taskId, taskA.taskId);

  // Master Brain mediates and emits resolve_stop_loss(internal_resume, notifyOwner=true) -> task unblocks & owner receives relay!
  const medDone = await f.req(`/api/rooms/${room.roomId}/brain-requests/${medReq!.requestId}/complete`, 'POST', {
    model: 'deepseek-flash',
    rawReply: [
      '已核查前两次退回原因，双方争议在于空值处理约定。按折中方案统一返回 Result 对象即可。',
      '```cockpit-actions',
      JSON.stringify([
        {
          type: 'resolve_stop_loss',
          taskId: taskA.taskId,
          action: 'internal_resume',
          resolutionNote: '统一返回 Result 对象处理边界空值',
          notifyOwner: true,
          ownerInstruction: '按 Result 对象修正后立即提交 V3',
        },
      ]),
      '```',
    ].join('\n'),
  });
  assert.equal(medDone.status, 200);
  const taskAfterMed = f.hub.studio.getTask(taskA.taskId)!;
  assert.equal(taskAfterMed.stopLoss?.status, 'internal_resumed');
  assert.equal(taskAfterMed.maxRejects, 3, 'Master Brain mediation grants +1 rework chance so 3rd reject escalates to human');
  assert.ok(
    f.hub.listRoomRelays(room.roomId).some((r) => r.toRunId === 'grp_anti' && r.fromRunId === 'brain' && r.taskId === taskA.taskId),
    'Master Brain mediation must immediately wake owner with compromise directive'
  );

  // Deliver V3 & Reject #3 -> already mediated once -> auto-escalates to human (escalated_human) without looping!
  writeFileSync(join(f.workDir, 'a.ts'), 'export const a = 3;\n', 'utf8');
  f.hub.studio.deliverTask({ roomId: room.roomId, taskId: taskA.taskId, actorRunId: 'grp_anti', actorLabel: 'Anti', cwd: f.workDir, relPath: 'a.ts' });
  const r3 = await f.req(`/api/rooms/${room.roomId}/studio/tasks/${taskA.taskId}/review`, 'POST', {
    handoffRev: 3,
    reviewerRunId: 'grp_codex',
    reviewerLabel: 'Codex',
    verdict: 'rejected',
    reproSteps: '仍未满足验收口径 #3',
  });
  assert.equal(r3.status, 200);
  assert.equal((r3.json.task as StudioTaskRecord).stopLoss?.status, 'escalated_human');
  assert.equal(r3.json.stopLossBrainRequest, undefined, '3rd reject must escalate to human instead of re-mediating infinitely');
});

test('V22-3: Informal @Anti delivery prose triggers auto_deliver_nudge back to owner instead of silent drop', async (t) => {
  const f = await createV22Fixture(t);
  const nodeWs = await f.connectMockNode();
  const room = f.openRoom('口头交件兜底测试');
  const started = f.hub.studio.startStudioGroup({
    roomId: room.roomId,
    title: '口头交件组',
    actorId: 'human:owner',
    tasks: [
      {
        title: '脚本交付任务',
        deliverable: 'b.ts',
        ownerRunId: 'grp_codex',
        reviewerRunId: 'grp_anti',
        authScope: { allowWrite: [f.workDir], allowCmd: [] },
      },
    ],
  });
  const taskB = started.tasks[0]!;
  f.hub.db.transaction(() => {
    f.hub.rooms.enterExecutionModeInTx({ roomId: room.roomId, groupId: started.group.groupId, actorId: 'human:owner', events: [] });
  });

  const rpcCalls: Array<{ reqId: string; params: Record<string, unknown> }> = [];
  nodeWs.on('message', (raw) => {
    const msg = JSON.parse(String(raw)) as { type?: string; reqId?: string; params?: Record<string, unknown> };
    if (msg.type === 'node.rpc.req' && msg.reqId) {
      rpcCalls.push({ reqId: msg.reqId, params: msg.params ?? {} });
      if (rpcCalls.length === 1) {
        // Codex finishes and informally writes "@Anti 任务卡已就绪，待你独立验收" WITHOUT calling studio_deliver_task!
        nodeWs.send(
          JSON.stringify({
            type: 'node.rpc.res',
            reqId: msg.reqId,
            ok: true,
            data: {
              reply: `@Anti，任务卡 ${taskB.taskId} 的交付包已就绪，待你独立验收。`,
              sessionId: 'sess-codex-v22',
              resumedOriginal: true,
            },
          })
        );
      }
    }
  });

  f.hub.enqueueRoomRelay({
    roomId: room.roomId,
    groupId: started.group.groupId,
    taskId: taskB.taskId,
    fromRunId: 'human:owner',
    fromLabel: '你（操作者）',
    toRunId: 'grp_codex',
    kind: 'mention_handoff',
    content: '请开始开发并交付',
    actorKind: 'human',
  });

  for (let i = 0; i < 40; i++) {
    const relays = f.hub.listRoomRelays(room.roomId);
    if (relays.some((r) => r.fromRunId === 'system:auto_deliver_nudge' && r.toRunId === 'grp_codex')) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const nudge = f.hub.listRoomRelays(room.roomId).find((r) => r.fromRunId === 'system:auto_deliver_nudge');
  assert.ok(nudge, 'Informal @Anti handoff without studio_deliver_task MUST enqueue auto_deliver_nudge to owner');
  assert.equal(nudge!.toRunId, 'grp_codex');
  assert.ok(nudge!.content.includes('studio_deliver_task'));
});

test('V22-4: Option A unified all-phase routing (un-@ -> DSH Flash Master Brain, @Anti -> worker, @所有人 -> all) + atomic CAS claim', async (t) => {
  const f = await createV22Fixture(t);
  const room = f.openRoom('全阶段主脑路由与并发领单测试');

  // 1) Discussion phase: plain message WITHOUT @ -> routes to DSH Flash Master Brain, does NOT mutate activeSpeaker!
  const askDisc = await f.req('/api/commands', 'POST', {
    commandId: 'cmd_disc_brain_1',
    kind: 'room.action',
    targetId: room.roomId,
    payload: { action: 'intervene', text: '现在讨论到哪一步了？帮我总结下' },
  });
  assert.equal(askDisc.status, 200);
  assert.equal(askDisc.json.routedToMasterBrain, true);
  const brainReq = askDisc.json.brainRequest as RoomBrainRequestRecord;
  assert.equal(brainReq.triggerKind, 'human_chat');
  assert.ok(brainReq.prompt.includes('现在讨论到哪一步了'));

  // 2) Concurrent dual claim (web embedded + dsh host plugin) -> exactly 1 claimed=true, 1 resumeOnly=true!
  const [c1, c2] = await Promise.all([
    f.req(`/api/rooms/${room.roomId}/brain-requests/${brainReq.requestId}/claim`, 'POST', { claimedBy: 'dsh-web-embedded' }),
    f.req(`/api/rooms/${room.roomId}/brain-requests/${brainReq.requestId}/claim`, 'POST', { claimedBy: 'dsh-host:999' }),
  ]);
  const claimedCount = [c1.json.claimed, c2.json.claimed].filter(Boolean).length;
  assert.equal(claimedCount, 1, 'CAS claim MUST guarantee exactly one owner submits to DSH');

  // 3) Complete with action -> executes cleanly and strips cockpit-actions fence from turn content
  const done = await f.req(`/api/rooms/${room.roomId}/brain-requests/${brainReq.requestId}/complete`, 'POST', {
    model: 'deepseek-flash',
    rawReply: '目前仍在第 1 轮，我先帮你通知 Anti 补充边界案例。\n```cockpit-actions\n[{"type":"relay_member","toRunId":"grp_anti","content":"请补充边界案例"}]\n```',
  });
  assert.equal(done.status, 200);
  const turns = f.hub.rooms.getTurns(room.roomId);
  const brainTurn = turns.find((x) => x.turnId === brainReq.replyTurnId);
  assert.ok(brainTurn);
  assert.equal(brainTurn!.content, '目前仍在第 1 轮，我先帮你通知 Anti 补充边界案例。');
  assert.equal(brainTurn!.meta?.brainMeta?.status, 'completed');
  assert.equal(brainTurn!.meta?.brainMeta?.actions?.[0]?.ok, true);

  // 4) Explicit @Anti -> routes directly to Anti worker relay!
  const directAnti = await f.req('/api/commands', 'POST', {
    commandId: 'cmd_direct_anti',
    kind: 'room.action',
    targetId: room.roomId,
    payload: { action: 'intervene', text: '@Anti 帮我看下这个接口超时参数' },
  });
  assert.equal(directAnti.status, 200);
  assert.equal(directAnti.json.relayed, true);
  assert.equal((directAnti.json.relay as RoomRelayRecord).toRunId, 'grp_anti');
});

test('V22-5: 0-Token 90s Stall Watchdog stays silent during active relay, fires at >=90s idle, respects 5m cooldown & max 2 cap', async (t) => {
  const f = await createV22Fixture(t);
  f.hub.watchdogStallMs = 90_000;
  f.hub.watchdogCooldownMs = 300_000;
  f.hub.watchdogMaxConsecutive = 2;

  const room = f.openRoom('90秒0Token看门狗测试');
  const started = f.hub.studio.startStudioGroup({
    roomId: room.roomId,
    title: '看门狗测试组',
    actorId: 'human:owner',
    tasks: [
      {
        title: '未完成任务',
        deliverable: 'a.ts',
        ownerRunId: 'grp_anti',
        reviewerRunId: 'grp_codex',
        authScope: { allowWrite: [f.workDir], allowCmd: [] },
      },
    ],
  });
  f.hub.db.transaction(() => {
    f.hub.rooms.enterExecutionModeInTx({ roomId: room.roomId, groupId: started.group.groupId, actorId: 'human:owner', events: [] });
  });

  const baseNow = Date.now();
  // Before 90s -> MUST NOT trigger
  assert.equal(f.hub.runStallWatchdog(baseNow + 60_000).length, 0);

  // While a relay is queued/active -> MUST NOT trigger even at +200s!
  const activeRelay = f.hub.enqueueRoomRelay({
    roomId: room.roomId,
    groupId: started.group.groupId,
    fromRunId: 'human:owner',
    fromLabel: '你',
    toRunId: 'grp_anti',
    kind: 'mention_qa',
    content: '正常干活中',
    actorKind: 'human',
  });
  assert.equal(f.hub.runStallWatchdog(baseNow + 200_000).length, 0, 'MUST NOT trigger while a relay is active/queued');

  // Mark relay failed so room is truly idle with unfinished task
  f.hub.db.db.prepare(`UPDATE room_relay_queue SET status='failed', updated_at=? WHERE relay_id=?`).run(baseNow, activeRelay.relay!.relayId);

  // At +95s idle -> Watchdog fires #1!
  const w1 = f.hub.runStallWatchdog(baseNow + 95_000);
  assert.equal(w1.length, 1);
  assert.equal(w1[0]!.triggerKind, 'watchdog_stall');

  // Complete #1 (without worker progress) -> inside 5m cooldown -> MUST NOT fire again at +120s!
  await f.req(`/api/rooms/${room.roomId}/brain-requests/${w1[0]!.requestId}/complete`, 'POST', {
    rawReply: '已检查一次',
  });
  // Force created_at/updated_at timestamps to simulate real clock progression for deterministic test
  f.hub.db.db.prepare(`UPDATE room_brain_requests SET created_at=?, updated_at=? WHERE request_id=?`).run(
    baseNow + 95_000,
    baseNow + 96_000,
    w1[0]!.requestId
  );
  f.hub.db.db.prepare(`UPDATE room_turns SET ts=? WHERE turn_id=?`).run(baseNow + 96_000, w1[0]!.replyTurnId!);
  assert.equal(f.hub.runStallWatchdog(baseNow + 200_000).length, 0, 'MUST respect 5-minute cooldown');

  // After 5m cooldown (+400s) -> Watchdog fires #2!
  const w2 = f.hub.runStallWatchdog(baseNow + 400_000);
  assert.equal(w2.length, 1);
  await f.req(`/api/rooms/${room.roomId}/brain-requests/${w2[0]!.requestId}/complete`, 'POST', {
    rawReply: '已第二次巡检',
  });
  f.hub.db.db.prepare(`UPDATE room_brain_requests SET created_at=?, updated_at=? WHERE request_id=?`).run(
    baseNow + 400_000,
    baseNow + 401_000,
    w2[0]!.requestId
  );
  f.hub.db.db.prepare(`UPDATE room_turns SET ts=? WHERE turn_id=?`).run(baseNow + 401_000, w2[0]!.replyTurnId!);

  // After 2 consecutive watchdogs with no worker progress -> MUST NOT fire #3; emits single pause notice instead!
  const w3 = f.hub.runStallWatchdog(baseNow + 900_000);
  assert.equal(w3.length, 0, 'MUST cap at 2 consecutive watchdog interventions without worker progress');
  assert.ok(
    f.hub.rooms.getTurns(room.roomId).some((x) => x.content.includes('已暂停自动催办')),
    'Should emit transparent pause notice after hitting max consecutive watchdog cap'
  );
});

test('V22-6: execution relay retries an unaccepted transport HTTP 400 twice on the same relay', async (t) => {
  const f = await createV22Fixture(t);
  const room = f.openRoom('执行接力 HTTP 400');
  const node = await f.connectMockNode();
  const calls: MockRelayRpc[] = [];
  listenForRelays(node, (call) => {
    calls.push(call);
    if (calls.length <= 2) sendFailure(node, call, locationFailure);
    else sendReply(node, call);
  });

  const relay = enqueueRelay(f, room.roomId, 'grp_anti', '检查回传');
  await waitFor(() => currentRelay(f, room.roomId, relay.relayId).status === 'completed', 'third attempt must complete');
  assert.deepEqual(calls.map((call) => call.params.relayId), Array(3).fill(relay.relayId));
  assert.equal(f.hub.listRoomRelays(room.roomId).length, 1);
  assert.equal(f.hub.rooms.getTurns(room.roomId).filter((turn) => turn.meta?.execRelay?.isReply).length, 1);
});

test('V22-7: a repeated SESSION_LOCKED is pre-start failure and releases the next queued relay', async (t) => {
  const f = await createV22Fixture(t);
  const room = f.openRoom('执行接力 Codex 写锁');
  const node = await f.connectMockNode();
  const calls: MockRelayRpc[] = [];
  listenForRelays(node, (call) => {
    calls.push(call);
    if (call.params.relayId === calls[0]?.params.relayId) sendFailure(node, call, '[SESSION_LOCKED] 原对话存在明确写锁');
    else sendReply(node, call);
  });
  const first = enqueueRelay(f, room.roomId, 'grp_codex', '先前工作');
  const successor = enqueueRelay(f, room.roomId, 'grp_codex', '后续工作');

  await waitFor(() => currentRelay(f, room.roomId, successor.relayId).status === 'completed', 'pre-start failure must not block successor');
  assert.deepEqual(calls.map((call) => call.params.relayId), [first.relayId, first.relayId, successor.relayId]);
  assert.equal(currentRelay(f, room.roomId, first.relayId).status, 'failed');
  assert.equal(currentRelay(f, room.roomId, first.relayId).nativeRequestId, undefined);
});

test('V22-8: accepted transient failure stays under review until a bound Stop Hook receipt confirms termination', async (t) => {
  const f = await createV22Fixture(t);
  const room = f.openRoom('已接单的异常不盲重发');
  const node = await f.connectMockNode();
  const calls: MockRelayRpc[] = [];
  const nativeRequestId = 'dshreq_v22_accepted';
  const reason = `回合未以正常空闲态结束 (terminationReason=ERROR, fullyIdle=true, error=${locationFailure})，已标记待核对`;
  listenForRelays(node, (call) => {
    calls.push(call);
    if (calls.length === 1) {
      sendAccepted(node, call, nativeRequestId);
      sendFailure(node, call, `[NEEDS_REVIEW] ${reason}`);
    } else {
      sendReply(node, call);
    }
  });
  const relay = enqueueRelay(f, room.roomId, 'grp_anti', '确认接单后超时');
  const successor = enqueueRelay(f, room.roomId, 'grp_anti', '排在已接任务后面');

  await waitFor(() => currentRelay(f, room.roomId, relay.relayId).status === 'timeout_needs_review', 'accepted error needs reconciliation');
  const receipt = await finishBrainRepair(f, room.roomId, { type: 'resolve_and_retry_relay', relayId: relay.relayId });
  assert.equal(receipt.ok, false);
  assert.equal(currentRelay(f, room.roomId, relay.relayId).nativeRequestId, nativeRequestId);
  assert.equal(currentRelay(f, room.roomId, successor.relayId).status, 'queued');
  assert.equal(calls.length, 1);

  writeFileSync(join(f.antigravityReceiptsDir, `${nativeRequestId}.json`), JSON.stringify({
    requestId: nativeRequestId, conversationId: 'sess-anti-v22', status: 'needs_review', reason,
    terminationReason: 'ERROR', fullyIdle: true, dispatchedAt: relay.createdAt, completedAt: Date.now(),
  }));
  await waitFor(() => currentRelay(f, room.roomId, successor.relayId).status === 'completed',
    'verified Anti transport termination must automatically release successor', 4_500);
  const failed = currentRelay(f, room.roomId, relay.relayId);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.resolutionAudit?.probeStatus, 'aborted');
  assert.equal(failed.resolutionAudit?.resolvedBy, 'system:reconcile');
  assert.deepEqual(calls.map((call) => call.params.relayId), [relay.relayId, successor.relayId]);
});

test('V22-9: Flash receives matching native session coordinates and redacted recent messages', async (t) => {
  const f = await createV22Fixture(t);
  const room = f.openRoom('主脑观察原会话');
  const fakeCredential = 'test-fixture-unredacted-12345678';
  writeCodexRollout(f, [
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-v22-tail' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '原会话验收问题' }] } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-v22-tail', last_agent_message: `已取得原始日志 token=${fakeCredential}` } },
  ]);

  const request = f.hub.enqueueRoomBrainRequest({ roomId: room.roomId, triggerKind: 'human_chat', userMessage: '查一下席位进展' }).request;
  assert.match(request.prompt, /nodeId=local-win11.*工具=codex.*sessionId=sess-codex-v22.*cwd=/);
  assert.match(request.prompt, /codex\/sess-codex-v22.*原对话=idle/);
  assert.match(request.prompt, /原会话验收问题/);
  assert.match(request.prompt, /已取得原始日志 token=\[已脱敏\]/);
  assert.equal(request.prompt.includes(fakeCredential), false);
});

test('V22-10: brain reconciliation restores one exact completed reply even with concurrent completion', async (t) => {
  const f = await createV22Fixture(t);
  const room = f.openRoom('主脑补录已完成的 Codex 接力');
  const { relay, nativeRequestId, calls } = await createAcceptedCodexTimeout(f, room.roomId);
  writeCodexRollout(f, [
    { type: 'event_msg', payload: { type: 'task_started', turn_id: nativeRequestId } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: nativeRequestId, last_agent_message: '原会话已完成的回复' } },
  ]);
  const request = brainRepairRequest(f, room.roomId);
  const rawReply = brainActionBody({ type: 'reconcile_relay', relayId: relay.relayId }).rawReply;
  const reconcile = f.hub.reconcileRelay.bind(f.hub);
  let probes = 0;
  t.mock.method(f.hub, 'reconcileRelay', async (...args: Parameters<typeof reconcile>) => {
    probes += 1;
    await new Promise((resolve) => setTimeout(resolve, 30));
    return reconcile(...args);
  });
  const params = { roomId: room.roomId, requestId: request.requestId, rawReply };
  const results = await Promise.all([f.hub.completeRoomBrainRequest(params), f.hub.completeRoomBrainRequest(params)]);

  assert.equal(probes, 1);
  assert.ok(results.some((result) => result.ok && result.actions?.[0]?.ok));
  const row = currentRelay(f, room.roomId, relay.relayId);
  assert.equal(row.status, 'completed');
  assert.equal(row.resolutionAudit?.action, 'auto_reconcile');
  assert.equal(f.hub.rooms.getTurns(room.roomId).filter((turn) => turn.replyToTurnId === row.relayTurnId && turn.content === '原会话已完成的回复').length, 1);
  assert.equal(calls.length, 1);
});

test('V22-11: brain keeps a running turn, then resumes the same native session queue across rooms after a verified abort', async (t) => {
  const f = await createV22Fixture(t);
  const room = f.openRoom('主脑核清已中断的 Codex 接力');
  const successorRoom = f.openRoom('共享 Codex 原会话的其他话题');
  const { relay, calls, nativeRequestId } = await createAcceptedCodexTimeout(f, room.roomId);
  const successor = enqueueRelay(f, successorRoom.roomId, 'grp_codex', '排队的后续工作');
  const started = { type: 'event_msg', payload: { type: 'task_started', turn_id: nativeRequestId } };
  writeCodexRollout(f, [started]);
  const repair = { type: 'resolve_and_retry_relay', relayId: relay.relayId, reason: '核清原任务后续队', retry: true };

  const running = await finishBrainRepair(f, room.roomId, repair);
  assert.equal(running.ok, false);
  assert.equal(currentRelay(f, room.roomId, relay.relayId).status, 'timeout_needs_review');
  assert.equal(currentRelay(f, room.roomId, relay.relayId).reconciliation?.probeStatus, 'running');
  assert.equal(currentRelay(f, successorRoom.roomId, successor.relayId).status, 'queued');
  assert.equal(calls.length, 1);

  writeCodexRollout(f, [started, {
    type: 'event_msg', payload: { type: 'turn_aborted', turn_id: nativeRequestId, reason: 'interrupted' },
  }]);
  const aborted = await finishBrainRepair(f, room.roomId, repair);
  assert.equal(aborted.ok, true);
  await waitFor(() => currentRelay(f, successorRoom.roomId, successor.relayId).status === 'completed', 'aborted relay must release the existing successor');
  const failed = currentRelay(f, room.roomId, relay.relayId);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.resolutionAudit?.previousStatus, 'timeout_needs_review');
  assert.equal(failed.resolutionAudit?.probeStatus, 'aborted');
  assert.deepEqual(calls.map((call) => call.params.relayId), [relay.relayId, successor.relayId]);
  assert.equal(f.hub.listRoomRelays(room.roomId).length, 1);
});

test('V22-12: brain recovery without a queued successor issues one new relay and preserves the failed original', async (t) => {
  const f = await createV22Fixture(t);
  const room = f.openRoom('核清后用独立批次重派');
  const { relay, calls, nativeRequestId } = await createAcceptedCodexTimeout(f, room.roomId);
  writeCodexRollout(f, [
    { type: 'event_msg', payload: { type: 'task_started', turn_id: nativeRequestId } },
    { type: 'event_msg', payload: { type: 'turn_aborted', turn_id: nativeRequestId, reason: 'interrupted' } },
  ]);
  const repair = { type: 'resolve_and_retry_relay', relayId: relay.relayId, reason: '原对话明确已中断', retry: true };
  const result = await finishBrainRepair(f, room.roomId, repair);
  assert.equal(result.ok, true);
  const replacement = f.hub.listRoomRelays(room.roomId).find((row) => row.relayId !== relay.relayId);
  assert.ok(replacement);
  assert.notEqual(replacement.idempotencyKey, relay.idempotencyKey);
  await waitFor(() => currentRelay(f, room.roomId, replacement.relayId).status === 'completed', 'replacement must be dispatched');
  await finishBrainRepair(f, room.roomId, repair);
  assert.equal(currentRelay(f, room.roomId, relay.relayId).status, 'failed');
  assert.deepEqual(calls.map((call) => call.params.relayId), [relay.relayId, replacement.relayId]);
});

test('V22-13: a review-blocked queue wakes the watchdog, and unknown native outcome remains held', async (t) => {
  const f = await createV22Fixture(t);
  const room = f.openRoom('待核对旧单不应阻止主脑巡检');
  const started = f.hub.studio.startStudioGroup({
    roomId: room.roomId, title: '队列卡点', actorId: 'human:owner',
    tasks: [{ title: '未完成工作', deliverable: 'a.ts', ownerRunId: 'grp_codex', reviewerRunId: 'grp_anti',
      authScope: { allowWrite: [f.workDir], allowCmd: [] } }],
  });
  f.hub.db.transaction(() => f.hub.rooms.enterExecutionModeInTx({
    roomId: room.roomId, groupId: started.group.groupId, actorId: 'human:owner', events: [],
  }));
  const { relay, calls } = await createAcceptedCodexTimeout(f, room.roomId);
  const successor = enqueueRelay(f, room.roomId, 'grp_codex', '等待核清后继续');
  const [request] = f.hub.runStallWatchdog(Date.now() + 100_000);
  assert.ok(request);
  assert.match(request.prompt, new RegExp(relay.relayId));
  const result = await f.hub.completeRoomBrainRequest({
    roomId: room.roomId, requestId: request.requestId,
    ...brainActionBody({ type: 'resolve_and_retry_relay', relayId: relay.relayId, reason: '排查接力', retry: true }),
  });
  assert.equal(result.actions?.[0]?.error, 'unconfirmed');
  assert.equal(currentRelay(f, room.roomId, relay.relayId).status, 'timeout_needs_review');
  assert.equal(currentRelay(f, room.roomId, successor.relayId).status, 'queued');
  assert.equal(calls.length, 1);
});

test('V22-14: a legacy restart notice does not discard the bound pre-start lock evidence', async (t) => {
  const f = await createV22Fixture(t);
  const room = f.openRoom('重启前的写锁证据仍可核清');
  const ws = await f.connectMockNode();
  const calls: MockRelayRpc[] = [];
  let oldId: string | undefined;
  listenForRelays(ws, call => {
    calls.push(call);
    if (call.params.relayId === oldId) sendFailure(ws, call, '旧版本投递待核对');
    else sendReply(ws, call);
  });
  const old = enqueueRelay(f, room.roomId, 'grp_codex', '保留旧请求');
  oldId = old.relayId;
  await waitFor(() => currentRelay(f, room.roomId, old.relayId).status === 'timeout_needs_review', 'old request must be held');
  f.hub.rooms.updateExecRelayTurn(room.roomId, old.relayTurnId!, {
    status: 'timeout_needs_review', errorReason: '[SESSION_LOCKED] 启动前写锁拒绝',
  });
  f.hub.db.db.prepare('UPDATE room_relay_queue SET error_reason=? WHERE relay_id=?')
    .run('重启后先核对原请求，保留原会话队列', old.relayId);
  const next = enqueueRelay(f, room.roomId, 'grp_codex', '现有后续请求');
  const result = await finishBrainRepair(f, room.roomId, { type: 'resolve_and_retry_relay', relayId: old.relayId });
  assert.equal(result.ok, true);
  await waitFor(() => currentRelay(f, room.roomId, next.relayId).status === 'completed', 'existing successor must proceed');
  assert.match(currentRelay(f, room.roomId, old.relayId).resolutionAudit?.reason ?? '', /SESSION_LOCKED/);
  assert.deepEqual(calls.map(call => call.params.relayId), [old.relayId, next.relayId]);
});

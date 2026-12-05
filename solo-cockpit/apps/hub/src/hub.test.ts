import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import { HubServer } from './server.js';
import { AgentRoomStore } from './agent-room-mcp.js';
import {
  buildAutoDialoguePrompt,
  classifyChannelFailure,
  formatParticipantBadge,
  parseDialogueSignalFromReply,
  pickDeputyHost,
  resolveProviderGroup,
} from './rooms.js';
import { resolveQuotaPoolKey } from './quota-ledger.js';
import { classifyDshPermissionError, validateStudioCommand, validateStudioWritePath } from './studio.js';

async function setupHub(wbConfigDir?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cockpit-hub-test-'));
  const hub = new HubServer({ host: '127.0.0.1', port: 0, dataDir: dir, wbConfigDir });
  const info = await hub.start();
  const pairingCode = hub.auth.issuePairingCode('human');
  const pairRes = await fetch(`${info.url}/api/auth/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: info.url },
    body: JSON.stringify({ pairingCode }),
  });
  assert.equal(pairRes.status, 200);
  const cookie = pairRes.headers.get('set-cookie')?.split(';')[0] ?? '';
  const { csrfToken } = (await pairRes.json()) as { csrfToken: string };
  return { dir, hub, url: info.url, cookie, csrfToken };
}

test('T01/T03: 鉴权、跨源拒绝、MCP禁止审批、命令幂等与同ID换载荷冲突', async () => {
  const { dir, hub, url, cookie, csrfToken } = await setupHub();
  try {
    // 1. 跨源网页直接发请求 -> 403 拒绝
    const evilRes = await fetch(`${url}/api/commands`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example.com',
        Cookie: cookie,
        'X-Cockpit-Csrf': csrfToken,
      },
      body: JSON.stringify({ commandId: 'cmd_evil_01', kind: 'budget.update', targetId: 'default-api', payload: { dailyLimit: 999 } }),
    });
    assert.equal(evilRes.status, 403);

    // 2. 外部 MCP 尝试审批 -> 403 拒绝（权限铁律）
    const mcpToken = hub.auth.issueMcpToken('mcp:test-brain', ['read', 'propose']);
    const mcpApproveRes = await fetch(`${url}/api/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mcpToken}` },
      body: JSON.stringify({
        commandId: 'cmd_mcp_approve',
        kind: 'approval.decide',
        targetId: 'appr_1',
        payload: { decision: 'allow_once', actionDigest: 'abc' },
      }),
    });
    assert.equal(mcpApproveRes.status, 403);

    // 3. 同一 commandId 重复提交 -> 幂等返回原收据；换载荷 -> 409 冲突
    const payloadA = { commandId: 'cmd_idem_1001', kind: 'budget.update', targetId: 'default-api', payload: { accountGroup: 'default-api', dailyLimit: 5 } };
    const r1 = await fetch(`${url}/api/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url, Cookie: cookie, 'X-Cockpit-Csrf': csrfToken },
      body: JSON.stringify(payloadA),
    });
    assert.equal(r1.status, 202);

    const r2 = await fetch(`${url}/api/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url, Cookie: cookie, 'X-Cockpit-Csrf': csrfToken },
      body: JSON.stringify(payloadA),
    });
    assert.equal(r2.status, 200);

    const rConflict = await fetch(`${url}/api/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url, Cookie: cookie, 'X-Cockpit-Csrf': csrfToken },
      body: JSON.stringify({ ...payloadA, payload: { accountGroup: 'default-api', dailyLimit: 99 } }),
    });
    assert.equal(rConflict.status, 409);
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T08: 预算原子预留防超额、结算释放与未知挂起', async () => {
  const { dir, hub } = await setupHub();
  try {
    const today = hub.db.getBillingDate('Asia/Shanghai');
    hub.db.db.prepare('UPDATE budgets SET daily_limit = 1.0 WHERE account_group = ? AND billing_date = ?').run('default-api', today);

    const a = hub.db.reserveBudgetAtomic({ callId: 'c1', accountGroup: 'default-api', amount: 0.6 });
    assert.equal(a.ok, true);
    // 同一 callId 幂等不扣双份
    const aDup = hub.db.reserveBudgetAtomic({ callId: 'c1', accountGroup: 'default-api', amount: 0.6 });
    assert.equal(aDup.ok, true);
    // 第二笔 0.6 会超 1.0 上限 -> 原子拒绝
    const b = hub.db.reserveBudgetAtomic({ callId: 'c2', accountGroup: 'default-api', amount: 0.6 });
    assert.equal(b.ok, false);

    // 结算 c1 实际仅花 0.25，释放余量后 c2 即可放行
    hub.db.settleBudget('c1', { status: 'settled', actualCost: 0.25 });
    const b2 = hub.db.reserveBudgetAtomic({ callId: 'c2', accountGroup: 'default-api', amount: 0.6 });
    assert.equal(b2.ok, true);

    // 结果未知 -> 转入 pending_unknown 继续占额
    hub.db.settleBudget('c2', { status: 'unknown_held' });
    const snap = hub.db.getSnapshot();
    const budget = snap.budgets.find((x) => x.accountGroup === 'default-api')!;
    assert.equal(budget.spent, 0.25);
    assert.equal(budget.pendingUnknown, 0.6);
    assert.equal(budget.unknownUsageCount, 1);
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T09: 受控联调对话房共识、产物改版使旧同意失效与轮次封顶', async () => {
  const { dir, hub } = await setupHub();
  try {
    const opened = hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic: '接口空值对齐',
        question: 'avatarUrl 为空时返回 null？',
        playbook: 'api_contract',
        maxRounds: 2,
        artifactRevision: 'v1',
        participants: [
          { runId: 'run_a', taskId: 't1', nodeId: 'n1', profileId: 'codex', roleLabel: '后端' },
          { runId: 'run_b', taskId: 't2', nodeId: 'n2', profileId: 'claude', roleLabel: '前端' },
        ],
      })
    );

    // 后端在 v1 同意，但前端提交了新版 v2 并要求确认 -> 旧 v1 同意失效，不会误判共识！
    hub.rooms.recordTurn({
      roomId: opened.room.roomId,
      speakerRunId: 'run_a',
      speakerLabel: '后端',
      nodeId: 'n1',
      artifactRevision: 'v1',
      content: 'v1 可以',
      signal: 'AGREE',
    });
    const r2 = hub.rooms.recordTurn({
      roomId: opened.room.roomId,
      speakerRunId: 'run_b',
      speakerLabel: '前端',
      nodeId: 'n2',
      artifactRevision: 'v2',
      content: '已补充 v2 样例，请后端基于 v2 确认',
      signal: 'AGREE',
    });
    assert.equal(r2.room.status, 'active');
    assert.equal(r2.room.artifactRevision, 'v2');

    // 后端在 v2 也确认同意 -> 达成共识！
    const r3 = hub.rooms.recordTurn({
      roomId: opened.room.roomId,
      speakerRunId: 'run_a',
      speakerLabel: '后端',
      nodeId: 'n1',
      artifactRevision: 'v2',
      content: '确认接受 v2',
      signal: 'AGREE',
    });
    assert.equal(r3.room.status, 'consensus');

    // 共识后人类点击「继续讨论 +3 轮」：应推进 artifactRevision 到 v3 并重新激活，不因旧共识秒停机
    const extended = hub.rooms.applyRoomActionInTx({
      roomId: opened.room.roomId,
      action: 'extend',
      actorLabel: '操作者',
      actorId: 'human:owner',
      addRounds: 3,
    });
    assert.equal(extended.room.status, 'active');
    assert.equal(extended.room.maxRounds, 5);
    assert.equal(extended.room.artifactRevision, 'v3');

    const r4 = hub.rooms.recordTurn({
      roomId: opened.room.roomId,
      speakerRunId: 'run_a',
      speakerLabel: '后端',
      nodeId: 'n1',
      artifactRevision: extended.room.artifactRevision,
      content: '基于 v3 继续补充边界细节',
      signal: 'AGREE',
    });
    // run_b 尚未对 v3 重新表态，不应被旧 v2 同意误判为再次共识
    assert.equal(r4.room.status, 'active');
    assert.equal(r4.room.activeSpeakerRunId, 'run_b');
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T07/T14: Node 乱序事件去重、output.gap 推进连续 ACK、以及备份恢复换 streamId', async () => {
  const { dir, hub, url } = await setupHub();
  try {
    const nodeToken = hub.auth.issueNodeToken('node_test_1', '测试节点');
    const wsUrl = url.replace('http', 'ws') + '/node-ws';
    const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${nodeToken}` } });

    const receivedMsgs: Array<Record<string, unknown>> = [];
    await new Promise<void>((resolve) => {
      ws.on('open', () => {
        ws.send(
          JSON.stringify({
            type: 'node.hello',
            protocolVersion: 1,
            nodeId: 'node_test_1',
            label: '测试节点',
            os: 'win11',
            instanceId: 'inst_1',
            tags: ['test'],
            profiles: [],
            workspaces: [],
            metrics: { freeRamMb: 4096, totalRamMb: 8192, commitUsedRatio: 0.5, cpuPercent: 10, activeHeavyRuns: 0, maxHeavySlots: 1, activeApiRuns: 0, maxApiSlots: 2, admissionState: 'open' },
            pendingCommands: [],
            activeRuns: [],
            heldLeases: [],
          })
        );
      });
      ws.on('message', (raw) => {
        const m = JSON.parse(String(raw)) as Record<string, unknown>;
        receivedMsgs.push(m);
        if (m.type === 'hub.welcome') resolve();
      });
    });

    // 插入一个受管 Run 用于测试乱序 + output.gap
    hub.db.db
      .prepare(
        `INSERT INTO runs (run_id, task_id, node_id, profile_id, profile_version, attempt, execution_identity, status, source_kind, last_source_seq, usage_status, started_at)
         VALUES ('run_gap_1', 'task_gap_1', 'node_test_1', 'mock', '1', 1, 'id', 'running', 'synthetic', 0, 'reported', ?)`
      )
      .run(Date.now());

    // 发送 sourceSeq=1 和 sourceSeq=4（跳过 2..3），ACK 应停在 1 并触发 gap.request
    ws.send(
      JSON.stringify({
        type: 'event.batch',
        runId: 'run_gap_1',
        taskId: 'task_gap_1',
        firstSourceSeq: 1,
        events: [
          { sourceSeq: 1, kind: 'message.delta', body: { text: 'a' }, ts: Date.now() },
          { sourceSeq: 4, kind: 'message.delta', body: { text: 'd' }, ts: Date.now() },
        ],
      })
    );
    await new Promise((r) => setTimeout(r, 120));
    const ack1 = receivedMsgs.find((m) => m.type === 'event.ack');
    assert.equal(ack1?.throughSourceSeq, 1);

    // 上报 2..3 为可证 text_only 缺口 -> ACK 应推进至 4
    ws.send(
      JSON.stringify({
        type: 'output.gap',
        runId: 'run_gap_1',
        taskId: 'task_gap_1',
        fromSourceSeq: 2,
        throughSourceSeq: 3,
        kind: 'text_only',
        reason: '本地文本缓冲达到阈值已按规则裁剪',
      })
    );
    await new Promise((r) => setTimeout(r, 120));
    const lastAck = [...receivedMsgs].reverse().find((m) => m.type === 'event.ack');
    assert.equal(lastAck?.throughSourceSeq, 4);

    // 在线一致性备份与恢复换 streamId
    const backupDir = join(dir, 'backup_verify');
    const bInfo = hub.db.createConsistentBackup(backupDir);
    assert.ok(bInfo.lastGlobalSeq >= 1);
    const oldStream = hub.db.getStreamId();
    const newStream = hub.db.rotateStreamIdAfterRestore();
    assert.notEqual(oldStream, newStream);

    ws.close();
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T15: 双桌面直连对讲室 MCP (AgentRoomStore) 对讲唤醒、共识收敛与文件顾问锁', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cockpit-direct-room-'));
  const storeA = new AgentRoomStore(dir);
  const storeB = new AgentRoomStore(dir);
  try {
    // 1. Antigravity 与 Codex 仅靠同一个中文短名加入同一房间
    const joinA = storeA.joinOrCreateRoom({
      roomName: '界面评审',
      agentName: 'Antigravity',
      model: 'Gemini 4 Neon XHigh',
      topic: '交互评审',
      maxRounds: 3,
    });
    const joinB = storeB.joinOrCreateRoom({
      roomName: '界面评审',
      agentName: 'Codex',
      model: 'GPT-6.2 Astra Ultra',
    });
    assert.equal(joinA.roomId, joinB.roomId);

    // 2. 文件顾问锁防冲突
    const l1 = storeA.handleFileLease({
      action: 'acquire',
      roomRef: '界面评审',
      agentName: 'Antigravity',
      filePath: join(dir, 'layout.ts'),
      reason: '核对布局参数',
    });
    assert.equal(l1.ok, true);
    const l2 = storeB.handleFileLease({
      action: 'acquire',
      roomRef: '界面评审',
      agentName: 'Codex',
      filePath: join(dir, 'layout.ts'),
    });
    assert.equal(l2.ok, false);
    assert.equal(l2.conflict, true);
    storeA.handleFileLease({
      action: 'release',
      roomRef: '界面评审',
      agentName: 'Antigravity',
      filePath: join(dir, 'layout.ts'),
    });

    // 3. Codex 先挂起 room_wait，Antigravity 200ms 后发消息，验证 1 秒内秒醒！
    const waitPromise = storeB.waitForReply({
      roomRef: '界面评审',
      agentName: 'Codex',
      afterCursor: 0,
      timeoutSeconds: 10,
    });
    await new Promise((r) => setTimeout(r, 200));
    const p1 = storeA.postTurn({
      roomRef: '界面评审',
      agentName: 'Antigravity',
      content: '窄屏下的保存按钮会换行，请 Codex 检查交互。',
      signal: 'ASK_PEER',
      model: 'Gemini 4 Neon XHigh',
    });
    assert.equal(p1.shouldStop, false);

    const woken = await waitPromise;
    assert.equal(woken.status, 'received');
    assert.equal((woken.newMessages as Array<{ speaker: string }>)[0]!.speaker, 'Antigravity');

    // 4. 双方达成一致 -> 自动转 consensus 并通知停机
    storeB.postTurn({
      roomRef: '界面评审',
      agentName: 'Codex',
      content: '同意调整，并补一项窄屏检查。',
      signal: 'AGREE',
      model: 'GPT-6.2 Astra Ultra',
    });
    const p3 = storeA.postTurn({
      roomRef: '界面评审',
      agentName: 'Antigravity',
      content: '完全认同，收口定稿。',
      signal: 'AGREE',
      model: 'Gemini 4 Neon XHigh',
    });
    assert.equal(p3.roomStatus, 'consensus');
    assert.equal(p3.shouldStop, true);
  } finally {
    storeA.close();
    storeB.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T16: 群聊三行结论卡自动生成、服务端硬拦 AI 互 @ 派单与防重复派发回执', async () => {
  const { dir, hub, url, cookie, csrfToken } = await setupHub();
  try {
    // 1. 建立 2 人讨论组并达成共识 -> 应自动插入三行结论卡且群聊不锁死
    const opened = hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic: '群内结论卡与执行派单方案',
        question: '验证共识三行结论卡与人类硬权控派单',
        playbook: 'roundtable',
        unsealed: true,
        maxRounds: 3,
        participants: [
          {
            runId: 'grp_anti',
            taskId: 't_grp',
            nodeId: 'local-win11',
            profileId: 'antigravity-acp',
            roleLabel: 'Anti',
            tool: 'antigravity',
            sessionId: 'anti-sess-001',
            sourceSessionId: 'anti-sess-001',
          },
          {
            runId: 'grp_codex',
            taskId: 't_grp',
            nodeId: 'local-win11',
            profileId: 'codex-app-server',
            roleLabel: 'Codex',
            tool: 'codex',
            sessionId: 'codex-sess-001',
            sourceSessionId: 'codex-sess-001',
          },
        ],
      })
    );

    // 即使 AI 发言里自己写「@Codex 执行部署」，也绝不触发派单
    hub.rooms.recordTurn({
      roomId: opened.room.roomId,
      speakerRunId: 'grp_anti',
      speakerLabel: 'Anti',
      nodeId: 'local-win11',
      artifactRevision: 'v1',
      content: '方案已对齐，下一步请交付原通道落地。@Codex 执行部署测试',
      signal: 'AGREE',
    });
    const r2 = hub.rooms.recordTurn({
      roomId: opened.room.roomId,
      speakerRunId: 'grp_codex',
      speakerLabel: 'Codex',
      nodeId: 'local-win11',
      artifactRevision: 'v1',
      content: '同意该方案，下一步直接按结论卡落地并回填回执。',
      signal: 'AGREE',
    });
    assert.equal(r2.room.status, 'consensus');

    const turnsAfterConsensus = hub.rooms.getTurns(opened.room.roomId);
    const conclusionTurn = turnsAfterConsensus.find((t) => t.meta?.cardType === 'conclusion_card');
    assert.ok(conclusionTurn, '达成共识后应自动生成三行结论卡');
    assert.ok(conclusionTurn!.meta?.conclusionCard?.decided, '结论卡应含「已决定」');
    assert.ok(conclusionTurn!.meta?.conclusionCard?.unresolved, '结论卡应含「未解决」');
    assert.ok(conclusionTurn!.meta?.conclusionCard?.nextStep, '结论卡应含「下一步」');
    assert.equal(
      turnsAfterConsensus.some((t) => t.meta?.cardType === 'dispatch_receipt'),
      false,
      'AI 发言里互 @ 执行绝不能触发派单'
    );

    // 2. MCP / AI 身份调用 POST /api/rooms/:id/dispatch 必须被服务端硬拦 403
    const mcpToken = hub.auth.issueMcpToken('mcp:brain-test', ['read', 'propose']);
    const mcpRes = await fetch(`${url}/api/rooms/${opened.room.roomId}/dispatch`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${mcpToken}`,
      },
      body: JSON.stringify({ targetRunId: 'grp_anti', instruction: '试图越权派单' }),
    });
    assert.equal(mcpRes.status, 403);

    // 3. 人类操作者可派单（带同 dispatchId 幂等不重复派发）
    const disp1 = await fetch(`${url}/api/rooms/${opened.room.roomId}/dispatch`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Origin: url,
        Cookie: cookie,
        'X-Cockpit-Csrf': csrfToken,
      },
      body: JSON.stringify({
        targetRunId: 'grp_anti',
        instruction: '执行方案并验证单测',
        dispatchId: 'disp_idem_test_1',
      }),
    });
    assert.equal(disp1.status, 200);
    const disp1Body = (await disp1.json()) as { duplicate?: boolean; turn: { meta?: { cardType?: string; dispatchReceipt?: { dispatchId: string; status: string } } } };
    assert.equal(disp1Body.turn.meta?.cardType, 'dispatch_receipt');
    assert.equal(disp1Body.turn.meta?.dispatchReceipt?.dispatchId, 'disp_idem_test_1');

    // 同 dispatchId 再次请求应幂等返回不重复派发
    const dispDup = await fetch(`${url}/api/rooms/${opened.room.roomId}/dispatch`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Origin: url,
        Cookie: cookie,
        'X-Cockpit-Csrf': csrfToken,
      },
      body: JSON.stringify({
        targetRunId: 'grp_anti',
        instruction: '执行方案并验证单测',
        dispatchId: 'disp_idem_test_1',
      }),
    });
    assert.equal(dispDup.status, 200);
    const dispDupBody = (await dispDup.json()) as { duplicate?: boolean };
    assert.equal(dispDupBody.duplicate, true);
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeRoomParticipants(count: 2 | 3) {
  const base = [
    {
      runId: 'slot_codex',
      taskId: 't_v12',
      nodeId: 'local-win11',
      profileId: 'codex-app-server',
      roleLabel: 'Codex 主会话',
      tool: 'codex' as const,
      sessionId: 'codex-s1',
      sourceSessionId: 'codex-s1',
      sessionTitle: 'Codex 方案评审原对话',
    },
    {
      runId: 'slot_anti',
      taskId: 't_v12',
      nodeId: 'local-win11',
      profileId: 'antigravity-acp',
      roleLabel: 'Anti 主会话',
      tool: 'antigravity' as const,
      sessionId: 'anti-s2',
      sourceSessionId: 'anti-s2',
      sessionTitle: 'Anti 架构设计原对话',
    },
    {
      runId: 'slot_dsh',
      taskId: 't_v12',
      nodeId: 'local-win11',
      profileId: 'dsh-deepseek-flash',
      roleLabel: 'DSH 审查会话',
      tool: 'dsh' as const,
      sessionId: 'dsh-s3',
      sourceSessionId: 'dsh-s3',
      sessionTitle: 'DSH 质检原对话',
    },
  ];
  return base.slice(0, count);
}

test('T17-1: 第4轮总结超时 -> 第5轮改方案升V2 -> 旧总结迟到仅补折叠卡、V1票作废', async () => {
  const { dir, hub } = await setupHub();
  try {
    const opened = hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic: '封版状态机评审',
        question: '初版方案 V1：默认单锁关群',
        playbook: 'roundtable',
        unsealed: true,
        maxRounds: 4,
        participants: makeRoomParticipants(2),
      })
    );
    const rid = opened.room.roomId;

    // 推进到第 4 轮达成 V1 共识（延迟关群交由主持总结）
    hub.rooms.recordTurn({ roomId: rid, speakerRunId: 'slot_codex', speakerLabel: '① Codex｜主持', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '第1轮抛砖引玉', signal: 'ASK_PEER' });
    hub.rooms.recordTurn({ roomId: rid, speakerRunId: 'slot_anti', speakerLabel: '② Anti', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '第1轮提出异议', signal: 'ASK_PEER' });
    hub.rooms.recordTurn({ roomId: rid, speakerRunId: 'slot_codex', speakerLabel: '① Codex｜主持', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '第2轮修订细节', signal: 'ASK_PEER' });
    hub.rooms.recordTurn({ roomId: rid, speakerRunId: 'slot_anti', speakerLabel: '② Anti', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '第2轮继续核对', signal: 'ASK_PEER' });
    hub.rooms.recordTurn({ roomId: rid, speakerRunId: 'slot_codex', speakerLabel: '① Codex｜主持', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '第3轮补充边界', signal: 'ASK_PEER' });
    hub.rooms.recordTurn({ roomId: rid, speakerRunId: 'slot_anti', speakerLabel: '② Anti', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '第3轮准备收敛', signal: 'ASK_PEER' });
    hub.rooms.recordTurn({ roomId: rid, speakerRunId: 'slot_codex', speakerLabel: '① Codex｜主持', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '第4轮同意 V1', signal: 'AGREE', deferCloseForHostSummary: true });
    const r4 = hub.rooms.recordTurn({ roomId: rid, speakerRunId: 'slot_anti', speakerLabel: '② Anti', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '第4轮也同意 V1', signal: 'AGREE', deferCloseForHostSummary: true });
    assert.equal(r4.readyForHostSummary, 'consensus');
    assert.equal(r4.room.currentRound, 4);

    // 1. 发起第 4 轮主持总结并模拟超时 -> 先展示已录要点并标「主持总结待补」
    const wmV1 = hub.rooms.beginHostSummary(rid);
    const timeoutRes = hub.rooms.recordHostSummaryTimeout({ roomId: rid, watermark: wmV1, triggerReason: 'consensus' });
    assert.equal(timeoutRes.room.statusBanner, '主持总结待补');
    assert.equal(timeoutRes.room.pinnedSummary?.stopReasonLabel, '主持总结待补');
    assert.equal(timeoutRes.turn.meta?.cardType, 'host_timeout_fallback');

    // 2. 确定性版本规则：正文不变沿用原 V1；基于旧 baseVersion 编辑报 409；改正文升 V2（进入第 5 轮）
    const unchanged = hub.rooms.updateProposal({
      roomId: rid,
      proposalText: '初版方案 V1：默认单锁关群',
      baseVersion: 1,
      actorKind: 'human',
      actorLabel: '你（操作者）',
    });
    assert.equal(unchanged.changed, false);
    assert.equal(unchanged.room.proposalVersion, 1);

    const v2 = hub.rooms.updateProposal({
      roomId: rid,
      proposalText: '修订方案 V2：正交标题锁 + 共识水位线单事务原子关群',
      baseVersion: 1,
      actorKind: 'human',
      actorLabel: '你（操作者）',
    });
    assert.equal(v2.changed, true);
    assert.equal(v2.room.proposalVersion, 2);
    assert.equal(v2.room.statusBanner, 'V2 待表态');

    // 基于旧版 V1 再次编辑必须抛 409 冲突
    assert.throws(
      () =>
        hub.rooms.updateProposal({
          roomId: rid,
          proposalText: '过期客户端提交的编辑',
          baseVersion: 1,
          actorKind: 'human',
          actorLabel: '你（操作者）',
        }),
      (err: unknown) => (err as Error & { statusCode?: number }).statusCode === 409
    );

    // 3. 第 4 轮旧总结迟到提交 -> 必须被拦停：仅补 stale_summary 折叠历史卡，不覆顶、不关群，V1 票已作废！
    const lateCommit = hub.rooms.commitHostSummary({
      roomId: rid,
      watermark: wmV1,
      triggerReason: 'consensus',
      suggestedTitle: '旧 V1 自动标题',
      decided: '旧 V1 结论',
      dissent: '无',
      nextStep: '旧 V1 下一步',
    });
    assert.equal(lateCommit.committed, false);
    assert.equal(lateCommit.turn.meta?.cardType, 'stale_summary');
    assert.equal(lateCommit.room.status, 'active');
    assert.equal(lateCommit.room.statusBanner, 'V2 待表态');
    assert.notEqual(lateCommit.room.pinnedSummary?.decided, '旧 V1 结论');
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T17-2: V2 已发、V1 最后同意票迟到 -> 仅入 V1 历史，群顶仍显「V2 待表态」', async () => {
  const { dir, hub } = await setupHub();
  try {
    const opened = hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic: '版本迟到票隔离验证',
        question: '提案正文 V1',
        playbook: 'roundtable',
        unsealed: true,
        maxRounds: 4,
        participants: makeRoomParticipants(2),
      })
    );
    const rid = opened.room.roomId;

    // 成员 ① 先同意了 V1
    hub.rooms.recordTurn({
      roomId: rid,
      speakerRunId: 'slot_codex',
      speakerLabel: '① Codex｜主持',
      nodeId: 'local-win11',
      artifactRevision: 'v1',
      proposalVersion: 1,
      content: '同意 V1',
      signal: 'AGREE',
    });

    // 人类升级提案为 V2
    const v2 = hub.rooms.updateProposal({
      roomId: rid,
      proposalText: '提案正文 V2（补充安全锁）',
      baseVersion: 1,
      actorKind: 'human',
      actorLabel: '你（操作者）',
    });
    assert.equal(v2.room.proposalVersion, 2);
    assert.equal(v2.room.statusBanner, 'V2 待表态');

    // 成员 ② 针对旧版 V1 的最后一张同意票迟到抵达
    const lateVote = hub.rooms.recordTurn({
      roomId: rid,
      speakerRunId: 'slot_anti',
      speakerLabel: '② Anti',
      nodeId: 'local-win11',
      artifactRevision: 'v1',
      proposalVersion: 1,
      content: '迟到的 V1 同意票',
      signal: 'AGREE',
    });
    assert.equal(lateVote.turn.meta?.staleVote, true);
    assert.equal(lateVote.turn.artifactRevision, 'v1');
    assert.equal(lateVote.room.proposalVersion, 2);
    assert.equal(lateVote.room.status, 'active');
    assert.equal(lateVote.room.statusBanner, 'V2 待表态');
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T17-3: 主持换回原人 A(T1)->B(T2)->A(T3)，T1 迟到总结防 ABA 不覆顶', async () => {
  const { dir, hub } = await setupHub();
  try {
    const opened = hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic: '主持任期 ABA 防护',
        question: '验证换主持再换回原人后的旧任期隔离',
        playbook: 'roundtable',
        unsealed: true,
        maxRounds: 4,
        participants: makeRoomParticipants(2),
      })
    );
    const rid = opened.room.roomId;
    assert.equal(opened.room.hostRunId, 'slot_codex');
    assert.equal(opened.room.hostTerm, 1);

    // 双方达成 V1 共识（延迟关群）
    hub.rooms.recordTurn({ roomId: rid, speakerRunId: 'slot_codex', speakerLabel: '① Codex｜主持', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '同意', signal: 'AGREE', deferCloseForHostSummary: true });
    hub.rooms.recordTurn({ roomId: rid, speakerRunId: 'slot_anti', speakerLabel: '② Anti', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '同意', signal: 'AGREE', deferCloseForHostSummary: true });

    // A(T1) 开始写总结，抓拍水位线 hostTerm=1
    const wmT1 = hub.rooms.beginHostSummary(rid);
    assert.equal(wmT1.hostTerm, 1);

    // 切换主持 A(T1) -> B(T2) -> A(T3)
    const t2 = hub.rooms.changeHost({ roomId: rid, newHostRunId: 'slot_anti' });
    assert.equal(t2.room.hostRunId, 'slot_anti');
    assert.equal(t2.room.hostTerm, 2);
    const t3 = hub.rooms.changeHost({ roomId: rid, newHostRunId: 'slot_codex' });
    assert.equal(t3.room.hostRunId, 'slot_codex');
    assert.equal(t3.room.hostTerm, 3);

    // T1 的迟到总结试图提交 -> 虽当前主持仍是 A，但 hostTerm=1 != 3，必须被拦停！
    const res = hub.rooms.commitHostSummary({
      roomId: rid,
      watermark: wmT1,
      triggerReason: 'consensus',
      suggestedTitle: 'T1 迟到标题',
      decided: 'T1 旧任期结论',
      dissent: '无',
      nextStep: 'T1 下一步',
    });
    assert.equal(res.committed, false);
    assert.match(res.staleReason ?? '', /主持任期|ABA/);
    assert.equal(res.turn.meta?.cardType, 'stale_summary');
    assert.equal(res.room.status, 'active');
    assert.equal(res.room.pinnedSummary, undefined);
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T17-4: 掉线不缩分母，分开验证「未表态掉线」与「已反对掉线且保留反对原话」', async () => {
  const { dir, hub } = await setupHub();
  try {
    // 子场景 A：未表态掉线 -> 显「2/3，待回应（离线）」
    const roomA = hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic: '3人群未表态掉线场景',
        question: '验证未表态掉线不缩分母',
        playbook: 'roundtable',
        unsealed: true,
        maxRounds: 4,
        participants: makeRoomParticipants(3),
      })
    ).room;
    hub.rooms.recordTurn({ roomId: roomA.roomId, speakerRunId: 'slot_codex', speakerLabel: '① Codex｜主持', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '同意方案', signal: 'AGREE' });
    hub.rooms.recordTurn({ roomId: roomA.roomId, speakerRunId: 'slot_anti', speakerLabel: '② Anti', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '同意方案', signal: 'AGREE' });
    const offA = hub.rooms.setParticipantOnline({ roomId: roomA.roomId, runId: 'slot_dsh', online: false });
    assert.equal(offA.room.memberVer, 1, '掉线绝不更新 memberVer');
    assert.equal(offA.room.status, 'active', '掉线绝不缩分母凑成 2/2 关群');
    assert.equal(offA.room.statusBanner, '2/3，待回应（离线）');

    // 子场景 B：已反对掉线 -> 显「2 人同意、1 人有异议（离线）」且保留反对原话
    const roomB = hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic: '3人群已反对掉线场景',
        question: '验证已反对掉线保留反对原话',
        playbook: 'roundtable',
        unsealed: true,
        maxRounds: 4,
        participants: makeRoomParticipants(3),
      })
    ).room;
    const objectionTurn = hub.rooms.recordTurn({
      roomId: roomB.roomId,
      speakerRunId: 'slot_dsh',
      speakerLabel: '③ DSH',
      nodeId: 'local-win11',
      artifactRevision: 'v1',
      proposalVersion: 1,
      content: '反对直接删旧表，必须先做无损迁移！',
      openQuestion: '反对直接删旧表，必须先做无损迁移！',
      signal: 'ASK_PEER',
    });
    hub.rooms.recordTurn({ roomId: roomB.roomId, speakerRunId: 'slot_codex', speakerLabel: '① Codex｜主持', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '同意方案', signal: 'AGREE' });
    hub.rooms.recordTurn({ roomId: roomB.roomId, speakerRunId: 'slot_anti', speakerLabel: '② Anti', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '同意方案', signal: 'AGREE' });
    const offB = hub.rooms.setParticipantOnline({ roomId: roomB.roomId, runId: 'slot_dsh', online: false });
    assert.equal(offB.room.status, 'active');
    assert.equal(offB.room.statusBanner, '2 人同意、1 人有异议（离线）');
    assert.equal(offB.room.statusLinkTurnId, objectionTurn.turn.turnId);
    assert.ok(
      offB.room.dissentNotes.some((n) => n.includes('反对直接删旧表，必须先做无损迁移！')),
      '必须保留离线成员的反对原话'
    );
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T17-5: 2/2 写总结期间第 3 人入群（memberVer+1），旧总结被拦停关群，群顶显「2/3，新成员待表态」', async () => {
  const { dir, hub } = await setupHub();
  try {
    const opened = hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic: '总结期间新成员入群拦截',
        question: '验证 memberVer 阻断旧总结关群',
        playbook: 'roundtable',
        unsealed: true,
        maxRounds: 4,
        participants: makeRoomParticipants(2),
      })
    );
    const rid = opened.room.roomId;
    hub.rooms.recordTurn({ roomId: rid, speakerRunId: 'slot_codex', speakerLabel: '① Codex｜主持', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '同意', signal: 'AGREE', deferCloseForHostSummary: true });
    hub.rooms.recordTurn({ roomId: rid, speakerRunId: 'slot_anti', speakerLabel: '② Anti', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '同意', signal: 'AGREE', deferCloseForHostSummary: true });

    const wm = hub.rooms.beginHostSummary(rid);
    assert.equal(wm.memberVer, 1);

    // 写总结期间第 3 人入群 -> memberVer+1
    const added = hub.rooms.addParticipant({
      roomId: rid,
      participant: makeRoomParticipants(3)[2]!,
    });
    assert.equal(added.room.memberVer, 2);
    assert.equal(added.room.participants[2]?.seatNumber, 3);
    assert.equal(added.room.statusBanner, '2/3，新成员待表态');

    // 旧总结返回试图提交 -> 被服务端拦截，不置顶、不关群
    const res = hub.rooms.commitHostSummary({
      roomId: rid,
      watermark: wm,
      triggerReason: 'consensus',
      suggestedTitle: '2人总结旧标题',
      decided: '2人旧共识',
      dissent: '无',
      nextStep: '立即上线',
    });
    assert.equal(res.committed, false);
    assert.match(res.staleReason ?? '', /成员名单已变更/);
    assert.equal(res.turn.meta?.cardType, 'stale_summary');
    assert.equal(res.room.status, 'active');
    assert.equal(res.room.statusBanner, '2/3，新成员待表态');
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T17-6: 撤票后旧总结迟到（拦截+群顶显撤票与原话链接）vs 仅改群名（保留手改名且总结照常发布）', async () => {
  const { dir, hub } = await setupHub();
  try {
    // 对照 A：撤票后旧总结迟到
    const roomA = hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic: '撤票拦停验证',
        question: '验证撤票拦截迟到旧总结',
        playbook: 'roundtable',
        unsealed: true,
        maxRounds: 4,
        participants: makeRoomParticipants(2),
      })
    ).room;
    hub.rooms.recordTurn({ roomId: roomA.roomId, speakerRunId: 'slot_codex', speakerLabel: '① Codex｜主持', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '同意', signal: 'AGREE', deferCloseForHostSummary: true });
    hub.rooms.recordTurn({ roomId: roomA.roomId, speakerRunId: 'slot_anti', speakerLabel: '② Anti', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '同意', signal: 'AGREE', deferCloseForHostSummary: true });
    const wmA = hub.rooms.beginHostSummary(roomA.roomId);

    const wd = hub.rooms.withdrawAgreement({
      roomId: roomA.roomId,
      speakerRunId: 'slot_anti',
      reason: '发现边界遗漏，撤回同意',
    });
    assert.equal(wd.room.statusBanner, '② 已撤回同意');
    assert.equal(wd.room.statusLinkTurnId, wd.turn.turnId);

    const lateA = hub.rooms.commitHostSummary({
      roomId: roomA.roomId,
      watermark: wmA,
      triggerReason: 'consensus',
      suggestedTitle: '旧共识标题',
      decided: '旧共识结论',
      dissent: '无',
      nextStep: '旧下一步',
    });
    assert.equal(lateA.committed, false);
    assert.equal(lateA.turn.meta?.cardType, 'stale_summary');
    assert.equal(lateA.room.status, 'active');
    assert.equal(lateA.room.pinnedSummary, undefined);
    assert.equal(lateA.room.statusBanner, '② 已撤回同意');
    assert.equal(lateA.room.statusLinkTurnId, wd.turn.turnId);
    assert.equal(lateA.room.statusLinkShortId, wd.turn.shortId);

    // 对照 B：总结期间仅手改群名 -> 保留手改名且总结正文照常置顶发布并关群（正交标题锁！）
    const roomB = hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic: '初始自动群名',
        question: '验证正交标题锁不阻断总结发布',
        playbook: 'roundtable',
        unsealed: true,
        maxRounds: 4,
        participants: makeRoomParticipants(2),
      })
    ).room;
    hub.rooms.recordTurn({ roomId: roomB.roomId, speakerRunId: 'slot_codex', speakerLabel: '① Codex｜主持', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '同意', signal: 'AGREE', deferCloseForHostSummary: true });
    hub.rooms.recordTurn({ roomId: roomB.roomId, speakerRunId: 'slot_anti', speakerLabel: '② Anti', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '同意', signal: 'AGREE', deferCloseForHostSummary: true });
    const wmB = hub.rooms.beginHostSummary(roomB.roomId);

    // 人类在总结期间仅手改群名
    const renamed = hub.rooms.renameRoomTitle({ roomId: roomB.roomId, mode: 'manual', title: '老板钦定正式群名' });
    assert.equal(renamed.room.titleMode, 'manual');
    assert.equal(renamed.room.topic, '老板钦定正式群名');

    // 主持总结提交 -> 必须照常置顶并关群，同时绝不覆盖手改群名！
    const commitB = hub.rooms.commitHostSummary({
      roomId: roomB.roomId,
      watermark: wmB,
      triggerReason: 'consensus',
      suggestedTitle: '主持自动拟定的标题',
      decided: '采用正交标题锁 + 共识水位线',
      dissent: '无',
      nextStep: '发版验收',
    });
    assert.equal(commitB.committed, true);
    assert.equal(commitB.titleApplied, false, '手改群名被锁定时，自动标题不得覆盖');
    assert.equal(commitB.room.topic, '老板钦定正式群名');
    assert.equal(commitB.room.status, 'consensus');
    assert.equal(commitB.room.statusBanner, '全员同意');
    assert.equal(commitB.room.pinnedSummary?.decided, '采用正交标题锁 + 共识水位线');
    assert.equal(commitB.room.pinnedSummary?.watermarkShortId, wmB.watermarkShortId);

    // 验证「恢复自动命名」开关
    const restored = hub.rooms.renameRoomTitle({ roomId: roomB.roomId, mode: 'auto_restore' });
    assert.equal(restored.room.titleMode, 'auto');
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T18: 严格尾行信号解析、3轮传话裁剪+未决异议置顶、普通追问不升V与双开DSH原子防重领单', async () => {
  const { dir, hub, url, cookie, csrfToken } = await setupHub();
  try {
    // 1. 信号解析绝不取正文首个标记，只认最后独立一行
    const s1 = parseDialogueSignalFromReply('我不同意你正文里提到的 [SIGNAL: AGREE] 写法，还有边界没对齐。\n[SIGNAL: ASK_PEER]\n  ');
    assert.equal(s1.signal, 'ASK_PEER');
    assert.ok(s1.cleanText.includes('[SIGNAL: AGREE]'));
    const s2 = parseDialogueSignalFromReply('正文末尾混在一起写不算 [SIGNAL: AGREE]');
    assert.equal(s2.signal, 'ASK_PEER');
    const s3 = parseDialogueSignalFromReply('全面赞同新版方案。\n[SIGNAL: AGREE]');
    assert.equal(s3.signal, 'AGREE');

    // 2. 3轮裁剪 + 置顶未决异议表（附 M 号）+ 被引用更早原句片段 + 普通追问不升 V
    const opened = hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic: '长上下文裁剪与引用传话',
        question: '验证仅全量传近 3 轮 + 未决异议置顶',
        playbook: 'roundtable',
        unsealed: true,
        maxRounds: 8,
        participants: makeRoomParticipants(2),
      })
    );
    const rid = opened.room.roomId;
    const m1 = hub.rooms.recordTurn({ roomId: rid, speakerRunId: 'slot_codex', speakerLabel: '① Codex｜主持', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '第1轮最早核心假设：采用双锁结构。', signal: 'ASK_PEER' }).turn;
    hub.rooms.recordTurn({ roomId: rid, speakerRunId: 'slot_anti', speakerLabel: '② Anti', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '第1轮补充异议：需要明确掉线分母规则。', openQuestion: '掉线分母怎么算？', signal: 'ASK_PEER' });
    hub.rooms.recordTurn({ roomId: rid, speakerRunId: 'slot_codex', speakerLabel: '① Codex｜主持', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '第2轮补充说明', signal: 'ASK_PEER' });
    hub.rooms.recordTurn({ roomId: rid, speakerRunId: 'slot_anti', speakerLabel: '② Anti', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '第2轮回应', signal: 'ASK_PEER' });
    hub.rooms.recordTurn({ roomId: rid, speakerRunId: 'slot_codex', speakerLabel: '① Codex｜主持', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '第3轮推进', signal: 'ASK_PEER' });
    hub.rooms.recordTurn({ roomId: rid, speakerRunId: 'slot_anti', speakerLabel: '② Anti', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '第3轮推进', signal: 'ASK_PEER' });
    hub.rooms.recordTurn({ roomId: rid, speakerRunId: 'slot_codex', speakerLabel: '① Codex｜主持', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '第4轮确认细节并同意', signal: 'AGREE' });
    hub.rooms.recordTurn({
      roomId: rid,
      speakerRunId: 'slot_anti',
      speakerLabel: '② Anti',
      nodeId: 'local-win11',
      replyToTurnId: m1.turnId,
      artifactRevision: 'v1',
      proposalVersion: 1,
      content: '第4轮引用最早 M1 再追问一句。',
      signal: 'ASK_PEER',
    });

    // 人类普通追问插话 -> 挂待答队列，绝不升 V，保留已有同意票！
    const afterAsk = hub.db.transaction(() =>
      hub.rooms.applyRoomActionInTx({
        roomId: rid,
        action: 'intervene',
        actorId: 'human:owner',
        actorLabel: '你（操作者）',
        text: '补充问一下：超时时间设为几秒？',
        replyToTurnId: m1.turnId,
      })
    );
    assert.equal(afterAsk.room.proposalVersion, 1, '普通追问不得升 V');
    assert.ok((afterAsk.room.pendingQuestions?.length ?? 0) >= 1, '普通追问应挂入待答队列');

    const prompt = buildAutoDialoguePrompt({
      room: afterAsk.room,
      speakerLabel: '① Codex｜主持',
      peerLabel: '② Anti',
      historyTurns: hub.rooms.getTurns(rid),
    });
    assert.ok(prompt.includes('未决异议') || prompt.includes('待答'), '传话必须置顶未决异议/待答表');
    assert.ok(prompt.includes(m1.shortId!), '传话必须附带被引用更早原句的 M 号与片段');
    assert.ok(prompt.includes('折叠摘要'), '更早轮次必须走折叠摘要防拖慢');

    const claimRoom = hub.db.transaction(() => hub.rooms.openRoomInTx({ topic: '有效 DSH 领单', question: '防重', playbook: 'roundtable', unsealed: true, participants: [makeRoomParticipants(3)[2]!, makeRoomParticipants(3)[0]!] })).room;
    // 3. 并发双开工作台领单防重：同一 (roomId, revision, speakerRunId) 并发打两次，恰好 1 个 claimed=true、1 个 claimed=false
    const [c1, c2] = await Promise.all([
      fetch(`${url}/api/rooms/${claimRoom.roomId}/claim-dsh-turn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: url, Cookie: cookie, 'X-Cockpit-Csrf': csrfToken },
        body: JSON.stringify({ revision: claimRoom.revision, speakerRunId: claimRoom.activeSpeakerRunId }),
      }).then((r) => r.json() as Promise<{ claimed: boolean }>),
      fetch(`${url}/api/rooms/${claimRoom.roomId}/claim-dsh-turn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: url, Cookie: cookie, 'X-Cockpit-Csrf': csrfToken },
        body: JSON.stringify({ revision: claimRoom.revision, speakerRunId: claimRoom.activeSpeakerRunId }),
      }).then((r) => r.json() as Promise<{ claimed: boolean }>),
    ]);
    assert.equal([c1.claimed, c2.claimed].filter(Boolean).length, 1, '双开工作台同一轮必须且仅允许 1 次领单成功');
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T19: 群聊成员在线离线切换 API 与会话转发附带文件（路径 + 内联文本）', async () => {
  const { dir, hub, url, cookie, csrfToken } = await setupHub();
  try {
    const opened = hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic: '在线离线与文件转发验收',
        question: '验证成员在线切换与文件附件转发',
        playbook: 'roundtable',
        unsealed: true,
        maxRounds: 4,
        participants: makeRoomParticipants(2),
      })
    );
    const rid = opened.room.roomId;

    // 1. POST /api/rooms/:id/online 标记离线 -> 恢复在线
    const offRes = await fetch(`${url}/api/rooms/${rid}/online`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url, Cookie: cookie, 'X-Cockpit-Csrf': csrfToken },
      body: JSON.stringify({ runId: 'slot_anti', online: false }),
    });
    assert.equal(offRes.status, 200);
    const offJson = (await offRes.json()) as { ok: boolean; room: { participants: Array<{ runId: string; online?: boolean }> } };
    assert.equal(offJson.ok, true);
    assert.equal(offJson.room.participants.find((p) => p.runId === 'slot_anti')?.online, false);

    const onRes = await fetch(`${url}/api/rooms/${rid}/online`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url, Cookie: cookie, 'X-Cockpit-Csrf': csrfToken },
      body: JSON.stringify({ runId: 'slot_anti', online: true }),
    });
    assert.equal(onRes.status, 200);
    const onJson = (await onRes.json()) as { ok: boolean; room: { participants: Array<{ runId: string; online?: boolean }> } };
    assert.equal(onJson.room.participants.find((p) => p.runId === 'slot_anti')?.online, true);

    // 2. POST /api/sessions/forward 携带路径附件与内联文本附件
    let capturedMessage = '';
    (hub as unknown as { callNodeRpc: (nodeId: string, method: string, params: Record<string, unknown>) => Promise<unknown> }).callNodeRpc =
      async (_nodeId, method, params) => {
        if (method === 'sessions.send') {
          capturedMessage = String(params.message ?? '');
          return { sessionId: 'sess_target_1', reply: '已收到文件并阅读完成' };
        }
        return {};
      };

    const fwdRes = await fetch(`${url}/api/sessions/forward`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url, Cookie: cookie, 'X-Cockpit-Csrf': csrfToken },
      body: JSON.stringify({
        fromNodeId: 'local-win11',
        fromTool: 'antigravity',
        fromSessionId: 'src_1',
        toNodeId: 'local-win11',
        toTool: 'codex',
        toSessionId: 'dst_1',
        explicitText: '请结合附件核对接口定义',
        instruction: '转发给你继续落地',
        attachments: [
          { name: 'design.md', path: 'C:\\demo\\design.md' },
          { name: 'config.json', content: '{"mode":"strict"}', sizeBytes: 17 },
        ],
      }),
    });
    assert.equal(fwdRes.status, 200);
    const fwdJson = (await fwdRes.json()) as { attachmentCount?: number; sessionId?: string };
    assert.equal(fwdJson.attachmentCount, 2);
    assert.equal(fwdJson.sessionId, 'sess_target_1');
    assert.ok(capturedMessage.includes('【附带文件（同机可直接读取）】'));
    assert.ok(capturedMessage.includes('C:\\demo\\design.md'));
    assert.ok(capturedMessage.includes('【附带文件内容：config.json】'));
    assert.ok(capturedMessage.includes('{"mode":"strict"}'));
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T20: 工作室全链路实测闭环（并行交付/退回再验/旧版验收迟到/阶段阻塞/无环替换与旧件迟到留档/上游换版闭包拦截/联测仅启一次与唯一终报）', async () => {
  const { dir, hub, url, cookie, csrfToken } = await setupHub();
  const repoDir = join(dir, 'repo-demo');
  mkdirSync(join(repoDir, 'wt-backend'), { recursive: true });
  mkdirSync(join(repoDir, 'wt-frontend'), { recursive: true });
  mkdirSync(join(repoDir, 'wt-docs'), { recursive: true });

  const hdrs = {
    'Content-Type': 'application/json',
    Origin: url,
    Cookie: cookie,
    'X-Cockpit-Csrf': csrfToken,
  };

  try {
    const opened = hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic: '工作室首版实测验收群',
        question: '验证全链路闭环',
        playbook: 'roundtable',
        unsealed: true,
        maxRounds: 4,
        participants: makeRoomParticipants(3),
      })
    );
    const rid = opened.room.roomId;

    // 1. 「开始协作」开启工作室：两人同仓各自独立 worktree 并行 + 1 张独立无关卡
    const startRes = await fetch(`${url}/api/rooms/${rid}/studio/start`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        title: '首版全链路实测工作室',
        integratorRunId: 'slot_codex',
        tasks: [
          {
            title: '后端错误码契约实现',
            deliverable: 'api-contract.json 与错误码实现',
            ownerRunId: 'slot_codex',
            reviewerRunId: 'slot_dsh',
            authScope: {
              allowWrite: [join(repoDir, 'wt-backend')],
              allowCmd: [],
              worktreePath: join(repoDir, 'wt-backend'),
              branch: 'studio/wt-backend',
            },
          },
          {
            title: '前端页面与联调对接',
            deliverable: 'ui-board.tsx 与联调校验',
            ownerRunId: 'slot_anti',
            reviewerRunId: 'slot_dsh',
            authScope: {
              allowWrite: [join(repoDir, 'wt-frontend')],
              allowCmd: [],
              worktreePath: join(repoDir, 'wt-frontend'),
              branch: 'studio/wt-frontend',
            },
          },
          {
            title: '独立部署说明文档',
            deliverable: 'deploy.md',
            ownerRunId: 'slot_dsh',
            reviewerRunId: 'slot_codex',
            authScope: {
              allowWrite: [join(repoDir, 'wt-docs')],
              allowCmd: [],
              worktreePath: join(repoDir, 'wt-docs'),
              branch: 'studio/wt-docs',
            },
          },
        ],
      }),
    });
    assert.equal(startRes.status, 200);
    const started = (await startRes.json()) as {
      group: { groupId: string; status: string };
      tasks: Array<{ taskId: string; title: string; displayStatus: string; blocked: boolean }>;
    };
    const groupId = started.group.groupId;
    const tBackend = started.tasks[0]!;
    const tFrontend = started.tasks[1]!;
    const tDocs = started.tasks[2]!;
    assert.equal(started.tasks.length, 3);

    // 2. 前端卡同卡发起：1 条普通提问 + 2 件联测阶段必需协件（开发阶段绝不过早阻塞！）
    const qRes = await fetch(`${url}/api/rooms/${rid}/studio/tasks/${tFrontend.taskId}/requests`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        kind: 'question',
        fromRunId: 'slot_anti',
        fromLabel: '② Anti',
        toRunId: 'slot_codex',
        toLabel: '① Codex｜主持',
        need: '参数校验失败返回 400 还是 409？',
      }),
    });
    assert.equal(qRes.status, 200);
    const qJson = (await qRes.json()) as { request: { requestId: string }; task: { blocked: boolean; dependsOn: unknown[] } };
    assert.equal(qJson.task.blocked, false);

    // 后端直接引用答一句，留在卡内，不进 depends_on、永不阻塞
    const qAnsRes = await fetch(
      `${url}/api/rooms/${rid}/studio/tasks/${tFrontend.taskId}/requests/${qJson.request.requestId}/respond`,
      {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ actorRunId: 'slot_codex', actorLabel: '① Codex｜主持', answerText: '参数缺漏统一返回 400，状态冲突返回 409。' }),
      }
    );
    assert.equal(qAnsRes.status, 200);
    const qAnsJson = (await qAnsRes.json()) as { task: { dependsOn: unknown[]; blocked: boolean } };
    assert.equal(qAnsJson.task.dependsOn.length, 0, '普通提问永不进 depends_on 闭包');

    // 前端提前索取 2 件联测必需协件：错误响应样例(reqErrV1) + 接口 Schema(reqSchema)
    const reqErr1Res = await fetch(`${url}/api/rooms/${rid}/studio/tasks/${tFrontend.taskId}/requests`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        kind: 'artifact_request',
        fromRunId: 'slot_anti',
        fromLabel: '② Anti',
        toRunId: 'slot_codex',
        toLabel: '① Codex｜主持',
        need: '错误响应样例',
        neededAtStep: 'integration_review',
        required: true,
      }),
    });
    const reqErr1 = ((await reqErr1Res.json()) as { request: { requestId: string } }).request;

    const reqSchemaRes = await fetch(`${url}/api/rooms/${rid}/studio/tasks/${tFrontend.taskId}/requests`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        kind: 'artifact_request',
        fromRunId: 'slot_anti',
        fromLabel: '② Anti',
        toRunId: 'slot_codex',
        toLabel: '① Codex｜主持',
        need: '字段 Schema 样例',
        neededAtStep: 'integration_review',
        required: true,
      }),
    });
    const reqSchemaJson = (await reqSchemaRes.json()) as {
      request: { requestId: string };
      task: { blocked: boolean; displayStatus: string; pendingMissingCount: number; pendingMissingSummary?: string };
    };
    const reqSchema = reqSchemaJson.request;
    assert.equal(reqSchemaJson.task.blocked, false, '开发阶段缺联测必需件绝不过早阻塞');
    assert.equal(reqSchemaJson.task.displayStatus, 'in_progress');
    assert.equal(reqSchemaJson.task.pendingMissingCount, 2);
    assert.equal(reqSchemaJson.task.pendingMissingSummary, '联测还缺 2 件');

    // 3. 后端在独立 worktree 写真实文件交付 V1 -> 第 3 人(DSH)退回 1 次 -> 后端修正交付 V2 -> V1 验收迟到拦截 -> V2 通过
    writeFileSync(join(repoDir, 'wt-backend', 'api.json'), JSON.stringify({ code: 200, fields: ['id'] }), 'utf8');
    const bDelV1 = await fetch(`${url}/api/rooms/${rid}/studio/tasks/${tBackend.taskId}/deliver`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        actorLabel: '① Codex｜主持',
        cwd: join(repoDir, 'wt-backend'),
        relPath: 'api.json',
        summary: '初版接口实现',
        submitForReview: true,
      }),
    });
    assert.equal(bDelV1.status, 200);

    // 退回未附复现步骤 -> 必须 400 拒绝
    const badReject = await fetch(`${url}/api/rooms/${rid}/studio/tasks/${tBackend.taskId}/review`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ handoffRev: 1, reviewerRunId: 'slot_dsh', reviewerLabel: '③ DSH', verdict: 'rejected' }),
    });
    assert.equal(badReject.status, 400);

    // 附复现步骤正式退回 V1
    const rejV1 = await fetch(`${url}/api/rooms/${rid}/studio/tasks/${tBackend.taskId}/review`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        handoffRev: 1,
        reviewerRunId: 'slot_dsh',
        reviewerLabel: '③ DSH',
        verdict: 'rejected',
        reproSteps: '传入空 body 时缺少 errorCode 字段',
      }),
    });
    assert.equal(rejV1.status, 200);
    const rejV1Json = (await rejV1.json()) as { task: { rejectCount: number; currentStep: string } };
    assert.equal(rejV1Json.task.rejectCount, 1);
    assert.equal(rejV1Json.task.currentStep, 'developing');

    // 后端修正后写新文件交付 V2
    writeFileSync(
      join(repoDir, 'wt-backend', 'api.json'),
      JSON.stringify({ code: 400, errorCode: 'BAD_INPUT', fields: ['id'] }),
      'utf8'
    );
    const bDelV2 = await fetch(`${url}/api/rooms/${rid}/studio/tasks/${tBackend.taskId}/deliver`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        actorLabel: '① Codex｜主持',
        cwd: join(repoDir, 'wt-backend'),
        relPath: 'api.json',
        summary: '补齐 errorCode 字段',
        submitForReview: true,
      }),
    });
    assert.equal(bDelV2.status, 200);

    // U2：迟到的 V1 通过回执 -> 只能归档，任务必须继续保持「第 2 版待审」，绝不提前完工！
    const lateApproveV1 = await fetch(`${url}/api/rooms/${rid}/studio/tasks/${tBackend.taskId}/review`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        handoffRev: 1,
        reviewerRunId: 'slot_dsh',
        reviewerLabel: '③ DSH',
        verdict: 'approved',
        comment: '迟到的 V1 通过回执',
      }),
    });
    assert.equal(lateApproveV1.status, 200);
    const lateApproveJson = (await lateApproveV1.json()) as {
      staleArchived: boolean;
      task: { handoffRev: number; displayStatus: string; currentStep: string };
    };
    assert.equal(lateApproveJson.staleArchived, true);
    assert.equal(lateApproveJson.task.handoffRev, 2);
    assert.equal(lateApproveJson.task.displayStatus, 'review', '旧版验收迟到绝不能把第2版误标 DONE');
    assert.equal(lateApproveJson.task.currentStep, 'integration_review');

    // 第三方正式验收后端 V2 通过 -> 单卡 DONE，但群内不提前发终报
    const okV2 = await fetch(`${url}/api/rooms/${rid}/studio/tasks/${tBackend.taskId}/review`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ handoffRev: 2, reviewerRunId: 'slot_dsh', reviewerLabel: '③ DSH', verdict: 'approved' }),
    });
    assert.equal(okV2.status, 200);
    assert.equal(((await okV2.json()) as { task: { displayStatus: string } }).task.displayStatus, 'done');

    // 4. 前端交付 V1（记录 dependsOn: 后端 V2）并触发显式「申请联测」-> 立刻因缺 2 件必需样例触发阻塞！
    writeFileSync(join(repoDir, 'wt-frontend', 'ui.tsx'), 'export const ui = "v1";', 'utf8');
    await fetch(`${url}/api/rooms/${rid}/studio/tasks/${tFrontend.taskId}/deliver`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        actorLabel: '② Anti',
        cwd: join(repoDir, 'wt-frontend'),
        relPath: 'ui.tsx',
        summary: '前端 V1 基于后端 V2',
        dependsOn: [{ taskId: tBackend.taskId, handoffRev: 2, label: '后端契约' }],
        submitForReview: false,
      }),
    });

    const reqIntRes = await fetch(`${url}/api/rooms/${rid}/studio/tasks/${tFrontend.taskId}/request-integration`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ actorLabel: '② Anti' }),
    });
    assert.equal(reqIntRes.status, 200);
    const reqIntJson = (await reqIntRes.json()) as {
      readyForIntegration: boolean;
      task: { blocked: boolean; displayStatus: string; blockedReason?: string };
    };
    assert.equal(reqIntJson.readyForIntegration, false);
    assert.equal(reqIntJson.task.blocked, true);
    assert.equal(reqIntJson.task.displayStatus, 'blocked');
    assert.ok(reqIntJson.task.blockedReason?.includes('错误响应样例'));

    // 后端交回第 1 件必需件 reqSchema（真实文件自动算 SHA-256）-> 划掉 1 件，仍缺 reqErr1 保持阻塞
    writeFileSync(join(repoDir, 'wt-backend', 'schema.json'), '{"type":"object"}', 'utf8');
    const respSchema = await fetch(
      `${url}/api/rooms/${rid}/studio/tasks/${tFrontend.taskId}/requests/${reqSchema.requestId}/respond`,
      {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({
          actorRunId: 'slot_codex',
          actorLabel: '① Codex｜主持',
          cwd: join(repoDir, 'wt-backend'),
          relPath: 'schema.json',
          handoffRev: 2,
          upstreamTaskId: tBackend.taskId,
        }),
      }
    );
    assert.equal(respSchema.status, 200);
    assert.equal(((await respSchema.json()) as { task: { blocked: boolean } }).task.blocked, true, '缺2件收1件后仍应阻塞');

    // 前端发新单 reqErr2 无环替换 reqErr1
    const reqErr2Res = await fetch(`${url}/api/rooms/${rid}/studio/tasks/${tFrontend.taskId}/requests`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        kind: 'artifact_request',
        fromRunId: 'slot_anti',
        fromLabel: '② Anti',
        toRunId: 'slot_codex',
        toLabel: '① Codex｜主持',
        need: '新版 400/409 错误响应样例',
        neededAtStep: 'integration_review',
        required: true,
        supersedesRequestId: reqErr1.requestId,
      }),
    });
    assert.equal(reqErr2Res.status, 200);
    const reqErr2 = ((await reqErr2Res.json()) as { request: { requestId: string } }).request;

    // 重复替代已被替代的旧单 -> 必须 400 拒绝
    const dupReplace = await fetch(`${url}/api/rooms/${rid}/studio/tasks/${tFrontend.taskId}/requests`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        kind: 'artifact_request',
        fromRunId: 'slot_anti',
        fromLabel: '② Anti',
        toRunId: 'slot_codex',
        toLabel: '① Codex｜主持',
        need: '非法二次替换',
        neededAtStep: 'integration_review',
        required: true,
        supersedesRequestId: reqErr1.requestId,
      }),
    });
    assert.equal(dupReplace.status, 400);

    // 被替换旧单 reqErr1 的迟到旧样例 -> 仅留档，绝不能误解阻！
    writeFileSync(join(repoDir, 'wt-backend', 'err-old.json'), '{"err":"old"}', 'utf8');
    const lateOldSample = await fetch(
      `${url}/api/rooms/${rid}/studio/tasks/${tFrontend.taskId}/requests/${reqErr1.requestId}/respond`,
      {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({
          actorRunId: 'slot_codex',
          actorLabel: '① Codex｜主持',
          cwd: join(repoDir, 'wt-backend'),
          relPath: 'err-old.json',
          handoffRev: 1,
        }),
      }
    );
    assert.equal(lateOldSample.status, 200);
    const lateOldJson = (await lateOldSample.json()) as { archivedLate: boolean; task: { blocked: boolean } };
    assert.equal(lateOldJson.archivedLate, true);
    assert.equal(lateOldJson.task.blocked, true, '旧请求迟到样例仅留档，不得误解阻');

    // 后端交回有效新样例给 reqErr2 -> 前端卡自动解阻！
    writeFileSync(join(repoDir, 'wt-backend', 'err-v2.json'), '{"code":400,"errorCode":"BAD_INPUT"}', 'utf8');
    const validNewSample = await fetch(
      `${url}/api/rooms/${rid}/studio/tasks/${tFrontend.taskId}/requests/${reqErr2.requestId}/respond`,
      {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({
          actorRunId: 'slot_codex',
          actorLabel: '① Codex｜主持',
          cwd: join(repoDir, 'wt-backend'),
          relPath: 'err-v2.json',
          handoffRev: 2,
          upstreamTaskId: tBackend.taskId,
        }),
      }
    );
    assert.equal(validNewSample.status, 200);
    const validNewJson = (await validNewSample.json()) as { autoUnblocked: boolean; task: { blocked: boolean; displayStatus: string } };
    assert.equal(validNewJson.autoUnblocked, true);
    assert.equal(validNewJson.task.blocked, false);
    assert.equal(validNewJson.task.displayStatus, 'review');

    // 前端 V1 通过验收 + 独立文档卡交付通过
    await fetch(`${url}/api/rooms/${rid}/studio/tasks/${tFrontend.taskId}/review`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ handoffRev: 1, reviewerRunId: 'slot_dsh', reviewerLabel: '③ DSH', verdict: 'approved' }),
    });
    writeFileSync(join(repoDir, 'wt-docs', 'deploy.md'), '# Deploy Guide', 'utf8');
    await fetch(`${url}/api/rooms/${rid}/studio/tasks/${tDocs.taskId}/deliver`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ actorLabel: '③ DSH', cwd: join(repoDir, 'wt-docs'), relPath: 'deploy.md', submitForReview: true }),
    });
    await fetch(`${url}/api/rooms/${rid}/studio/tasks/${tDocs.taskId}/review`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ handoffRev: 1, reviewerRunId: 'slot_codex', reviewerLabel: '① Codex｜主持', verdict: 'approved' }),
    });

    // 5. U3：后端随后发 V3 改字段 -> 仅精准通知前端，不通知独立文档卡；整组联测被闭包机判 409 拦截！
    writeFileSync(join(repoDir, 'wt-backend', 'api.json'), JSON.stringify({ code: 400, err_code: 'BAD_INPUT' }), 'utf8');
    const bDelV3 = await fetch(`${url}/api/rooms/${rid}/studio/tasks/${tBackend.taskId}/deliver`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        actorLabel: '① Codex｜主持',
        cwd: join(repoDir, 'wt-backend'),
        relPath: 'api.json',
        summary: '字段 errorCode 重命名为 err_code',
        submitForReview: true,
      }),
    });
    assert.equal(bDelV3.status, 200);
    const bDelV3Json = (await bDelV3.json()) as { notifiedDownstreamTaskIds: string[] };
    assert.deepEqual(bDelV3Json.notifiedDownstreamTaskIds, [tFrontend.taskId], '上游换版只能精准通知依赖闭包内负责人，绝不打扰独立任务');
    await fetch(`${url}/api/rooms/${rid}/studio/tasks/${tBackend.taskId}/review`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ handoffRev: 3, reviewerRunId: 'slot_dsh', reviewerLabel: '③ DSH', verdict: 'approved' }),
    });

    // 此时三张单卡全曾 DONE，但前端仍基于后端 V2 -> 整合联测必须 409 拦截且不自增 integrationRunCount！
    const blockedInt = await fetch(`${url}/api/rooms/${rid}/studio/integrate`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ groupId, testSummary: '尝试旧组合联测', passed: true }),
    });
    assert.equal(blockedInt.status, 409);
    const blockedIntJson = (await blockedInt.json()) as {
      ok: boolean;
      blockedByClosure: boolean;
      group: { status: string; integrationRunCount: number; finalReportCount: number };
      closure: { mismatches: Array<{ taskId: string; expectedRev: number; actualRev: number }> };
    };
    assert.equal(blockedIntJson.ok, false);
    assert.equal(blockedIntJson.blockedByClosure, true);
    assert.equal(blockedIntJson.group.integrationRunCount, 0, '闭包不齐时不启动联测');
    assert.equal(blockedIntJson.group.finalReportCount, 0);
    assert.ok(blockedIntJson.closure.mismatches.some((m) => m.taskId === tFrontend.taskId && m.expectedRev === 2 && m.actualRev === 3));

    // 前端对齐后端 V3 提交前端 V2 并验收通过
    writeFileSync(join(repoDir, 'wt-frontend', 'ui.tsx'), 'export const ui = "v2_aligned_err_code";', 'utf8');
    await fetch(`${url}/api/rooms/${rid}/studio/tasks/${tFrontend.taskId}/deliver`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        actorLabel: '② Anti',
        cwd: join(repoDir, 'wt-frontend'),
        relPath: 'ui.tsx',
        summary: '已对齐后端 V3 err_code 字段',
        dependsOn: [
          { taskId: tBackend.taskId, handoffRev: 3, label: '后端契约' },
          { taskId: tBackend.taskId, handoffRev: 3, requestId: reqSchema.requestId, label: '字段 Schema 样例' },
          { taskId: tBackend.taskId, handoffRev: 3, requestId: reqErr2.requestId, label: '新版 400/409 错误响应样例' },
        ],
        submitForReview: true,
      }),
    });
    await fetch(`${url}/api/rooms/${rid}/studio/tasks/${tFrontend.taskId}/review`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ handoffRev: 2, reviewerRunId: 'slot_dsh', reviewerLabel: '③ DSH', verdict: 'approved' }),
    });

    // 整合联测正式通过 -> 晋级 INTEGRATED、联测计数=1、群内唯一实测终报=1 且附全部任务卡链接！
    const passInt1 = await fetch(`${url}/api/rooms/${rid}/studio/integrate`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ groupId, testSummary: '前后端 V3/V2 + 文档全链路组合联测通过', passed: true }),
    });
    assert.equal(passInt1.status, 200);
    const passInt1Json = (await passInt1.json()) as {
      ok: boolean;
      alreadyIntegrated: boolean;
      group: { status: string; integrationRunCount: number; finalReportCount: number };
      reportTurnId: string;
    };
    assert.equal(passInt1Json.ok, true);
    assert.equal(passInt1Json.alreadyIntegrated, false);
    assert.equal(passInt1Json.group.status, 'integrated');
    assert.equal(passInt1Json.group.integrationRunCount, 1);
    assert.equal(passInt1Json.group.finalReportCount, 1);

    // 幂等防重：同有效组合再调一次联测 -> 联测仍只启动一次，群内终报仍严格只有 1 条！
    const passInt2 = await fetch(`${url}/api/rooms/${rid}/studio/integrate`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ groupId, testSummary: '重复触发联测', passed: true }),
    });
    assert.equal(passInt2.status, 200);
    const passInt2Json = (await passInt2.json()) as {
      alreadyIntegrated: boolean;
      group: { integrationRunCount: number; finalReportCount: number };
      reportTurnId: string;
    };
    assert.equal(passInt2Json.alreadyIntegrated, true);
    assert.equal(passInt2Json.group.integrationRunCount, 1, '同一有效组合联测只能启动一次');
    assert.equal(passInt2Json.group.finalReportCount, 1);
    assert.equal(passInt2Json.reportTurnId, passInt1Json.reportTurnId);

    const turns = hub.rooms.getTurns(rid);
    const studioReports = turns.filter((t) => t.meta?.cardType === 'studio_report');
    assert.equal(studioReports.length, 1, '群内必须且仅产出一份最终实测汇报');
    assert.equal(studioReports[0]!.meta?.studioReport?.stageLabel, 'verified_live');
    assert.equal(studioReports[0]!.meta?.studioReport?.taskLinks.length, 3);
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T21: 工作室安全防逃逸守卫（allow_write/allow_cmd）、越界复用 approvals 拍板、数据任务重跑分歧保护与 429 待核对查回执', async () => {
  const { dir, hub, url, cookie, csrfToken } = await setupHub();
  const safeRoot = join(dir, 'safe-zone');
  const outsideRoot = join(dir, 'prod-secrets');
  mkdirSync(safeRoot, { recursive: true });
  mkdirSync(outsideRoot, { recursive: true });
  const hdrs = {
    'Content-Type': 'application/json',
    Origin: url,
    Cookie: cookie,
    'X-Cockpit-Csrf': csrfToken,
  };

  try {
    // 1. 纯函数硬检：allow_write 拦截 .. 越界，放行白名单内路径
    assert.equal(validateStudioWritePath('src/app.ts', safeRoot, [safeRoot]).ok, true);
    assert.equal(validateStudioWritePath('../prod-secrets/key.env', safeRoot, [safeRoot]).ok, false);

    // 2. 纯函数硬检：allow_cmd 禁 shell、禁相对路径、禁元字符，放行绝对路径+固定子命令白名单
    const fakeNodeAbs = process.execPath;
    const allowCmd = [{ executable: fakeNodeAbs, subcommands: ['--test', '--version'] }];
    assert.equal(validateStudioCommand([fakeNodeAbs, '--test', 'a.test.js'], allowCmd).ok, true);
    assert.equal(validateStudioCommand(['node', '--test'], allowCmd).ok, false, '拒绝相对路径可执行体');
    assert.equal(validateStudioCommand(['/bin/bash', '-lc', 'echo hi'], allowCmd).ok, false, '禁止 bash -lc');
    assert.equal(validateStudioCommand(['C:\\Windows\\System32\\cmd.exe', '/c', 'dir'], allowCmd).ok, false, '禁止 cmd /c');
    assert.equal(validateStudioCommand([fakeNodeAbs, '--test', 'a.js; rm -rf /'], allowCmd).ok, false, '禁止元字符注入');

    // 3. 越界写文件 & 涉敏协件 -> 自动写现有 approvals 表待拍板，人工批准后解阻
    const opened = hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic: '安全守卫与数据重跑验收',
        question: '验证 approvals 复用与数据类任务重跑分歧',
        playbook: 'roundtable',
        unsealed: true,
        maxRounds: 4,
        participants: makeRoomParticipants(2),
      })
    );
    const rid = opened.room.roomId;
    const started = hub.studio.startStudioGroup({
      roomId: rid,
      actorId: 'human:owner',
      tasks: [
        {
          title: '受限代码任务',
          deliverable: 'safe.ts',
          ownerRunId: 'slot_codex',
          taskKind: 'code',
          authScope: { allowWrite: [safeRoot], allowCmd },
        },
        {
          title: '19:00 巡检数据卡',
          deliverable: 'inspect-1900.json',
          ownerRunId: 'slot_anti',
          taskKind: 'data_audit',
          authScope: { allowWrite: [safeRoot], allowCmd: [] },
        },
      ],
    });
    const codeTask = started.tasks[0]!;
    const dataTask = started.tasks[1]!;

    // 越界写 prod-secrets -> 403 拦截 + 自动在 approvals 表落库 + 任务自动阻塞
    const guardRes = await fetch(`${url}/api/rooms/${rid}/studio/tasks/${codeTask.taskId}/guard`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        actionType: 'write',
        baseCwd: safeRoot,
        targetPath: '../prod-secrets/prod.conf',
      }),
    });
    assert.equal(guardRes.status, 403);
    const guardJson = (await guardRes.json()) as { allowed: boolean; approvalId?: string; task: { blocked: boolean } };
    assert.equal(guardJson.allowed, false);
    assert.ok(guardJson.approvalId);
    assert.equal(guardJson.task.blocked, true);

    // 人类通过现有审批通道批准后，任务自动解除审批阻塞
    const snapBefore = hub.db.getSnapshot();
    const appr = snapBefore.approvals.find((a) => a.approvalId === guardJson.approvalId);
    assert.ok(appr && appr.status === 'pending');
    const decideRes = await fetch(`${url}/api/commands`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        commandId: 'cmd_approve_studio_1',
        kind: 'approval.decide',
        targetId: appr.approvalId,
        expectedRevision: appr.revision,
        payload: { decision: 'allow_once', actionDigest: appr.actionDigest },
      }),
    });
    assert.ok(decideRes.status === 200 || decideRes.status === 202);
    assert.equal(hub.studio.getTask(codeTask.taskId)?.blocked, false, '人类拍板放行后阻塞应自动解除');

    // 4. 数据类任务：先拦截 visibleAt > cutoff 未来数据，再测固定快照重跑分歧标「疑似分歧·排查中」
    const futureRes = await fetch(`${url}/api/rooms/${rid}/studio/tasks/${dataTask.taskId}/deliver`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        actorLabel: '② Anti',
        cwd: safeRoot,
        relPath: 'inspect.json',
        contentHash: 'hash_future',
        dataCheck: {
          cutoff: '2026-11-25T19:00:00Z',
          visibleAt: '2026-11-25T19:05:00Z',
          snapshotId: 'snap_1900',
          ruleVersion: 'r1',
          payloadDigest: 'p_future',
        },
      }),
    });
    assert.equal(futureRes.status, 400, 'visibleAt > cutoff 必须拦截');

    // 首次合规交付
    const okData1 = await fetch(`${url}/api/rooms/${rid}/studio/tasks/${dataTask.taskId}/deliver`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        actorLabel: '② Anti',
        cwd: safeRoot,
        relPath: 'inspect.json',
        contentHash: 'hash_d1',
        dataCheck: {
          cutoff: '2026-11-25T19:00:00Z',
          visibleAt: '2026-11-25T18:59:00Z',
          snapshotId: 'snap_1900',
          ruleVersion: 'r1',
          payloadDigest: 'digest_A',
        },
      }),
    });
    assert.equal(okData1.status, 200);

    // 同 cutoff + snapshotId + ruleVersion 重跑 payload 不一致 -> 标 suspected_divergence（疑似分歧·排查中）并阻断联测
    const divData2 = await fetch(`${url}/api/rooms/${rid}/studio/tasks/${dataTask.taskId}/deliver`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        actorLabel: '② Anti',
        cwd: safeRoot,
        relPath: 'inspect.json',
        contentHash: 'hash_d2',
        dataCheck: {
          cutoff: '2026-11-25T19:00:00Z',
          visibleAt: '2026-11-25T18:59:00Z',
          snapshotId: 'snap_1900',
          ruleVersion: 'r1',
          payloadDigest: 'digest_B',
        },
      }),
    });
    assert.equal(divData2.status, 200);
    const divJson = (await divData2.json()) as {
      rerunDiverged: boolean;
      task: { latestHandoff?: { dataCheck?: { rerunStatus?: string; frozenReason?: string } } };
    };
    assert.equal(divJson.rerunDiverged, true);
    assert.equal(divJson.task.latestHandoff?.dataCheck?.rerunStatus, 'suspected_divergence');
    assert.ok(divJson.task.latestHandoff?.dataCheck?.frozenReason?.includes('疑似分歧·排查中'));

    // 5. 通道 429 容错：保留已有交付成果 + 按 taskId+handoffRev 查回执防重派
    const after429 = hub.studio.recordChannelNeedsReview({
      roomId: rid,
      taskId: dataTask.taskId,
      handoffRev: 2,
      reason: 'RESOURCE_EXHAUSTED (429)',
      actorLabel: 'system',
    });
    assert.equal(after429.handoffRev, 2, '429 异常绝不清空已交付成果');
    assert.ok(after429.needsReviewNotice?.includes('待核对'));
    assert.equal(hub.studio.getDispatchReceipt(dataTask.taskId, 2)?.status, 'needs_review');
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T22: 双 Anti 受限→Codex 跨商接棒→2/4 同意批准开工防双击/旧主持重派→独立查回执→返场增量补读与运行中普通排队/紧急插话', async () => {
  const { dir, hub, url, cookie, csrfToken } = await setupHub();
  hub.transientRetryDelayMs = 5; // 毫秒级退避验证真实重试次数
  const workDir = join(dir, 'workspace-t22');
  mkdirSync(workDir, { recursive: true });
  const hdrs = {
    'Content-Type': 'application/json',
    Origin: url,
    Cookie: cookie,
    'X-Cockpit-Csrf': csrfToken,
  };

  try {
    // 1. 通道错误分档校验：429 只标请求受限(重试1次)，明确耗尽才标额度用尽，断网标断连(重试2次)
    const c429 = classifyChannelFailure('HTTP 429 RESOURCE_EXHAUSTED: too many requests');
    assert.equal(c429.reason, 'rate_limited');
    assert.equal(c429.label, '请求受限');
    assert.equal(c429.maxRetries, 1);

    const cQuota = classifyChannelFailure('insufficient_quota: credit balance exhausted retry-after: 300');
    assert.equal(cQuota.reason, 'quota_exhausted');
    assert.ok(cQuota.label.includes('额度用尽'));
    assert.ok(cQuota.retryAfterAt && cQuota.retryAfterAt > Date.now());

    const cNet = classifyChannelFailure('connect ETIMEDOUT 127.0.0.1:443');
    assert.equal(cNet.reason, 'disconnected');
    assert.equal(cNet.label, '断连');
    assert.equal(cNet.maxRetries, 2);

    // 2. 创建 4 人群：① Anti(主持) / ② Codex / ③ DSH / ④ Anti(Claude 低额度轻评审)
    const opened = hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic: '离线接棒与工作室实测验收群',
        question: '验证双 Anti 受限跨商接棒、2/4 同意开工与返场不回滚',
        playbook: 'roundtable',
        unsealed: true,
        maxRounds: 6,
        participants: [
          { runId: 'slot_anti1', taskId: 't_r', nodeId: 'local-win11', profileId: 'antigravity-acp', roleLabel: '① Anti｜主持', tool: 'antigravity', cwd: workDir },
          { runId: 'slot_codex', taskId: 't_r', nodeId: 'local-win11', profileId: 'codex-app-server', roleLabel: '② Codex', tool: 'codex', cwd: workDir },
          { runId: 'slot_dsh', taskId: 't_r', nodeId: 'local-win11', profileId: 'dsh-deepseek-flash', roleLabel: '③ DSH', tool: 'dsh', cwd: workDir },
          { runId: 'slot_anti4', taskId: 't_r', nodeId: 'local-win11', profileId: 'antigravity-acp', roleLabel: '④ Anti(Claude轻评审)', tool: 'antigravity', model: 'claude-sonnet-4', cwd: workDir },
        ],
      })
    );
    const rid = opened.room.roomId;

    // ② Codex 与 ③ DSH 先表态 AGREE（2/4 同意）
    hub.rooms.recordTurn({ roomId: rid, speakerRunId: 'slot_codex', speakerLabel: '② Codex', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '同意当前方案', signal: 'AGREE' });
    hub.rooms.recordTurn({ roomId: rid, speakerRunId: 'slot_dsh', speakerLabel: '③ DSH', nodeId: 'local-win11', artifactRevision: 'v1', proposalVersion: 1, content: '同意并承接 DSH 适配', signal: 'AGREE' });

    // 验证跨服务商选副主持逻辑：即使 ④ Anti 在线，① Anti 掉线也绝不选同服务商低额度 ④，而是精准选 ② Codex！
    const pickedDeputy = pickDeputyHost(hub.rooms.getRoom(rid)!.participants, 'slot_anti1');
    assert.equal(pickedDeputy?.runId, 'slot_codex', '副主持必须优先跨服务商选 Codex 而非同账号 ④ Anti');

    // ① Anti 遇 429 暂态离线 -> ② Codex 自动跨商接棒（hostTerm 1->2），讨论不结束继续进行
    const fail1 = hub.rooms.markParticipantTransientOffline({
      roomId: rid,
      runId: 'slot_anti1',
      reason: 'rate_limited',
      label: '请求受限',
    });
    assert.equal(fail1.hostHandedOverTo?.runId, 'slot_codex');
    assert.equal(fail1.room.hostRunId, 'slot_codex');
    assert.equal(fail1.room.hostTerm, 2);
    assert.equal(fail1.pausedDueToLowOnline, false);
    assert.equal(fail1.room.status, 'active');

    // ④ Anti 明确额度用尽离线 -> 剩 ②③ 两人在线 (>=2)，仍保持 active，保留 4 人分母并显 2/4 同意、2 人待回应
    const fail4 = hub.rooms.markParticipantTransientOffline({
      roomId: rid,
      runId: 'slot_anti4',
      reason: 'quota_exhausted',
      label: '额度用尽',
    });
    assert.equal(fail4.pausedDueToLowOnline, false);
    assert.equal(fail4.room.status, 'active');
    assert.equal(fail4.room.memberVer, 1, '暂态离线绝不缩减共识分母或更新 memberVer');
    assert.ok(fail4.room.statusBanner?.includes('2/4 同意'));
    assert.ok(fail4.room.statusBanner?.includes('2 人待回应'));

    // 3. 旧主持 ①(hostTerm=1) 迟到提交分工草案 -> 必须 409 拦截！
    const staleDraftRes = await fetch(`${url}/api/rooms/${rid}/studio/drafts`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ proposedByRunId: 'slot_anti1', hostTerm: 1, title: '旧主持迟到草案' }),
    });
    assert.equal(staleDraftRes.status, 409);

    // 现主持 ② Codex (hostTerm=2) 拟定分工草案（含 1 张已开工给 Codex，1 张已开工给 DSH 适配，1 张未开工 backlog 给待返场 ① Anti，1 张轻评审给 ④）
    const draftRes = await fetch(`${url}/api/rooms/${rid}/studio/drafts`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        proposedByRunId: 'slot_codex',
        proposedByLabel: '② Codex',
        hostTerm: 2,
        title: '双Anti受限后分工草案',
        tasks: [
          { draftTaskKey: 'k_codex', title: '核心后端与状态机实现', deliverable: 'api.json', ownerRunId: 'slot_codex', initialStep: 'developing' },
          { draftTaskKey: 'k_dsh', title: 'DSH 宿主插件适配', deliverable: 'dsh-adapt.md', ownerRunId: 'slot_dsh', initialStep: 'developing' },
          { draftTaskKey: 'k_anti1', title: '前端看板收尾优化', deliverable: 'ui.tsx', ownerRunId: 'slot_anti1', initialStep: 'backlog' },
          { draftTaskKey: 'k_anti4', title: '方案边界轻评审', deliverable: 'review.md', ownerRunId: 'slot_anti4', initialStep: 'developing' },
        ],
      }),
    });
    assert.equal(draftRes.status, 200);
    const draft = ((await draftRes.json()) as { draft: { draftId: string; voteSummary: string; hostTerm: number } }).draft;
    assert.ok(draft.voteSummary.includes('2/4 同意'));

    // 旧主持任期 T1 迟到批准 -> 409 拦截防重派
    const staleApprove = await fetch(`${url}/api/rooms/${rid}/studio/drafts/${draft.draftId}/approve`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ expectedHostTerm: 1 }),
    });
    assert.equal(staleApprove.status, 409);

    // 人类在「2/4 同意」下并发双击两次「按此开工」-> 只建 1 组、仅派 1 次！
    const [appA, appB] = await Promise.all([
      fetch(`${url}/api/rooms/${rid}/studio/drafts/${draft.draftId}/approve`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ expectedHostTerm: 2 }),
      }).then((r) => r.json() as Promise<{ ok: boolean; duplicate: boolean; group: { groupId: string }; tasks: Array<{ taskId: string; ownerRunId: string; authScope: { allowWrite: string[]; allowWriteDefault?: boolean; defaultCannot?: string[] } }> }>),
      fetch(`${url}/api/rooms/${rid}/studio/drafts/${draft.draftId}/approve`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ expectedHostTerm: 2 }),
      }).then((r) => r.json() as Promise<{ ok: boolean; duplicate: boolean; group: { groupId: string }; tasks: Array<{ taskId: string; ownerRunId: string }> }>),
    ]);
    assert.equal(appA.ok, true);
    assert.equal(appB.ok, true);
    assert.equal(appA.group.groupId, appB.group.groupId, '双击并发批准必须幂等返回同一个工作室组');
    assert.equal([appA.duplicate, appB.duplicate].filter(Boolean).length, 1, '双击两次必须恰好 1 次新建、1 次幂等去重');

    const studioSnap = hub.studio.getRoomStudio(rid);
    assert.equal(studioSnap.groups.length, 1, '严禁双击创建多个重复工作室组');
    const codexTask = studioSnap.tasks.find((t) => t.ownerRunId === 'slot_codex')!;
    const dshTask = studioSnap.tasks.find((t) => t.ownerRunId === 'slot_dsh')!;
    const anti1BacklogTask = studioSnap.tasks.find((t) => t.ownerRunId === 'slot_anti1')!;
    const anti4ReviewTask = studioSnap.tasks.find((t) => t.ownerRunId === 'slot_anti4')!;

    // 校验环境层默认拒绝与成员默认约束：④ 低额度轻评审 allowWriteDefault=false 且 allowWrite=[]；③ DSH 自带默认禁项
    assert.equal(anti4ReviewTask.authScope.allowWriteDefault, false);
    assert.equal(anti4ReviewTask.authScope.allowWrite.length, 0);
    assert.ok((dshTask.authScope.defaultCannot ?? []).some((c) => c.includes('真实资金')));

    // 验证 ④ 试图写工作区文件仍被环境层默认拒绝拦截（403 + approvals 落库）
    const anti4Guard = await fetch(`${url}/api/rooms/${rid}/studio/tasks/${anti4ReviewTask.taskId}/guard`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ actionType: 'write', baseCwd: workDir, targetPath: 'hack.ts' }),
    });
    assert.equal(anti4Guard.status, 403);

    // 4. 独立查回执入口：断线后按 taskId + handoffRev 查到真实派单回执，避免重复开工
    const recRes = await fetch(`${url}/api/rooms/${rid}/studio/tasks/${codexTask.taskId}/receipt?handoffRev=0`, {
      headers: { Origin: url, Cookie: cookie },
    });
    assert.equal(recRes.status, 200);
    const recJson = (await recRes.json()) as { found: boolean; receipt: { status: string } };
    assert.equal(recJson.found, true);
    assert.equal(recJson.receipt.status, 'dispatched');

    // 5. ① Anti 返场上线 -> 自动生成增量补读包（仅结论与待答）
    const onlineBack = hub.rooms.setParticipantOnline({ roomId: rid, runId: 'slot_anti1', online: true });
    assert.ok(onlineBack.catchup && onlineBack.catchup.conclusionSummary.length > 0);
    const promptForReturned = buildAutoDialoguePrompt({
      room: onlineBack.room,
      speakerLabel: '① Anti｜主持',
      peerLabel: '② Codex、③ DSH',
      historyTurns: hub.rooms.getTurns(rid),
    });
    assert.ok(promptForReturned.includes('离线返场增量补读'), '返场发言提示必须注入增量补读而非全量重放');

    // 6. ① 返场提异议：
    // (a) 未开工任务(backlog) -> 允许直接修改！
    const objBacklog = await fetch(`${url}/api/rooms/${rid}/studio/tasks/${anti1BacklogTask.taskId}/returned-objection`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        fromRunId: 'slot_anti1',
        fromLabel: '① Anti',
        content: '补充看板响应式细节',
        isContractOrSecurity: false,
        updatedTitle: '前端看板收尾与窄屏适配',
      }),
    });
    assert.equal(objBacklog.status, 200);
    const objBacklogJson = (await objBacklog.json()) as { action: string; task: { title: string } };
    assert.equal(objBacklogJson.action, 'modified_unstarted_task');
    assert.equal(objBacklogJson.task.title, '前端看板收尾与窄屏适配');

    // (b) 已开工任务(codexTask) 提普通意见 -> 不回滚，排进普通队列(delivered)，超时巡检自动提醒主持！
    const objNormal = await fetch(`${url}/api/rooms/${rid}/studio/tasks/${codexTask.taskId}/returned-objection`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        fromRunId: 'slot_anti1',
        fromLabel: '① Anti',
        content: '日志格式建议顺手补毫秒时间戳',
        isContractOrSecurity: false,
      }),
    });
    assert.equal(objNormal.status, 200);
    const objNormalJson = (await objNormal.json()) as {
      action: string;
      rolledBack: boolean;
      message: { messageId: string; deliveryState: string };
      task: { blocked: boolean };
    };
    assert.equal(objNormalJson.action, 'normal_message_queued');
    assert.equal(objNormalJson.rolledBack, false);
    assert.equal(objNormalJson.message.deliveryState, 'delivered');
    assert.equal(objNormalJson.task.blocked, false, '普通排队意见绝不打断正在运行的任务');

    const overdueRes = await fetch(`${url}/api/rooms/${rid}/studio/check-overdue`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ nowMs: Date.now() + 10 * 60_000 }),
    });
    const overdueJson = (await overdueRes.json()) as { remindedMessages: Array<{ messageId: string }> };
    assert.ok(overdueJson.remindedMessages.some((m) => m.messageId === objNormalJson.message.messageId), '普通消息超时未处理必须自动提醒主持');

    // (c) 已开工任务(codexTask) 提契约紧急插话 -> 不回滚，但必写 affectedScope，并在下次相关写入前硬暂停；同时无关任务(dshTask)照常推进！
    const objUrgent = await fetch(`${url}/api/rooms/${rid}/studio/tasks/${codexTask.taskId}/returned-objection`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        fromRunId: 'slot_anti1',
        fromLabel: '① Anti',
        content: '接口错误码字段改名 err_code，写入 api.json 前先确认',
        isContractOrSecurity: true,
        affectedScope: 'api.json',
      }),
    });
    assert.equal(objUrgent.status, 200);
    const objUrgentJson = (await objUrgent.json()) as {
      action: string;
      rolledBack: boolean;
      message: { messageId: string; deliveryState: string };
      task: { blocked: boolean; blockedReason?: string };
    };
    assert.equal(objUrgentJson.action, 'urgent_interrupt_queued');
    assert.equal(objUrgentJson.rolledBack, false);
    assert.equal(objUrgentJson.task.blocked, true);
    assert.ok(objUrgentJson.task.blockedReason?.includes('api.json'));

    // Codex 未确认紧急插话前尝试写入交付 -> 400 硬暂停拦下！
    writeFileSync(join(workDir, 'api.json'), '{"err_code":"OK"}', 'utf8');
    const pausedDeliver = await fetch(`${url}/api/rooms/${rid}/studio/tasks/${codexTask.taskId}/deliver`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ actorLabel: '② Codex', cwd: workDir, relPath: 'api.json' }),
    });
    assert.equal(pausedDeliver.status, 400, '未确认紧急插话前必须暂停相关写入');

    // 其他无关任务（DSH 适配卡）照常交付推进，绝不受 Codex 卡紧急插话牵连！
    writeFileSync(join(workDir, 'dsh-adapt.md'), '# DSH Adapt OK', 'utf8');
    const dshDeliver = await fetch(`${url}/api/rooms/${rid}/studio/tasks/${dshTask.taskId}/deliver`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ actorLabel: '③ DSH', cwd: workDir, relPath: 'dsh-adapt.md' }),
    });
    assert.equal(dshDeliver.status, 200, '紧急插话只暂停受影响任务，其他无关任务必须照常继续');

    // Codex 确认紧急插话 -> 解除写入暂停 -> 成功交付 -> 标记已处理(processed)
    const ackRes = await fetch(
      `${url}/api/rooms/${rid}/studio/tasks/${codexTask.taskId}/messages/${objUrgentJson.message.messageId}/state`,
      { method: 'POST', headers: hdrs, body: JSON.stringify({ action: 'acknowledge', actorLabel: '② Codex' }) }
    );
    assert.equal(ackRes.status, 200);
    assert.equal(((await ackRes.json()) as { task: { blocked: boolean } }).task.blocked, false);

    const okDeliver = await fetch(`${url}/api/rooms/${rid}/studio/tasks/${codexTask.taskId}/deliver`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ actorLabel: '② Codex', cwd: workDir, relPath: 'api.json' }),
    });
    assert.equal(okDeliver.status, 200);

    const procRes = await fetch(
      `${url}/api/rooms/${rid}/studio/tasks/${codexTask.taskId}/messages/${objUrgentJson.message.messageId}/state`,
      { method: 'POST', headers: hdrs, body: JSON.stringify({ action: 'process', actorLabel: '② Codex' }) }
    );
    assert.equal(((await procRes.json()) as { message: { deliveryState: string } }).message.deliveryState, 'processed');

    // 7. 补充验证：若在线成员降到 < 2 人，讨论组自动优雅暂停保态而非结束炸群
    const thirdOffline = hub.rooms.markParticipantTransientOffline({
      roomId: rid,
      runId: 'slot_dsh',
      reason: 'disconnected',
      label: '断连',
    });
    // 此时在线有 slot_anti1(已返场) + slot_codex = 2 人仍 active；再让 slot_anti1 断连 -> 仅剩 1 人 -> 优雅 paused！
    assert.equal(thirdOffline.room.status, 'active');
    const lowOnline = hub.rooms.markParticipantTransientOffline({
      roomId: rid,
      runId: 'slot_anti1',
      reason: 'disconnected',
      label: '断连',
    });
    assert.equal(lowOnline.pausedDueToLowOnline, true);
    assert.equal(lowOnline.room.status, 'paused');
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T23: DSH三层拒权分流、同会话切模A→B两次真实回执核对、混用回合不重复扣额与含在途预占共享池路由', async () => {
  const { dir, hub, url, cookie, csrfToken } = await setupHub();
  const hdrs = {
    'Content-Type': 'application/json',
    Origin: url,
    Cookie: cookie,
    'X-Cockpit-Csrf': csrfToken,
  };

  try {
    // 1. DSH 三层拒权分流接口验证（铁律：绝不默认推荐 danger-full-access）
    const cases: Array<{ text: string; expectedLayer: string; expectEscalation?: boolean }> = [
      {
        text: 'sandbox-local: windows-acl: Access is denied while writing file',
        expectedLayer: 'dsh_sandbox_acl',
        expectEscalation: true,
      },
      { text: 'approval unavailable -> fail closed', expectedLayer: 'approval_offline' },
      { text: 'tool write_file enabled:false in current preset', expectedLayer: 'tool_disabled' },
      {
        text: 'Observed capability snapshot differs from the saved snapshot. CAPABILITY_SNAPSHOT_MISMATCH',
        expectedLayer: 'capability_snapshot_mismatch',
      },
    ];
    for (const c of cases) {
      const res = await fetch(`${url}/api/dsh/triage-permission`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ errorText: c.text }),
      });
      assert.equal(res.status, 200);
      const json = (await res.json()) as {
        triage: {
          layer: string;
          allowDangerFullAccessByDefault: boolean;
          recommendedAction: string;
          escalationPolicy?: { requiresHumanConfirm: boolean; maxDurationMinutes: number; requiresAuditLog: boolean };
        };
      };
      assert.equal(json.triage.layer, c.expectedLayer);
      assert.equal(json.triage.allowDangerFullAccessByDefault, false, '严禁默认推荐 danger-full-access');
      if (c.expectEscalation) {
        assert.equal(json.triage.escalationPolicy?.requiresHumanConfirm, true);
        assert.equal(json.triage.escalationPolicy?.requiresAuditLog, true);
        assert.ok((json.triage.escalationPolicy?.maxDurationMinutes ?? 0) <= 15);
      }
      assert.equal(classifyDshPermissionError(c.text).layer, c.expectedLayer);
    }

    // 2. 加载真实 DSH 插件导出：验证同会话切模 A→B 两次真实回执、缺失标 unknown、混用回合逐请求提取 + /dsh-select-model 路由
    const dshPluginHref = pathToFileURL(resolve(import.meta.dirname, '../../../packages/dsh-workbench/lib/index.js')).href;
    const dshPluginMod = (await import(dshPluginHref)) as {
      extractMessagesFromDshEvents: (events: Array<Record<string, unknown>>) => {
        messages: Array<{
          id: string;
          role: string;
          text: string;
          selectedModel?: string;
          model?: string;
          models?: string[];
          mixed?: boolean;
          modelSource?: 'response_receipt' | 'event_stream' | 'unknown';
          requestUsages?: Array<{ requestId: string; model: string; tokens: number; ts: number }>;
        }>;
        selectedModel?: string;
      };
      apply: (ctx: Record<string, unknown>, config?: Record<string, unknown>) => void;
    };

    const parsedEvents = dshPluginMod.extractMessagesFromDshEvents([
      { type: 'model/selection', data: { provider: 'deepseek-account', model: 'deepseek-flash' }, time: 1000 },
      { type: 'user/message', data: { id: 'u1', content: [{ type: 'text', text: '第一轮请用A模型回答' }] }, time: 1010 },
      {
        type: 'assistant/message',
        data: {
          id: 'a1',
          requestId: 'req_A_001',
          model: 'deepseek-flash',
          usage: { inputTokens: 800, outputTokens: 200 },
          content: [{ type: 'text', text: '回执A完成' }],
        },
        time: 1020,
      },
      { type: 'model/selection', data: { provider: 'deepseek-account', model: 'deepseek-reasoner' }, time: 2000 },
      { type: 'user/message', data: { id: 'u2', content: [{ type: 'text', text: '同会话切模B后第二轮回答' }] }, time: 2010 },
      {
        type: 'assistant/message',
        data: {
          id: 'a2',
          requestId: 'req_B_002',
          model: 'deepseek-reasoner',
          usage: { inputTokens: 1500, outputTokens: 500 },
          content: [{ type: 'text', text: '回执B完成' }],
        },
        time: 2020,
      },
      { type: 'user/message', data: { id: 'u3', content: [{ type: 'text', text: '无模型字段回合' }] }, time: 3000 },
      {
        type: 'assistant/message',
        data: { id: 'a3', content: [{ type: 'text', text: '未带真实模型字段' }] },
        time: 3010,
      },
      { type: 'user/message', data: { id: 'u4', content: [{ type: 'text', text: '中途切模混用回合' }] }, time: 4000 },
      {
        type: 'step/end',
        data: { requestId: 'req_mix_1', model: 'deepseek-flash', usage: { totalTokens: 300 } },
        time: 4010,
      },
      {
        type: 'assistant/message',
        data: {
          id: 'a4',
          requestId: 'req_mix_2',
          model: 'deepseek-reasoner',
          usage: { totalTokens: 700 },
          content: [{ type: 'text', text: '混用回合最终文本' }],
        },
        time: 4020,
      },
    ]);

    const assistantMsgs = parsedEvents.messages.filter((m) => m.role === 'assistant');
    assert.equal(assistantMsgs.length, 4);
    assert.equal(assistantMsgs[0]!.selectedModel, 'deepseek-flash');
    assert.equal(assistantMsgs[0]!.model, 'deepseek-flash');
    assert.equal(assistantMsgs[0]!.requestUsages?.[0]?.requestId, 'req_A_001');
    assert.equal(assistantMsgs[1]!.selectedModel, 'deepseek-reasoner');
    assert.equal(assistantMsgs[1]!.model, 'deepseek-reasoner');
    assert.equal(assistantMsgs[1]!.requestUsages?.[0]?.requestId, 'req_B_002');
    // 缺失真实模型绝不回填静态预设名！
    assert.equal(assistantMsgs[2]!.selectedModel, 'deepseek-reasoner');
    assert.equal(assistantMsgs[2]!.model, 'unknown');
    assert.deepEqual(assistantMsgs[2]!.models, ['unknown']);
    assert.equal(assistantMsgs[2]!.modelSource, 'unknown');
    // 混用回合同时展示两个模型，且逐请求拆开记账
    assert.equal(assistantMsgs[3]!.mixed, true);
    assert.deepEqual(assistantMsgs[3]!.models, ['deepseek-flash', 'deepseek-reasoner']);
    assert.equal(assistantMsgs[3]!.requestUsages?.length, 2);

    // 验证 DSH 插件 /api/solo-cockpit/dsh-select-model 真实路由（同会话 A→B 切模，保留原权限，缺安全头 403）
    const selectCalls: Array<{ sessionId: string; provider: string; model: string }> = [];
    let registeredHandler: ((req: unknown, res: unknown) => Promise<void>) | null = null;
    let disposeEffect: (() => void) | undefined;
    dshPluginMod.apply(
      {
        webServer: {
          register: (opts: { handler: (req: unknown, res: unknown) => Promise<void> }) => {
            registeredHandler = opts.handler;
            return () => {};
          },
        },
        agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) },
        get: (key: string) =>
          key === 'sessionController'
            ? {
                selectModel: async (payload: { sessionId: string; provider: string; model: string }) => {
                  selectCalls.push(payload);
                },
              }
            : undefined,
        effect: (fn: () => (() => void) | void) => {
          const d = fn();
          if (typeof d === 'function') disposeEffect = d;
        },
        logger: () => ({ info: () => {}, warn: () => {} }),
      },
      { dataDir: join(dir, 'dsh-plugin-data') }
    );
    try {
      assert.ok(registeredHandler, 'DSH 插件应注册路由处理器');
      const invokeMockRoute = async (headers: Record<string, string>, bodyObj: Record<string, unknown>) => {
        const chunks = [Buffer.from(JSON.stringify(bodyObj), 'utf8')];
        const req = {
          method: 'POST',
          url: '/api/solo-cockpit/dsh-select-model',
          headers,
          on: (ev: string, cb: (arg?: unknown) => void) => {
            if (ev === 'data') {
              for (const c of chunks) cb(c);
            } else if (ev === 'end') {
              cb();
            }
          },
        };
        let status = 0;
        let outText = '';
        const res = {
          writeHead: (code: number) => {
            status = code;
          },
          end: (payload?: string | Buffer) => {
            outText = payload ? String(payload) : '';
          },
        };
        await registeredHandler!(req, res);
        return { status, body: outText ? (JSON.parse(outText) as Record<string, unknown>) : {} };
      };

      const csrfBlocked = await invokeMockRoute({}, { sessionId: 'sess_same_1', model: 'deepseek-reasoner' });
      assert.equal(csrfBlocked.status, 403, '缺少工作台安全头必须拒绝');

      const swA = await invokeMockRoute(
        { 'x-solo-cockpit-workbench': '1' },
        { sessionId: 'sess_same_1', model: 'deepseek-flash' }
      );
      assert.equal(swA.status, 200);
      assert.equal(swA.body.effectiveFrom, 'next_request');
      assert.equal(swA.body.preservedPermissions, true);

      const swB = await invokeMockRoute(
        { 'x-solo-cockpit-workbench': '1' },
        { sessionId: 'sess_same_1', model: 'deepseek-reasoner' }
      );
      assert.equal(swB.status, 200);
      assert.equal(swB.body.selectedModel, 'deepseek-reasoner');
      assert.equal(selectCalls.length, 2);
      assert.equal(selectCalls[0]!.sessionId, selectCalls[1]!.sessionId, 'A→B 切模必须保持同会话');
    } finally {
      disposeEffect?.();
    }

    // 3. 将 A→B 两次真实回执 + 混用回合（以及重复重放）写回 Hub 房间，验证逐请求去重记账（0 重复扣额）
    const opened = hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic: '切模与配额路由实测房',
        question: '验证真模型回填、混用回合记账与在途预占路由',
        playbook: 'roundtable',
        unsealed: true,
        maxRounds: 6,
        participants: [
          {
            runId: 'slot_anti_gem',
            taskId: 't_t23',
            nodeId: 'local-win11',
            profileId: 'antigravity-acp',
            roleLabel: '① Anti-Gemini',
            tool: 'antigravity',
            model: 'gemini-2.5-pro',
            seatNumber: 1,
          },
          {
            runId: 'slot_codex',
            taskId: 't_t23',
            nodeId: 'local-win11',
            profileId: 'codex-app-server',
            roleLabel: '② Codex',
            tool: 'codex',
            model: 'gpt-5-codex',
            seatNumber: 2,
          },
          {
            runId: 'slot_dsh',
            taskId: 't_t23',
            nodeId: 'local-win11',
            profileId: 'dsh-deepseek-flash',
            roleLabel: '③ DSH',
            tool: 'dsh',
            sessionId: 'sess_same_1',
            model: 'deepseek-flash',
            seatNumber: 3,
          },
          {
            runId: 'slot_claude_low',
            taskId: 't_t23',
            nodeId: 'local-win11',
            profileId: 'antigravity-acp',
            roleLabel: '④ Anti-Claude',
            tool: 'antigravity',
            model: 'claude-opus',
            seatNumber: 4,
          },
        ],
      })
    );
    const rid = opened.room.roomId;

    for (const msg of [assistantMsgs[0]!, assistantMsgs[1]!, assistantMsgs[3]!, assistantMsgs[3]!]) {
      const postRes = await fetch(`${url}/api/rooms/${rid}/turns`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({
          speakerRunId: 'slot_dsh',
          speakerLabel: '③ DSH',
          nodeId: 'local-win11',
          sessionId: 'sess_same_1',
          content: msg.text,
          signal: 'ASK_PEER',
          meta: {
            tool: 'dsh',
            sessionId: 'sess_same_1',
            selectedModel: msg.selectedModel,
            model: msg.model,
            models: msg.models,
            mixed: msg.mixed,
            modelSource: msg.modelSource,
            requestUsages: msg.requestUsages,
          },
        }),
      });
      assert.equal(postRes.status, 200);
    }

    const poolsRes1 = await fetch(`${url}/api/quota-pools?roomId=${rid}`, { headers: hdrs });
    assert.equal(poolsRes1.status, 200);
    const poolsJson1 = (await poolsRes1.json()) as {
      buckets: Array<{
        poolKey: string;
        usedTokensToday: number;
        requestCountToday: number;
        remainingStatus: string;
      }>;
      ranked: Array<{
        participant: { runId: string };
        pool: { healthState: string; inFlightHeavyCount: number };
        eligibleForHeavy: boolean;
      }>;
    };
    const dshBucket = poolsJson1.buckets.find((b) => b.poolKey === 'deepseek:deepseek');
    assert.ok(dshBucket, '应写入 deepseek:deepseek 账本桶');
    assert.equal(dshBucket.usedTokensToday, 4000, '逐请求去重记账应精确为 1000+2000+300+700=4000，混用与重放均不重复扣额');
    assert.equal(dshBucket.requestCountToday, 4);
    assert.equal(dshBucket.remainingStatus, 'unknown', '无官方余量接口必须诚实标 unknown');

    const claudeRank = poolsJson1.ranked.find((r) => r.participant.runId === 'slot_claude_low');
    assert.equal(claudeRank?.pool.healthState, 'unknown_low');
    assert.equal(claudeRank?.eligibleForHeavy, false, '④ 低额度未知池只接轻评审，不接重活');

    // 4. 在途重活预占 + 429 冷却窗路由验证
    hub.quotaLedger.reserveInFlightTask({
      participant: opened.room.participants[0]!, // ① Anti-Gemini 接了重活 1
      taskId: 'heavy_task_1',
    });
    const poolsAfterReserve = (await (await fetch(`${url}/api/quota-pools?roomId=${rid}`, { headers: hdrs })).json()) as {
      ranked: Array<{ participant: { runId: string }; pool: { inFlightHeavyCount: number; healthState: string } }>;
    };
    const topAfterReserve = poolsAfterReserve.ranked[0]!;
    assert.notEqual(
      topAfterReserve.participant.runId,
      'slot_anti_gem',
      '① Anti-Gemini 已有在途重活预占，下一项重活应优先路由给空闲池 ② Codex 或 ③ DSH'
    );

    // 标记 ② Codex 429 冷却 -> 自动绕开冷却池
    const coolRes = await fetch(`${url}/api/quota-pools/cooldown`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ poolKey: 'openai:codex', durationMs: 60_000, reason: '429 rate limited' }),
    });
    assert.equal(coolRes.status, 200);
    const poolsAfterCool = (await (await fetch(`${url}/api/quota-pools?roomId=${rid}`, { headers: hdrs })).json()) as {
      ranked: Array<{ participant: { runId: string }; pool: { healthState: string }; eligibleForHeavy: boolean }>;
    };
    const codexRank = poolsAfterCool.ranked.find((r) => r.participant.runId === 'slot_codex');
    assert.equal(codexRank?.pool.healthState, 'cooling_down');
    assert.equal(codexRank?.eligibleForHeavy, false);

    hub.quotaLedger.releaseInFlightTask('heavy_task_1');
    assert.equal(hub.quotaLedger.getBucket('antigravity:gemini')?.inFlightHeavyCount, 0);

    // 5. 回归验证：DSH CAPABILITY_SNAPSHOT_MISMATCH 事件流捕获（含 addedTools）+ Codex usage limit 额度用尽识别与恢复时间解析
    const errParsed = dshPluginMod.extractMessagesFromDshEvents([
      { type: 'user/message', data: { id: 'u_err', content: [{ type: 'text', text: '旧会话尝试续聊' }] }, time: 5000 },
      {
        type: 'developer/message',
        data: {
          message: {
            source: { kind: 'tool-registry' },
            content: [
              { type: 'tool-addition', toolName: 'mcp__example_checker__verify' },
              { type: 'tool-addition', toolName: 'mcp__solo_cockpit__propose_room_transfer' },
            ],
          },
        },
        time: 5010,
      },
      {
        type: 'assistant/attempt',
        data: {
          turn: 46,
          stream: [
            {
              time: 5020,
              chunk: {
                type: 'finish',
                reason: {
                  kind: 'error',
                  failure: {
                    code: 'CAPABILITY_SNAPSHOT_MISMATCH',
                    message: 'Observed capability snapshot differs from the saved snapshot.',
                  },
                },
              },
            },
          ],
        },
        time: 5020,
      },
      {
        type: 'turn/end',
        data: {
          turn: 46,
          reason: {
            kind: 'error',
            error: {
              code: 'CAPABILITY_SNAPSHOT_MISMATCH',
              message: 'Observed capability snapshot differs from the saved snapshot.',
            },
          },
        },
        time: 5025,
      },
    ]) as { lastTurnError?: { code: string; addedTools?: string[] } | null };
    assert.equal(errParsed.lastTurnError?.code, 'CAPABILITY_SNAPSHOT_MISMATCH');
    assert.deepEqual(errParsed.lastTurnError?.addedTools, [
      'mcp__example_checker__verify',
      'mcp__solo_cockpit__propose_room_transfer',
    ]);

    const codexLimit = classifyChannelFailure(
      "You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 27th, 2099 1:29 PM."
    );
    assert.equal(codexLimit.reason, 'quota_exhausted');
    assert.ok(codexLimit.retryAfterAt && codexLimit.retryAfterAt > Date.now(), '应正确解析 try again at 恢复时间');
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T24: 会议号/roomId#turnId精准检索与跨会话分级转交卡（分工内自动路由 vs 新建超范围人类审批防重）', async () => {
  const { dir, hub, url, cookie, csrfToken } = await setupHub();
  const hdrs = {
    'Content-Type': 'application/json',
    Origin: url,
    Cookie: cookie,
    'X-Cockpit-Csrf': csrfToken,
  };
  const mcpToken = hub.auth.issueMcpToken('mcp:single_chat_agent', ['read', 'propose']);
  const mcpHdrs = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${mcpToken}`,
  };

  try {
    // 1. 建讨论组并写入两条讨论原话，验证按 roomId#turnId 精准查回原话
    const opened = hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic: '跨会话会议号与分级转交验收',
        question: '验证 roomId#turnId 引用与分级转交卡审批闭环',
        playbook: 'roundtable',
        unsealed: true,
        maxRounds: 4,
        participants: [
          {
            runId: 'slot_codex',
            taskId: 't_t24',
            nodeId: 'local-win11',
            profileId: 'codex-app-server',
            roleLabel: '① Codex',
            tool: 'codex',
            cwd: dir,
            seatNumber: 1,
          },
          {
            runId: 'slot_anti',
            taskId: 't_t24',
            nodeId: 'local-win11',
            profileId: 'antigravity-acp',
            roleLabel: '② Anti',
            tool: 'antigravity',
            cwd: dir,
            seatNumber: 2,
          },
        ],
      })
    );
    const rid = opened.room.roomId;
    const t1 = hub.rooms.recordTurn({
      roomId: rid,
      speakerRunId: 'slot_codex',
      speakerLabel: '① Codex',
      nodeId: 'local-win11',
      artifactRevision: 'v1',
      content: '建议把错误码表统一抽到 contracts。',
      signal: 'ASK_PEER',
    });
    const refLink = `${rid}#${t1.turn.turnId}`;

    // 单聊 AI 凭 MCP Token 查 roomId + turnId 精准定位原话
    const lookupRes = await fetch(`${url}/api/rooms/${rid}?turnId=${encodeURIComponent(t1.turn.turnId)}`, {
      headers: mcpHdrs,
    });
    assert.equal(lookupRes.status, 200);
    const lookupJson = (await lookupRes.json()) as {
      focusedTurn: { turnId: string; shortId: string; content: string } | null;
    };
    assert.equal(lookupJson.focusedTurn?.turnId, t1.turn.turnId);
    assert.equal(lookupJson.focusedTurn?.shortId, 'M1');
    assert.ok(lookupJson.focusedTurn?.content.includes('contracts'));

    // 2. 开启已批准工作室分工（含 Codex 负责的任务卡）
    const started = hub.studio.startStudioGroup({
      roomId: rid,
      actorId: 'human:owner',
      tasks: [
        {
          title: '错误码契约整理',
          deliverable: 'packages/contracts/src/errors.ts',
          ownerRunId: 'slot_codex',
          initialStep: 'developing',
        },
      ],
    });
    const approvedTask = started.tasks[0]!;

    // 3. 场景 A：单聊 AI 在「已批准分工范围内」提交分级转交卡 -> 自动路由至目标任务卡收件箱，不走审批！
    const inScopeRes = await fetch(`${url}/api/rooms/${rid}/transfers`, {
      method: 'POST',
      headers: mcpHdrs,
      body: JSON.stringify({
        refTurnId: refLink,
        fromRunId: 'single_chat_claude',
        fromLabel: '单聊顾问',
        toRunId: 'slot_codex',
        targetTaskId: approvedTask.taskId,
        summary: '补充 DSH 三层错误码枚举',
        instruction: '在 errors.ts 里把 dsh_sandbox_acl / approval_offline / tool_disabled 三个枚举一并落库',
        isNewTask: false,
      }),
    });
    assert.equal(inScopeRes.status, 200);
    const inScopeJson = (await inScopeRes.json()) as {
      transfer: {
        transferId: string;
        refLink: string;
        withinApprovedScope: boolean;
        routeDecision: string;
        status: string;
        approvalId?: string;
      };
      task?: { inbox?: Array<{ content: string; deliveryState: string }> };
    };
    assert.equal(inScopeJson.transfer.withinApprovedScope, true);
    assert.equal(inScopeJson.transfer.routeDecision, 'auto_routed');
    assert.equal(inScopeJson.transfer.status, 'routed');
    assert.equal(inScopeJson.transfer.approvalId, undefined);
    assert.equal(inScopeJson.transfer.refLink, refLink);
    assert.ok(
      inScopeJson.task?.inbox?.some((m) => m.content.includes(refLink) && m.deliveryState === 'delivered'),
      '分工内转交卡必须自动送达目标任务收件箱'
    );

    // 4. 场景 B：单聊 AI 提交「新建 / 超范围」转交卡 -> 自动落入 approvals 待人类批准，严禁未批先执行或 Agent 自批！
    const outScopeRes = await fetch(`${url}/api/rooms/${rid}/transfers`, {
      method: 'POST',
      headers: mcpHdrs,
      body: JSON.stringify({
        refTurnId: refLink,
        fromRunId: 'single_chat_claude',
        fromLabel: '单聊顾问',
        toRunId: 'slot_anti',
        summary: '新建前端可视化配额大盘页面',
        instruction: '为所有模型池新增独立统计页并接入历史折线图',
        isNewTask: true,
      }),
    });
    assert.equal(outScopeRes.status, 200);
    const outScopeJson = (await outScopeRes.json()) as {
      transfer: {
        transferId: string;
        withinApprovedScope: boolean;
        routeDecision: string;
        status: string;
        approvalId?: string;
      };
    };
    assert.equal(outScopeJson.transfer.withinApprovedScope, false);
    assert.equal(outScopeJson.transfer.routeDecision, 'pending_human_approval');
    assert.equal(outScopeJson.transfer.status, 'pending_approval');
    assert.ok(outScopeJson.transfer.approvalId, '超范围转交必须写入 approvals 审批表');

    const beforeTasksCount = hub.studio.getRoomStudio(rid).tasks.length;
    assert.equal(beforeTasksCount, 1, '人类未批准前绝不能私自新增任务卡');

    // MCP/Agent 尝试自行审批 -> 服务端 403 硬拦截！
    const mcpSelfApprove = await fetch(`${url}/api/rooms/${rid}/transfers/${outScopeJson.transfer.transferId}/decide`, {
      method: 'POST',
      headers: mcpHdrs,
      body: JSON.stringify({ decision: 'approve' }),
    });
    assert.equal(mcpSelfApprove.status, 403, '禁止 Agent/MCP 自批越权转交卡');

    // 人类一键批准 -> 审批表变 approved、转交卡变 approved_and_routed、自动在工作室建新卡落地！
    const humanApprove1 = await fetch(`${url}/api/rooms/${rid}/transfers/${outScopeJson.transfer.transferId}/decide`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ decision: 'approve' }),
    });
    assert.equal(humanApprove1.status, 200);
    const approveJson1 = (await humanApprove1.json()) as {
      duplicate?: boolean;
      transfer: { status: string; targetTaskId?: string };
      task?: { taskId: string; ownerRunId: string };
    };
    assert.equal(approveJson1.duplicate, false);
    assert.equal(approveJson1.transfer.status, 'approved_and_routed');
    assert.equal(approveJson1.task?.ownerRunId, 'slot_anti');
    assert.equal(hub.studio.getRoomStudio(rid).tasks.length, 2);

    const apprRow = hub.db.getSnapshot().approvals.find((a) => a.approvalId === outScopeJson.transfer.approvalId);
    assert.equal(apprRow?.status, 'approved');

    // 防双击幂等：再次点击批准 -> duplicate: true，不重复建卡！
    const humanApprove2 = await fetch(`${url}/api/rooms/${rid}/transfers/${outScopeJson.transfer.transferId}/decide`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ decision: 'approve' }),
    });
    assert.equal(humanApprove2.status, 200);
    const approveJson2 = (await humanApprove2.json()) as { duplicate?: boolean };
    assert.equal(approveJson2.duplicate, true);
    assert.equal(hub.studio.getRoomStudio(rid).tasks.length, 2, '重复点击批准绝不重复创建任务卡');

    // 确认群消息流已落地两张 transfer_card，且审批后的卡片 meta 已同步更新为 approved_and_routed
    const finalTurns = hub.rooms.getTurns(rid);
    const transferTurns = finalTurns.filter((t) => t.meta?.cardType === 'transfer_card');
    assert.equal(transferTurns.length, 2);
    const approvedCardTurn = transferTurns.find((t) => t.meta?.transferCard?.transferId === outScopeJson.transfer.transferId);
    assert.equal(approvedCardTurn?.meta?.transferCard?.status, 'approved_and_routed');
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T25: V4 闭环（假时钟文件锁TTL心跳自动回收、共享时钟组长看板与跨商轮值、3轮短聊+变更卡审批、容器查询窄屏契约）', async () => {
  const { dir, hub, url, cookie, csrfToken } = await setupHub();
  const hdrs = {
    'Content-Type': 'application/json',
    Origin: url,
    Cookie: cookie,
    'X-Cockpit-Csrf': csrfToken,
  };
  const mcpToken = hub.auth.issueMcpToken('mcp:studio_member', ['read', 'propose']);
  const mcpHdrs = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${mcpToken}`,
  };

  // 注入确定性假时钟（TTL 回收与组长看板严格共用同一时钟源，零 flaky！）
  let fakeNow = 1_800_000_000_000;
  hub.studio.setClock(() => fakeNow);

  try {
    // 1. 建讨论组与工作室组（含 ① Anti 组长、② Codex 跨商候选、③ DSH 成员）
    const opened = hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic: 'V4 工作室组长与短聊变更闭环',
        question: '验证文件锁 TTL 心跳、组长轮值落库与 3 轮短聊防绕审',
        playbook: 'roundtable',
        unsealed: true,
        maxRounds: 4,
        participants: [
          {
            runId: 'slot_anti',
            taskId: 't_t25',
            nodeId: 'local-win11',
            profileId: 'antigravity-acp',
            roleLabel: '① Anti',
            tool: 'antigravity',
            model: 'gemini-2.5-pro',
            cwd: dir,
            seatNumber: 1,
          },
          {
            runId: 'slot_codex',
            taskId: 't_t25',
            nodeId: 'local-win11',
            profileId: 'codex-app-server',
            roleLabel: '② Codex',
            tool: 'codex',
            model: 'gpt-5-codex',
            cwd: dir,
            seatNumber: 2,
          },
          {
            runId: 'slot_dsh',
            taskId: 't_t25',
            nodeId: 'local-win11',
            profileId: 'dsh-deepseek-flash',
            roleLabel: '③ DSH',
            tool: 'dsh',
            model: 'deepseek-flash',
            cwd: dir,
            seatNumber: 3,
          },
        ],
      })
    );
    const rid = opened.room.roomId;
    const started = hub.studio.startStudioGroup({
      roomId: rid,
      actorId: 'human:owner',
      integratorRunId: 'slot_anti',
      tasks: [
        { title: '核心后端实现', deliverable: 'server.ts', ownerRunId: 'slot_anti', initialStep: 'developing' },
        { title: '下游前端联调', deliverable: 'App.tsx', ownerRunId: 'slot_codex', initialStep: 'developing' },
        { title: '无关文档卡', deliverable: 'README.md', ownerRunId: 'slot_dsh', initialStep: 'developing' },
      ],
    });
    const groupId = started.group.groupId;
    const taskBackend = started.tasks[0]!;
    const taskFrontend = started.tasks[1]!;
    const taskUnrelated = started.tasks[2]!;

    // 2. 文件锁 TTL + 写者心跳 + 假时钟超时自动回收落事件流 + 组长看板同源时钟一致性
    const targetFile = join(dir, 'shared-contract.ts');
    const acq1 = await fetch(`${url}/api/rooms/${rid}/studio/leases/acquire`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        taskId: taskBackend.taskId,
        filePath: targetFile,
        holderRunId: 'slot_anti',
        holderLabel: '① Anti',
        reason: '修改契约类型',
        ttlMs: 10_000,
      }),
    });
    assert.equal(acq1.status, 200);
    const acq1Json = (await acq1.json()) as { ok: boolean; lease: { leaseId: string; expiresAt: number } };
    assert.equal(acq1Json.lease.expiresAt, fakeNow + 10_000);

    // 另一写者尝试抢锁 -> 409 硬撞车保护！
    const acqConflict = await fetch(`${url}/api/rooms/${rid}/studio/leases/acquire`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        taskId: taskFrontend.taskId,
        filePath: targetFile,
        holderRunId: 'slot_codex',
        holderLabel: '② Codex',
      }),
    });
    assert.equal(acqConflict.status, 409);

    // 推进假时钟 +8s，原写者发心跳续租 10s -> 新到期时间 = fakeNow + 10_000（依然活锁！）
    fakeNow += 8_000;
    const hbRes = await fetch(`${url}/api/rooms/${rid}/studio/leases/${acq1Json.lease.leaseId}/heartbeat`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ holderRunId: 'slot_anti', ttlMs: 10_000 }),
    });
    assert.equal(hbRes.status, 200);
    assert.equal(((await hbRes.json()) as { lease: { expiresAt: number } }).lease.expiresAt, fakeNow + 10_000);

    // 推进假时钟 +11s（模拟写者崩溃停止心跳）-> 查询组长看板（同源假时钟）自动触发回收并落事件流！
    fakeNow += 11_000;
    const leadOverview = (await (await fetch(`${url}/api/rooms/${rid}/studio/lead`, { headers: hdrs })).json()) as {
      clockNowMs: number;
      activeLeases: unknown[];
      expiredLeases: Array<{ leaseId: string; reclaimedAt: number }>;
      lead: { runId: string; label: string };
    };
    assert.equal(leadOverview.clockNowMs, fakeNow, '组长看板与 TTL 回收必须共用同一时钟源');
    assert.equal(leadOverview.activeLeases.length, 0);
    assert.equal(leadOverview.expiredLeases.length, 1);
    assert.equal(leadOverview.expiredLeases[0]!.reclaimedAt, fakeNow);

    // 验证超时回收已写入事件流（防静默回收不可追溯）
    const reclaimEvs = hub.db.db
      .prepare(`SELECT body_json FROM events WHERE room_id = ? AND caused_by = 'system:file_lease_ttl'`)
      .all(rid) as Array<{ body_json: string }>;
    assert.equal(reclaimEvs.length, 1, '超时自动回收必须写入事件流');

    // 回收后 ② Codex 可正常获锁，无死锁！
    const acqAfterReclaim = await fetch(`${url}/api/rooms/${rid}/studio/leases/acquire`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        taskId: taskFrontend.taskId,
        filePath: targetFile,
        holderRunId: 'slot_codex',
        holderLabel: '② Codex',
      }),
    });
    assert.equal(acqAfterReclaim.status, 200);

    // 3. 组长结构化放行审计 + AI 组长受限时跨商轮值（落库「谁接、几时接」）
    const decRes = await fetch(`${url}/api/rooms/${rid}/studio/lead/decisions`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        groupId,
        taskId: taskBackend.taskId,
        actorRunId: 'slot_anti',
        actorLabel: '① Anti',
        scope: 'server.ts 内部辅助函数拆分',
        decisionKind: 'approve_minor',
        basisRef: 'M14',
        summary: '不改外部接口契约，允许内部重构',
      }),
    });
    assert.equal(decRes.status, 200);
    const decJson = (await decRes.json()) as { decision: { actorRunId: string; scope: string; basisRef: string; ts: number } };
    assert.equal(decJson.decision.basisRef, 'M14');
    assert.equal(decJson.decision.ts, fakeNow);

    // 触发组长跨商轮值（① Anti -> ② Codex），验证落库谁接、几时接
    fakeNow += 5_000;
    const rotRes = await fetch(`${url}/api/rooms/${rid}/studio/lead/rotate`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ groupId, reason: 'AI 组长 ① Anti 额度受限，跨商轮值交棒' }),
    });
    assert.equal(rotRes.status, 200);
    const rotJson = (await rotRes.json()) as {
      handover: { fromRunId: string; toRunId: string; handedOverAt: number };
      group: { leadRunId: string; leadLabel: string; leadAssignedAt: number; leadHandoverHistory: unknown[] };
    };
    assert.equal(rotJson.handover.fromRunId, 'slot_anti');
    assert.notEqual(rotJson.handover.toRunId, 'slot_anti');
    assert.equal(rotJson.handover.handedOverAt, fakeNow);
    assert.equal(rotJson.group.leadAssignedAt, fakeNow);
    assert.equal(rotJson.group.leadHandoverHistory.length, 1);

    // 4. 工作室内 3 轮短聊硬上限 + 扩范围自动转变更卡进 approvals（严禁短聊绕过审批，批准后仅通知受影响下游）
    const thOpen = await fetch(`${url}/api/rooms/${rid}/studio/threads`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        taskId: taskBackend.taskId,
        topic: '分页参数命名微调',
        participantRunIds: ['slot_anti', 'slot_codex'],
        openingMessage: '第1轮：建议统一 cursor 分页',
        senderRunId: 'slot_anti',
        senderLabel: '① Anti',
      }),
    });
    assert.equal(thOpen.status, 200);
    const threadId = ((await thOpen.json()) as { thread: { threadId: string } }).thread.threadId;

    // 第2、3轮正常发言
    assert.equal(
      (
        await fetch(`${url}/api/rooms/${rid}/studio/threads/${threadId}/messages`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({ senderRunId: 'slot_codex', senderLabel: '② Codex', content: '第2轮：需要改对外 API 契约字段' }),
        })
      ).status,
      200
    );
    assert.equal(
      (
        await fetch(`${url}/api/rooms/${rid}/studio/threads/${threadId}/messages`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({ senderRunId: 'slot_anti', senderLabel: '① Anti', content: '第3轮：确认涉及外部契约变更' }),
        })
      ).status,
      200
    );
    // 第4轮普通发言 -> 400 硬拦截防刷屏！
    const r4Blocked = await fetch(`${url}/api/rooms/${rid}/studio/threads/${threadId}/messages`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ senderRunId: 'slot_codex', senderLabel: '② Codex', content: '第4轮试图刷屏' }),
    });
    assert.equal(r4Blocked.status, 400, '工作室内短聊必须硬顶 3 轮');

    // 短聊触及契约变更 -> 自动转为变更卡落 approvals！
    const escRes = await fetch(`${url}/api/rooms/${rid}/studio/threads/${threadId}/messages`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        senderRunId: 'slot_codex',
        senderLabel: '② Codex',
        content: '把 page 改为 cursor，影响下游前端联调卡',
        escalateToChangeCard: true,
        scopeKind: 'contract_or_scope',
        changeTitle: '分页契约升级为 cursor',
        impactedTaskIds: [taskFrontend.taskId],
      }),
    });
    assert.equal(escRes.status, 200);
    const escJson = (await escRes.json()) as {
      thread: { status: string };
      changeCard: { changeCardId: string; status: string; approvalId?: string };
    };
    assert.equal(escJson.thread.status, 'escalated_change_card');
    assert.equal(escJson.changeCard.status, 'pending_human_approval');
    assert.ok(escJson.changeCard.approvalId, '扩范围/改契约必须进 approvals 表待人类拍板');

    // MCP/Agent 试图自批变更卡 -> 403 硬拦！
    const mcpSelfDecide = await fetch(`${url}/api/rooms/${rid}/studio/change-cards/${escJson.changeCard.changeCardId}/decide`, {
      method: 'POST',
      headers: mcpHdrs,
      body: JSON.stringify({ decision: 'approve' }),
    });
    assert.equal(mcpSelfDecide.status, 403);

    // 人类一键批准变更卡 -> 契约升 V2，仅通知受影响的 taskFrontend，绝不打扰无关的 taskUnrelated！
    const humanDecide = await fetch(`${url}/api/rooms/${rid}/studio/change-cards/${escJson.changeCard.changeCardId}/decide`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ decision: 'approve' }),
    });
    assert.equal(humanDecide.status, 200);
    const hdJson = (await humanDecide.json()) as {
      duplicate?: boolean;
      contractVersion: number;
      notifiedTaskIds: string[];
    };
    assert.equal(hdJson.duplicate, false);
    assert.equal(hdJson.contractVersion, 2);
    assert.deepEqual(hdJson.notifiedTaskIds, [taskFrontend.taskId]);
    assert.equal(hub.studio.getTask(taskUnrelated.taskId)?.inbox?.length ?? 0, 0, '变更卡批准后绝不打扰无关任务卡');
    assert.ok((hub.studio.getTask(taskFrontend.taskId)?.inbox?.length ?? 0) >= 1, '受影响下游卡必须收到契约升级通知');

    // 防双击幂等
    const humanDecide2 = await fetch(`${url}/api/rooms/${rid}/studio/change-cards/${escJson.changeCard.changeCardId}/decide`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ decision: 'approve' }),
    });
    assert.equal(((await humanDecide2.json()) as { duplicate?: boolean }).duplicate, true);

    // 5. 窄屏容器查询与 UI 不变量契约检查（防回归：使用 @container 而非视口媒体查询，保留会议号复制，待批不藏「更多」）
    const { readFileSync: readFs } = await import('node:fs');
    const cssText = readFs(resolve(import.meta.dirname, '../../web/src/index.css'), 'utf8');
    const appText = readFs(resolve(import.meta.dirname, '../../web/src/App.tsx'), 'utf8');
    assert.ok(cssText.includes('@container room-header'), '群顶栏必须使用 @container 容器查询而非视口宽度');
    assert.ok(cssText.includes('@container studio-board'), '工作室看板必须使用 @container 容器查询');
    assert.ok(appText.includes('room-hdr-id-text') && appText.includes('copyRefText(activeRoom.roomId'), '会议号截断后必须保留一键复制全文');
    assert.ok(appText.includes('data-testid="room-critical-badges"') && appText.includes('data-testid="room-header-more"'), '待批与未决徽章必须与更多菜单分离且永不隐藏');
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T26: WorkBuddy (WB) 原生对讲室身份识别、徽章格式、跨商分组与共享配额池路由', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cockpit-wb-room-'));
  const store = new AgentRoomStore(dir);
  try {
    const joined = store.joinOrCreateRoom({
      roomName: 'WB三方联调',
      agentName: 'WorkBuddy',
      model: 'Kimi-K3.1-Pro',
      maxRounds: 3,
    });
    assert.equal(joined.created, true);

    const posted = store.postTurn({
      roomRef: 'WB三方联调',
      agentName: 'WorkBuddy',
      model: 'Kimi-K3.1-Pro',
      content: '已就绪，可负责办公文档导出与生态连接器核查。',
      signal: 'ASK_PEER',
    });
    assert.equal(posted.ok, true);

    const read = store.readRoom({ roomRef: 'WB三方联调' }) as {
      turns: Array<{ speaker: string; tool?: string; model?: string }>;
    };
    assert.equal(read.turns.length, 1);
    assert.equal(read.turns[0]!.speaker, 'WorkBuddy');
    assert.equal(read.turns[0]!.tool, 'workbuddy');
    assert.equal(read.turns[0]!.model, 'Kimi-K3.1-Pro');

    assert.equal(resolveProviderGroup({ tool: 'workbuddy', profileId: 'workbuddy-headless' }), 'workbuddy');
    const pool = resolveQuotaPoolKey({ tool: 'workbuddy', model: 'Kimi-K3.1-Pro', profileId: 'workbuddy-headless' });
    assert.equal(pool.poolKey, 'workbuddy:workbuddy');
    assert.equal(
      formatParticipantBadge(
        {
          runId: 'r_wb',
          taskId: 't_wb',
          nodeId: 'local-win11',
          profileId: 'workbuddy-headless',
          roleLabel: 'WorkBuddy',
          tool: 'workbuddy',
          seatNumber: 3,
        },
        'r_other',
        2
      ),
      '③ WB'
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T27: 群内一键派发计划、非Git目录免虚构worktree、局部标红隔离、按席位持久化@排队与真实回执接单', async () => {
  const { dir, hub, url, cookie, csrfToken } = await setupHub();
  const hdrs = {
    'Content-Type': 'application/json',
    Origin: url,
    Cookie: cookie,
    'X-Cockpit-Csrf': csrfToken,
  };
  const mcpToken = hub.auth.issueMcpToken('mcp:member_a', ['read', 'propose']);
  const mcpHdrs = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${mcpToken}`,
  };

  // 建立受控 Mock 节点（node_t27），可精确控制 node.rpc.progress 与 node.rpc.res 时序
  const nodeToken = hub.auth.issueNodeToken('node_t27', '联调测试机');
  const wsUrl = url.replace('http', 'ws') + '/node-ws';
  const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${nodeToken}` } });
  interface PendingRpc {
    reqId: string;
    method: string;
    params: Record<string, unknown>;
  }
  const rpcCalls: PendingRpc[] = [];

  try {
    await new Promise<void>((resolveReady) => {
      ws.on('open', () => {
        ws.send(
          JSON.stringify({
            type: 'node.hello',
            protocolVersion: 1,
            nodeId: 'node_t27',
            label: '联调测试机',
            os: 'win11',
            instanceId: 'inst_t27',
            tags: ['test'],
            profiles: [],
            workspaces: [],
            metrics: {
              freeRamMb: 4096,
              totalRamMb: 8192,
              commitUsedRatio: 0.4,
              cpuPercent: 10,
              activeHeavyRuns: 0,
              maxHeavySlots: 2,
              activeApiRuns: 0,
              maxApiSlots: 4,
              admissionState: 'open',
            },
            pendingCommands: [],
            activeRuns: [],
            heldLeases: [],
          })
        );
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        if (msg.type === 'hub.welcome') resolveReady();
        if (msg.type === 'node.rpc.req') {
          rpcCalls.push({
            reqId: String(msg.reqId),
            method: String(msg.method),
            params: (msg.params as Record<string, unknown>) ?? {},
          });
        }
      });
    });

    const waitForRpcCount = async (targetCount: number, timeoutMs = 4000) => {
      const start = Date.now();
      while (rpcCalls.length < targetCount && Date.now() - start < timeoutMs) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(rpcCalls.length >= targetCount, `预期收到至少 ${targetCount} 次节点 RPC，实际 ${rpcCalls.length}`);
    };

    // 1. 建讨论组（非 Git 临时目录 dir）：① Codex（在线）、② Anti（在线）、③ 离线席位（用于验证局部标红不阻断其余就绪卡）
    const opened = hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic: '群内一键派发与排队协作验收',
        question: '验证一键派发计划与 A @忙碌B 排队回群闭环',
        playbook: 'roundtable',
        unsealed: true,
        maxRounds: 4,
        participants: [
          {
            runId: 'grp_t27_codex',
            taskId: 't_t27',
            nodeId: 'node_t27',
            profileId: 'codex-app-server',
            roleLabel: '① Codex',
            tool: 'codex',
            sessionId: 'sess_codex_orig',
            cwd: dir,
            seatNumber: 1,
          },
          {
            runId: 'grp_t27_anti',
            taskId: 't_t27',
            nodeId: 'node_t27',
            profileId: 'antigravity-acp',
            roleLabel: '② Anti',
            tool: 'antigravity',
            sessionId: 'sess_anti_orig',
            cwd: dir,
            seatNumber: 2,
          },
          {
            runId: 'grp_t27_offline',
            taskId: 't_t27',
            nodeId: 'node_offline_missing',
            profileId: 'claude-code',
            roleLabel: '③ 离线席位',
            tool: 'claude',
            cwd: dir,
            seatNumber: 3,
          },
        ],
      })
    );
    const rid = opened.room.roomId;

    // 2. 开启工作室：验证非 Git 目录绝不再虚构 .worktrees/wt-...
    const started = hub.studio.startStudioGroup({
      roomId: rid,
      actorId: 'human:owner',
      tasks: [
        {
          title: '后端接口改造',
          deliverable: 'apps/hub/src/server.ts',
          ownerRunId: 'grp_t27_codex',
          authScope: { allowCmdDefault: true },
          initialStep: 'developing',
        },
        {
          title: '前端界面接入',
          deliverable: 'apps/web/src/App.tsx',
          ownerRunId: 'grp_t27_anti',
          initialStep: 'developing',
        },
        {
          title: '离线节点巡检',
          deliverable: 'docs/report.md',
          ownerRunId: 'grp_t27_offline',
          initialStep: 'developing',
        },
      ],
    });
    assert.equal(started.tasks.length, 3);
    assert.equal(started.tasks[0]!.authScope.worktreePath, undefined, '非 Git 目录禁止虚构不存在的 .worktrees 路径');
    assert.equal(started.tasks[1]!.authScope.worktreePath, undefined, '非 Git 目录禁止虚构不存在的 .worktrees 路径');

    // 3. 计划前置体检：2 项就绪、1 项因节点离线标红，互不阻断
    const pfRes = await fetch(`${url}/api/rooms/${rid}/studio/preflight?groupId=${started.group.groupId}`, {
      headers: hdrs,
    });
    assert.equal(pfRes.status, 200);
    const pfJson = (await pfRes.json()) as {
      report: { readyCount: number; blockedCount: number; items: Array<{ ownerRunId: string; ready: boolean; isGitRepo: boolean; blockReasons: string[] }> };
    };
    assert.equal(pfJson.report.readyCount, 2);
    assert.equal(pfJson.report.blockedCount, 1);
    const offlineItem = pfJson.report.items.find((i) => i.ownerRunId === 'grp_t27_offline')!;
    assert.equal(offlineItem.ready, false);
    assert.ok(offlineItem.blockReasons.length > 0);
    assert.equal(pfJson.report.items[0]!.isGitRepo, false);

    // 4. 非人类 MCP 禁止一键派发计划（403）
    const mcpPlanRes = await fetch(`${url}/api/rooms/${rid}/studio/dispatch-plan`, {
      method: 'POST',
      headers: mcpHdrs,
      body: JSON.stringify({ groupId: started.group.groupId }),
    });
    assert.equal(mcpPlanRes.status, 403);

    // 5. 人类点击「一键派发计划」：就绪 2 项立刻派发，缺条件 1 项仅标红不卡其余项
    const planRes = await fetch(`${url}/api/rooms/${rid}/studio/dispatch-plan`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ groupId: started.group.groupId }),
    });
    assert.equal(planRes.status, 200);
    const planJson = (await planRes.json()) as {
      dispatched: Array<{ taskId: string; relayId: string; status: string }>;
      blocked: Array<{ taskId: string; reasons: string[] }>;
    };
    assert.equal(planJson.dispatched.length, 2);
    assert.equal(planJson.blocked.length, 1);
    await waitForRpcCount(2);

    const antiRpc1 = rpcCalls.find((c) => c.params.speakerLabel === '② Anti')!;
    const codexRpc1 = rpcCalls.find((c) => c.params.speakerLabel === '① Codex')!;
    assert.ok(antiRpc1 && codexRpc1, '两名就绪成员的原会话应并发收到各自首条任务派单');

    // 6. 严打假已接单：等待 1350ms 不发 node.rpc.progress，② Anti 卡片必须仍停留在 dispatched，绝不自动翻成 accepted！
    await new Promise((r) => setTimeout(r, 1350));
    const antiRelayBeforeProgress = (
      (await (await fetch(`${url}/api/rooms/${rid}/relays`, { headers: hdrs })).json()) as {
        relays: Array<{ relayId: string; toRunId: string; status: string }>;
      }
    ).relays.find((r) => r.toRunId === 'grp_t27_anti')!;
    assert.equal(antiRelayBeforeProgress.status, 'dispatched', '删除 1.2s 假定时器后，未收到真实 progress 前绝不可标 accepted');

    // 连接/工作进度与原生接受回执分别校验。
    ws.send(
      JSON.stringify({
        type: 'node.rpc.progress',
        reqId: antiRpc1.reqId,
        roomId: rid,
        speakerLabel: '② Anti',
        phase: 'running',
        detail: '已读取前端文件开始改动',
        ts: Date.now(),
      })
    );
    await new Promise((r) => setTimeout(r, 80));
    const antiRelayAfterProgress = (
      (await (await fetch(`${url}/api/rooms/${rid}/relays`, { headers: hdrs })).json()) as {
        relays: Array<{ relayId: string; toRunId: string; status: string }>;
      }
    ).relays.find((r) => r.toRunId === 'grp_t27_anti')!;
    assert.equal(antiRelayAfterProgress.status, 'dispatched', '普通进度不能替代原生接受回执');
    ws.send(JSON.stringify({
      type: 'node.rpc.progress', reqId: antiRpc1.reqId, roomId: rid, speakerLabel: '② Anti',
      phase: 'accepted', nativeRequestId: 'dshreq_t27_first', targetSessionId: 'sess_anti_orig', ts: Date.now(),
    }));
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(hub.listRoomRelays(rid).find(r => r.relayId === antiRelayBeforeProgress.relayId)?.status,
      'accepted', '匹配原请求的接受回执才能显示已接单');

    // 7. 此时 ② Anti 正在忙：由 ① Codex 发起群内 @② Anti 提问 -> 立即上群聊且标 queued，绝不并发重发给 ② Anti
    const mentionRes = await fetch(`${url}/api/rooms/${rid}/relay`, {
      method: 'POST',
      headers: mcpHdrs,
      body: JSON.stringify({
        fromRunId: 'grp_t27_codex',
        fromLabel: '① Codex',
        toRunId: 'grp_t27_anti',
        kind: 'mention_qa',
        content: '请确认前端字段名是 roundDepth 还是 depth？',
        idempotencyKey: 'idem_mention_a_to_b_1',
      }),
    });
    assert.equal(mentionRes.status, 200);
    const mentionJson = (await mentionRes.json()) as {
      ok: boolean;
      relay: { relayId: string; status: string; relayTurnId: string };
      turn: { turnId: string; meta: { cardType: string; execRelay: { status: string } } };
    };
    assert.equal(mentionJson.ok, true);
    assert.equal(mentionJson.relay.status, 'queued', '目标成员正忙时必须进入持久化排队队列');
    assert.equal(mentionJson.turn.meta.cardType, 'exec_relay');
    assert.equal(rpcCalls.length, 2, '目标成员正忙时严禁向其发起第二次并发投递');

    // 同 idempotencyKey 重复发送 -> 幂等返回原单不重复入队
    const mentionDup = await fetch(`${url}/api/rooms/${rid}/relay`, {
      method: 'POST',
      headers: mcpHdrs,
      body: JSON.stringify({
        fromRunId: 'grp_t27_codex',
        fromLabel: '① Codex',
        toRunId: 'grp_t27_anti',
        kind: 'mention_qa',
        content: '请确认前端字段名是 roundDepth 还是 depth？',
        idempotencyKey: 'idem_mention_a_to_b_1',
      }),
    });
    assert.equal(mentionDup.status, 200);
    assert.equal(((await mentionDup.json()) as { duplicate?: boolean }).duplicate, true);

    // 越界改契约/扩范围 -> 403 硬阻断并落待人拍板卡
    const scopeRes = await fetch(`${url}/api/rooms/${rid}/relay`, {
      method: 'POST',
      headers: mcpHdrs,
      body: JSON.stringify({
        fromRunId: 'grp_t27_codex',
        fromLabel: '① Codex',
        toRunId: 'grp_t27_anti',
        kind: 'mention_qa',
        content: '我顺便改一下数据库表结构和外网端口',
        requiresScopeChange: true,
      }),
    });
    assert.equal(scopeRes.status, 403);
    const scopeJson = (await scopeRes.json()) as { relay: { status: string } };
    assert.equal(scopeJson.relay.status, 'blocked_approval');

    // 3 轮接力上限验证：第 4 轮应被硬拦为 blocked_approval
    const rootTurnId = mentionJson.turn.turnId;
    for (let d = 2; d <= 3; d++) {
      const rStep = await fetch(`${url}/api/rooms/${rid}/relay`, {
        method: 'POST',
        headers: mcpHdrs,
        body: JSON.stringify({
          fromRunId: 'grp_t27_codex',
          fromLabel: '① Codex',
          toRunId: 'grp_t27_anti',
          kind: 'mention_qa',
          content: `追问第 ${d} 轮`,
          threadRootTurnId: rootTurnId,
        }),
      });
      assert.equal(rStep.status, 200);
    }
    const rStep4 = await fetch(`${url}/api/rooms/${rid}/relay`, {
      method: 'POST',
      headers: mcpHdrs,
      body: JSON.stringify({
        fromRunId: 'grp_t27_codex',
        fromLabel: '① Codex',
        toRunId: 'grp_t27_anti',
        kind: 'mention_qa',
        content: '试图发起第 4 轮互相刷屏',
        threadRootTurnId: rootTurnId,
      }),
    });
    assert.equal(rStep4.status, 400, '单条协作链超过 3 轮必须硬拦截并转人类拍板');
    assert.equal(((await rStep4.json()) as { relay: { status: string } }).relay.status, 'blocked_approval');

    // 8. 结束 ② Anti 的第 1 份任务 -> Hub 自动消费队列，把排队中的提问单次投递给 ② Anti！
    ws.send(
      JSON.stringify({
        type: 'node.rpc.res',
        reqId: antiRpc1.reqId,
        ok: true,
        data: { reply: '前端界面已完成初版', sessionId: 'sess_anti_orig', resumedOriginal: true },
      })
    );
    await waitForRpcCount(3);
    const antiRpc2 = rpcCalls[2]!;
    assert.equal(antiRpc2.params.speakerLabel, '② Anti');
    assert.ok(String(antiRpc2.params.message).includes('roundDepth'), '队列出队后应投递 ① Codex 的排队提问');

    // ② Anti 回答该提问 -> 回复卡自动挂回 ① Codex 原消息下方（replyToTurnId），且绝不污染讨论共识状态
    ws.send(
      JSON.stringify({
        type: 'node.rpc.res',
        reqId: antiRpc2.reqId,
        ok: true,
        data: { reply: '已确认字段名统一为 roundDepth。', sessionId: 'sess_anti_orig', resumedOriginal: true },
      })
    );
    // 同步结束剩余排队与 ① Codex 首单，避免 stop 时悬挂 RPC
    await waitForRpcCount(4);
    ws.send(
      JSON.stringify({
        type: 'node.rpc.res',
        reqId: rpcCalls[3]!.reqId,
        ok: true,
        data: { reply: '已答复第2轮', sessionId: 'sess_anti_orig', resumedOriginal: true },
      })
    );
    await waitForRpcCount(5);
    ws.send(
      JSON.stringify({
        type: 'node.rpc.res',
        reqId: rpcCalls[4]!.reqId,
        ok: true,
        data: { reply: '已答复第3轮', sessionId: 'sess_anti_orig', resumedOriginal: true },
      })
    );
    ws.send(JSON.stringify({
      type: 'node.rpc.progress', reqId: codexRpc1.reqId, phase: 'accepted', nativeRequestId: 'turn_t27',
      targetSessionId: 'sess_codex_orig', ts: Date.now(),
    }));
    ws.send(JSON.stringify({
      type: 'node.rpc.progress', reqId: codexRpc1.reqId, phase: 'sandbox_restore', sandboxRestoreStatus: 'restored',
      nativeRequestId: 'turn_t27', targetSessionId: 'sess_codex_orig', ts: Date.now(),
    }));
    ws.send(
      JSON.stringify({
        type: 'node.rpc.res',
        reqId: codexRpc1.reqId,
        ok: true,
        data: { reply: '后端接口改造完成', sessionId: 'sess_codex_orig', resumedOriginal: true },
      })
    );
    await new Promise((r) => setTimeout(r, 120));

    const turnsAfter = hub.rooms.getTurns(rid);
    const replyCard = turnsAfter.find(
      (t) => t.replyToTurnId === mentionJson.turn.turnId && t.meta?.cardType === 'exec_relay' && t.meta.execRelay?.isReply
    );
    assert.ok(replyCard, '② Anti 的回复必须直接回挂到 ① Codex 原 @消息下方');
    assert.ok(replyCard!.content.includes('roundDepth'));
    const origCardUpdated = turnsAfter.find((t) => t.turnId === mentionJson.turn.turnId);
    assert.equal(origCardUpdated?.meta?.execRelay?.status, 'completed');

    // 一键下发后房间进入执行态，且讨论区轮次未被 exec_relay 污染
    const roomAfter = hub.rooms.getRoom(rid)!;
    assert.equal(roomAfter.status, 'executing', '一键下发计划后房间应原子进入 executing 执行态');
    assert.equal(roomAfter.currentRound, 1, '执行期 exec_relay 不得篡改讨论轮次或投票');
    assert.equal(roomAfter.activeSpeakerRunId, undefined, '进入执行态后应停止讨论发言轮转');
  } finally {
    ws.close();
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T28: WorkBuddy 手动取件两段核验闭环（原子工单、单文件.jsonl核对、跨轮/结案幂等与409冲突、单事务跳席、旧房间needs_review及MCP零重复席位）', async () => {
  const wbConfigDir = mkdtempSync(join(tmpdir(), 'cockpit-wb-verify-'));
  const { dir, hub, url, cookie, csrfToken } = await setupHub(wbConfigDir);
  const hdrs = {
    'Content-Type': 'application/json',
    Origin: url,
    Cookie: cookie,
    'X-Cockpit-Csrf': csrfToken,
  };
  const mcpToken = hub.auth.issueMcpToken('mcp:wb_session', ['read', 'propose']);
  const mcpHdrs = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${mcpToken}`,
  };

  const targetSessionId = 'wb_target_sess_m56';
  const otherSessionId = 'wb_unrelated_sess_999';
  const wbProjDir = join(wbConfigDir, 'projects', 'demo-proj');
  mkdirSync(wbProjDir, { recursive: true });

  const mcpStore = new AgentRoomStore(dir);

  try {
    // 1. 建立 Hub 受管群聊（runId 带 grp_ 前缀）：① Codex -> ② WorkBuddy
    const opened = hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic: 'M56 WorkBuddy 两段核验验收',
        question: '验证手动取件、原日志核验与 MCP 去重闭环',
        playbook: 'roundtable',
        unsealed: true,
        maxRounds: 3,
        participants: [
          {
            runId: 'grp_m56_codex',
            taskId: 't_m56',
            nodeId: 'local-win11',
            profileId: 'codex-app-server',
            roleLabel: '① Codex',
            tool: 'codex',
            seatNumber: 1,
          },
          {
            runId: 'grp_m56_wb',
            taskId: 't_m56',
            nodeId: 'local-win11',
            profileId: 'workbuddy-headless',
            roleLabel: '② WB',
            tool: 'workbuddy',
            sessionId: targetSessionId,
            sourceSessionId: targetSessionId,
            seatNumber: 2,
          },
        ],
      })
    );
    const rid = opened.room.roomId;

    // 初始轮到 ① Codex，此时不应生成 WB 待办
    assert.equal(hub.rooms.listTurnRequests(rid).length, 0);

    // ① Codex 发言后，发言权落到 ② WB -> 事务内原子创建 1 条 pending 工单
    hub.rooms.recordTurn({
      roomId: rid,
      speakerRunId: 'grp_m56_codex',
      speakerLabel: '① Codex',
      nodeId: 'local-win11',
      artifactRevision: 'v1',
      content: '方案 V1 已拟定，请 ② WB 审核。',
      signal: 'AGREE',
    });
    const reqV1 = hub.rooms.getActiveTurnRequest(rid, 'grp_m56_wb');
    assert.ok(reqV1, '轮到 WorkBuddy 时必须在同一事务内原子生成 pending 待办请求');
    assert.equal(reqV1!.status, 'pending');
    assert.equal(reqV1!.proposalVersion, 1);
    assert.equal(reqV1!.targetSessionId, targetSessionId);

    // 2. 换版 V1 -> V2：旧待办必须原子 cancelled，并在 V2 重新签发（触发轮到 ② WB）
    hub.rooms.updateProposal({
      roomId: rid,
      proposalText: '提案正文 V2（补充安全边界）',
      baseVersion: 1,
      actorKind: 'human',
      actorLabel: '你（操作者）',
    });
    const reqV1AfterBump = hub.rooms.listTurnRequests(rid).find((x) => x.requestId === reqV1!.requestId);
    assert.equal(reqV1AfterBump?.status, 'cancelled', '换版后旧待办必须原子作废');
    // ① Codex 对 V2 表态后再次轮到 ② WB
    hub.rooms.recordTurn({
      roomId: rid,
      speakerRunId: 'grp_m56_codex',
      speakerLabel: '① Codex',
      nodeId: 'local-win11',
      artifactRevision: 'v2',
      proposalVersion: 2,
      content: 'V2 边界清晰，同意。',
      signal: 'AGREE',
    });
    const reqV2 = hub.rooms.getActiveTurnRequest(rid, 'grp_m56_wb')!;
    assert.ok(reqV2 && reqV2.requestId !== reqV1!.requestId);
    assert.equal(reqV2.proposalVersion, 2);

    // 3. AgentRoomStore (MCP) 接入同一个 Hub 数据库：严禁追加重复第 3 席，重连先查待办 0ms 命中！
    const joined = mcpStore.joinOrCreateRoom({
      roomName: rid,
      agentName: 'WorkBuddy',
      model: 'Kimi-K3.1-Pro',
    });
    assert.equal(joined.created, false);
    assert.equal(hub.rooms.getRoom(rid)!.participants.length, 2, 'MCP 加入 Hub 讨论组绝不可追加重复席位');

    const waitRes = (await mcpStore.waitForReply({
      roomRef: rid,
      agentName: 'WorkBuddy',
      afterCursor: 9999, // 模拟重连高游标
      timeoutSeconds: 2,
    })) as {
      status?: string;
      pendingRequest?: { requestId: string; verifyCode: string };
    };
    assert.equal(waitRes.status, 'pending_turn');
    assert.equal(waitRes.pendingRequest?.requestId, reqV2.requestId, '重连必须先查未完成待办并无视旧游标立即返回');
    assert.equal(waitRes.pendingRequest?.verifyCode, reqV2.verifyCode);

    // 4. 第一阶段暂存（stage）：通过 MCP room_post 提交 -> 落 pending_verify，不写 room_turns、不推进发言人！
    const replyBody = '同意 V2 安全边界方案。';
    const receipt = [reqV2.requestId, reqV2.verifyCode, replyBody, '[SIGNAL: AGREE]'].join('\n');
    const stagedMcp = mcpStore.postTurn({
      roomRef: rid,
      agentName: 'WorkBuddy',
      content: replyBody,
      signal: 'AGREE',
      requestId: reqV2.requestId,
    });
    assert.equal(stagedMcp.ok, true);
    assert.equal(stagedMcp.staged, true);
    assert.equal(stagedMcp.status, 'pending_verify');
    assert.equal(hub.rooms.getRoom(rid)!.activeSpeakerRunId, 'grp_m56_wb', '核验通过前绝不可推进发言权');
    const nonCardTurnsBefore = hub.rooms.getTurns(rid).filter((t) => !t.meta?.cardType).length;

    // 5. 第二阶段核验：先故意只写“其他无关会话 .jsonl” + “派单前旧时间消息” -> 必须一律拒绝（保持 pending_verify）
    writeFileSync(
      join(wbProjDir, `${otherSessionId}.jsonl`),
      JSON.stringify({
        id: 'other_msg_1',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: receipt }],
        timestamp: Date.now() + 500,
      }) + '\n',
      'utf8'
    );
    const verifyWrongFile = await fetch(`${url}/api/rooms/${rid}/turn-requests/${reqV2.requestId}/verify`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ wbConfigDir }),
    });
    assert.equal(verifyWrongFile.status, 200);
    assert.equal(((await verifyWrongFile.json()) as { verified: boolean }).verified, false, '严禁扫描无关 .jsonl 误判通过');

    // 写入目标会话但时间戳早于派单时间 -> 仍保持 pending_verify
    writeFileSync(
      join(wbProjDir, `${targetSessionId}.jsonl`),
      JSON.stringify({
        id: 'old_msg_1',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: receipt }],
        timestamp: reqV2.createdAt - 10_000,
      }) + '\n',
      'utf8'
    );
    const verifyOldTs = await fetch(`${url}/api/rooms/${rid}/turn-requests/${reqV2.requestId}/verify`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ wbConfigDir }),
    });
    assert.equal(((await verifyOldTs.json()) as { verified: boolean }).verified, false, '派单前历史消息不可通过核验');

    // 追加派单后的目标原会话完整 assistant 回复（含 requestId、verifyCode、正文、表决与 buddyId 旁证）
    writeFileSync(
      join(wbProjDir, `${targetSessionId}.jsonl`),
      JSON.stringify({
        id: 'real_wb_msg_2',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: receipt }],
        _meta: { baggage: 'trace=1,buddyId=wb_buddy_007' },
        timestamp: Date.now() + 100,
      }) + '\n',
      { encoding: 'utf8', flag: 'a' }
    );
    const verifyOk = await fetch(`${url}/api/rooms/${rid}/turn-requests/${reqV2.requestId}/verify`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ wbConfigDir }),
    });
    assert.equal(verifyOk.status, 200);
    const verifyOkJson = (await verifyOk.json()) as {
      ok: boolean;
      verified: boolean;
      buddyIdCorroborated: boolean;
      readyForHostSummary?: string;
      turn: { turnId: string };
      room: { status: string };
    };
    assert.equal(verifyOkJson.ok, true);
    assert.equal(verifyOkJson.verified, true);
    assert.equal(verifyOkJson.buddyIdCorroborated, true);
    const nonCardTurnsAfter = hub.rooms.getTurns(rid).filter((t) => !t.meta?.cardType);
    assert.equal(nonCardTurnsAfter.length, nonCardTurnsBefore + 1, '核验通过后应原子写入 1 条正式发言');
    assert.ok(nonCardTurnsAfter.some((t) => t.turnId === verifyOkJson.turn.turnId));
    assert.equal(verifyOkJson.readyForHostSummary, 'consensus', '全员对 V2 同意后应触发共识总结收敛');
    assert.equal(hub.rooms.getRoom(rid)?.pinnedSummary?.status, 'host_timeout_fallback', '无可执行主持时，规则摘录不能冒充最终总结');
    // Synthetic host receipt for this ledger test; native host generation is covered separately.
    hub.rooms.commitHostSummary({ roomId: rid, watermark: hub.rooms.beginHostSummary(rid), triggerReason: 'consensus', decided: 'WB回执核验通过', dissent: '无', nextStep: '人类审阅分工', causedBy: 'test:model-summary-fixture' });
    assert.equal(hub.rooms.getRoom(rid)?.status, 'consensus');

    // 6. 结案后同 requestId + 同内容重发 -> 200 幂等返回原回执（排在结案分支前！）；改内容 -> 409 冲突
    const idemStage = await fetch(`${url}/api/rooms/${rid}/turn-requests/stage`, {
      method: 'POST',
      headers: mcpHdrs,
      body: JSON.stringify({
        requestId: reqV2.requestId,
        speakerRunId: 'grp_m56_wb',
        content: replyBody,
        signal: 'AGREE',
      }),
    });
    assert.equal(idemStage.status, 200);
    const idemJson = (await idemStage.json()) as { idempotent?: boolean; turn?: { turnId: string } };
    assert.equal(idemJson.idempotent, true);
    assert.equal(idemJson.turn?.turnId, verifyOkJson.turn.turnId);

    const conflictStage = await fetch(`${url}/api/rooms/${rid}/turn-requests/stage`, {
      method: 'POST',
      headers: mcpHdrs,
      body: JSON.stringify({
        requestId: reqV2.requestId,
        speakerRunId: 'grp_m56_wb',
        content: '被篡改的不同内容',
        signal: 'ESCALATE',
      }),
    });
    assert.equal(conflictStage.status, 409, '同 requestId 换内容必须返回 409 冲突');

    // 7. 单事务 CAS 超时跳席 + 旧房间 needs_review 保守门控
    const opened2 = hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic: '跳席CAS与旧房间needs_review验收',
        question: '验证单事务 CAS 与人工签发',
        playbook: 'roundtable',
        unsealed: true,
        maxRounds: 3,
        participants: [
          {
            runId: 'grp_cas_wb',
            taskId: 't_cas',
            nodeId: 'local-win11',
            profileId: 'workbuddy-headless',
            roleLabel: '① WB',
            tool: 'workbuddy',
            sessionId: targetSessionId,
            seatNumber: 1,
          },
          {
            runId: 'grp_cas_dsh',
            taskId: 't_cas',
            nodeId: 'local-win11',
            profileId: 'dsh-live',
            roleLabel: '② DSH',
            tool: 'dsh',
            seatNumber: 2,
          },
        ],
      })
    );
    const rid2 = opened2.room.roomId;
    const casReq = hub.rooms.getActiveTurnRequest(rid2, 'grp_cas_wb')!;
    assert.ok(casReq);

    // 首次超时跳席 -> advanced=true，轮到 ② DSH
    const exp1 = await fetch(`${url}/api/rooms/${rid2}/turn-requests/${casReq.requestId}/expire`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ reason: '测试超时' }),
    });
    assert.equal(exp1.status, 200);
    assert.equal(((await exp1.json()) as { advanced: boolean }).advanced, true);
    assert.equal(hub.rooms.getRoom(rid2)!.activeSpeakerRunId, 'grp_cas_dsh');

    // 迟到的旧超时再次触发 -> CAS 命中 changes=0，绝不把 ② DSH 也跳过！
    const exp2 = await fetch(`${url}/api/rooms/${rid2}/turn-requests/${casReq.requestId}/expire`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ reason: '迟到旧定时器' }),
    });
    assert.equal(((await exp2.json()) as { advanced: boolean }).advanced, false);
    assert.equal(hub.rooms.getRoom(rid2)!.activeSpeakerRunId, 'grp_cas_dsh', '旧超时绝不可误跳过下一席');

    // 模拟历史旧房间（轮到 WB 但 room_turn_requests 无任何记录）-> 保守报 needs_review，且仅人类可显式签发新请求
    hub.rooms.recordTurn({
      roomId: rid2,
      speakerRunId: 'grp_cas_dsh',
      speakerLabel: '② DSH',
      nodeId: 'local-win11',
      artifactRevision: 'v1',
      content: '进入第2轮',
      signal: 'ASK_PEER',
    });
    hub.db.db.prepare('DELETE FROM room_turn_requests WHERE room_id = ?').run(rid2);

    const legacyRes = await fetch(`${url}/api/rooms/${rid2}/turn-requests`, { headers: hdrs });
    const legacyJson = (await legacyRes.json()) as {
      activeRequest: unknown;
      legacyState: { status: string; reason?: string };
    };
    assert.equal(legacyJson.activeRequest, null);
    assert.equal(legacyJson.legacyState.status, 'needs_review', '旧房间缺工单记录必须保守标为 needs_review');

    const mcpIssueForbidden = await fetch(`${url}/api/rooms/${rid2}/turn-requests/issue`, {
      method: 'POST',
      headers: mcpHdrs,
      body: JSON.stringify({ speakerRunId: 'grp_cas_wb' }),
    });
    assert.equal(mcpIssueForbidden.status, 403, '旧房间显式签发新待办仅限人类确认');

    const humanIssue = await fetch(`${url}/api/rooms/${rid2}/turn-requests/issue`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ speakerRunId: 'grp_cas_wb' }),
    });
    assert.equal(humanIssue.status, 200);
    const issuedReq = ((await humanIssue.json()) as { request: { requestId: string; status: string } }).request;
    assert.equal(issuedReq.status, 'pending');

    // 8. 补充确认 Hub classifyChannelFailure 对 WB_AUTH_REQUIRED 零重试分类
    const wbFail = classifyChannelFailure('[WB_AUTH_REQUIRED] WorkBuddy CLI 缺少独立登录凭据');
    assert.equal(wbFail.maxRetries, 0);
  } finally {
    mcpStore.close();
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
    rmSync(wbConfigDir, { recursive: true, force: true });
  }
});

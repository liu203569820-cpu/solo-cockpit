import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { RunnerLedger } from './ledger.js';
import { invalidateCodexExeCache, probeLocalCli, resolveSafeSpawn } from './adapters/types.js';
import {
  detectCodexRunningFromTail,
  isCodexWriterLocked,
  listAllLocalSessions,
  readAntigravitySourceMeta,
  readCodexThreadMeta,
  readLocalSessionDetail,
  readWorkBuddySourceMeta,
} from './session-scanner.js';
import {
  classifyChannelError,
  isCodexNotificationForMainThread,
  isVerifiedSidecarAccepted,
  normalizeAntigravityLoopbackAddress,
  resolveCodexAcceptedReceipt,
  sendAntigravityDesktopViaBridge,
} from './session-sender.js';
import {
  conditionalMergeCandidate,
  createCheckpointAndBundle,
  createIsolatedWorktree,
  inspectChangedRiskFiles,
  removeWorktreeSafe,
  runGit,
  verifyAndImportBundle,
} from './git-ops.js';

test('T02/T12: Runner 持久账本重启标记 outcome_unknown 与冻结租约代次防重入', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cockpit-ledger-test-'));
  try {
    const ledger1 = new RunnerLedger(dir);
    ledger1.saveCommand({ commandId: 'cmd_crash_1', payloadDigest: 'd1', runId: 'r1', state: 'executing' });
    ledger1.freezeLeaseEpoch('lease_1', 2);
    ledger1.close();

    // 模拟崩溃重启重新打开账本
    const ledger2 = new RunnerLedger(dir);
    const unknowns = ledger2.markInFlightAsUnknownOnBoot();
    assert.equal(unknowns.length, 1);
    assert.equal(unknowns[0]!.commandId, 'cmd_crash_1');
    assert.equal(ledger2.getCommand('cmd_crash_1')?.state, 'outcome_unknown');

    // 旧代次（<=2）必须持续保持冻结，更高代次（3）才放行
    assert.equal(ledger2.isLeaseEpochFrozen('lease_1', 1), true);
    assert.equal(ledger2.isLeaseEpochFrozen('lease_1', 2), true);
    assert.equal(ledger2.isLeaseEpochFrozen('lease_1', 3), false);
    ledger2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T05/T11/T12: 真实 Git Worktree 隔离、中文路径、防密钥外泄 Bundle 交接与条件引用合并', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-git-中文路径-'));
  const repoA = join(root, 'repo-源节点');
  const repoB = join(root, 'repo-目标节点');
  const wtDir = join(root, 'wt-task1');
  const tmpBundle = join(root, 'handoff-tmp');
  const mergeTmp = join(root, 'merge-tmp');

  try {
    // 1. 初始化源仓库（模拟 Win11 主仓）
    const { mkdirSync } = await import('node:fs');
    mkdirSync(repoA, { recursive: true });
    await runGit(repoA, ['init', '-b', 'main']);
    await runGit(repoA, ['config', 'user.name', 'tester']);
    await runGit(repoA, ['config', 'user.email', 'tester@local']);
    writeFileSync(join(repoA, 'app.ts'), 'export const v = 1;\n', 'utf8');
    writeFileSync(join(repoA, 'app.test.ts'), 'export const ok = true;\n', 'utf8');
    await runGit(repoA, ['add', '-A']);
    await runGit(repoA, ['commit', '-m', 'init']);
    const { stdout: baseSha } = await runGit(repoA, ['rev-parse', 'HEAD']);

    // 同时克隆一份到 repoB（模拟第二台拥有共同基线的机器）
    await runGit(root, ['clone', repoA, repoB]);
    // 另建一个非检出分支 release 用于测试 git update-ref 条件原子前移
    await runGit(repoA, ['branch', 'release', baseSha]);

    // 2. 创建独立 Worktree（不污染主仓），并写入源码 + 测试文件 + 疑似 .env 密钥文件
    const wt = await createIsolatedWorktree({ repoPath: repoA, worktreePath: wtDir, branch: 'agent/t1', baseRef: baseSha });
    assert.ok(wt.portBase > 0);
    writeFileSync(join(wtDir, 'app.ts'), 'export const v = 2;\n', 'utf8');
    writeFileSync(join(wtDir, 'app.test.ts'), 'export const ok = false;\n', 'utf8');
    writeFileSync(join(wtDir, '.env'), 'SECRET_KEY=should_never_export\n', 'utf8');

    // 校验防作弊风险文件识别
    const risk = await inspectChangedRiskFiles(wtDir, baseSha, ['app.ts']);
    assert.ok(risk.testFilesChanged.includes('app.test.ts'));
    assert.ok(risk.protectedChanges.includes('app.ts'));

    // 3. 私有临时索引打包检查点 + 增量 Bundle（必须自动排除 .env！）
    const cp = await createCheckpointAndBundle({ worktreePath: wtDir, baseSha, handoffId: 'hof_01', tempDir: tmpBundle });
    assert.equal(cp.metadataOnly, false);
    assert.ok(cp.excludedSuspicious.includes('.env'));
    assert.ok(cp.bundlePath && cp.bundleSha256);

    // 4. 在目标机器 repoB 上验证 SHA-256 + git bundle verify + 导入
    const badVerify = await verifyAndImportBundle({
      repoPath: repoB,
      bundlePath: cp.bundlePath!,
      expectedSha256: '0000bad',
      expectedBaseSha: baseSha,
      expectedHeadSha: cp.headSha,
      handoffId: 'hof_01',
    });
    assert.equal(badVerify.ok, false);

    const goodVerify = await verifyAndImportBundle({
      repoPath: repoB,
      bundlePath: cp.bundlePath!,
      expectedSha256: cp.bundleSha256!,
      expectedBaseSha: baseSha,
      expectedHeadSha: cp.headSha,
      handoffId: 'hof_01',
    });
    assert.equal(goodVerify.ok, true);

    // 5. 测试合并出口：
    // 5a. main 分支已在主工作树检出 -> 绝不改写 main 引用，返回 checked_out_handoff
    const mMain = await conditionalMergeCandidate({
      repoPath: repoA,
      targetBranch: 'main',
      targetOldSha: baseSha,
      candidateSha: cp.headSha,
      tempIntegrationDir: mergeTmp,
    });
    assert.equal(mMain.ok, true);
    if (mMain.ok) assert.equal(mMain.deliveryMode, 'checked_out_handoff');

    // 5b. release 分支未被检出 -> 通过 git update-ref 条件前移成功
    const mRel = await conditionalMergeCandidate({
      repoPath: repoA,
      targetBranch: 'release',
      targetOldSha: baseSha,
      candidateSha: cp.headSha,
      tempIntegrationDir: mergeTmp,
    });
    assert.equal(mRel.ok, true);
    if (mRel.ok) assert.equal(mRel.deliveryMode, 'updated_ref');

    // 5c. 再次以过期 targetOldSha 尝试合并 release -> 必须失败保护！
    const mStale = await conditionalMergeCandidate({
      repoPath: repoA,
      targetBranch: 'release',
      targetOldSha: baseSha,
      candidateSha: cp.headSha,
      tempIntegrationDir: mergeTmp,
    });
    assert.equal(mStale.ok, false);

    await removeWorktreeSafe(repoA, wtDir);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('T13: Antigravity (Anti) 会话扫描接口可用且无子代理污染', () => {
  const list = listAllLocalSessions('test-node', '测试节点', { tool: 'antigravity', forceRefresh: true, maxPerTool: 20 });
  assert.ok(Array.isArray(list));
  for (const s of list) {
    assert.equal(s.tool, 'antigravity');
    assert.ok(s.sessionId.length > 0);
    assert.ok(s.title.length > 0);
    assert.ok(s.key === `test-node:antigravity:${s.sessionId}`);
    assert.ok(s.sourceStore === 'app' || s.sourceStore === 'cli');
  }
});

test('T14: Codex/Anti 元数据透传与锁检测助手可靠可用', () => {
  const codexProbe = probeLocalCli('codex');
  if (codexProbe.installed) {
    assert.ok(codexProbe.executable && codexProbe.executable.length > 0);
  }
  const codexList = listAllLocalSessions('test-node', '测试节点', { tool: 'codex', forceRefresh: true, maxPerTool: 5 });
  for (const s of codexList) {
    assert.equal(typeof isCodexWriterLocked(s.sessionId), 'boolean');
    const meta = readCodexThreadMeta(s.sessionId);
    if (meta) {
      assert.equal(typeof meta.writerLocked, 'boolean');
    }
  }
  const agyList = listAllLocalSessions('test-node', '测试节点', { tool: 'antigravity', forceRefresh: true, maxPerTool: 5 });
  for (const s of agyList) {
    const meta = readAntigravitySourceMeta(s.sessionId);
    if (meta) {
      assert.equal(typeof meta.isCliNative, 'boolean');
    }
  }
});

test('T15: 通道精准错误分类（BRIDGE_OFFLINE / PERMISSION_DENIED / SESSION_LOCKED / EBUSY原因待核对不甩锅）', () => {
  const off = classifyChannelError('Sidecar bridge offline / ECONNREFUSED 127.0.0.1:4192');
  assert.equal(off.code, 'BRIDGE_OFFLINE');
  assert.ok(off.userMessage.includes('离线') || off.userMessage.includes('Sidecar'));

  const perm = classifyChannelError('403 Forbidden: permission denied on workspace token');
  assert.equal(perm.code, 'PERMISSION_DENIED');
  assert.ok(!perm.userMessage.includes('你打开了该对话'), '权限拒绝绝不能误报为你打开了对话');

  const locked = classifyChannelError('session writer lock conflict: already open', { writerLocked: true });
  assert.equal(locked.code, 'SESSION_LOCKED');
  assert.ok(locked.userMessage.includes('等待') || locked.userMessage.includes('分支'));

  // 底层 EBUSY / EACCES 无明确写锁证据时，必须归为 NEEDS_REVIEW（「原因待核对」），绝不甩锅给“你打开了该对话”
  const ebusy = classifyChannelError('EBUSY: resource busy or locked, open sqlite');
  assert.equal(ebusy.code, 'NEEDS_REVIEW');
  assert.ok(ebusy.userMessage.includes('原因待核对'));
  assert.ok(!ebusy.userMessage.includes('你打开了该对话'));

  const eacces = classifyChannelError('EACCES: permission denied, open state.vscdb');
  assert.equal(eacces.code, 'NEEDS_REVIEW');
  assert.ok(eacces.userMessage.includes('原因待核对'));
});

test('T16: Codex 可执行路径支持后台升级后失效缓存并自动重探最新有效版本', async () => {
  const { existsSync } = await import('node:fs');
  invalidateCodexExeCache();
  const r1 = resolveSafeSpawn('codex', ['app-server']);
  if (r1) {
    assert.equal(existsSync(r1.executable), true, `解析到的 Codex 路径必须真实存在: ${r1.executable}`);
    invalidateCodexExeCache();
    const r2 = resolveSafeSpawn('codex', ['app-server']);
    assert.ok(r2 && existsSync(r2.executable));
  }
});

test('T17: WorkBuddy 本地 SQLite+JSONL 会话扫描、思考/工具/模型解析与 CLI 探测', () => {
  const wbRoot = mkdtempSync(join(tmpdir(), 'cockpit-wb-test-'));
  const prevEnv = process.env.WORKBUDDY_CONFIG_DIR;
  try {
    const sid = '11111111-2222-3333-4444-555555555555';
    const projDir = join(wbRoot, 'projects', 'c-demo-workbuddy');
    mkdirSync(projDir, { recursive: true });

    const db = new DatabaseSync(join(wbRoot, 'workbuddy.db'));
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        cwd TEXT NOT NULL,
        title TEXT,
        custom_title TEXT,
        status TEXT,
        created_at INTEGER,
        updated_at INTEGER,
        last_activity_at INTEGER,
        deleted_at INTEGER,
        model TEXT,
        permission_mode TEXT,
        thought_level TEXT
      );
    `);
    const now = Date.now();
    db.prepare(
      'INSERT INTO sessions (id, cwd, title, status, created_at, updated_at, last_activity_at, model, permission_mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(sid, wbRoot, '测试导出生态', 'idle', now - 5000, now, now, 'hy4std', 'fullAccess');
    db.close();

    const jsonlLines = [
      JSON.stringify({ type: 'ai-title', aiTitle: '导出生态清单', sessionId: sid, cwd: wbRoot, timestamp: now - 4000 }),
      JSON.stringify({
        id: 'u1',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '帮我导出生态清单' }],
        sessionId: sid,
        cwd: wbRoot,
        timestamp: now - 3500,
      }),
      JSON.stringify({
        id: 'r1',
        type: 'reasoning',
        rawContent: [{ type: 'reasoning_text', text: '先调用工具查询已安装插件列表。' }],
        providerData: { model: 'kimi-k3.1-pro', requestModelName: 'Kimi-K3.1-Pro' },
        sessionId: sid,
        cwd: wbRoot,
        timestamp: now - 2500,
      }),
      JSON.stringify({
        id: 'fc1',
        type: 'function_call',
        callId: 'call_1',
        name: 'list_installed_plugins',
        arguments: '{}',
        sessionId: sid,
        cwd: wbRoot,
        timestamp: now - 2000,
      }),
      JSON.stringify({
        id: 'fcr1',
        type: 'function_call_result',
        callId: 'call_1',
        name: 'list_installed_plugins',
        status: 'completed',
        output: { type: 'text', text: 'weixinpay, workbuddy-docx' },
        sessionId: sid,
        cwd: wbRoot,
        timestamp: now - 1500,
      }),
      JSON.stringify({
        id: 'a1',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: '已整理完成并准备好导出。' }],
        providerData: { model: 'kimi-k3.1-pro', requestModelName: 'Kimi-K3.1-Pro' },
        sessionId: sid,
        cwd: wbRoot,
        timestamp: now - 1000,
      }),
    ];
    writeFileSync(join(projDir, `${sid}.jsonl`), jsonlLines.join('\n') + '\n', 'utf8');

    process.env.WORKBUDDY_CONFIG_DIR = wbRoot;
    const list = listAllLocalSessions('test-node', '测试节点', { tool: 'workbuddy', forceRefresh: true, maxPerTool: 10 });
    assert.equal(list.length, 1);
    assert.equal(list[0]!.tool, 'workbuddy');
    assert.equal(list[0]!.sessionId, sid);
    assert.equal(list[0]!.model, 'Kimi-K3.1-Pro');
    assert.equal(list[0]!.accessMode, '完全访问');

    const detail = readLocalSessionDetail('test-node', '测试节点', 'workbuddy', sid, 20);
    assert.ok(detail);
    assert.equal(detail.messages.length, 2);
    assert.equal(detail.messages[0]!.role, 'user');
    assert.equal(detail.messages[1]!.role, 'assistant');
    assert.ok(detail.messages[1]!.thoughts?.includes('先调用工具查询'));
    assert.equal(detail.messages[1]!.tools?.[0]?.name, 'list_installed_plugins');
    assert.equal(detail.messages[1]!.tools?.[0]?.ok, true);

    const meta = readWorkBuddySourceMeta(sid);
    assert.ok(meta);
    assert.equal(meta.model, 'Kimi-K3.1-Pro');
    assert.equal(meta.isDesktopApp, true);
  } finally {
    if (prevEnv === undefined) delete process.env.WORKBUDDY_CONFIG_DIR;
    else process.env.WORKBUDDY_CONFIG_DIR = prevEnv;
    rmSync(wbRoot, { recursive: true, force: true });
  }

  const wbProbe = probeLocalCli('workbuddy');
  if (wbProbe.installed) {
    assert.ok(wbProbe.executable && wbProbe.executable.length > 0);
  }
});

test('T18: Antigravity 本地回环地址强制规范为 IPv4 127.0.0.1，防 Windows IPv6 [::1] WSAEACCES', () => {
  assert.equal(normalizeAntigravityLoopbackAddress('localhost:56427'), '127.0.0.1:56427');
  assert.equal(normalizeAntigravityLoopbackAddress('LOCALHOST:64424'), '127.0.0.1:64424');
  assert.equal(normalizeAntigravityLoopbackAddress('http://localhost:56427'), 'http://127.0.0.1:56427');
  assert.equal(normalizeAntigravityLoopbackAddress('https://localhost:56427/rpc'), 'https://127.0.0.1:56427/rpc');
  assert.equal(normalizeAntigravityLoopbackAddress('127.0.0.1:56427'), '127.0.0.1:56427');
  assert.equal(normalizeAntigravityLoopbackAddress(''), undefined);

  // connectex WSAEACCES 含 "forbidden" 字样，必须准确归类为 BRIDGE_OFFLINE 而非 PERMISSION_DENIED
  const dialErr = classifyChannelError(
    'rpc error: code = Unavailable desc = connection error: desc = "transport: Error while dialing: dial tcp [::1]:56427: connectex: An attempt was made to access a socket in a way forbidden by its access permissions."'
  );
  assert.equal(dialErr.code, 'BRIDGE_OFFLINE');
});

test('T19: WorkBuddy CLI 缺鉴权准确归类为 WB_AUTH_REQUIRED（不误报 PERMISSION_DENIED 且不含过时 /login 提示）', () => {
  const wbErr1 = classifyChannelError('Error: Authentication required. Please configure API key or run workbuddy login');
  assert.equal(wbErr1.code, 'WB_AUTH_REQUIRED');
  assert.ok(wbErr1.userMessage.length > 0 && !wbErr1.userMessage.includes('/login'));

  const wbErr2 = classifyChannelError('[WB_AUTH_REQUIRED] WorkBuddy CLI 尚未配置独立鉴权');
  assert.equal(wbErr2.code, 'WB_AUTH_REQUIRED');
  assert.ok(wbErr2.userMessage.length > 0 && !wbErr2.userMessage.includes('/login'));
});

test('T20: Codex 子代理 turn/completed 严禁误杀主线程，且无单线程 .lock 文件也能准确识别运行态', () => {
  const mainThread = '00000000-0000-4000-8000-000000000001';
  const subThread = '00000000-0000-4000-8000-000000000002';
  const mainTurn = 'turn_main_001';

  // 子代理的 item/completed 与 turn/completed 必须全部拦截，绝不触发主线程提前结案杀进程
  assert.equal(isCodexNotificationForMainThread({ threadId: subThread, item: { type: 'agentMessage', text: '子代理中间汇报' } }, mainThread), false);
  assert.equal(
    isCodexNotificationForMainThread({ threadId: subThread, turn: { id: 'turn_sub_001', status: 'completed' } }, mainThread, mainTurn, true),
    false
  );
  // 同线程但旧 turnId 的 turn/completed 也要拦截
  assert.equal(
    isCodexNotificationForMainThread({ threadId: mainThread, turn: { id: 'turn_old_000', status: 'completed' } }, mainThread, mainTurn, true),
    false
  );
  // 主线程匹配 threadId 与 turnId 才放行
  assert.equal(
    isCodexNotificationForMainThread({ threadId: mainThread, turn: { id: mainTurn, status: 'completed' } }, mainThread, mainTurn, true),
    true
  );

  const now = Date.now();
  const runningTail = [
    JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution' } } }),
  ].join('\n');
  const endedTail = [
    runningTail,
    JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' } }),
  ].join('\n');
  const abortedTail = [
    runningTail,
    JSON.stringify({ type: 'event_msg', payload: { type: 'turn_aborted', reason: 'interrupted' } }),
  ].join('\n');

  // 新版 Codex 仅用 .coordination.lock（无单线程 .lock）时，近期 task_started 未闭环必须识别为 running
  assert.equal(detectCodexRunningFromTail(runningTail, now - 15_000, false, now), true);
  // 超过 20 分钟无写入且无锁则视为 idle，不误报卡住
  assert.equal(detectCodexRunningFromTail(runningTail, now - 25 * 60_000, false, now), false);
  // 已 task_complete 或 turn_aborted 一律判为 idle
  assert.equal(detectCodexRunningFromTail(endedTail, now - 1000, true, now), false);
  assert.equal(detectCodexRunningFromTail(abortedTail, now - 1000, true, now), false);
});

test('T21: Sidecar 真实 accepted 仅在官方 agentapi 成功回执且请求号/会话一致时触发；侧车领单后发送失败绝不误报 accepted 并保持待核对', async () => {
  // 1. 纯校验器正反例
  assert.equal(isVerifiedSidecarAccepted(null, 'dshreq_1', 'conv_1'), false);
  assert.equal(
    isVerifiedSidecarAccepted({ requestId: 'dshreq_1', conversationId: 'conv_1' }, 'dshreq_1', 'conv_1'),
    false,
    '仅写入 inflight（无 deliveredByAgentApi / acceptedAt）绝不视为 accepted'
  );
  assert.equal(
    isVerifiedSidecarAccepted(
      { requestId: 'dshreq_old', conversationId: 'conv_1', deliveredByAgentApi: true, acceptedAt: Date.now() },
      'dshreq_new',
      'conv_1'
    ),
    false,
    '旧 requestId 回执绝不能污染新请求'
  );
  assert.equal(
    isVerifiedSidecarAccepted(
      { requestId: 'dshreq_1', conversationId: 'conv_other', deliveredByAgentApi: true, acceptedAt: Date.now() },
      'dshreq_1',
      'conv_1'
    ),
    false,
    '不同 conversationId 绝不能误触发 accepted'
  );
  assert.equal(
    isVerifiedSidecarAccepted(
      { requestId: 'dshreq_1', conversationId: 'conv_1', deliveredByAgentApi: true, acceptedAt: Date.now() },
      'dshreq_1',
      'conv_1'
    ),
    true
  );

  // 2. 端到端桥接目录仿真（正例：先入队/写裸 inflight 不发 accepted，直到写 state/accepted/<reqId>.json 后触发一次 accepted）
  const bridgeDir = mkdtempSync(join(tmpdir(), 'cockpit-bridge-accept-'));
  try {
    const stateDir = join(bridgeDir, 'state');
    const queueDir = join(stateDir, 'queue');
    const inflightDir = join(stateDir, 'inflight');
    const acceptedDir = join(stateDir, 'accepted');
    const responsesDir = join(stateDir, 'responses');
    for (const d of [stateDir, queueDir, inflightDir, acceptedDir, responsesDir]) mkdirSync(d, { recursive: true });
    writeFileSync(join(stateDir, 'heartbeat.json'), JSON.stringify({ pid: process.pid, updatedAt: Date.now() }), 'utf8');

    const { readdirSync, readFileSync, unlinkSync } = await import('node:fs');

    // 正例
    const okEvents: Array<{ phase: string; nativeRequestId?: string; targetSessionId?: string }> = [];
    const okPromise = sendAntigravityDesktopViaBridge({
      conversationId: 'conv_ok_1',
      message: '正例测试',
      bridgeDirOverride: bridgeDir,
      pollIntervalMs: 25,
      onProgress: (phase, _detail, meta) => {
        okEvents.push({ phase, nativeRequestId: meta?.nativeRequestId, targetSessionId: meta?.targetSessionId });
      },
    });
    await new Promise((r) => setTimeout(r, 60));
    const qFiles1 = readdirSync(queueDir).filter((f) => f.endsWith('.json'));
    assert.equal(qFiles1.length, 1);
    const qRec1 = JSON.parse(readFileSync(join(queueDir, qFiles1[0]!), 'utf8')) as { requestId: string; conversationId: string };
    // 模拟 Sidecar 领单写裸 inflight（尚未拿到官方发送成功回执）
    writeFileSync(
      join(inflightDir, `${qRec1.conversationId}.json`),
      JSON.stringify({ requestId: qRec1.requestId, conversationId: qRec1.conversationId, dispatchedAt: Date.now() }),
      'utf8'
    );
    unlinkSync(join(queueDir, qFiles1[0]!));
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(
      okEvents.filter((e) => e.phase === 'accepted').length,
      0,
      '仅侧车领单进入 inflight 时严禁提前触发 accepted'
    );
    // 模拟官方 agentapi 返回成功后写入 accepted/<requestId>.json
    writeFileSync(
      join(acceptedDir, `${qRec1.requestId}.json`),
      JSON.stringify({
        requestId: qRec1.requestId,
        conversationId: qRec1.conversationId,
        deliveredByAgentApi: true,
        acceptedAt: Date.now(),
      }),
      'utf8'
    );
    await new Promise((r) => setTimeout(r, 70));
    const acc1 = okEvents.filter((e) => e.phase === 'accepted');
    assert.equal(acc1.length, 1, '官方发送成功后应严格触发一次 accepted');
    assert.equal(acc1[0]!.nativeRequestId, qRec1.requestId);
    assert.equal(acc1[0]!.targetSessionId, 'conv_ok_1');
    // 模拟 Stop Hook 返回最终回复
    writeFileSync(
      join(responsesDir, `${qRec1.requestId}.json`),
      JSON.stringify({ requestId: qRec1.requestId, conversationId: qRec1.conversationId, status: 'ok', reply: 'OK-1' }),
      'utf8'
    );
    const okRes = await okPromise;
    assert.equal(okRes.ok, true);
    assert.equal(okRes.receipt?.reply, 'OK-1');

    // 反例 1：侧车领单后发送失败（未写 accepted/<reqId>.json，直接写 error 回执）
    const failEvents: Array<{ phase: string; nativeRequestId?: string; targetSessionId?: string }> = [];
    const failPromise = sendAntigravityDesktopViaBridge({
      conversationId: 'conv_fail_1',
      message: '反例发送失败',
      bridgeDirOverride: bridgeDir,
      pollIntervalMs: 25,
      onProgress: (phase, _detail, meta) => {
        failEvents.push({ phase, nativeRequestId: meta?.nativeRequestId, targetSessionId: meta?.targetSessionId });
      },
    });
    await new Promise((r) => setTimeout(r, 60));
    const qFiles2 = readdirSync(queueDir).filter((f) => f.endsWith('.json'));
    assert.equal(qFiles2.length, 1);
    const qRec2 = JSON.parse(readFileSync(join(queueDir, qFiles2[0]!), 'utf8')) as { requestId: string; conversationId: string };
    writeFileSync(
      join(inflightDir, `${qRec2.conversationId}.json`),
      JSON.stringify({ requestId: qRec2.requestId, conversationId: qRec2.conversationId, dispatchedAt: Date.now() }),
      'utf8'
    );
    unlinkSync(join(queueDir, qFiles2[0]!));
    await new Promise((r) => setTimeout(r, 60));
    writeFileSync(
      join(responsesDir, `${qRec2.requestId}.json`),
      JSON.stringify({
        requestId: qRec2.requestId,
        conversationId: qRec2.conversationId,
        status: 'error',
        reason: 'agentapi send-message 超时 (30s)',
      }),
      'utf8'
    );
    const failRes = await failPromise;
    assert.equal(failRes.ok, false);
    assert.equal(failRes.needsReview, true, '侧车领单后发送失败必须保持 needsReview 待核对，严禁自动重发');
    assert.equal(failEvents.filter((e) => e.phase === 'accepted').length, 0, '发送失败全程绝不可触发 accepted');
  } finally {
    rmSync(bridgeDir, { recursive: true, force: true });
  }
});

test('T22: Codex 真实 accepted 仅在命中同原会话主线程 turnId 时产出，热交接新线程或空字段一律拒绝', () => {
  assert.equal(resolveCodexAcceptedReceipt({ turnId: '', threadId: 'th_1', expectedTargetSessionId: 'th_1', resumedOriginal: true }), null);
  assert.equal(
    resolveCodexAcceptedReceipt({ turnId: 'turn_9', threadId: 'th_forked', expectedTargetSessionId: 'th_orig', resumedOriginal: false }),
    null
  );
  assert.equal(
    resolveCodexAcceptedReceipt({ turnId: 'turn_9', threadId: 'th_orig', expectedTargetSessionId: 'th_orig', resumedOriginal: false }),
    null
  );
  assert.deepEqual(
    resolveCodexAcceptedReceipt({ turnId: 'turn_9', threadId: 'th_orig', expectedTargetSessionId: 'th_orig', resumedOriginal: true }),
    { nativeRequestId: 'turn_9', targetSessionId: 'th_orig' }
  );
});

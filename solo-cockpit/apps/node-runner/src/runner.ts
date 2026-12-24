import os from 'node:os';
import { join } from 'node:path';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import {
  type EventRecord,
  type ExternalToolKind,
  type HarnessProfile,
  type HubToNodeMsg,
  type NodeToHubMsg,
  type PrimaryRepoBaseline,
  type WorkspaceRecord,
  randomId,
  redactText,
} from '@cockpit/contracts';
import { RunnerLedger } from './ledger.js';
import { ResourceGovernor } from './resources.js';
import {
  capturePrimaryRepoBaseline,
  checkPrimaryRepoState,
  conditionalMergeCandidate,
  createCheckpointAndBundle,
  createIsolatedWorktree,
  defaultPortAllocator,
  inspectChangedRiskFiles,
  inspectWorktreeChanges,
  removeWorktreeSafe,
  reuseBoundWorktree,
  runGit,
  verifyPrimaryRepoUntouched,
} from './git-ops.js';
import { type ActiveAdapterSession, type HarnessAdapter, probeLocalCli } from './adapters/types.js';
import { MockHarnessAdapter } from './adapters/mock-adapter.js';
import { AcpHarnessAdapter } from './adapters/acp-adapter.js';
import { CodexAppServerAdapter } from './adapters/codex-adapter.js';
import { HeadlessStreamAdapter } from './adapters/headless-adapter.js';
import { ModelApiAdapter } from './adapters/model-api-adapter.js';
import { inspectLocalArtifact, listAllLocalSessions, readLocalImageBinary, readLocalSessionDetail } from './session-scanner.js';
import { reconcileLocalSessionTurn } from './session-reconcile.js';
import { sendMessageToLocalToolSession } from './session-sender.js';
import { restartCodexDesktopToReleaseLocks } from './codex-lock-release.js';

const execFileAsync = promisify(execFile);

export interface NodeRunnerOptions {
  nodeId: string;
  label: string;
  osKind?: 'win11' | 'win2019' | 'linux' | 'macos';
  hubWsUrl: string;
  hubHttpUrl: string;
  nodeToken: string;
  dataDir: string;
  tags?: string[];
  workspaces?: WorkspaceRecord[];
}

export class NodeRunner {
  public readonly ledger: RunnerLedger;
  public readonly governor: ResourceGovernor;
  public readonly profiles: HarnessProfile[];
  private readonly adapters = new Map<HarnessProfile['architecture'], HarnessAdapter>();
  private readonly activeSessions = new Map<string, { session: ActiveAdapterSession; isHeavyCli: boolean; taskId: string; cwd: string; leaseId?: string; baseSha?: string }>();
  private readonly workspaces: Map<string, WorkspaceRecord>;
  private readonly instanceId = randomId('inst', 6);
  private ws: WebSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private stopped = false;

  constructor(private readonly opts: NodeRunnerOptions) {
    mkdirSync(opts.dataDir, { recursive: true });
    this.ledger = new RunnerLedger(opts.dataDir);
    const osKind = opts.osKind ?? (process.platform === 'win32' ? 'win11' : process.platform === 'darwin' ? 'macos' : 'linux');
    this.governor = ResourceGovernor.forEnvironment(osKind);
    this.workspaces = new Map((opts.workspaces ?? []).map((w) => [w.workspaceId, w]));

    const allAdapters: HarnessAdapter[] = [
      new MockHarnessAdapter(),
      new AcpHarnessAdapter(),
      new CodexAppServerAdapter(),
      new HeadlessStreamAdapter(),
      new ModelApiAdapter(),
    ];
    for (const a of allAdapters) this.adapters.set(a.architecture, a);

    // 零 Token 发现本机已安装 CLI（仅 --version，绝不触碰模型/付费 API）
    this.profiles = this.discoverProfiles();

    // 崩溃重启保护：上次停留在 executing 的命令一律标为 outcome_unknown，绝不自动重跑！
    this.ledger.markInFlightAsUnknownOnBoot();
  }

  private discoverProfiles(): HarnessProfile[] {
    const user = os.userInfo().username;
    const identity = `${os.hostname()}\\${user}`;
    const list: HarnessProfile[] = [
      {
        profileId: 'mock-harness',
        label: '合成回放引擎 (0 Token)',
        architecture: 'mock',
        version: '1.0.0-synthetic',
        accountQuotaGroup: 'synthetic-free',
        candidateRoles: ['coder', 'reviewer', 'brain'],
        estimatedRamMb: 5,
        isHeavyCli: false,
        capabilities: {
          streaming: 'structured',
          thoughts: true,
          toolEvents: true,
          plan: true,
          steer: 'native',
          cancel: true,
          approvals: 'server-request',
          resume: 'handoff-only',
          mcpInjection: true,
          usage: 'cost',
          isolation: 'L1_CLIENT_PROXY',
        },
        evidence: [
          { check: 'handshake', status: 'PASS', detail: '合成回放驱动内置通过' },
          { check: 'approval_allow', status: 'PASS', detail: '支持模拟阻塞审批放行' },
          { check: 'approval_deny', status: 'PASS', detail: '支持模拟拒绝审批中止' },
        ],
        executionIdentity: identity,
        sourceKind: 'synthetic',
      },
      {
        profileId: 'model-api-openai-compat',
        label: '裸模型 API (DeepSeek / OpenAI 兼容)',
        architecture: 'model-api',
        version: 'sse-v1',
        accountQuotaGroup: 'default-api',
        candidateRoles: ['brain', 'reviewer', 'summarizer'],
        estimatedRamMb: 10,
        isHeavyCli: false,
        capabilities: {
          streaming: 'structured',
          thoughts: true,
          toolEvents: false,
          plan: false,
          steer: 'queue',
          cancel: true,
          approvals: 'none',
          resume: 'handoff-only',
          mcpInjection: false,
          usage: 'tokens',
          isolation: 'L1_CLIENT_PROXY',
        },
        evidence: [{ check: 'handshake', status: process.env.COCKPIT_API_KEY ? 'NOT_RUN' : 'UNSUPPORTED', detail: '配置 COCKPIT_API_KEY 后可实测' }],
        executionIdentity: identity,
        sourceKind: 'declared_only',
      },
    ];

    const cliSpecs: Array<{
      cmd: string;
      profileId: string;
      label: string;
      architecture: HarnessProfile['architecture'];
      steer: HarnessProfile['capabilities']['steer'];
      approvals: HarnessProfile['capabilities']['approvals'];
      isolation: HarnessProfile['capabilities']['isolation'];
      quotaGroup: string;
      roles: HarnessProfile['candidateRoles'];
    }> = [
      {
        cmd: 'opencode',
        profileId: 'opencode-acp',
        label: 'OpenCode (ACP)',
        architecture: 'acp',
        steer: 'interrupt-resend',
        approvals: 'server-request',
        isolation: 'L0_GIT_WARN',
        quotaGroup: 'opencode-provider',
        roles: ['coder', 'reviewer'],
      },
      {
        cmd: 'codex',
        profileId: 'codex-app-server',
        label: 'OpenAI Codex (App Server 原生)',
        architecture: 'jsonrpc-service',
        steer: 'native',
        approvals: 'server-request',
        isolation: 'L2_SANDBOX',
        quotaGroup: 'openai-subscription',
        roles: ['brain', 'coder', 'reviewer'],
      },
      {
        cmd: 'claude',
        profileId: 'claude-headless',
        label: 'Claude Code (无头流式)',
        architecture: 'headless-stream',
        steer: 'none',
        approvals: 'preset-only',
        isolation: 'L0_GIT_WARN',
        quotaGroup: 'anthropic-subscription',
        roles: ['coder', 'reviewer'],
      },
      {
        cmd: 'hermes',
        profileId: 'hermes-acp',
        label: 'Hermes Agent (ACP)',
        architecture: 'acp',
        steer: 'interrupt-resend',
        approvals: 'server-request',
        isolation: 'L0_GIT_WARN',
        quotaGroup: 'hermes-provider',
        roles: ['coder', 'reviewer'],
      },
      {
        cmd: 'agy',
        profileId: 'antigravity-acp',
        label: 'Antigravity (ACP)',
        architecture: 'acp',
        steer: 'interrupt-resend',
        approvals: 'server-request',
        isolation: 'L0_GIT_WARN',
        quotaGroup: 'google-antigravity',
        roles: ['brain', 'coder', 'reviewer'],
      },
      {
        cmd: 'workbuddy',
        profileId: 'workbuddy-headless',
        label: 'WorkBuddy (内置 CLI)',
        architecture: 'headless-stream',
        steer: 'none',
        approvals: 'preset-only',
        isolation: 'L0_GIT_WARN',
        quotaGroup: 'workbuddy-tencent',
        roles: ['brain', 'coder', 'reviewer'],
      },
      {
        cmd: 'cursor-agent',
        profileId: 'grok-build-acp',
        label: 'Grok Build (Cursor ACP)',
        architecture: 'acp',
        steer: 'interrupt-resend',
        approvals: 'server-request',
        isolation: 'L0_GIT_WARN',
        quotaGroup: 'xai-cursor',
        roles: ['reviewer', 'coder', 'brain'],
      },
    ];

    for (const s of cliSpecs) {
      const probe = probeLocalCli(s.cmd);
      if (!probe.installed) continue;
      list.push({
        profileId: s.profileId,
        label: s.label,
        architecture: s.architecture,
        version: probe.version ?? 'unknown',
        commandRef: s.cmd,
        accountQuotaGroup: s.quotaGroup,
        candidateRoles: s.roles,
        estimatedRamMb: s.architecture === 'headless-stream' ? 220 : 350,
        isHeavyCli: true,
        capabilities: {
          streaming: 'structured',
          thoughts: s.architecture !== 'headless-stream',
          toolEvents: true,
          plan: s.architecture === 'acp',
          steer: s.steer,
          cancel: true,
          approvals: s.approvals,
          resume: 'native',
          mcpInjection: s.architecture === 'acp' || s.architecture === 'jsonrpc-service',
          usage: 'quota',
          isolation: s.isolation,
        },
        evidence: [
          { check: 'cli_discovery', status: 'PASS', detail: `${probe.executable} (${probe.version})`, testedAt: Date.now() },
          { check: 'handshake', status: 'NOT_RUN', detail: '需人工触发实测' },
          { check: 'approval_allow', status: 'NOT_RUN' },
          { check: 'approval_deny', status: 'NOT_RUN' },
        ],
        executionIdentity: identity,
        sourceKind: 'real_probe',
      });
    }

    return list;
  }

  public start(): void {
    this.stopped = false;
    this.connect();
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    for (const [, active] of this.activeSessions) {
      try {
        await active.session.cancel();
      } catch {
        // ignore
      }
    }
    this.ws?.close(1000, 'Node Runner 停止');
    this.ledger.close();
  }

  private connect(): void {
    if (this.stopped) return;
    const ws = new WebSocket(this.opts.hubWsUrl, {
      headers: { Authorization: `Bearer ${this.opts.nodeToken}` },
    });
    this.ws = ws;

    ws.on('open', () => {
      this.reconnectAttempt = 0;
      const hello: NodeToHubMsg = {
        type: 'node.hello',
        protocolVersion: 1,
        nodeId: this.opts.nodeId,
        label: this.opts.label,
        os: this.governor.config.osKind,
        instanceId: this.instanceId,
        tags: this.opts.tags ?? ['local'],
        profiles: this.profiles,
        workspaces: Array.from(this.workspaces.values()),
        metrics: this.governor.sample(),
        pendingCommands: this.ledger.listPendingCommands(),
        activeRuns: this.ledger.listActiveRunCursors(),
        heldLeases: this.ledger.listFrozenLeases(),
      };
      this.send(hello);

      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = setInterval(() => {
        this.send({ type: 'node.heartbeat', metrics: this.governor.sample(), ts: Date.now() });
      }, 10_000);
    });

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as HubToNodeMsg;
        void this.handleHubMessage(msg);
      } catch (err) {
        console.error('[runner] 解析 Hub 消息失败:', err);
      }
    });

    ws.on('close', (code) => {
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      if (this.stopped || code === 4003) return; // 4003 = 被吊销，不再重连
      this.scheduleReconnect();
    });

    ws.on('error', () => {
      // close 事件会触发重连
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    this.reconnectAttempt++;
    const base = Math.min(30_000, 1000 * Math.pow(2, Math.min(this.reconnectAttempt - 1, 5)));
    const jitter = Math.floor(Math.random() * 500);
    this.reconnectTimer = setTimeout(() => this.connect(), base + jitter);
  }

  private send(msg: NodeToHubMsg): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private async handleHubMessage(msg: HubToNodeMsg): Promise<void> {
    switch (msg.type) {
      case 'hub.welcome': {
        // 同步远端已冻结租约代次，并补发所有未 ACK 的本地队列事件
        for (const fl of msg.reconcileRequest?.frozenLeases ?? []) {
          this.ledger.freezeLeaseEpoch(fl.leaseId, fl.leaseEpoch);
        }
        for (const [runId, acked] of Object.entries(msg.ackCursors)) {
          this.ledger.ackEventsThrough(runId, acked);
        }
        for (const runInfo of this.ledger.listActiveRunCursors()) {
          this.flushRunEvents(runInfo.runId);
        }
        break;
      }

      case 'event.ack': {
        this.ledger.ackEventsThrough(msg.runId, msg.throughSourceSeq);
        break;
      }

      case 'gap.request': {
        const missing = this.ledger.getEventsRange(msg.runId, msg.fromSourceSeq, msg.throughSourceSeq);
        if (missing.length > 0) {
          this.send({
            type: 'event.batch',
            runId: msg.runId,
            taskId: missing[0]!.taskId,
            firstSourceSeq: missing[0]!.sourceSeq,
            events: missing.map((e) => ({ sourceSeq: e.sourceSeq, kind: e.kind, body: e.body, causedBy: e.causedBy, ts: e.ts })),
          });
        }
        break;
      }

      case 'command': {
        await this.executeHubCommand(msg);
        break;
      }

      case 'node.rpc.req': {
        void this.handleNodeRpc(msg);
        break;
      }
    }
  }

  private async handleNodeRpc(req: Extract<HubToNodeMsg, { type: 'node.rpc.req' }>): Promise<void> {
    try {
      const p = req.params ?? {};
      if (req.method === 'sessions.list') {
        const items = listAllLocalSessions(this.opts.nodeId, this.opts.label, {
          tool: p.tool as ExternalToolKind | undefined,
          forceRefresh: Boolean(p.forceRefresh),
          maxPerTool: typeof p.maxPerTool === 'number' ? p.maxPerTool : 20,
        });
        this.send({ type: 'node.rpc.res', reqId: req.reqId, ok: true, data: { items } });
        return;
      }
      if (req.method === 'sessions.read') {
        const detail = readLocalSessionDetail(
          this.opts.nodeId,
          this.opts.label,
          String(p.tool) as ExternalToolKind,
          String(p.sessionId),
          typeof p.limit === 'number' ? p.limit : 60
        );
        if (!detail) {
          this.send({ type: 'node.rpc.res', reqId: req.reqId, ok: false, error: `未找到会话: ${String(p.tool)}/${String(p.sessionId)}` });
          return;
        }
        this.send({ type: 'node.rpc.res', reqId: req.reqId, ok: true, data: detail });
        return;
      }
      if (req.method === 'sessions.artifact') {
        const preview = inspectLocalArtifact({
          filePath: String(p.filePath ?? ''),
          cwd: p.cwd ? String(p.cwd) : undefined,
          mode: (String(p.mode ?? 'content') as 'content' | 'diff' | 'open_folder'),
        });
        this.send({ type: 'node.rpc.res', reqId: req.reqId, ok: true, data: preview });
        return;
      }
      if (req.method === 'sessions.image') {
        const img = readLocalImageBinary({
          filePath: String(p.filePath ?? ''),
          cwd: p.cwd ? String(p.cwd) : undefined,
        });
        this.send({ type: 'node.rpc.res', reqId: req.reqId, ok: true, data: img });
        return;
      }
      if (req.method === 'sessions.reconcile') {
        const probe = reconcileLocalSessionTurn({
          relayId: String(p.relayId ?? ''),
          tool: String(p.tool ?? 'codex') as ExternalToolKind,
          targetSessionId: p.targetSessionId ? String(p.targetSessionId) : undefined,
          nativeRequestId: p.nativeRequestId ? String(p.nativeRequestId) : undefined,
          createdAt: typeof p.createdAt === 'number' ? p.createdAt : undefined,
        });
        this.send({ type: 'node.rpc.res', reqId: req.reqId, ok: true, data: probe });
        return;
      }
      if (req.method === 'sessions.send') {
        const roomId = p.roomId ? String(p.roomId) : undefined;
        const speakerLabel = p.speakerLabel ? String(p.speakerLabel) : undefined;
        const targetSessionId =
          p.targetSessionId ? String(p.targetSessionId) : p.sessionId ? String(p.sessionId) : undefined;
        const relayId = p.relayId ? String(p.relayId) : undefined;
        let lastProgressAt = 0;
        let lastProgressKey = '';
        const result = await sendMessageToLocalToolSession({
          tool: String(p.tool) as ExternalToolKind,
          sessionId: p.sessionId ? String(p.sessionId) : undefined,
          targetSessionId,
          relayId,
          cwd: p.cwd ? String(p.cwd) : undefined,
          message: String(p.message ?? ''),
          approvedCodexTaskScope: p.approvedCodexTaskScope,
          allowFallback: p.allowFallback === undefined ? true : Boolean(p.allowFallback),
          workBuddyFullCli: p.workBuddyFullCli === true,
          preferredModel: p.preferredModel ? String(p.preferredModel) : undefined,
          preferredEffort: p.preferredEffort ? String(p.preferredEffort) : undefined,
          readOnlyMode: p.readOnlyMode === true,
          onProgress: (phase, detail, meta) => {
            const now = Date.now();
            const key = `${phase}:${meta?.nativeRequestId ?? ''}:${detail ?? ''}`;
            // phase='accepted' 属于关键状态跃迁回执，严禁被防抖丢弃！
            if (phase !== 'accepted' && (key === lastProgressKey || (now - lastProgressAt < 350 && phase === 'thinking'))) return;
            lastProgressAt = now;
            lastProgressKey = key;
            this.send({
              type: 'node.rpc.progress',
              reqId: req.reqId,
              nativeRequestId: meta?.nativeRequestId,
              targetSessionId: meta?.targetSessionId ?? targetSessionId,
              roomId,
              speakerLabel,
              phase,
              sandboxRestoreStatus: meta?.sandboxRestoreStatus,
              detail,
              ts: now,
            });
          },
        });
        this.send({ type: 'node.rpc.res', reqId: req.reqId, ok: true, data: result });
        return;
      }
      if (req.method === 'codex.restartDesktop') {
        const res = await restartCodexDesktopToReleaseLocks({
          targetSessionId: p.targetSessionId ? String(p.targetSessionId) : undefined,
          relaunch: p.relaunch === undefined ? true : Boolean(p.relaunch),
          relaunchDelayMs: typeof p.relaunchDelayMs === 'number' ? p.relaunchDelayMs : 0,
          forceEvenIfRunning: p.forceEvenIfRunning === true,
        });
        this.send({ type: 'node.rpc.res', reqId: req.reqId, ok: true, data: res });
        return;
      }
      if (req.method === 'worktree.prepare') {
        const repoPath = String(p.repoPath ?? '').trim();
        const worktreePath = String(p.worktreePath ?? '').trim();
        const branch = String(p.branch ?? '').trim();
        const baseRef = String(p.baseRef ?? 'HEAD').trim() || 'HEAD';
        const mode = p.mode === 'reuse' ? 'reuse' : 'create';
        const leaseKey = String(p.leaseKey ?? p.taskId ?? branch).trim() || branch;
        if (!repoPath || !worktreePath || !branch) {
          this.send({ type: 'node.rpc.res', reqId: req.reqId, ok: false, error: 'worktree.prepare 缺少必要参数（repoPath / worktreePath / branch）' });
          return;
        }
        const primaryBaseline = await capturePrimaryRepoBaseline(repoPath);
        if (mode === 'reuse') {
          const reused = await reuseBoundWorktree({
            repoPath,
            worktreePath,
            branch,
            expectedBaseSha: p.expectedBaseSha ? String(p.expectedBaseSha) : undefined,
            leaseKey,
          });
          this.send({
            type: 'node.rpc.res',
            reqId: req.reqId,
            ok: true,
            data: { ...reused, primaryBaseline },
          });
          return;
        }
        const created = await createIsolatedWorktree({
          repoPath,
          worktreePath,
          branch,
          baseRef,
          leaseKey,
        });
        this.send({
          type: 'node.rpc.res',
          reqId: req.reqId,
          ok: true,
          data: { ...created, headSha: created.baseSha, reused: false, primaryBaseline },
        });
        return;
      }
      if (req.method === 'worktree.inspect') {
        const worktreePath = String(p.worktreePath ?? '').trim();
        const baseSha = String(p.baseSha ?? '').trim();
        if (!worktreePath || !baseSha) {
          this.send({ type: 'node.rpc.res', reqId: req.reqId, ok: false, error: 'worktree.inspect 缺少 worktreePath 或 baseSha' });
          return;
        }
        const protectedPaths = Array.isArray(p.protectedPaths) ? p.protectedPaths.map((x) => String(x)) : [];
        const maxDiffChars = typeof p.maxDiffChars === 'number' ? p.maxDiffChars : undefined;
        const inspection = await inspectWorktreeChanges({ worktreePath, baseSha, protectedPaths, maxDiffChars });
        this.send({ type: 'node.rpc.res', reqId: req.reqId, ok: true, data: inspection });
        return;
      }
      if (req.method === 'worktree.verifyPrimary') {
        const repoPath = String(p.repoPath ?? '').trim();
        const baseline = p.baseline as PrimaryRepoBaseline | undefined;
        if (!repoPath || !baseline || typeof baseline !== 'object' || !baseline.headSha) {
          this.send({ type: 'node.rpc.res', reqId: req.reqId, ok: false, error: 'worktree.verifyPrimary 缺少 repoPath 或有效的 primaryBaseline' });
          return;
        }
        const check = await verifyPrimaryRepoUntouched(repoPath, baseline);
        this.send({ type: 'node.rpc.res', reqId: req.reqId, ok: true, data: check });
        return;
      }
      if (req.method === 'worktree.mergeCandidate') {
        const repoPath = String(p.repoPath ?? '').trim();
        const targetBranch = String(p.targetBranch ?? '').trim();
        const targetOldSha = String(p.targetOldSha ?? '').trim();
        let candidateSha = String(p.candidateSha ?? '').trim();
        const worktreePath = p.worktreePath ? String(p.worktreePath).trim() : '';
        if (!repoPath || !targetBranch || !targetOldSha) {
          this.send({
            type: 'node.rpc.res',
            reqId: req.reqId,
            ok: false,
            error: 'worktree.mergeCandidate 缺少必要参数（repoPath / targetBranch / targetOldSha）',
          });
          return;
        }
        if (worktreePath && existsSync(worktreePath)) {
          const wtState = await checkPrimaryRepoState(worktreePath);
          if (wtState.dirtyFiles.length > 0) {
            this.send({
              type: 'node.rpc.res',
              reqId: req.reqId,
              ok: false,
              error: `Worktree 中仍有未提交改动（${wtState.dirtyFiles.slice(0, 5).join(', ')}），请先提交后再安全试合并，避免遗漏现场改动`,
            });
            return;
          }
          if (!candidateSha) candidateSha = wtState.headSha;
        } else if (!candidateSha && p.branch) {
          const { stdout } = await runGit(repoPath, ['rev-parse', `refs/heads/${String(p.branch)}`]);
          candidateSha = stdout;
        }
        if (!candidateSha) {
          this.send({ type: 'node.rpc.res', reqId: req.reqId, ok: false, error: 'worktree.mergeCandidate 无法解析 candidateSha' });
          return;
        }
        const merged = await conditionalMergeCandidate({
          repoPath,
          targetBranch,
          targetOldSha,
          candidateSha,
          tempIntegrationDir: join(this.opts.dataDir, 'merge-tmp'),
        });
        this.send({ type: 'node.rpc.res', reqId: req.reqId, ok: true, data: merged });
        return;
      }
      if (req.method === 'worktree.cleanup') {
        const repoPath = String(p.repoPath ?? '').trim();
        const worktreePath = String(p.worktreePath ?? '').trim();
        const leaseKey = p.leaseKey ? String(p.leaseKey).trim() : '';
        if (!repoPath || !worktreePath) {
          this.send({ type: 'node.rpc.res', reqId: req.reqId, ok: false, error: 'worktree.cleanup 缺少 repoPath 或 worktreePath' });
          return;
        }
        await removeWorktreeSafe(repoPath, worktreePath);
        if (leaseKey) defaultPortAllocator.release(leaseKey);
        this.send({ type: 'node.rpc.res', reqId: req.reqId, ok: true, data: { removed: true, worktreePath } });
        return;
      }
      this.send({ type: 'node.rpc.res', reqId: req.reqId, ok: false, error: `未知 RPC 方法: ${String(req.method)}` });
    } catch (err) {
      this.send({
        type: 'node.rpc.res',
        reqId: req.reqId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async executeHubCommand(cmd: Extract<HubToNodeMsg, { type: 'command' }>): Promise<void> {
    // 1. 持久去重校验：相同 commandId 返回已有收据；同 ID 换参数摘要直接拒绝！
    const prev = this.ledger.getCommand(cmd.commandId);
    if (prev) {
      if (prev.payloadDigest !== cmd.payloadDigest) {
        this.send({
          type: 'receipt',
          commandId: cmd.commandId,
          runId: cmd.runId,
          state: 'failed',
          error: '本地账本拒绝：同一 commandId 参数摘要冲突',
        });
        return;
      }
      this.send({
        type: 'receipt',
        commandId: cmd.commandId,
        runId: prev.runId ?? cmd.runId,
        state: prev.state,
        resultRef: prev.resultRef,
        data: prev.data,
        error: prev.error,
      });
      return;
    }

    // 2. 写租约代次检查：被持久冻结的旧 leaseEpoch 绝不执行启动或写入类命令
    if (cmd.leaseId && cmd.leaseEpoch !== undefined && cmd.kind !== 'lease.freeze' && cmd.kind !== 'lease.discard') {
      if (this.ledger.isLeaseEpochFrozen(cmd.leaseId, cmd.leaseEpoch)) {
        const err = `拒绝过期的写租约代次 (lease=${cmd.leaseId}, epoch=${cmd.leaseEpoch} 已被冻结)`;
        this.ledger.saveCommand({ commandId: cmd.commandId, payloadDigest: cmd.payloadDigest, runId: cmd.runId, state: 'failed', error: err });
        this.send({ type: 'receipt', commandId: cmd.commandId, runId: cmd.runId, state: 'failed', error: err });
        return;
      }
    }

    // 3. 持久登记 received -> 回传回执
    this.ledger.saveCommand({ commandId: cmd.commandId, payloadDigest: cmd.payloadDigest, runId: cmd.runId, state: 'received' });
    this.send({ type: 'receipt', commandId: cmd.commandId, runId: cmd.runId, state: 'received' });

    try {
      switch (cmd.kind) {
        case 'run.start': {
          const runId = cmd.runId!;
          const taskId = cmd.taskId!;
          const profileId = String(cmd.payload.profileId ?? '');
          const profile = this.profiles.find((p) => p.profileId === profileId);
          if (!profile) throw new Error(`本节点未注册档位: ${profileId}`);

          const slot = this.governor.acquireSlot(profile.isHeavyCli);
          if (!slot.ok) throw new Error(slot.reason);

          let cwd = this.opts.dataDir;
          let portBase: number | undefined;
          let baseSha: string | undefined;
          if (cmd.payload.mode === 'code' && cmd.payload.workspaceId) {
            let ws = this.workspaces.get(String(cmd.payload.workspaceId));
            if (!ws && process.env.COCKPIT_DATA_DIR) {
              const sp = join(process.env.COCKPIT_DATA_DIR, 'settings.json');
              if (existsSync(sp)) {
                try {
                  const s = JSON.parse(readFileSync(sp, 'utf8')) as { workspaces?: WorkspaceRecord[] };
                  ws = s.workspaces?.find((w) => w.workspaceId === String(cmd.payload.workspaceId));
                  if (ws) this.workspaces.set(ws.workspaceId, ws);
                } catch {
                  // ignore
                }
              }
            }
            if (ws) {
              const wtDir = join(this.opts.dataDir, 'worktrees', taskId);
              const wt = await createIsolatedWorktree({
                repoPath: ws.repoPath,
                worktreePath: wtDir,
                branch: `agent/${taskId}`,
                baseRef: String(cmd.payload.baseRef ?? ws.defaultBranch),
                leaseKey: taskId,
              });
              cwd = wt.worktreePath;
              portBase = wt.portBase;
              baseSha = wt.baseSha;
            }
          }

          this.ledger.saveCommand({ commandId: cmd.commandId, payloadDigest: cmd.payloadDigest, runId, state: 'executing' });
          this.send({ type: 'receipt', commandId: cmd.commandId, runId, state: 'executing' });

          const adapter = this.adapters.get(profile.architecture);
          if (!adapter) throw new Error(`未实现架构适配器: ${profile.architecture}`);

          const session = await adapter.start({
            runId,
            taskId,
            mode: cmd.payload.mode === 'code' ? 'code' : 'chat',
            profile,
            objective: String(cmd.payload.objective ?? ''),
            cwd,
            portBase,
            scenario: cmd.payload.scenario ? String(cmd.payload.scenario) : undefined,
            emit: (kind, body, causedBy) => {
              this.emitRunEvent(runId, taskId, kind, body, causedBy);
              if (kind === 'run.completed' || kind === 'run.failed') {
                const active = this.activeSessions.get(runId);
                if (active) {
                  this.governor.releaseSlot(active.isHeavyCli);
                  this.ledger.clearProcess(runId);
                  this.activeSessions.delete(runId);
                }
              }
            },
            onSpawnedProcess: (proc, exe) => {
              if (proc.pid) this.ledger.recordProcess(runId, proc.pid, exe, cmd.leaseId);
            },
          });

          this.activeSessions.set(runId, { session, isHeavyCli: profile.isHeavyCli, taskId, cwd, leaseId: cmd.leaseId, baseSha });
          this.ledger.saveCommand({ commandId: cmd.commandId, payloadDigest: cmd.payloadDigest, runId, state: 'succeeded', resultRef: runId });
          this.send({ type: 'receipt', commandId: cmd.commandId, runId, state: 'succeeded', resultRef: runId });
          break;
        }

        case 'run.steer': {
          const active = this.activeSessions.get(cmd.runId ?? '');
          if (!active) throw new Error(`Run ${cmd.runId} 当前未在活动列表中`);
          const res = await active.session.steer(String(cmd.payload.instruction ?? ''));
          this.ledger.saveCommand({ commandId: cmd.commandId, payloadDigest: cmd.payloadDigest, runId: cmd.runId, state: 'succeeded', data: res });
          this.send({ type: 'receipt', commandId: cmd.commandId, runId: cmd.runId, state: 'succeeded', data: res });
          break;
        }

        case 'run.approval': {
          const active = this.activeSessions.get(cmd.runId ?? '');
          if (!active) throw new Error(`Run ${cmd.runId} 已不在运行，审批无法送达`);
          await active.session.decideApproval(
            String(cmd.payload.nativeRequestId ?? ''),
            String(cmd.payload.decision ?? 'deny') as 'allow_once' | 'allow_task' | 'deny',
            cmd.payload.reason ? String(cmd.payload.reason) : undefined
          );
          this.ledger.saveCommand({ commandId: cmd.commandId, payloadDigest: cmd.payloadDigest, runId: cmd.runId, state: 'succeeded' });
          this.send({ type: 'receipt', commandId: cmd.commandId, runId: cmd.runId, state: 'succeeded' });
          break;
        }

        case 'run.cancel': {
          const active = this.activeSessions.get(cmd.runId ?? '');
          if (active) {
            await active.session.cancel();
            this.governor.releaseSlot(active.isHeavyCli);
            this.ledger.clearProcess(cmd.runId!);
            this.activeSessions.delete(cmd.runId!);
          }
          this.ledger.saveCommand({ commandId: cmd.commandId, payloadDigest: cmd.payloadDigest, runId: cmd.runId, state: 'succeeded' });
          this.send({ type: 'receipt', commandId: cmd.commandId, runId: cmd.runId, state: 'succeeded' });
          break;
        }

        case 'lease.freeze': {
          // 跨机/同机交接第 1-2 步：先持久冻结旧代次，再停写，再如有真实 Worktree 则制作 WIP 检查点与 Bundle
          if (cmd.leaseId && cmd.leaseEpoch !== undefined) {
            this.ledger.freezeLeaseEpoch(cmd.leaseId, cmd.leaseEpoch);
          }
          const active = cmd.runId ? this.activeSessions.get(cmd.runId) : undefined;
          let headSha: string | undefined;
          if (active) {
            await active.session.cancel();
            this.governor.releaseSlot(active.isHeavyCli);
            this.ledger.clearProcess(cmd.runId!);
            if (active.baseSha) {
              const cp = await createCheckpointAndBundle({
                worktreePath: active.cwd,
                baseSha: active.baseSha,
                handoffId: String(cmd.payload.handoffId ?? cmd.commandId),
                tempDir: join(this.opts.dataDir, 'handoffs'),
              });
              headSha = cp.headSha;
            }
            this.activeSessions.delete(cmd.runId!);
          }
          const data = { frozen: true, leaseEpoch: cmd.leaseEpoch, headSha: headSha ?? null };
          this.ledger.saveCommand({ commandId: cmd.commandId, payloadDigest: cmd.payloadDigest, runId: cmd.runId, state: 'succeeded', data });
          this.send({ type: 'receipt', commandId: cmd.commandId, runId: cmd.runId, state: 'succeeded', data });
          break;
        }

        case 'lease.verify': {
          const active = cmd.runId ? this.activeSessions.get(cmd.runId) : undefined;
          const ws = Array.from(this.workspaces.values())[0];
          const gateDef = ws?.allowedGates.find((g) => g.gateId === String(cmd.payload.gateId)) ?? ws?.allowedGates[0];
          const startTs = Date.now();
          let exitCode = 0;
          let protectedChanges: string[] = [];
          let testFilesChanged: string[] = [];

          if (active && active.baseSha && gateDef) {
            const risk = await inspectChangedRiskFiles(active.cwd, active.baseSha, gateDef.protectedPaths);
            protectedChanges = risk.protectedChanges;
            testFilesChanged = risk.testFilesChanged;
            try {
              const parts = gateDef.command.split(/\s+/);
              await execFileAsync(parts[0]!, parts.slice(1), { cwd: active.cwd, timeout: 120_000 });
            } catch (e) {
              exitCode = typeof (e as { code?: number }).code === 'number' ? (e as { code: number }).code : 1;
            }
          }
          this.emitRunEvent(cmd.runId ?? `gate_${cmd.taskId}`, cmd.taskId!, 'gate.completed', {
            gateId: gateDef?.gateId ?? 'default-gate',
            gateDigest: gateDef ? redactText(gateDef.command) : 'synthetic',
            candidateSha: String(cmd.payload.candidateSha ?? 'HEAD'),
            targetOldSha: 'main',
            exitCode,
            passed: exitCode === 0,
            protectedChanges,
            testFilesChanged,
            durationMs: Date.now() - startTs,
          });
          this.ledger.saveCommand({ commandId: cmd.commandId, payloadDigest: cmd.payloadDigest, runId: cmd.runId, state: 'succeeded' });
          this.send({ type: 'receipt', commandId: cmd.commandId, runId: cmd.runId, state: 'succeeded' });
          break;
        }

        case 'lease.merge': {
          const ws = Array.from(this.workspaces.values())[0];
          if (!ws || !cmd.payload.candidateSha || String(cmd.payload.candidateSha).startsWith('mock_')) {
            const data = { mergedSha: String(cmd.payload.candidateSha || 'mock_merged'), deliveryMode: 'synthetic' };
            this.ledger.saveCommand({ commandId: cmd.commandId, payloadDigest: cmd.payloadDigest, state: 'succeeded', data });
            this.send({ type: 'receipt', commandId: cmd.commandId, state: 'succeeded', data });
            break;
          }
          const merged = await conditionalMergeCandidate({
            repoPath: ws.repoPath,
            targetBranch: String(cmd.payload.targetBranch ?? ws.defaultBranch),
            targetOldSha: String(cmd.payload.targetOldSha),
            candidateSha: String(cmd.payload.candidateSha),
            tempIntegrationDir: join(this.opts.dataDir, 'merge-tmp'),
          });
          if (!merged.ok) throw new Error(merged.error);
          this.ledger.saveCommand({ commandId: cmd.commandId, payloadDigest: cmd.payloadDigest, state: 'succeeded', data: merged });
          this.send({ type: 'receipt', commandId: cmd.commandId, state: 'succeeded', data: merged });
          break;
        }

        case 'lease.discard': {
          const ws = Array.from(this.workspaces.values())[0];
          if (ws && cmd.taskId) {
            await removeWorktreeSafe(ws.repoPath, join(this.opts.dataDir, 'worktrees', cmd.taskId));
            defaultPortAllocator.release(cmd.taskId);
          }
          this.ledger.saveCommand({ commandId: cmd.commandId, payloadDigest: cmd.payloadDigest, state: 'succeeded' });
          this.send({ type: 'receipt', commandId: cmd.commandId, state: 'succeeded' });
          break;
        }

        case 'profile.probe': {
          const profileId = String(cmd.payload.profileId ?? '');
          const profile = this.profiles.find((p) => p.profileId === profileId);
          if (!profile) throw new Error(`未找到档位: ${profileId}`);
          if (profile.commandRef) {
            const probe = probeLocalCli(profile.commandRef);
            profile.version = probe.version ?? profile.version;
            profile.verifiedAt = Date.now();
          }
          this.ledger.saveCommand({ commandId: cmd.commandId, payloadDigest: cmd.payloadDigest, state: 'succeeded', data: { profile } });
          this.send({ type: 'receipt', commandId: cmd.commandId, state: 'succeeded', data: { profile } });
          break;
        }
      }
    } catch (err) {
      const msg = redactText(err instanceof Error ? err.message : String(err));
      this.ledger.saveCommand({ commandId: cmd.commandId, payloadDigest: cmd.payloadDigest, runId: cmd.runId, state: 'failed', error: msg });
      this.send({ type: 'receipt', commandId: cmd.commandId, runId: cmd.runId, state: 'failed', error: msg });
    }
  }

  private emitRunEvent(runId: string, taskId: string, kind: EventRecord['kind'], body: Record<string, unknown>, causedBy?: string): void {
    const queued = this.ledger.enqueueEvent({ runId, taskId, kind, body, causedBy, ts: Date.now() });
    this.send({
      type: 'event.batch',
      runId,
      taskId,
      firstSourceSeq: queued.sourceSeq,
      events: [{ sourceSeq: queued.sourceSeq, kind: queued.kind, body: queued.body, causedBy: queued.causedBy, ts: queued.ts }],
    });
  }

  private flushRunEvents(runId: string): void {
    const pending = this.ledger.getUnackedEvents(runId, 100);
    if (pending.length === 0) return;
    this.send({
      type: 'event.batch',
      runId,
      taskId: pending[0]!.taskId,
      firstSourceSeq: pending[0]!.sourceSeq,
      events: pending.map((e) => ({ sourceSeq: e.sourceSeq, kind: e.kind, body: e.body, causedBy: e.causedBy, ts: e.ts })),
    });
  }
}

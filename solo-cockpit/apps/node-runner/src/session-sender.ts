/**
 * 统一跨工具续聊发送器：向本机已有会话（或新建会话）直接发送一条消息并返回真实回复与完整交互轨迹
 * - Codex: 官方最新版 codex app-server (原对话 thread/resume 不覆盖模型与档位；桌面端锁定时按需同模型热交接)
 * - Antigravity: agy -p <msg> --output-format stream-json（严格透传源会话 --model 与 --project；CLI 原对话直连，桌面端按需同模型热交接）
 * - Claude Code: claude -p [--resume <id>] --output-format stream-json --verbose
 * - OpenCode: opencode acp (session/load 或 session/new + session/prompt)
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { type ChannelErrorCode, type ExternalChatToolItem, type ExternalToolKind, redactText } from '@cockpit/contracts';
import { captureCodexSandboxRestore, resolveCodexTaskSandbox, type CodexSessionSandboxBaseline, type CodexTaskSandbox } from './codex-task-scope.js';
import { autoReleaseCodexStaticLocks } from './codex-lock-release.js';

/**
 * 通道错误精准分类（杜绝把权限拒绝或底层 EBUSY/EACCES 一律甩锅为「你打开了该对话」）：
 * - BRIDGE_OFFLINE：Sidecar 心跳失联 / 接单超时 / 桌面服务未就绪
 * - PERMISSION_DENIED：明确的权限拒绝 / 策略拦截 / 未授权
 * - SESSION_LOCKED：明确的写锁冲突（绝不强杀软件，供用户选「等待 / 分支续聊」）
 * - NEEDS_REVIEW：底层 EBUSY/EACCES 无法定性，或已投递后超时/插话待核对
 */
export function classifyChannelError(rawMessage: string, hints?: { writerLocked?: boolean }): {
  code: ChannelErrorCode;
  userMessage: string;
} {
  const msg = String(rawMessage ?? '').trim();
  if (
    /BRIDGE_OFFLINE|心跳失联|接单超时|ANTIGRAVITY_LS_ADDRESS|(?:Sidecar|bridge).*(?:离线|offline)|桌面端未运行|ECONNREFUSED|ECONNRESET|socket hang up|Error while dialing|dial tcp|connectex:|code = Unavailable/i.test(
      msg
    )
  ) {
    return { code: 'BRIDGE_OFFLINE', userMessage: `[BRIDGE_OFFLINE] 桥接离线或本地端口连接失败：${msg}` };
  }
  if (/EBUSY|EACCES|EPERM/i.test(msg)) {
    return {
      code: 'NEEDS_REVIEW',
      userMessage: `[NEEDS_REVIEW] 原因待核对（底层系统返回 EBUSY/EACCES，可能是权限或后台句柄占用，请核查日志而非误判为窗口打开）：${msg}`,
    };
  }
  if (
    /WB_AUTH_REQUIRED|WorkBuddy 独立 CLI 通道尚未完成登录认证|Authentication required\. Please (?:use \/login|configure API key)|workbuddy.*authentication required|authentication required.*workbuddy/i.test(
      msg
    )
  ) {
    return {
      code: 'WB_AUTH_REQUIRED',
      userMessage: '[WB_AUTH_REQUIRED] WorkBuddy CLI 鉴权失败，投递待核对；请按原请求号核对目标会话。',
    };
  }
  if (/PERMISSION_DENIED|permission denied|user denied permission|unauthorized|forbidden|not permitted|unauthenticated/i.test(msg)) {
    return { code: 'PERMISSION_DENIED', userMessage: `[PERMISSION_DENIED] 权限被拒绝（非对话窗口占用）：${msg}` };
  }
  if (/SESSION_LOCKED|active writer|writer locked|already locked|database is locked|thread.*locked/i.test(msg) || hints?.writerLocked) {
    return {
      code: 'SESSION_LOCKED',
      userMessage: `[SESSION_LOCKED] 检测到明确写锁冲突（绝不强杀软件）：可选择「等待释放」或「分支续聊（支持官方 thread/fork）」—— ${msg}`,
    };
  }
  if (/NEEDS_REVIEW|待核对|人工插话|串轮|超时|timeout/i.test(msg)) {
    return { code: 'NEEDS_REVIEW', userMessage: `[NEEDS_REVIEW] 原因待核对：${msg}` };
  }
  return { code: 'UNKNOWN', userMessage: msg || '未知通道错误' };
}
import {
  getWorkBuddyConfigDir,
  invalidateCodexExeCache,
  readWindowsSystemProxyEnv,
  resolveFullWorkBuddyCli,
  resolveSafeSpawn,
} from './adapters/types.js';
import {
  formatAntigravityModelAndEffort,
  formatEffortLabel,
  formatModelLabel,
  isCodexWriterLocked,
  readAntigravityLatestThinking,
  readAntigravitySourceMeta,
  readCodexThreadMeta,
  readLocalSessionDetail,
  readWorkBuddySourceMeta,
  resolveCodexOfficialProjectId,
} from './session-scanner.js';

const DEFAULT_TURN_TIMEOUT_MS = Math.max(
  60_000,
  Number(process.env.COCKPIT_TURN_TIMEOUT_MS ?? 1_800_000) || 1_800_000
);

export interface SessionSendResult {
  tool: ExternalToolKind;
  sessionId: string;
  sourceSessionId?: string;
  resumedOriginal?: boolean;
  fallbackReason?: string;
  reply: string;
  thoughts?: string;
  tools?: ExternalChatToolItem[];
  model?: string;
  rawModel?: string;
  reasoningEffort?: string;
  durationMs?: number;
}

export interface SessionProgressMeta {
  nativeRequestId?: string;
  targetSessionId?: string;
  sandboxRestoreStatus?: 'restored' | 'failed';
}

export interface SidecarAcceptedProof {
  requestId?: string;
  conversationId?: string;
  deliveredByAgentApi?: boolean;
  acceptedAt?: number;
}

/** 仅当 Sidecar 产出官方 agentapi 发送成功回执，且 requestId 与 conversationId 完全匹配当前请求时才允许触发 accepted */
export function isVerifiedSidecarAccepted(
  proof: SidecarAcceptedProof | null | undefined,
  expectedRequestId: string,
  expectedConversationId: string
): boolean {
  if (!proof || !expectedRequestId || !expectedConversationId) return false;
  if (proof.requestId !== expectedRequestId) return false;
  if (proof.conversationId !== expectedConversationId) return false;
  return proof.deliveredByAgentApi === true || (typeof proof.acceptedAt === 'number' && proof.acceptedAt > 0);
}

/** 仅当 Codex 主线程产生真实 turnId 且目标原会话一致时才允许触发 accepted（绝不把子代理或热交接新线程误报为原会话接单） */
export function resolveCodexAcceptedReceipt(input: {
  turnId?: string;
  threadId?: string;
  expectedTargetSessionId?: string;
  resumedOriginal?: boolean;
}): SessionProgressMeta | null {
  const tid = String(input.turnId ?? '').trim();
  const sid = String(input.threadId ?? '').trim();
  if (!tid || !sid) return null;
  const expectedSid = String(input.expectedTargetSessionId ?? '').trim();
  if (expectedSid && (input.resumedOriginal !== true || sid !== expectedSid)) {
    return null;
  }
  return { nativeRequestId: tid, targetSessionId: sid };
}

export interface SendLocalSessionOptions {
  tool: ExternalToolKind;
  sessionId?: string;
  /** Hub 冻结的目标原会话 ID（用于校验真实 accepted 回执必须命中同一原会话） */
  targetSessionId?: string;
  /** 可选：关联的群接力/派单 ID */
  relayId?: string;
  /** Only the authenticated Hub's bound plan relay can supply this grant. */
  approvedCodexTaskScope?: unknown;
  cwd?: string;
  message: string;
  /** 原对话被桌面端锁定/存储隔离无法直接写回时，是否允许自动用相同模型启动热交接会话（默认 true） */
  allowFallback?: boolean;
  /** Group auto-delivery requires the full CodeBuddy CLI and its own existing login. */
  workBuddyFullCli?: boolean;
  /** 可选：显式期望模型（优先于默认模型，但低于已直连原对话自身的模型） */
  preferredModel?: string;
  /** 可选：显式期望推理档位 */
  preferredEffort?: string;
  /** 可选：只读模式（如破局红队角色；支持 ACP session/set_mode=ask 且自动拒绝写入审批请求） */
  readOnlyMode?: boolean;
  /** 实时交互进度回调（phase='accepted' 时必须附带 nativeRequestId 与 targetSessionId） */
  onProgress?: (phase: string, detail?: string, meta?: SessionProgressMeta) => void;
}

export async function sendMessageToLocalToolSession(opts: SendLocalSessionOptions): Promise<SessionSendResult> {
  const cwd = opts.cwd && existsSync(opts.cwd) ? opts.cwd : homedir();
  const message = opts.message.trim();
  if (!message) throw new Error('消息内容不能为空');
  let taskSandbox: CodexTaskSandbox | undefined;
  try {
    taskSandbox = resolveCodexTaskSandbox(opts.approvedCodexTaskScope, opts.tool, opts.relayId, cwd);
  } catch (err) {
    if (opts.tool === 'codex' && opts.approvedCodexTaskScope !== undefined) {
      throw new Error(`[CODEX_SCOPE_NOT_STARTED] ${err instanceof Error ? err.message : String(err)}`);
    }
    throw err;
  }

  if (opts.tool === 'codex') {
    return sendCodexMessage({ ...opts, cwd, message, taskSandbox });
  }
  if (opts.tool === 'antigravity') {
    return sendAntigravityMessage({ ...opts, cwd, message });
  }
  if (opts.tool === 'claude') {
    return sendClaudeMessage({ ...opts, cwd, message });
  }
  if (opts.tool === 'workbuddy') {
    return sendWorkBuddyMessage({ ...opts, cwd, message });
  }
  if (opts.tool === 'opencode') {
    return sendOpenCodeMessage({ ...opts, cwd, message });
  }
  if (opts.tool === 'grok') {
    return sendGrokBuildMessage({ ...opts, cwd, message });
  }
  if (opts.tool === 'chatgpt') {
    throw new Error('ChatGPT 聊天模式（GPT-6.2 · Extra High）通过远程 MCP 或讨论室手动回填参与讨论，无需本机 CLI 投递');
  }
  throw new Error('DeepSeek Harness 原生会话由本机 DSH 插件直接驱动，请确认 DeepSeek Harness Desktop 处于运行状态');
}

function buildHandoffPrompt(
  toolDisplay: string,
  tool: ExternalToolKind,
  sourceSessionId: string,
  sourceTitle: string | undefined,
  message: string,
  maxTurns = 8
): string {
  try {
    const detail = readLocalSessionDetail('local', 'local', tool, sourceSessionId, maxTurns + 6);
    if (detail && detail.messages.length > 0) {
      const recentChat = detail.messages
        .filter((m) => m.kind !== 'activity' && m.kind !== 'compaction')
        .slice(-maxTurns)
        .map((m) => `[${m.role === 'user' ? '用户' : '助手'}] ${m.text.slice(0, 700)}`)
        .join('\n\n');
      if (recentChat) {
        const title = sourceTitle || detail.session.title || sourceSessionId.slice(0, 8);
        return [
          `【跨端热交接：继续 ${toolDisplay} 会话「${title}」(${sourceSessionId.slice(0, 8)})】`,
          '以下是该源会话最近的真实对话摘要，请无缝继承原会话上下文并直接回应下方最新消息：',
          recentChat,
          '---',
          '【最新消息】',
          message,
        ].join('\n\n');
      }
    }
  } catch {
    // 忽略摘要读取失败，直接发原消息
  }
  return message;
}

function cleanShortCodexCmd(command: unknown): string {
  const raw = Array.isArray(command) ? command.map(String).join(' ') : typeof command === 'string' ? command : '';
  return redactText(
    raw
      .replace(/^"[^"]*?(?:pwsh|powershell|cmd)(?:\.exe)?"\s+(?:-NoProfile\s+)?(?:-Command|\/c)\s+/i, '')
      .replace(/^['"]|['"]$/g, '')
      .replace(/\s+/g, ' ')
      .trim()
  ).slice(0, 120);
}

function parseRpcErrorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  try {
    const parsed = JSON.parse(raw) as {
      message?: string;
      data?: { details?: string; message?: string };
    };
    const detail =
      typeof parsed.data?.details === 'string' && parsed.data.details.trim()
        ? parsed.data.details.trim()
        : typeof parsed.data?.message === 'string' && parsed.data.message.trim()
          ? parsed.data.message.trim()
          : '';
    if (detail) {
      if (parsed.message && parsed.message.trim() && parsed.message.trim().toLowerCase() !== 'internal error') {
        return `${parsed.message.trim()}: ${detail}`;
      }
      return detail;
    }
    if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim();
  } catch {
    // not json
  }
  return raw;
}

/**
 * 过滤 codex app-server 通知归属：
 * Codex 主线程派生子代理时，同一 app-server 进程会同时广播子代理的 item/* 与 turn/completed 通知；
 * 必须严格核对 params.threadId（及 turn/completed 的 turn.id），绝不把子代理完成误判为主线程完成并提前杀进程！
 */
export function isCodexNotificationForMainThread(
  params: Record<string, unknown>,
  expectedThreadId: string,
  expectedTurnId?: string,
  isTurnLifecycle = false
): boolean {
  const targetTid = expectedThreadId.trim();
  const notifTid =
    typeof params.threadId === 'string'
      ? params.threadId.trim()
      : typeof (params.turn as Record<string, unknown> | undefined)?.threadId === 'string'
        ? String((params.turn as Record<string, unknown>).threadId).trim()
        : '';
  if (targetTid && notifTid && notifTid !== targetTid) {
    return false;
  }
  if (isTurnLifecycle && expectedTurnId) {
    const turnObj = (params.turn as Record<string, unknown> | undefined) ?? undefined;
    const notifTurnId =
      typeof turnObj?.id === 'string'
        ? turnObj.id.trim()
        : typeof params.turnId === 'string'
          ? params.turnId.trim()
          : '';
    if (notifTurnId && notifTurnId !== expectedTurnId) {
      return false;
    }
  }
  return true;
}

async function sendCodexMessage(opts: SendLocalSessionOptions & { cwd: string; message: string; taskSandbox?: CodexTaskSandbox }): Promise<SessionSendResult> {
  let turnRequested = false;
  try {
    return await sendCodexMessageOnce(opts, () => { turnRequested = true; });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (opts.taskSandbox) {
      if (!turnRequested) throw new Error(`[CODEX_SCOPE_NOT_STARTED] ${msg}`);
      if (msg.startsWith('[CODEX_SCOPE_NOT_STARTED]')) throw new Error('[NEEDS_REVIEW] 原生任务回合的提交状态尚未确认');
    }
    // 若恰好撞上 Microsoft Store 后台静默升级导致旧路径 ENOENT，立即清缓存重探最新路径重试一次
    if (!opts.taskSandbox && /ENOENT|Codex 进程启动失败/i.test(msg)) {
      invalidateCodexExeCache();
      return await sendCodexMessageOnce(opts);
    }
    throw err;
  }
}

async function sendCodexMessageOnce(
  opts: SendLocalSessionOptions & { cwd: string; message: string; taskSandbox?: CodexTaskSandbox },
  onTurnRequested?: () => void,
): Promise<SessionSendResult> {
  const startTs = Date.now();
  const allowFallback = opts.allowFallback !== false && !opts.taskSandbox;
  const resumeSessionId = opts.sessionId?.trim() || undefined;
  if (opts.taskSandbox && !resumeSessionId) throw new Error('启用任务写权限前必须绑定 Codex 原会话');
  const expectedTargetSessionId = opts.targetSessionId?.trim() || resumeSessionId;
  const sourceMeta = resumeSessionId ? readCodexThreadMeta(resumeSessionId) : null;
  const effectiveCwd =
    opts.cwd && existsSync(opts.cwd) ? opts.cwd : sourceMeta?.cwd && existsSync(sourceMeta.cwd) ? sourceMeta.cwd : homedir();

  const resolved = resolveSafeSpawn('codex', ['app-server']);
  if (!resolved) throw new Error('本机未安装 codex CLI');

  opts.onProgress?.('connecting', resumeSessionId ? '正在连接 Codex 原对话…' : '正在启动 Codex 会话…');

  const child = spawn(resolved.executable, resolved.args, {
    cwd: effectiveCwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  });

  let nextId = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let fullText = '';
  let thoughts = '';
  let lastError = '';
  let stderrTail = '';
  let threadId = '';
  let activeTurnId = '';
  let resumedOriginal: boolean | undefined;
  let emittedAccepted = false;
  let closed = false;
  let turnSettled = false;
  let notifiedThinking = false;
  let notifiedWriting = false;
  const emitCodexAccepted = (turnIdRaw: string) => {
    if (emittedAccepted) return;
    const receipt = resolveCodexAcceptedReceipt({
      turnId: turnIdRaw,
      threadId,
      expectedTargetSessionId,
      resumedOriginal,
    });
    if (!receipt) return;
    emittedAccepted = true;
    opts.onProgress?.('accepted', `Codex 原对话已开始本轮执行（${receipt.nativeRequestId}）`, receipt);
  };
  const toolItems: ExternalChatToolItem[] = [];
  const toolIdxById = new Map<string, number>();

  child.stderr?.on('data', (d: Buffer) => {
    stderrTail = (stderrTail + redactText(d.toString('utf8'))).slice(-1200);
  });

  const upsertTool = (id: string, item: ExternalChatToolItem) => {
    const idx = id ? toolIdxById.get(id) : undefined;
    if (idx !== undefined) {
      toolItems[idx] = { ...toolItems[idx], ...item };
    } else {
      if (id) toolIdxById.set(id, toolItems.length);
      toolItems.push(item);
    }
  };

  const sendRaw = (obj: unknown) => {
    if (!closed && child.stdin?.writable) child.stdin.write(JSON.stringify(obj) + '\n');
  };
  const callRpc = (method: string, params: unknown, timeoutMs = 45_000): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Codex ${method} 超时`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      sendRaw({ jsonrpc: '2.0', id, method, params });
    });

  let turnResolve: (() => void) | null = null;
  let turnReject: ((e: Error) => void) | null = null;
  const turnDone = new Promise<void>((res, rej) => {
    turnResolve = () => {
      turnSettled = true;
      res();
    };
    turnReject = (e: Error) => {
      turnSettled = true;
      rej(e);
    };
  });
  // The turn may fail before the turn/start response or the scoped-policy reset arrives.
  void turnDone.catch(() => {});

  const failFastAll = (reason: string) => {
    const err = new Error(reason);
    for (const [, p] of pending) p.reject(err);
    pending.clear();
    if (!turnSettled) turnReject?.(err);
  };

  const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.id !== undefined && msg.method === undefined) {
      const p = pending.get(Number(msg.id));
      if (p) {
        pending.delete(Number(msg.id));
        if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
      return;
    }
    // 若服务端要求交互式审批（极少数非 never 策略的旧线程），自动回复 decline 避免无头群聊死等 3 分钟
    if (msg.id !== undefined && typeof msg.method === 'string' && msg.method.toLowerCase().includes('approval')) {
      sendRaw({ jsonrpc: '2.0', id: msg.id, result: { decision: 'decline' } });
      upsertTool(String(msg.id), {
        name: '权限拦截',
        kind: 'tool',
        summary: `无头续聊自动跳过需人工审批的操作 (${msg.method})`,
        ok: false,
      });
      return;
    }

    const method = String(msg.method ?? '');
    const params = (msg.params as Record<string, unknown>) ?? {};
    if (method === 'turn/started') {
      if (isCodexNotificationForMainThread(params, threadId)) {
        const turn = (params.turn as Record<string, unknown>) ?? {};
        const tid = typeof turn.id === 'string' ? turn.id.trim() : typeof params.turnId === 'string' ? params.turnId.trim() : '';
        if (tid && !activeTurnId) activeTurnId = tid;
        if (tid) emitCodexAccepted(tid);
      }
      return;
    }
    if (method === 'item/agentMessage/delta') {
      if (!isCodexNotificationForMainThread(params, threadId)) return;
      fullText += String(params.delta ?? '');
      if (!notifiedWriting) {
        notifiedWriting = true;
        opts.onProgress?.('writing', '正在生成回复…');
      }
    } else if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      if (!isCodexNotificationForMainThread(params, threadId)) return;
      thoughts += String(params.delta ?? '');
      if (!notifiedThinking) {
        notifiedThinking = true;
        opts.onProgress?.('thinking', '正在深度推理…');
      }
    } else if (method === 'item/started') {
      if (!isCodexNotificationForMainThread(params, threadId)) return;
      const item = (params.item as Record<string, unknown>) ?? {};
      const itemId = String(item.id ?? '');
      const itype = String(item.type ?? '');
      if (itype === 'commandExecution') {
        const cmd = cleanShortCodexCmd(item.command) || 'shell';
        opts.onProgress?.('tool', `正在运行命令: ${cmd.slice(0, 64)}`);
        upsertTool(itemId, { name: '运行命令', kind: 'command', summary: cmd, running: true });
      } else if (itype === 'fileChange') {
        opts.onProgress?.('tool', '正在编辑工作区文件…');
        upsertTool(itemId, { name: '文件改动', kind: 'file_change', summary: '正在写入文件…', running: true });
      } else if (itype === 'mcpToolCall' || itype === 'dynamicToolCall') {
        const tName = String(item.tool ?? item.name ?? itype);
        opts.onProgress?.('tool', `正在调用工具: ${tName}`);
        upsertTool(itemId, { name: tName, kind: 'mcp', summary: '执行中…', running: true });
      } else if (itype === 'webSearch') {
        const q = String(item.query ?? '').slice(0, 80);
        opts.onProgress?.('tool', `正在检索网页${q ? `: ${q}` : '…'}`);
        upsertTool(itemId, { name: '网页检索', kind: 'tool', summary: q || '搜索中…', running: true });
      } else if (itype === 'reasoning' && !notifiedThinking) {
        notifiedThinking = true;
        opts.onProgress?.('thinking', '正在思考问题…');
      }
    } else if (method === 'item/completed') {
      if (!isCodexNotificationForMainThread(params, threadId)) return;
      const item = (params.item as Record<string, unknown>) ?? {};
      const itemId = String(item.id ?? '');
      const itype = String(item.type ?? '');
      if (itype === 'agentMessage' && typeof item.text === 'string' && item.text.trim()) {
        fullText = item.text;
      } else if (itype === 'reasoning') {
        const sum = Array.isArray(item.summary) ? item.summary : [];
        const sText = sum
          .map((s) => (typeof s === 'string' ? s : typeof (s as { text?: string })?.text === 'string' ? (s as { text: string }).text : ''))
          .filter(Boolean)
          .join('\n');
        if (sText && !thoughts.includes(sText)) {
          thoughts = thoughts ? `${thoughts}\n${sText}` : sText;
        }
      } else if (itype === 'commandExecution') {
        const cmd = cleanShortCodexCmd(item.command) || 'shell';
        const out = typeof item.aggregatedOutput === 'string' ? redactText(item.aggregatedOutput).slice(0, 400) : undefined;
        upsertTool(itemId, {
          name: '已运行',
          kind: 'command',
          summary: cmd,
          detail: out,
          running: false,
          ok: item.exitCode === 0 || item.status === 'completed',
        });
      } else if (itype === 'fileChange') {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const names = changes
          .map((ch) => (ch && typeof ch === 'object' && typeof (ch as { path?: string }).path === 'string' ? basename((ch as { path: string }).path) : ''))
          .filter(Boolean);
        upsertTool(itemId, {
          name: '文件改动',
          kind: 'file_change',
          summary: names.join(', ') || '已修改文件',
          running: false,
          ok: item.status !== 'failed',
        });
      } else if (itype === 'mcpToolCall' || itype === 'dynamicToolCall') {
        const tName = String(item.tool ?? item.name ?? itype);
        const argsStr = redactText(JSON.stringify(item.arguments ?? {})).slice(0, 120);
        upsertTool(itemId, {
          name: tName,
          kind: 'mcp',
          summary: argsStr && argsStr !== '{}' ? argsStr : '已完成调用',
          running: false,
          ok: item.status !== 'failed',
        });
      } else if (itype === 'webSearch') {
        upsertTool(itemId, {
          name: '网页检索',
          kind: 'tool',
          summary: String(item.query ?? '检索完成').slice(0, 100),
          running: false,
          ok: true,
        });
      }
    } else if (method === 'error') {
      if (!isCodexNotificationForMainThread(params, threadId)) return;
      const eObj = (params.error as Record<string, unknown>) ?? {};
      lastError = redactText(String(eObj.message ?? params.message ?? 'Codex 错误'));
    } else if (method === 'turn/completed') {
      // 严防子代理 turn/completed 误杀仍在运行的主线程！
      if (!isCodexNotificationForMainThread(params, threadId, activeTurnId, true)) return;
      const turn = (params.turn as Record<string, unknown>) ?? {};
      const status = String(turn.status ?? 'completed');
      if (status === 'failed' || status === 'interrupted') {
        const te = (turn.error as Record<string, unknown>) ?? {};
        turnReject?.(new Error(redactText(String(te.message ?? lastError ?? `Codex ${status}`))));
      } else {
        if (!fullText && Array.isArray(turn.items)) {
          const it = [...(turn.items as Array<Record<string, unknown>>)]
            .reverse()
            .find((x) => x.type === 'agentMessage' && typeof x.text === 'string');
          if (it?.text) fullText = String(it.text);
        }
        turnResolve?.();
      }
    }
  });

  child.on('error', (err) => {
    closed = true;
    failFastAll(`Codex 进程启动失败: ${err.message}`);
  });

  child.on('exit', (code, signal) => {
    closed = true;
    if (!turnSettled || pending.size > 0) {
      const detail = (lastError || stderrTail).trim().slice(-240);
      failFastAll(`Codex 进程提前退出 (code=${code ?? 'null'}, signal=${signal ?? 'none'})${detail ? `: ${detail}` : ''}`);
    }
  });

  try {
    await callRpc('initialize', {
      clientInfo: { name: 'solo-cockpit', version: '0.5.0' },
      capabilities: { experimentalApi: true },
    });
    sendRaw({ jsonrpc: '2.0', method: 'initialized', params: {} });

    let activeRawModel: string | undefined = sourceMeta?.rawModel || opts.preferredModel?.trim() || undefined;
    let activeRawEffort: string | undefined = sourceMeta?.rawReasoningEffort || opts.preferredEffort?.trim() || undefined;
    const officialProjectId = sourceMeta?.projectId ?? resolveCodexOfficialProjectId(effectiveCwd);
    let fallbackReason: string | undefined;
    let effectiveMessage = opts.message;
    let createdFormalThread = false;
    let sandboxBaseline: CodexSessionSandboxBaseline | undefined;

    const deriveCodexFormalName = (): string => {
      if (sourceMeta?.title) {
        const cleanBase = sourceMeta.title.replace(/^↪\s*/, '').replace(/（工作台续聊）$/, '').trim();
        const isGroup = /你正在参与一个多\s*AI\s*讨论组/.test(opts.message);
        return isGroup ? `群聊 · ${cleanBase.slice(0, 32)}` : `续聊 · ${cleanBase.slice(0, 32)}`;
      }
      const topicMatch = opts.message.match(/讨论组议题[：:]\s*([^\r\n]{1,32})/);
      if (topicMatch?.[1]) return `群聊 · ${topicMatch[1].trim()}`;
      return opts.message.replace(/\s+/g, ' ').trim().slice(0, 32) || '工作台新对话';
    };

    if (resumeSessionId) {
      const doThreadResume = async () => {
        // 严禁在 thread/resume 中覆盖 model，完整保留原线程原本的模型、档位与权限策略！
        const res = (await callRpc('thread/resume', {
          threadId: resumeSessionId, ...(opts.taskSandbox ? {} : { cwd: effectiveCwd }),
        }, 25_000)) as CodexSessionSandboxBaseline & {
          thread?: { id?: string; model?: string; reasoningEffort?: string };
          threadId?: string;
          model?: string;
          reasoningEffort?: string;
        };
        threadId = res?.thread?.id ?? res?.threadId ?? resumeSessionId;
        sandboxBaseline = res;
        if (typeof res?.model === 'string' && res.model.trim()) activeRawModel = res.model.trim();
        else if (typeof res?.thread?.model === 'string' && res.thread.model.trim()) activeRawModel = res.thread.model.trim();
        if (typeof res?.reasoningEffort === 'string' && res.reasoningEffort.trim()) activeRawEffort = res.reasoningEffort.trim();
        else if (typeof res?.thread?.reasoningEffort === 'string' && res.thread.reasoningEffort.trim()) {
          activeRawEffort = res.thread.reasoningEffort.trim();
        }
        resumedOriginal = true;
        opts.onProgress?.(
          'resumed',
          `已直连原对话（${formatModelLabel(activeRawModel) ?? activeRawModel ?? '原会话模型'}${activeRawEffort ? ` · ${formatEffortLabel(activeRawEffort)}` : ''}）`
        );
      };

      try {
        await doThreadResume();
      } catch (firstResumeErr) {
        let resumeErr: unknown = firstResumeErr;
        let autoUnlockNote = '';
        const firstErrText = parseRpcErrorText(firstResumeErr);
        const hasRealOsLock = Boolean(sourceMeta?.writerLocked || isCodexWriterLocked(resumeSessionId));
        const firstClassified = classifyChannelError(firstErrText, { writerLocked: hasRealOsLock });

        // 已启用自动恢复时，命中真实本地 Codex 桌面端静态写锁时，自动检测全机无运行中对话 → 安全重启桌面端释放锁 → 在 2.5s 空锁窗口内原地重试直连
        if (
          firstClassified.code === 'SESSION_LOCKED' &&
          hasRealOsLock &&
          process.platform === 'win32' &&
          process.env.COCKPIT_AUTO_RELEASE_CODEX_LOCK === '1'
        ) {
          opts.onProgress?.('unlocking', '检测到 Codex 桌面端静态写锁，正在确认全部对话闲置后自动重启释放锁…');
          try {
            const unlockRes = await autoReleaseCodexStaticLocks({
              targetSessionId: resumeSessionId,
              relaunch: true,
              relaunchDelayMs: 2500,
            });
            if (unlockRes.ok) {
              opts.onProgress?.(
                'unlocked',
                `已自动释放 ${unlockRes.releasedLockCount} 把 Codex 静态缓存锁（2.5s 后自动重开桌面端），正在直连原对话…`
              );
              try {
                await doThreadResume();
                resumeErr = null;
              } catch (retryErr) {
                resumeErr = retryErr;
                autoUnlockNote = '已自动重启 Codex 桌面端释放锁，但重新直连仍失败';
              }
            } else {
              autoUnlockNote = unlockRes.error || '未能自动释放 Codex 静态缓存锁';
            }
          } catch (unlockErr) {
            autoUnlockNote = redactText(unlockErr instanceof Error ? unlockErr.message : String(unlockErr)).slice(0, 160);
          }
        }

        if (resumeErr) {
          const errText = parseRpcErrorText(resumeErr);
          const classified = classifyChannelError(errText, {
            writerLocked: Boolean(sourceMeta?.writerLocked || isCodexWriterLocked(resumeSessionId)),
          });
          if (!allowFallback) {
            if (classified.code === 'SESSION_LOCKED') {
              const detailSuffix = autoUnlockNote
                ? `；自动恢复详情：${autoUnlockNote}`
                : '';
              throw new Error(
                `[SESSION_LOCKED] Codex 原对话「${sourceMeta?.title || resumeSessionId.slice(0, 8)}」存在写锁冲突${detailSuffix}。请选择：① 等待运行中对话空闲后点「重启 Codex 释放锁并重试」，或 ② 开启「分支续聊（官方 thread/fork）」继承全部上下文继续。`
              );
            }
            if (classified.code === 'PERMISSION_DENIED') {
              throw new Error(
                `[PERMISSION_DENIED] Codex 原对话「${sourceMeta?.title || resumeSessionId.slice(0, 8)}」权限被拒绝：${errText}`
              );
            }
            if (classified.code === 'NEEDS_REVIEW') {
              throw new Error(
                `[NEEDS_REVIEW] Codex 原对话「${sourceMeta?.title || resumeSessionId.slice(0, 8)}」原因待核对（底层 EBUSY/EACCES 无法定性，不误报为窗口占用）：${errText}`
              );
            }
            throw new Error(`无法直连 Codex 原对话「${sourceMeta?.title || resumeSessionId.slice(0, 8)}」：${errText}`);
          }
          resumedOriginal = false;
          // 优先使用官方 thread/fork 无损分支原对话（100% 完整继承全部历史上下文、模型与权限，不受桌面端写入锁互斥限制！）
          try {
            opts.onProgress?.(
              'handoff',
              `原对话正被桌面端占用，正通过官方 thread/fork 无损分支出同模型正式会话…`
            );
            const forkParams: Record<string, unknown> = {
              threadId: resumeSessionId,
              cwd: effectiveCwd,
              excludeTurns: true,
            };
            if (activeRawModel) forkParams.model = activeRawModel;
            if (sourceMeta?.approvalPolicy) forkParams.approvalPolicy = sourceMeta.approvalPolicy;
            if (sourceMeta?.sandboxMode) forkParams.sandbox = sourceMeta.sandboxMode;
            const forkRes = (await callRpc('thread/fork', forkParams, 25_000)) as {
              thread?: { id?: string; model?: string; reasoningEffort?: string };
              threadId?: string;
              model?: string;
              reasoningEffort?: string;
            };
            const forkedId = forkRes?.thread?.id ?? forkRes?.threadId ?? '';
            if (forkedId) {
              threadId = forkedId;
              createdFormalThread = true;
              if (!activeRawModel && typeof forkRes?.model === 'string') activeRawModel = forkRes.model;
              if (!activeRawEffort && typeof forkRes?.reasoningEffort === 'string') activeRawEffort = forkRes.reasoningEffort;
              // fork 已完整继承原对话历史，直接发送干净的本轮消息即可！
              effectiveMessage = opts.message;
              fallbackReason =
                classified.code === 'SESSION_LOCKED'
                  ? `原对话存在 Codex 写入锁冲突${autoUnlockNote ? `（${autoUnlockNote}）` : ''}，已通过官方 thread/fork 在同项目下无损分支出同模型正式会话（完整继承原对话全部历史；重启/刷新 Codex Desktop 可见，或在右侧实时查看；如要写回原对话请等待其空闲后重试）`
                  : `原对话暂无法直接续接（${classified.userMessage}），已无损分支出同模型正式会话`;
            }
          } catch {
            threadId = '';
          }

          if (!threadId) {
            fallbackReason =
              classified.code === 'SESSION_LOCKED'
                ? `原对话存在写入锁冲突${autoUnlockNote ? `（${autoUnlockNote}）` : ''}，已用相同模型与档位在同项目下启动正式续聊会话`
                : `原对话暂无法直接续接（${classified.userMessage}），已用相同模型启动正式续聊会话`;
            effectiveMessage = buildHandoffPrompt('Codex', 'codex', resumeSessionId, sourceMeta?.title, opts.message, 8);
            opts.onProgress?.(
              'handoff',
              `原对话被桌面端占用，已用 ${formatModelLabel(activeRawModel) ?? activeRawModel ?? '同模型'} 启动正式续聊…`
            );
          }
        }
      }
    }

    if (!threadId) {
      if (opts.taskSandbox) throw new Error('Codex 未返回原会话标识，无法启用任务写权限');
      if (!activeRawModel) {
        activeRawModel = process.env.COCKPIT_CODEX_MODEL?.trim() || undefined;
      }
      if (!activeRawModel) {
        try {
          const ml = (await callRpc('model/list', {}, 8_000)) as {
            data?: Array<{ id?: string; model?: string; isDefault?: boolean; hidden?: boolean }>;
          };
          const items = ml?.data ?? [];
          const picked = items.find((m) => m.isDefault && !m.hidden) ?? items.find((m) => !m.hidden) ?? items[0];
          if (picked) activeRawModel = picked.model || picked.id;
        } catch {
          // fallback to server default
        }
      }
      const startParams: Record<string, unknown> = {
        cwd: effectiveCwd,
        model: activeRawModel ?? null,
        threadSource: 'user',
      };
      if (officialProjectId) startParams.projectId = officialProjectId;
      if (sourceMeta?.approvalPolicy) startParams.approvalPolicy = sourceMeta.approvalPolicy;
      if (sourceMeta?.sandboxMode) startParams.sandbox = sourceMeta.sandboxMode;

      const startRes = (await callRpc('thread/start', startParams, 25_000)) as {
        thread?: { id?: string; model?: string };
        threadId?: string;
        model?: string;
        reasoningEffort?: string;
      };
      threadId = startRes?.thread?.id ?? startRes?.threadId ?? '';
      createdFormalThread = true;
      if (!activeRawModel && typeof startRes?.model === 'string') activeRawModel = startRes.model;
      if (!activeRawEffort && typeof startRes?.reasoningEffort === 'string') activeRawEffort = startRes.reasoningEffort;
    }
    if (!threadId) throw new Error('Codex 未返回有效 threadId');

    // 将新开/分支的线程通过官方 RPC 正式归入项目并起清晰名称，使其成为 Codex 正式项目会话！
    if (createdFormalThread) {
      if (officialProjectId) {
        try {
          await callRpc('thread/metadata/update', { threadId, projectId: officialProjectId }, 8_000);
        } catch {
          // ignore metadata update failure
        }
      }
      try {
        await callRpc('thread/name/set', { threadId, name: deriveCodexFormalName() }, 8_000);
      } catch {
        // ignore name set failure
      }
    }

    // 关键修复：绝不再硬编码 effort: 'low'！完整沿用源对话的 model 与 reasoningEffort
    const turnParams: Record<string, unknown> = {
      threadId,
      input: [{ type: 'text', text: effectiveMessage }],
    };
    if (activeRawModel) turnParams.model = activeRawModel;
    if (activeRawEffort) turnParams.effort = activeRawEffort;
    const restore = opts.taskSandbox ? captureCodexSandboxRestore(threadId, sandboxBaseline) : undefined;
    if (opts.taskSandbox) {
      if (expectedTargetSessionId && expectedTargetSessionId !== threadId) {
        throw new Error('[PERMISSION_DENIED] 原生任务回合未绑定已批准的原会话');
      }
      const { cwd, sandboxPolicy } = opts.taskSandbox;
      turnParams.cwd = cwd;
      turnParams.environments = [{ environmentId: 'local', cwd, runtimeWorkspaceRoots: sandboxPolicy.writableRoots }];
      turnParams.sandboxPolicy = sandboxPolicy;
      turnParams.approvalPolicy = 'never';
    }

    try {
      onTurnRequested?.();
      const result = (await callRpc('turn/start', turnParams)) as { turn?: { id?: string }; turnId?: string } | undefined;
      const startedTurnId = result?.turn?.id ?? result?.turnId ?? '';
      if (startedTurnId) {
        activeTurnId = startedTurnId;
        emitCodexAccepted(startedTurnId);
      }
    } finally {
      // App Server applies turn/start settings to later turns as well. Reset those defaults
      // as soon as this turn has captured its settings, including an uncertain start reply.
      if (restore) {
        try {
          const restored = await callRpc('thread/settings/update', restore, 12_000);
          if (!restored || typeof restored !== 'object' || Array.isArray(restored)) throw new Error('无有效的恢复回执');
        } catch {
          opts.onProgress?.('sandbox_restore', '原生会话权限恢复未确认', {
            nativeRequestId: activeTurnId || undefined, targetSessionId: threadId, sandboxRestoreStatus: 'failed',
          });
          throw new Error('[NEEDS_REVIEW] 原生任务回合提交后未确认恢复会话权限，保留该回合待核对');
        }
        opts.onProgress?.('sandbox_restore', '原生会话权限已恢复', {
          nativeRequestId: activeTurnId || undefined, targetSessionId: threadId, sandboxRestoreStatus: 'restored',
        });
      }
    }

    const modelTag = `${formatModelLabel(activeRawModel) ?? activeRawModel ?? 'Codex'}${activeRawEffort ? ` · ${formatEffortLabel(activeRawEffort)}` : ''}`;
    opts.onProgress?.('thinking', `${modelTag} 正在深度推理中…`);
    const heartbeat = setInterval(() => {
      if (closed || turnSettled) return;
      const elapsedSec = Math.round((Date.now() - startTs) / 1000);
      opts.onProgress?.('thinking', `${modelTag} 正在深度推理/查证中（已用时 ${elapsedSec}s）…`);
    }, 15_000);

    try {
      await Promise.race([
        turnDone,
        new Promise<never>((_, rej) =>
          setTimeout(() => {
            const mins = Math.round(DEFAULT_TURN_TIMEOUT_MS / 60_000);
            rej(new Error(`Codex 回复超时 (${mins} 分钟)`));
          }, DEFAULT_TURN_TIMEOUT_MS)
        ),
      ]);
    } finally {
      clearInterval(heartbeat);
    }

    return {
      tool: 'codex',
      sessionId: threadId,
      sourceSessionId: resumeSessionId,
      resumedOriginal,
      fallbackReason,
      reply: fullText.trim() || '（Codex 已完成回合）',
      thoughts: thoughts.trim() || undefined,
      tools: toolItems.length > 0 ? toolItems : undefined,
      model: formatModelLabel(activeRawModel) ?? activeRawModel,
      rawModel: activeRawModel,
      reasoningEffort: formatEffortLabel(activeRawEffort),
      durationMs: Date.now() - startTs,
    };
  } finally {
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    setTimeout(() => {
      if (!closed) child.kill();
    }, 800);
  }
}

function classifyAgyTool(toolName: string): ExternalChatToolItem['kind'] {
  const low = toolName.toLowerCase();
  if (low.includes('command') || low.includes('terminal') || low.includes('shell')) return 'command';
  if (low.includes('edit') || low.includes('write') || low.includes('patch') || low.includes('replace')) return 'file_change';
  if (low.includes('mcp')) return 'mcp';
  if (low.includes('subagent') || low.includes('swarm')) return 'subagent';
  return 'tool';
}

function summarizeAgyToolParams(toolName: string, params: Record<string, unknown> | undefined): string {
  if (!params) return '';
  for (const k of ['CommandLine', 'command', 'Path', 'path', 'AbsolutePath', 'TargetFile', 'file_path', 'Query', 'query', 'SearchPath']) {
    const v = params[k];
    if (typeof v === 'string' && v.trim()) {
      const cleaned = redactText(v.trim());
      return cleaned.length > 96 ? `${cleaned.slice(0, 96)}…` : cleaned;
    }
  }
  const s = redactText(JSON.stringify(params));
  if (s && s !== '{}') return s.length > 96 ? `${s.slice(0, 96)}…` : s;
  return toolName;
}

async function runAgyHeadlessOnce(opts: {
  cwd: string;
  message: string;
  resumeSessionId?: string;
  rawModel?: string;
  projectId?: string;
  onProgress?: (phase: string, detail?: string) => void;
}): Promise<{
  ok: boolean;
  code: number | null;
  sessionId: string;
  reply: string;
  thoughts?: string;
  tools: ExternalChatToolItem[];
  rawModel?: string;
  error?: string;
  stderrTail: string;
}> {
  const args = ['-p', opts.message, '--output-format', 'stream-json'];
  if (opts.resumeSessionId) args.push('--conversation', opts.resumeSessionId);
  if (opts.projectId) args.push('--project', opts.projectId);
  const mode = (process.env.COCKPIT_AGY_MODE ?? 'accept-edits').trim();
  if (mode) args.push('--mode', mode);
  const targetModel = (opts.rawModel || process.env.COCKPIT_AGY_MODEL || '').trim();
  if (targetModel) args.push('--model', targetModel);
  const effort = (process.env.COCKPIT_AGY_EFFORT ?? '').trim();
  if (effort) args.push('--effort', effort);

  const resolved = resolveSafeSpawn('agy', args);
  if (!resolved) {
    throw new Error(
      '本机尚未安装 Antigravity CLI (agy)。查看 Antigravity 历史对话与产物已就绪；如需直接续聊/拉群发言，请运行 solo-cockpit 下的 node scripts/install-agy-cli.mjs（或官方 irm https://antigravity.google/cli/install.ps1 | iex）'
    );
  }

  return new Promise((resolve) => {
    const child = spawn(resolved.executable, resolved.args, {
      cwd: opts.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    });

    let sessionId = opts.resumeSessionId || '';
    let reply = '';
    let thoughts = '';
    let detectedRawModel: string | undefined = targetModel || undefined;
    let errorMsg = '';
    let stderrTail = '';
    let rawStdoutFallback = '';
    let settled = false;
    let notifiedWriting = false;
    const tools: ExternalChatToolItem[] = [];
    const toolIdxByKey = new Map<string, number>();

    const upsertTool = (key: string, item: ExternalChatToolItem) => {
      const idx = toolIdxByKey.get(key);
      if (idx !== undefined) {
        tools[idx] = { ...tools[idx], ...item };
      } else {
        toolIdxByKey.set(key, tools.length);
        tools.push(item);
      }
    };

    const agyStartTs = Date.now();
    const heartbeat = setInterval(() => {
      if (settled) return;
      const elapsedSec = Math.round((Date.now() - agyStartTs) / 1000);
      const fmt = formatAntigravityModelAndEffort(detectedRawModel);
      const label = fmt.model ? `${fmt.model}${fmt.effort ? ` · ${fmt.effort}` : ''}` : detectedRawModel || 'Antigravity';
      opts.onProgress?.('thinking', `${label} 正在深度思考/核查中（已用时 ${elapsedSec}s）…`);
    }, 15_000);

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        clearInterval(heartbeat);
        child.kill();
        const mins = Math.round(DEFAULT_TURN_TIMEOUT_MS / 60_000);
        resolve({
          ok: false,
          code: -1,
          sessionId,
          reply,
          thoughts: thoughts.trim() || undefined,
          tools,
          rawModel: detectedRawModel,
          error: `Antigravity 回复超时 (${mins} 分钟)`,
          stderrTail,
        });
      }
    }, DEFAULT_TURN_TIMEOUT_MS);

    child.stderr?.on('data', (d: Buffer) => {
      stderrTail = (stderrTail + redactText(d.toString('utf8'))).slice(-1500);
    });

    const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        rawStdoutFallback = (rawStdoutFallback + '\n' + trimmed).trim();
        return;
      }

      if (typeof ev.conversation_id === 'string' && ev.conversation_id) {
        sessionId = ev.conversation_id;
      }
      const evKind = String(ev.event ?? ev.type ?? '');
      if (evKind === 'init') {
        const init = (ev.init as Record<string, unknown>) ?? ev;
        if (typeof init.model === 'string' && init.model.trim()) detectedRawModel = init.model.trim();
        const fmt = formatAntigravityModelAndEffort(detectedRawModel);
        const label = fmt.model ? `${fmt.model}${fmt.effort ? ` · ${fmt.effort}` : ''}` : detectedRawModel || '默认模型';
        opts.onProgress?.('thinking', `Antigravity 已连接（${label}），正在思考…`);
      } else if (evKind === 'step_update') {
        const su = (ev.step_update as Record<string, unknown>) ?? ev;
        if (typeof su.conversation_id === 'string' && su.conversation_id) sessionId = su.conversation_id;
        const stType = String(su.step_type ?? '');
        const state = String(su.state ?? '').toUpperCase();
        if (stType === 'tool') {
          const tInfo = (su.tool_info as Record<string, unknown>) ?? {};
          const toolName = String(su.tool_name ?? tInfo.name ?? 'tool');
          const tParams = (tInfo.parameters as Record<string, unknown>) ?? undefined;
          const summary = summarizeAgyToolParams(toolName, tParams);
          const stepKey = `${su.step_index ?? tools.length}:${toolName}`;
          const isRunning = state === 'ACTIVE' || state === 'RUNNING' || state === 'PENDING';
          const durSec = typeof su.duration_seconds === 'number' ? su.duration_seconds : undefined;
          const durSuffix = durSec !== undefined && !isRunning ? ` (${durSec.toFixed(1)}s)` : '';
          upsertTool(stepKey, {
            name: toolName,
            kind: classifyAgyTool(toolName),
            summary: `${summary || toolName}${durSuffix}`,
            running: isRunning,
            ok: state === 'ERROR' || state === 'FAILED' ? false : !isRunning ? true : undefined,
          });
          if (isRunning) {
            opts.onProgress?.('tool', `正在执行 ${toolName}${summary ? `: ${summary.slice(0, 56)}` : ''}`);
          }
        }
        if (typeof su.text_delta === 'string' && su.text_delta) {
          if (stType === 'thinking' || stType === 'thought') {
            thoughts += su.text_delta;
          } else {
            reply += su.text_delta;
            if (!notifiedWriting) {
              notifiedWriting = true;
              opts.onProgress?.('writing', '正在生成回复…');
            }
          }
        }
        if (typeof su.thinking_delta === 'string' && su.thinking_delta) {
          thoughts += su.thinking_delta;
        }
      } else if (evKind === 'result') {
        const r = (ev.result as Record<string, unknown>) ?? ev;
        if (typeof r.conversation_id === 'string' && r.conversation_id) sessionId = r.conversation_id;
        if (typeof r.response === 'string' && r.response.trim()) reply = r.response;
        if (typeof r.error === 'string' && r.error.trim()) errorMsg = redactText(r.error.trim());
        const denied = Array.isArray(r.denied_actions) ? r.denied_actions : [];
        if (denied.length > 0) {
          upsertTool('denied_actions', {
            name: '权限提示',
            kind: 'tool',
            summary: `无头模式拦截了 ${denied.length} 项高权限操作`,
            detail: redactText(JSON.stringify(denied)).slice(0, 400),
            ok: false,
          });
        }
      } else if (typeof ev.response === 'string' && ev.response.trim()) {
        reply = ev.response;
      }
    });

    child.on('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(heartbeat);
      const finalReply = (reply || rawStdoutFallback).trim();
      const ok = (code === 0 && !errorMsg) || Boolean(finalReply && !errorMsg);
      resolve({
        ok,
        code,
        sessionId,
        reply: finalReply,
        thoughts: thoughts.trim() || undefined,
        tools,
        rawModel: detectedRawModel,
        error: errorMsg || undefined,
        stderrTail,
      });
    });
  });
}

interface DesktopBridgeReceipt {
  requestId: string;
  conversationId: string;
  status: 'ok' | 'needs_review' | 'error';
  reason?: string;
  reply?: string;
  thoughts?: string;
  tools?: ExternalChatToolItem[];
  modelName?: string;
  terminationReason?: string;
  fullyIdle?: boolean;
  durationMs?: number;
}

function resolveOfficialAntigravityLangServer(): string | null {
  const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  const directExe = join(localAppData, 'Programs', 'antigravity', 'resources', 'bin', 'language_server.exe');
  if (existsSync(directExe)) return directExe;
  const envExe = process.env.ANTIGRAVITY_LANGUAGE_SERVER?.trim();
  if (envExe && existsSync(envExe)) return envExe;
  return null;
}

function writeJsonAtomicSync(targetPath: string, data: unknown): void {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  renameSync(tmpPath, targetPath);
}

function readJsonSafeSync<T>(filePath: string): T | null {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function removeFileSafeSync(filePath: string): void {
  try {
    if (existsSync(filePath)) unlinkSync(filePath);
  } catch {
    // ignore
  }
}

/** 将本地回环 localhost:<port> 规范为 IPv4 127.0.0.1:<port>，规避 Windows 上 Go gRPC 拨号 IPv6 [::1] 报 WSAEACCES */
export function normalizeAntigravityLoopbackAddress(raw?: string): string | undefined {
  const s = String(raw ?? '').trim();
  if (!s) return undefined;
  return s.replace(/^((?:https?:\/\/)?)localhost(?=[:/]|$)/i, '$1127.0.0.1');
}

function invokeOfficialAgentApiSendDirect(
  langServerExe: string,
  conversationId: string,
  content: string,
  title: string
): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    const args = ['agentapi', 'send-message', `--title=${title.slice(0, 80)}`, conversationId, content];
    const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
    if (cleanEnv.ANTIGRAVITY_LS_ADDRESS) {
      cleanEnv.ANTIGRAVITY_LS_ADDRESS = normalizeAntigravityLoopbackAddress(cleanEnv.ANTIGRAVITY_LS_ADDRESS);
    }
    cleanEnv.NO_PROXY = cleanEnv.NO_PROXY ? `${cleanEnv.NO_PROXY},127.0.0.1,localhost,::1` : '127.0.0.1,localhost,::1';
    delete cleanEnv.HTTP_PROXY;
    delete cleanEnv.HTTPS_PROXY;
    delete cleanEnv.ALL_PROXY;
    const child = spawn(langServerExe, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: cleanEnv,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        resolve({ ok: false, error: '官方 agentapi send-message 投递超时 (30s)' });
      }
    }, 30_000);
    child.stdout?.on('data', (d: Buffer) => {
      stdout += d.toString('utf8');
    });
    child.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
    });
    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, error: err.message });
      }
    });
    child.on('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let parsedError = '';
      try {
        const j = JSON.parse(stdout.trim()) as { error?: string };
        if (typeof j?.error === 'string' && j.error.trim()) parsedError = j.error.trim();
      } catch {
        // ignore
      }
      const ok = code === 0 && !parsedError;
      resolve({ ok, error: ok ? undefined : parsedError || stderr.trim() || stdout.trim() || `exit=${code}` });
    });
  });
}

/**
 * 通过 Antigravity 2.0 官方 Sidecar（dsh-bridge）+ Stop Hook 双向闭环直连桌面原会话：
 * - 单会话严格串行派发（state/inflight/<conversationId>.json）
 * - 每条消息附带唯一 [DSH_REQ:<requestId>]，Stop Hook 精准核对后脱敏回传
 * - 遇到人工插话 / 异常中止 / 超时返回 needsReview=true，绝不重复投递防止串轮
 */
export async function sendAntigravityDesktopViaBridge(opts: {
  conversationId: string;
  message: string;
  title?: string;
  modelLabel?: string;
  bridgeDirOverride?: string;
  acceptTimeoutMs?: number;
  pollIntervalMs?: number;
  onProgress?: (phase: string, detail?: string, meta?: SessionProgressMeta) => void;
}): Promise<{
  ok: boolean;
  bridgeUnavailable?: boolean;
  needsReview?: boolean;
  receipt?: DesktopBridgeReceipt;
  error?: string;
}> {
  const configDir = join(homedir(), '.gemini', 'config');
  const bridgeDir = opts.bridgeDirOverride || join(configDir, 'sidecars', 'dsh-bridge');
  const hooksPath = join(configDir, 'hooks.json');
  const langServerExe = opts.bridgeDirOverride ? 'mock-ls' : resolveOfficialAntigravityLangServer();

  if (!opts.bridgeDirOverride && (!langServerExe || !existsSync(join(bridgeDir, 'stop-hook.mjs')) || !existsSync(hooksPath))) {
    return {
      ok: false,
      bridgeUnavailable: true,
      error: '本机尚未完成 Antigravity 2.0 Sidecar / Stop Hook 桥接部署',
    };
  }

  const stateDir = join(bridgeDir, 'state');
  const queueDir = join(stateDir, 'queue');
  const inflightDir = join(stateDir, 'inflight');
  const acceptedDir = join(stateDir, 'accepted');
  const responsesDir = join(stateDir, 'responses');
  const heartbeatFile = join(stateDir, 'heartbeat.json');
  for (const d of [stateDir, queueDir, inflightDir, acceptedDir, responsesDir]) {
    mkdirSync(d, { recursive: true });
  }

  const requestId = `dshreq_${Date.now()}_${randomBytes(4).toString('hex')}`;
  const taggedPrompt = opts.message.includes(`[DSH_REQ:${requestId}]`)
    ? opts.message
    : `${opts.message}\n\n[DSH_REQ:${requestId}]`;
  const respPath = join(responsesDir, `${requestId}.json`);
  const acceptedPath = join(acceptedDir, `${requestId}.json`);
  const inflightPath = join(inflightDir, `${opts.conversationId}.json`);
  const dispatchTitle = opts.title ? `DSH · ${opts.title}` : 'DSH 指挥中心消息';

  // 检查 Sidecar 是否在 Antigravity 桌面端常驻在线（20 秒内有心跳）
  const hb = readJsonSafeSync<{ updatedAt?: number; pid?: number }>(heartbeatFile);
  const sidecarAlive = Boolean(hb?.updatedAt && Date.now() - Number(hb.updatedAt) <= 20_000);
  let queuedFilePath: string | null = null;
  let acceptedByBridge = false;
  let emittedAccepted = false;
  const emitBridgeAccepted = () => {
    if (emittedAccepted) return;
    emittedAccepted = true;
    acceptedByBridge = true;
    opts.onProgress?.('accepted', `官方 agentapi 已确认送达桌面原会话（${requestId}）`, {
      nativeRequestId: requestId,
      targetSessionId: opts.conversationId,
    });
  };

  if (sidecarAlive) {
    opts.onProgress?.('connecting', '正在通过官方 Sidecar 向 Antigravity 桌面原会话串行投递…', {
      targetSessionId: opts.conversationId,
    });
    queuedFilePath = join(queueDir, `${Date.now()}_${requestId}.json`);
    writeJsonAtomicSync(queuedFilePath, {
      requestId,
      conversationId: opts.conversationId,
      prompt: taggedPrompt,
      title: dispatchTitle,
      createdAt: Date.now(),
      timeoutMs: DEFAULT_TURN_TIMEOUT_MS,
    });
  } else {
    // 心跳失联时：若本机没有运行期 LS 地址则直接精准报错 BRIDGE_OFFLINE，绝不乱试重发
    if (!process.env.ANTIGRAVITY_LS_ADDRESS || !langServerExe) {
      return {
        ok: false,
        bridgeUnavailable: true,
        error:
          '[BRIDGE_OFFLINE] Antigravity 官方 Sidecar（DSH Bridge）心跳失联，请在 Antigravity Sidecar 面板确认「DSH Bridge」已开启。',
      };
    }
    opts.onProgress?.('connecting', '正在通过官方 agentapi 直连 Antigravity 桌面原会话…', {
      targetSessionId: opts.conversationId,
    });
    const waitLockUntil = Date.now() + 60_000;
    while (existsSync(inflightPath) && Date.now() < waitLockUntil) {
      const existing = readJsonSafeSync<{ dispatchedAt?: number; timeoutMs?: number }>(inflightPath);
      const age = Date.now() - Number(existing?.dispatchedAt || 0);
      const exp = Number(existing?.timeoutMs) || DEFAULT_TURN_TIMEOUT_MS;
      if (!existing || age > exp + 15_000) {
        removeFileSafeSync(inflightPath);
        break;
      }
      await new Promise((r) => setTimeout(r, 350));
    }
    if (existsSync(inflightPath)) {
      return {
        ok: false,
        needsReview: true,
        error: '[SESSION_LOCKED] 该 Antigravity 桌面原会话上一条消息仍在执行中（单会话严格串行），请等待其完成后再派发。',
      };
    }

    const dispatchedAt = Date.now();
    writeJsonAtomicSync(inflightPath, {
      requestId,
      conversationId: opts.conversationId,
      title: dispatchTitle,
      createdAt: dispatchedAt,
      dispatchedAt,
      timeoutMs: DEFAULT_TURN_TIMEOUT_MS,
      dispatchedBy: 'node-runner-direct',
    });

    const sendRes = await invokeOfficialAgentApiSendDirect(langServerExe, opts.conversationId, taggedPrompt, dispatchTitle);
    if (!sendRes.ok) {
      removeFileSafeSync(inflightPath);
      const classified = classifyChannelError(sendRes.error || '桌面端未运行或会话不可达');
      return {
        ok: false,
        bridgeUnavailable: classified.code === 'BRIDGE_OFFLINE',
        needsReview: classified.code === 'NEEDS_REVIEW',
        error: classified.userMessage,
      };
    }
    emitBridgeAccepted();
  }

  // 等待官方发送成功回执与 Stop Hook 脱敏回执（绝不在官方发送成功前误报 accepted，已投递绝不自动重发）
  const startWait = Date.now();
  const acceptDeadline = startWait + (opts.acceptTimeoutMs ?? 15_000);
  const pollMs = Math.max(20, opts.pollIntervalMs ?? 300);
  const deadline = startWait + DEFAULT_TURN_TIMEOUT_MS;
  let lastHeartbeatTs = startWait;
  const displayLabel = opts.modelLabel || 'Antigravity 桌面原会话';
  if (!emittedAccepted) {
    opts.onProgress?.('connecting', `已提交至 Sidecar 队列（requestId=${requestId}），等待官方发送成功回执…`, {
      targetSessionId: opts.conversationId,
    });
  }

  while (Date.now() < deadline) {
    // 0. 严格校验 Sidecar 落盘的官方 agentapi 发送成功回执（requestId + conversationId + deliveredByAgentApi），才发 phase='accepted'
    if (!emittedAccepted) {
      const accProof =
        readJsonSafeSync<SidecarAcceptedProof>(acceptedPath) ??
        readJsonSafeSync<SidecarAcceptedProof>(inflightPath);
      if (isVerifiedSidecarAccepted(accProof, requestId, opts.conversationId)) {
        emitBridgeAccepted();
      }
    }

    // 1. 优先按原 requestId 查回执（幂等）
    const receipt = readJsonSafeSync<DesktopBridgeReceipt>(respPath);
    if (receipt && receipt.requestId === requestId) {
      removeFileSafeSync(acceptedPath);
      if (receipt.status === 'ok') {
        return { ok: true, receipt };
      }
      if (receipt.status === 'needs_review') {
        return {
          ok: false,
          needsReview: true,
          receipt,
          error: `[NEEDS_REVIEW] ${receipt.reason || 'Antigravity 桌面原会话触发待核对状态（请核对桌面窗口，绝不自动重发）'}`,
        };
      }
      // 侧车领单后发送失败（未产出官方发送成功回执）若非明确预投递断连则保持 needs_review，绝不盲目重发
      const classified = classifyChannelError(receipt.reason || 'Antigravity 桌面原会话桥接投递失败');
      return {
        ok: false,
        bridgeUnavailable: classified.code === 'BRIDGE_OFFLINE',
        needsReview: classified.code === 'NEEDS_REVIEW' || (!emittedAccepted && classified.code !== 'BRIDGE_OFFLINE'),
        receipt,
        error: classified.userMessage,
      };
    }

    // 2. 接单检测：若 15 秒内仍留在 queue/ 未被 Sidecar 取走（且无其他在途请求阻塞该会话），判定 BRIDGE_OFFLINE
    if (queuedFilePath && !acceptedByBridge) {
      if (!existsSync(queuedFilePath)) {
        // 队列文件已被 Sidecar 领走（仅代表侧车领单，不可提前触发 accepted，须继续等待官方发送成功回执）
        acceptedByBridge = true;
      } else if (Date.now() > acceptDeadline && !existsSync(inflightPath)) {
        // 先再查一次原 requestId 回执防竞态
        const lateReceipt = readJsonSafeSync<DesktopBridgeReceipt>(respPath);
        if (lateReceipt && lateReceipt.requestId === requestId && lateReceipt.status === 'ok') {
          removeFileSafeSync(acceptedPath);
          return { ok: true, receipt: lateReceipt };
        }
        removeFileSafeSync(queuedFilePath);
        return {
          ok: false,
          bridgeUnavailable: true,
          error: `[BRIDGE_OFFLINE] Sidecar 接单超时（15s 未消费队列，原 requestId=${requestId} 未投递，已安全撤回防重复）`,
        };
      }
    }

    const now = Date.now();
    if (now - lastHeartbeatTs >= 15_000) {
      lastHeartbeatTs = now;
      const elapsedSec = Math.round((now - startWait) / 1000);
      opts.onProgress?.(
        emittedAccepted ? 'thinking' : 'connecting',
        emittedAccepted
          ? `${displayLabel} 正在桌面窗口思考/执行中（已用时 ${elapsedSec}s）…`
          : `${displayLabel} 等待官方发送回执中（已用时 ${elapsedSec}s）…`,
        { targetSessionId: opts.conversationId }
      );
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }

  // 绝不自动重发！超时仅释放属于本 requestId 的锁并标 NEEDS_REVIEW，附原 requestId 供人工或查回执核对
  const curLock = readJsonSafeSync<{ requestId?: string }>(inflightPath);
  if (curLock?.requestId === requestId) {
    removeFileSafeSync(inflightPath);
  }
  const mins = Math.round(DEFAULT_TURN_TIMEOUT_MS / 60_000);
  return {
    ok: false,
    needsReview: true,
    error: `[NEEDS_REVIEW] 等待 Antigravity 桌面原会话 Stop Hook 回执超时 (${mins} 分钟，原 requestId=${requestId} 已投递绝不自动重发，请核对桌面窗口)。`,
  };
}

async function sendAntigravityMessage(opts: SendLocalSessionOptions & { cwd: string; message: string }): Promise<SessionSendResult> {
  const startTs = Date.now();
  const allowFallback = opts.allowFallback !== false;
  const resumeSessionId = opts.sessionId?.trim() || undefined;
  const sourceMeta = resumeSessionId ? readAntigravitySourceMeta(resumeSessionId) : null;
  const effectiveCwd =
    opts.cwd && existsSync(opts.cwd) ? opts.cwd : sourceMeta?.cwd && existsSync(sourceMeta.cwd) ? sourceMeta.cwd : homedir();
  const targetRawModel = sourceMeta?.rawModel || opts.preferredModel?.trim() || undefined;
  const targetProjectId = sourceMeta?.projectId;

  let res: Awaited<ReturnType<typeof runAgyHeadlessOnce>>;
  let resumedOriginal: boolean | undefined;
  let fallbackReason: string | undefined;

  if (resumeSessionId && sourceMeta && !sourceMeta.isCliNative) {
    // 优先通过 Antigravity 2.0 官方 Sidecar + Stop Hook 闭环直接写回桌面原会话！
    const mLabel = sourceMeta.model
      ? `${sourceMeta.model}${sourceMeta.reasoningEffort ? ` · ${sourceMeta.reasoningEffort}` : ''}`
      : targetRawModel || '源会话模型';
    const bridgeRes = await sendAntigravityDesktopViaBridge({
      conversationId: resumeSessionId,
      message: opts.message,
      title: sourceMeta.title,
      modelLabel: mLabel,
      onProgress: opts.onProgress,
    });
    if (bridgeRes.ok && bridgeRes.receipt) {
      const finalRawModel = bridgeRes.receipt.modelName || targetRawModel;
      const fmt = formatAntigravityModelAndEffort(finalRawModel);
      return {
        tool: 'antigravity',
        sessionId: resumeSessionId,
        sourceSessionId: resumeSessionId,
        resumedOriginal: true,
        reply: bridgeRes.receipt.reply || '（Antigravity 桌面原会话已完成回合）',
        thoughts: bridgeRes.receipt.thoughts,
        tools: bridgeRes.receipt.tools && bridgeRes.receipt.tools.length > 0 ? bridgeRes.receipt.tools : undefined,
        model: fmt.model ?? sourceMeta.model ?? formatModelLabel(finalRawModel) ?? finalRawModel,
        rawModel: finalRawModel,
        reasoningEffort: fmt.effort ?? sourceMeta.reasoningEffort,
        durationMs: bridgeRes.receipt.durationMs ?? Date.now() - startTs,
      };
    }
    if (bridgeRes.needsReview) {
      // 严禁对已投递但待核对的桌面会话做重复投递，直接抛出明确提示防止串轮
      throw new Error(bridgeRes.error || 'Antigravity 桌面原会话状态待核对，已停止重复投递');
    }
    // 仅在桌面端未运行/桥接不可用时，按 allowFallback 决定是否降级到 CLI 同模型热交接
    if (!allowFallback) {
      throw new Error(
        `无法通过官方桥接直连 Antigravity 桌面原会话「${sourceMeta.title || resumeSessionId.slice(0, 8)}」：${bridgeRes.error || '桌面端未运行'}。请确认 Antigravity 2.0 客户端已打开，或开启「允许同模型热交接」。`
      );
    }
    // 若本机未安装 agy CLI，绝不吞掉真实的桌面桥接报错原因，双因合并明确呈现！
    if (!resolveSafeSpawn('agy', ['--version'])) {
      throw new Error(
        `Antigravity 桌面原会话桥接投递失败（${bridgeRes.error || '桌面端暂不可达'}）；且本机尚未安装 Antigravity CLI (agy)，无法降级热交接。请检查 Antigravity 桌面端 Sidecar 状态，或运行 solo-cockpit 下的 node scripts/install-agy-cli.mjs 安装 agy。`
      );
    }
    opts.onProgress?.('handoff', `桌面原会话暂不可达，正用相同模型（${mLabel}）降级启动工作台热交接…`);
    const handoffMessage = buildHandoffPrompt('Antigravity', 'antigravity', resumeSessionId, sourceMeta.title, opts.message, 10);
    res = await runAgyHeadlessOnce({
      cwd: effectiveCwd,
      message: handoffMessage,
      resumeSessionId: undefined,
      rawModel: targetRawModel,
      projectId: targetProjectId,
      onProgress: opts.onProgress,
    });
    resumedOriginal = false;
    fallbackReason = `${bridgeRes.error || 'Antigravity 桌面端暂不可达'}，已自动用相同模型（${mLabel}）启动工作台热交接`;
  } else {
    opts.onProgress?.(
      'connecting',
      resumeSessionId ? '正在直连 Antigravity 原对话…' : '正在启动 Antigravity 会话…'
    );
    res = await runAgyHeadlessOnce({
      cwd: effectiveCwd,
      message: opts.message,
      resumeSessionId,
      rawModel: targetRawModel,
      projectId: targetProjectId,
      onProgress: opts.onProgress,
    });
    if (res.ok && resumeSessionId) {
      resumedOriginal = true;
    } else if (!res.ok && resumeSessionId) {
      const errText = `${res.error ?? ''} ${res.stderrTail}`.toLowerCase();
      const isAuthErr = errText.includes('authentication required') || errText.includes('login') || errText.includes('unauthenticated');
      if (!isAuthErr) {
        if (!allowFallback) {
          throw new Error(`无法直连 Antigravity 原对话：${(res.error || res.stderrTail || '加载轨迹失败').slice(-200)}`);
        }
        opts.onProgress?.('handoff', '原对话无法直接续接，正在用同模型启动热交接…');
        const handoffMessage = buildHandoffPrompt('Antigravity', 'antigravity', resumeSessionId, sourceMeta?.title, opts.message, 10);
        const retry = await runAgyHeadlessOnce({
          cwd: effectiveCwd,
          message: handoffMessage,
          resumeSessionId: undefined,
          rawModel: targetRawModel,
          projectId: targetProjectId,
          onProgress: opts.onProgress,
        });
        if (retry.ok) {
          res = retry;
          resumedOriginal = false;
          fallbackReason = '原对话暂无法直接加载轨迹，已用相同模型启动工作台续聊会话';
        }
      }
    }
  }

  if (!res.ok) {
    const combined = `${res.error ?? ''} ${res.stderrTail}`.trim();
    if (/authentication required|unauthenticated|not signed in/i.test(combined)) {
      throw new Error('Antigravity CLI (agy) 尚未完成登录认证，请在终端运行一次 agy 完成登录后再试');
    }
    throw new Error(`Antigravity 执行失败 (code=${res.code}): ${combined.slice(-300) || '未知错误'}`);
  }

  const finalSessionId = res.sessionId || resumeSessionId || `agy_${Date.now()}`;

  // 防空回复自愈：若本轮因尝试运行终端命令被无头策略拦截导致无正文输出，在同一会话内自动补问一次（仅用只读文件工具或直接给结论）
  if (!res.reply.trim() && res.sessionId) {
    opts.onProgress?.('writing', '检测到工具调用被无头策略拦截未输出正文，正在同一会话内自动补问结论…');
    const recover = await runAgyHeadlessOnce({
      cwd: effectiveCwd,
      message:
        '你上一轮因尝试调用终端/Shell 命令被无头权限策略拦截，导致没有输出正文回复。请不要调用任何终端/Shell 命令，仅使用只读文件读取工具（如 read_file）或直接基于已有上下文输出简洁、完整的中文正式回复（若在讨论组中，请在最后附带 [SIGNAL: AGREE|ASK_PEER|ESCALATE]）。',
      resumeSessionId: res.sessionId,
      rawModel: res.rawModel || targetRawModel,
      projectId: targetProjectId,
      onProgress: opts.onProgress,
    });
    if (recover.ok && recover.reply.trim()) {
      res = {
        ...recover,
        tools: [...res.tools, ...recover.tools],
        thoughts: [res.thoughts, recover.thoughts].filter(Boolean).join('\n\n') || undefined,
      };
    }
  }

  // 从 CLI transcript.jsonl 0 Token 补回本轮完整思考正文与精确原始模型 ID
  const postMeta = readAntigravityLatestThinking(finalSessionId);
  const finalRawModel = postMeta.rawModel || res.rawModel || targetRawModel;
  const fmt = formatAntigravityModelAndEffort(finalRawModel);
  const finalThoughts = (res.thoughts || postMeta.thoughts || '').trim() || undefined;

  return {
    tool: 'antigravity',
    sessionId: finalSessionId,
    sourceSessionId: resumeSessionId,
    resumedOriginal,
    fallbackReason,
    reply: res.reply || '（Antigravity 已完成回合）',
    thoughts: finalThoughts,
    tools: res.tools.length > 0 ? res.tools : undefined,
    model: fmt.model ?? formatModelLabel(finalRawModel) ?? finalRawModel,
    rawModel: finalRawModel,
    reasoningEffort: fmt.effort,
    durationMs: Date.now() - startTs,
  };
}

async function sendClaudeMessage(opts: SendLocalSessionOptions & { cwd: string; message: string }): Promise<SessionSendResult> {
  const startTs = Date.now();
  const resumeSessionId = opts.sessionId?.trim() || undefined;
  const args = ['-p', opts.message, '--output-format', 'stream-json', '--verbose'];
  if (resumeSessionId) args.push('--resume', resumeSessionId);
  const resolved = resolveSafeSpawn('claude', args);
  if (!resolved) throw new Error('本机未安装 claude CLI');

  opts.onProgress?.('connecting', resumeSessionId ? '正在直连 Claude Code 原对话…' : '正在启动 Claude Code 会话…');

  return new Promise<SessionSendResult>((resolve, reject) => {
    const child = spawn(resolved.executable, resolved.args, {
      cwd: opts.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    });

    let sessionId = resumeSessionId || '';
    let reply = '';
    let thoughts = '';
    let model: string | undefined;
    let stderrTail = '';
    let settled = false;
    const tools: ExternalChatToolItem[] = [];

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        const mins = Math.round(DEFAULT_TURN_TIMEOUT_MS / 60_000);
        reject(new Error(`Claude Code 回复超时 (${mins} 分钟)`));
      }
    }, DEFAULT_TURN_TIMEOUT_MS);

    child.stderr?.on('data', (d: Buffer) => {
      stderrTail = (stderrTail + redactText(d.toString('utf8'))).slice(-1000);
    });

    const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (ev.type === 'system' && ev.session_id) sessionId = String(ev.session_id);
      else if (ev.type === 'assistant') {
        const msg = (ev.message as Record<string, unknown>) ?? {};
        if (typeof msg.model === 'string' && msg.model) model = msg.model;
        const content = Array.isArray(msg.content) ? msg.content : [];
        for (const blk of content) {
          const b = blk as Record<string, unknown>;
          if (b.type === 'text' && typeof b.text === 'string') {
            reply += b.text;
            opts.onProgress?.('writing', '正在生成回复…');
          } else if (b.type === 'thinking' && typeof b.thinking === 'string') {
            thoughts += b.thinking;
            opts.onProgress?.('thinking', '正在思考…');
          } else if (b.type === 'tool_use') {
            const tName = String(b.name ?? 'tool');
            const summary = redactText(JSON.stringify(b.input ?? {})).slice(0, 100);
            tools.push({ name: tName, kind: classifyAgyTool(tName), summary, ok: true });
            opts.onProgress?.('tool', `正在调用 ${tName}`);
          }
        }
      } else if (ev.type === 'result' && typeof ev.result === 'string' && !reply) {
        reply = ev.result;
      }
    });

    child.on('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0 || reply.trim()) {
        const finalId = sessionId || `claude_${Date.now()}`;
        resolve({
          tool: 'claude',
          sessionId: finalId,
          sourceSessionId: resumeSessionId,
          resumedOriginal: resumeSessionId ? finalId === resumeSessionId : undefined,
          reply: reply.trim() || '（Claude Code 已完成回合）',
          thoughts: thoughts.trim() || undefined,
          tools: tools.length > 0 ? tools : undefined,
          model: formatModelLabel(model) ?? model,
          rawModel: model,
          durationMs: Date.now() - startTs,
        });
      } else {
        reject(new Error(`Claude Code 执行失败 (code=${code}): ${stderrTail.slice(-260)}`));
      }
    });
  });
}

async function runWorkBuddyCliOnce(opts: {
  cwd: string;
  message: string;
  resumeSessionId?: string;
  fullCli?: boolean;
  rawModel?: string;
  onProgress?: (phase: string, detail?: string) => void;
}): Promise<{
  sessionId: string;
  reply: string;
  thoughts?: string;
  tools: ExternalChatToolItem[];
  rawModel?: string;
}> {
  const args = ['-p', opts.message, '--output-format', 'stream-json', '--verbose'];
  if (opts.resumeSessionId) args.push('--resume', opts.resumeSessionId);
  const targetModel = (opts.rawModel || process.env.COCKPIT_WORKBUDDY_MODEL || '').trim();
  if (targetModel && targetModel.toLowerCase() !== 'auto') {
    args.push('--model', targetModel);
  }

  const resolved = opts.fullCli ? resolveFullWorkBuddyCli(args) : resolveSafeSpawn('workbuddy', args);
  if (!resolved) {
    throw new Error(opts.fullCli
      ? '[WB_NOT_STARTED] 未找到可启动的完整 CodeBuddy CLI。'
      : '[WB_NOT_STARTED] 未找到 WorkBuddy CLI，发送进程未启动。');
  }

  const wbConfigDir = getWorkBuddyConfigDir();
  const launch = () => spawn(resolved.executable, resolved.args, {
    cwd: opts.cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: {
      ...process.env,
      ...(opts.fullCli ? {} : { CODEBUDDY_CONFIG_DIR: wbConfigDir, WORKBUDDY_CONFIG_DIR: wbConfigDir }),
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
    },
  });
  let child: ReturnType<typeof launch>;
  try {
    child = launch();
  } catch {
    throw new Error('[WB_NOT_STARTED] 无法启动 WorkBuddy CLI，发送进程未启动。');
  }
  return new Promise((resolve, reject) => {
    let sessionId = '';
    let started = false;
    let sessionMismatch = false;
    let resultReceived = false;
    let reply = '';
    let thoughts = '';
    let detectedRawModel: string | undefined = targetModel || undefined;
    let turnFailed = false;
    let authRequired = false;
    let stderrTail = '';
    let settled = false;
    const tools: ExternalChatToolItem[] = [];
    child.once('spawn', () => { started = true; });

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('[NEEDS_REVIEW] WorkBuddy 回复超时，投递待核对。'));
        child.kill();
      }
    }, DEFAULT_TURN_TIMEOUT_MS);

    child.stderr?.on('data', (d: Buffer) => {
      stderrTail = (stderrTail + redactText(d.toString('utf8'))).slice(-1200);
    });

    const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (settled) return;
      const trimmed = line.trim();
      if (!trimmed) return;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }
      if ((ev.type === 'system' || ev.type === 'result') && typeof ev.session_id === 'string' && ev.session_id) {
        sessionId = ev.session_id;
        if (opts.resumeSessionId && sessionId !== opts.resumeSessionId) sessionMismatch = true;
      }
      if (ev.type === 'system') {
        if (typeof ev.model === 'string' && ev.model && ev.model !== 'auto') detectedRawModel = ev.model;
      } else if (ev.type === 'assistant') {
        const msg = (ev.message as Record<string, unknown>) ?? {};
        if (typeof msg.model === 'string' && msg.model && msg.model !== 'auto') detectedRawModel = msg.model;
        const content = Array.isArray(msg.content) ? msg.content : [];
        for (const blk of content) {
          const b = blk as Record<string, unknown>;
          if (b.type === 'text' && typeof b.text === 'string') {
            if (/Authentication required|Please use \/login/i.test(b.text)) {
              authRequired = true;
            } else {
              reply += b.text;
              opts.onProgress?.('writing', 'WorkBuddy 正在生成回复…');
            }
          } else if (b.type === 'thinking' && typeof b.thinking === 'string') {
            thoughts += b.thinking;
            opts.onProgress?.('thinking', 'WorkBuddy 正在思考…');
          } else if (b.type === 'tool_use') {
            const tName = String(b.name ?? 'tool');
            const summary = redactText(JSON.stringify(b.input ?? {})).slice(0, 100);
            tools.push({ name: tName, kind: classifyAgyTool(tName), summary, ok: true });
            opts.onProgress?.('tool', `WorkBuddy 正在调用 ${tName}`);
          }
        }
      } else if (ev.type === 'result') {
        resultReceived = true;
        if (ev.is_error === true) {
          turnFailed = true;
          const diagnostic = [ev.result, ev.error, ...(Array.isArray(ev.errors) ? ev.errors : [])].join(' ');
          if (/Authentication required|Please use \/login|unauthenticated/i.test(diagnostic)) authRequired = true;
        } else if (typeof ev.result === 'string' && ev.result.length) {
          reply = ev.result;
        }
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const osCode = (err as NodeJS.ErrnoException).code;
      reject(new Error(started
        ? '[NEEDS_REVIEW] WorkBuddy 进程发生错误，投递待核对。'
        : `[WB_NOT_STARTED] WorkBuddy CLI 进程未启动${osCode ? ' (' + osCode + ')' : ''}。`));
    });

    // 'close' follows the last stdout line, including the final session receipt.
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (authRequired || (code !== 0 && /Authentication required|Please use \/login|unauthenticated/i.test(stderrTail))) {
        return reject(new Error('[WB_AUTH_REQUIRED] WorkBuddy CLI 鉴权失败，投递待核对。'));
      }
      if (code !== 0 || turnFailed || !resultReceived || !reply.trim() || !sessionId || sessionMismatch) {
        return reject(new Error('[NEEDS_REVIEW] WorkBuddy 未返回可确认的会话完成回执，投递待核对。'));
      }
      resolve({
        sessionId,
        reply,
        thoughts: thoughts.trim() || undefined,
        tools,
        rawModel: detectedRawModel,
      });
    });
  });
}

async function sendWorkBuddyMessage(opts: SendLocalSessionOptions & { cwd: string; message: string }): Promise<SessionSendResult> {
  const startTs = Date.now();
  const resumeSessionId = opts.sessionId?.trim() || undefined;
  if (opts.workBuddyFullCli && !resumeSessionId) throw new Error('[WB_NOT_STARTED] 自动派发缺少目标原会话 ID。');
  const sourceMeta = resumeSessionId ? readWorkBuddySourceMeta(resumeSessionId) : null;
  const effectiveCwd =
    opts.cwd && existsSync(opts.cwd) ? opts.cwd : sourceMeta?.cwd && existsSync(sourceMeta.cwd) ? sourceMeta.cwd : homedir();
  const preferredModel = opts.preferredModel?.trim() || undefined;

  opts.onProgress?.('connecting', resumeSessionId ? '正在连接 WorkBuddy 会话…' : '正在启动 WorkBuddy 会话…');

  // A CLI can append the request to the original session before returning an
  // error. A fork or fresh invocation here could execute the same request twice.
  const res = await runWorkBuddyCliOnce({
    cwd: effectiveCwd,
    message: opts.message,
    resumeSessionId,
    fullCli: opts.workBuddyFullCli,
    rawModel: preferredModel,
    onProgress: opts.onProgress,
  });

  return {
    tool: 'workbuddy',
    sessionId: res.sessionId,
    sourceSessionId: resumeSessionId,
    resumedOriginal: resumeSessionId ? res.sessionId === resumeSessionId : undefined,
    reply: res.reply,
    thoughts: res.thoughts,
    tools: res.tools.length > 0 ? res.tools : undefined,
    model: formatModelLabel(res.rawModel) ?? res.rawModel ?? sourceMeta?.model,
    rawModel: res.rawModel ?? sourceMeta?.rawModel,
    durationMs: Date.now() - startTs,
  };
}

async function sendOpenCodeMessage(opts: SendLocalSessionOptions & { cwd: string; message: string }): Promise<SessionSendResult> {
  const startTs = Date.now();
  const allowFallback = opts.allowFallback !== false;
  const resumeSessionId = opts.sessionId?.trim() || undefined;
  const resolved = resolveSafeSpawn('opencode', ['acp']);
  if (!resolved) throw new Error('本机未安装 opencode CLI');

  opts.onProgress?.('connecting', resumeSessionId ? '正在连接 OpenCode 原对话…' : '正在启动 OpenCode 会话…');

  const child = spawn(resolved.executable, resolved.args, {
    cwd: opts.cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  });

  let nextId = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let fullText = '';
  let thoughts = '';
  let closed = false;
  const tools: ExternalChatToolItem[] = [];

  const sendRaw = (obj: unknown) => {
    if (!closed && child.stdin?.writable) child.stdin.write(JSON.stringify(obj) + '\n');
  };
  const callRpc = (method: string, params: unknown, timeoutMs = DEFAULT_TURN_TIMEOUT_MS): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`OpenCode ${method} 超时`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      sendRaw({ jsonrpc: '2.0', id, method, params });
    });

  const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.id !== undefined && msg.method === undefined) {
      const p = pending.get(Number(msg.id));
      if (p) {
        pending.delete(Number(msg.id));
        if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
      return;
    }
    if (msg.method === 'session/update') {
      const params = (msg.params as Record<string, unknown>) ?? {};
      const upd = (params.update as Record<string, unknown>) ?? params;
      const kind = String(upd.sessionUpdate ?? upd.type ?? '');
      const c = upd.content as { text?: string } | string | undefined;
      const text = typeof c === 'string' ? c : typeof c?.text === 'string' ? c.text : typeof upd.text === 'string' ? upd.text : '';
      if (kind === 'agent_message_chunk' || kind === 'message') {
        fullText += text;
        opts.onProgress?.('writing', '正在生成回复…');
      } else if (kind === 'agent_thought_chunk' || kind === 'thought') {
        thoughts += text;
        opts.onProgress?.('thinking', '正在思考…');
      } else if (kind === 'tool_call' || kind === 'tool_call_update') {
        const tName = String(upd.title ?? upd.name ?? 'tool');
        tools.push({ name: tName, kind: classifyAgyTool(tName), summary: text.slice(0, 100) || tName, ok: true });
        opts.onProgress?.('tool', `正在调用 ${tName}`);
      }
    }
  });

  child.on('error', (err) => {
    closed = true;
    for (const [, p] of pending) p.reject(new Error(`OpenCode 进程启动失败: ${err.message}`));
    pending.clear();
  });

  child.on('exit', (code) => {
    closed = true;
    if (pending.size > 0) {
      for (const [, p] of pending) p.reject(new Error(`OpenCode 进程提前退出 (code=${code ?? 'null'})`));
      pending.clear();
    }
  });

  try {
    await callRpc(
      'initialize',
      { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } },
      20_000
    );
    let sessionId = '';
    let resumedOriginal: boolean | undefined;
    let fallbackReason: string | undefined;
    if (resumeSessionId) {
      try {
        await callRpc('session/load', { sessionId: resumeSessionId, cwd: opts.cwd, mcpServers: [] }, 20_000);
        sessionId = resumeSessionId;
        resumedOriginal = true;
      } catch (err) {
        if (!allowFallback) {
          throw new Error(`无法直连 OpenCode 原对话：${parseRpcErrorText(err)}`);
        }
        sessionId = '';
        resumedOriginal = false;
        fallbackReason = 'OpenCode 原会话暂无法直接加载，已新建热交接会话继续对话';
      }
    }
    if (!sessionId) {
      const created = (await callRpc('session/new', { cwd: opts.cwd, mcpServers: [] }, 20_000)) as { sessionId?: string };
      sessionId = created?.sessionId ?? '';
    }
    if (!sessionId) throw new Error('OpenCode 未返回 sessionId');

    await callRpc('session/prompt', { sessionId, prompt: [{ type: 'text', text: opts.message }] }, DEFAULT_TURN_TIMEOUT_MS);
    return {
      tool: 'opencode',
      sessionId,
      sourceSessionId: resumeSessionId,
      resumedOriginal,
      fallbackReason,
      reply: fullText.trim() || '（OpenCode 已完成回合）',
      thoughts: thoughts.trim() || undefined,
      tools: tools.length > 0 ? tools : undefined,
      durationMs: Date.now() - startTs,
    };
  } finally {
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    setTimeout(() => {
      if (!closed) child.kill();
    }, 300);
  }
}

/**
 * Grok Build（Cursor Agent CLI）原生 ACP 通道发送器：
 * - 直接复用本机官方 cursor-agent acp（通过 resolveSafeSpawn 直启内置 node.exe + index.js，零 PowerShell 包装）
 * - 自动注入 Windows 系统代理环境变量（且保留 NO_PROXY=127.0.0.1,localhost）
 * - 支持原会话 session/load 直连（失败且 allowFallback 时自动 session/new + 同上下文热交接）
 * - 支持 readOnlyMode（破局红队自动切 session/set_mode='ask' 并拒绝写操作权限请求）
 */
/**
 * 识别 Grok Build (`cursor-agent acp`) 将上游错误当作普通正文吐出的情形，
 * 避免工作台把 `Error: RetriableError: [resource_exhausted] Error` 误记为正式发言并跳过自动重试。
 */
export function classifyGrokInlineErrorReply(
  trimmedReply: string,
  toolCount: number
): { kind: 'quota' | 'retriable'; message: string } | null {
  if (toolCount > 0 || !trimmedReply) return null;
  if (/^(?:upgrade your plan to continue|you['’]?ve hit your usage limit|model unavailable on free)/i.test(trimmedReply)) {
    return { kind: 'quota', message: `Grok Build ACP 额度受限：${trimmedReply} (Get Cursor Pro)` };
  }
  if (
    /^Error:\s*(?:RetriableError|ConnectError|ResourceExhausted|InternalError)\b/i.test(trimmedReply) ||
    (trimmedReply.length < 240 && /\[(?:resource_exhausted|unavailable|deadline_exceeded|internal)\]/i.test(trimmedReply))
  ) {
    return { kind: 'retriable', message: `Grok Build ACP 上游瞬时过载（RESOURCE_EXHAUSTED，可自动重试）：${trimmedReply}` };
  }
  return null;
}

async function sendGrokBuildMessage(opts: SendLocalSessionOptions & { cwd: string; message: string }): Promise<SessionSendResult> {
  const startTs = Date.now();
  const allowFallback = opts.allowFallback !== false;
  const resumeSessionId = opts.sessionId?.trim() || undefined;
  const resolved = resolveSafeSpawn('cursor-agent', ['acp']);
  if (!resolved) {
    throw new Error('本机未检测到 cursor-agent CLI（请先安装官方 Cursor/Grok Build Agent CLI 并执行 agent login）');
  }

  const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
  const proxyEnv = readWindowsSystemProxyEnv();
  const sourceDetail = resumeSessionId ? readLocalSessionDetail('local', 'local', 'grok', resumeSessionId, 8) : null;

  opts.onProgress?.('connecting', resumeSessionId ? '正在通过 ACP 连接 Grok Build 原对话…' : '正在启动 Grok Build (ACP) 会话…');

  const child = spawn(resolved.executable, resolved.args, {
    cwd: opts.cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: {
      ...process.env,
      ...proxyEnv,
      CURSOR_INVOKED_AS: 'cursor-agent',
      NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE || join(localAppData, 'cursor-compile-cache'),
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
    },
  });

  let nextId = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let fullText = '';
  let thoughts = '';
  let stderrTail = '';
  let closed = false;
  const tools: ExternalChatToolItem[] = [];

  const sendRaw = (obj: unknown) => {
    if (!closed && child.stdin?.writable) child.stdin.write(JSON.stringify(obj) + '\n');
  };
  const callRpc = (method: string, params: unknown, timeoutMs = DEFAULT_TURN_TIMEOUT_MS): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Grok Build ACP ${method} 超时`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      sendRaw({ jsonrpc: '2.0', id, method, params });
    });

  child.stderr?.on('data', (chunk: Buffer) => {
    const s = chunk.toString('utf8');
    stderrTail = (stderrTail + s).slice(-1200);
  });

  const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    // 处理 ACP 服务端发起的权限请求，避免无头模式死锁
    if (msg.id !== undefined && typeof msg.method === 'string') {
      if (msg.method === 'session/request_permission') {
        // 本通道没有人工授权交互，不能按选项顺序或默认值代替操作者授权。
        sendRaw({ jsonrpc: '2.0', id: msg.id, result: { outcome: { outcome: 'cancelled' } } });
      } else {
        sendRaw({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Unsupported client method: ${msg.method}` } });
      }
      return;
    }
    if (msg.id !== undefined && msg.method === undefined) {
      const p = pending.get(Number(msg.id));
      if (p) {
        pending.delete(Number(msg.id));
        if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
      return;
    }
    if (msg.method === 'session/update') {
      const params = (msg.params as Record<string, unknown>) ?? {};
      const upd = (params.update as Record<string, unknown>) ?? params;
      const kind = String(upd.sessionUpdate ?? upd.type ?? '');
      const c = upd.content as { text?: string } | string | undefined;
      const text = typeof c === 'string' ? c : typeof c?.text === 'string' ? c.text : typeof upd.text === 'string' ? upd.text : '';
      if (kind === 'agent_message_chunk' || kind === 'message') {
        fullText += text;
        opts.onProgress?.('writing', 'Grok 正在生成回复…');
      } else if (kind === 'agent_thought_chunk' || kind === 'thought') {
        thoughts += text;
        opts.onProgress?.('thinking', 'Grok 正在思考…');
      } else if (kind === 'tool_call' || kind === 'tool_call_update') {
        const tName = String(upd.title ?? upd.name ?? 'tool');
        tools.push({ name: tName, kind: classifyAgyTool(tName), summary: redactText(text || tName).slice(0, 120), ok: true });
        opts.onProgress?.('tool', `Grok 正在调用 ${tName}`);
      }
    }
  });

  child.on('error', (err) => {
    closed = true;
    for (const [, p] of pending) p.reject(new Error(`Grok Build ACP 进程启动失败: ${err.message}`));
    pending.clear();
  });

  child.on('exit', (code) => {
    closed = true;
    if (pending.size > 0) {
      const detail = stderrTail.trim() ? `: ${stderrTail.trim().slice(0, 260)}` : '';
      for (const [, p] of pending) p.reject(new Error(`Grok Build ACP 进程提前退出 (code=${code ?? 'null'})${detail}`));
      pending.clear();
    }
  });

  try {
    await callRpc(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'solo-cockpit', version: '0.1.0' },
      },
      25_000
    );

    let sessionId = '';
    let resumedOriginal: boolean | undefined;
    let fallbackReason: string | undefined;
    let activeModelId: string | undefined;
    let availableModels: Array<{ modelId?: string; name?: string }> = [];
    let promptToSend = opts.message;

    if (resumeSessionId) {
      try {
        const loaded = (await callRpc('session/load', { sessionId: resumeSessionId, cwd: opts.cwd, mcpServers: [] }, 25_000)) as {
          models?: { currentModelId?: string; availableModels?: Array<{ modelId?: string; name?: string }> };
        } | null;
        sessionId = resumeSessionId;
        resumedOriginal = true;
        activeModelId = loaded?.models?.currentModelId;
        availableModels = loaded?.models?.availableModels ?? [];
      } catch (err) {
        if (!allowFallback) {
          throw new Error(`无法直连 Grok Build 原对话：${parseRpcErrorText(err)}`);
        }
        sessionId = '';
        resumedOriginal = false;
        fallbackReason = 'Grok Build 原会话暂无法通过 ACP 直接加载，已新建热交接会话继续对话';
        promptToSend = buildHandoffPrompt('Grok Build', 'grok', resumeSessionId, sourceDetail?.session.title, opts.message);
      }
    }

    if (!sessionId) {
      const created = (await callRpc('session/new', { cwd: opts.cwd, mcpServers: [] }, 25_000)) as {
        sessionId?: string;
        models?: { currentModelId?: string; availableModels?: Array<{ modelId?: string; name?: string }> };
      };
      sessionId = created?.sessionId ?? '';
      activeModelId = created?.models?.currentModelId;
      availableModels = created?.models?.availableModels ?? [];
    }
    if (!sessionId) throw new Error('Grok Build ACP 未返回 sessionId');

    // 只读/破局红队成员切换至 ACP ask 模式，从通道层锁住只读边界
    if (opts.readOnlyMode) {
      try {
        await callRpc('session/set_mode', { sessionId, modeId: 'ask' }, 10_000);
      } catch {
        throw new Error('Grok Build ACP 未确认只读 ask 模式，已停止本次发送');
      }
    }

    // 尝试匹配显式期望模型（优先遵循 Free 可用的默认/grok-4.7-medium/grok-4.6）
    const desiredRaw = (opts.preferredModel || sourceDetail?.session.rawModel || '').trim();
    if (desiredRaw && desiredRaw.toLowerCase() !== 'grok build') {
      const desiredLow = desiredRaw.toLowerCase().replace(/\s+/g, '-');
      const matched =
        availableModels.find((m) => String(m.modelId ?? '').toLowerCase() === desiredLow) ??
        availableModels.find((m) => String(m.modelId ?? '').toLowerCase() === `${desiredLow}-medium`) ??
        availableModels.find((m) => String(m.modelId ?? '').toLowerCase().startsWith(desiredLow));
      const targetModelId = matched?.modelId;
      if (targetModelId && targetModelId !== activeModelId) {
        try {
          await callRpc('session/set_model', { sessionId, modelId: targetModelId }, 10_000);
          activeModelId = targetModelId;
        } catch {
          // 若指定模型超出当前订阅档位，保留会话默认可用模型继续
        }
      }
    }

    opts.onProgress?.('accepted', `Grok Build ACP 已接单 (${sessionId.slice(0, 8)})`, {
      targetSessionId: sessionId,
    });

    try {
      await callRpc(
        'session/prompt',
        { sessionId, prompt: [{ type: 'text', text: promptToSend }] },
        DEFAULT_TURN_TIMEOUT_MS
      );
    } catch (err) {
      throw new Error(parseRpcErrorText(err));
    }

    const trimmedReply = fullText.trim();
    const inlineErr = classifyGrokInlineErrorReply(trimmedReply, tools.length);
    if (inlineErr) {
      throw new Error(inlineErr.message);
    }

    const rawModel = activeModelId || sourceDetail?.session.rawModel || 'grok-4.7';
    return {
      tool: 'grok',
      sessionId,
      sourceSessionId: resumeSessionId,
      resumedOriginal,
      fallbackReason,
      reply: trimmedReply || '（Grok Build 已完成回合）',
      thoughts: thoughts.trim() || undefined,
      tools: tools.length > 0 ? tools : undefined,
      model: formatModelLabel(rawModel) ?? rawModel,
      rawModel,
      durationMs: Date.now() - startTs,
    };
  } finally {
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    setTimeout(() => {
      if (!closed) child.kill();
    }, 300);
  }
}

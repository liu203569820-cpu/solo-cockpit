import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import type { RoomRelayReconciliationResult, RoomRelayRecord } from '@cockpit/contracts';
import { redactText } from '@cockpit/contracts';

const DEFAULT_ANTI_RECEIPTS_DIR = join(homedir(), '.gemini', 'config', 'sidecars', 'dsh-bridge', 'state', 'responses');
const DEFAULT_ANTI_BRAIN_DIR = join(homedir(), '.gemini', 'antigravity', 'brain');

function isSafeSessionId(sessionId: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(sessionId);
}

function isAntiUserRecord(record: Record<string, unknown>): boolean {
  return record.type === 'USER_INPUT' || record.source === 'USER' || record.source === 'USER_EXPLICIT';
}

function safeLogPath(root: string, filePath: string): string | undefined {
  try {
    const target = realpathSync(filePath);
    const actual = relative(realpathSync(root), target);
    const expected = relative(root, filePath);
    const samePath = process.platform === 'win32' ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
    return samePath ? target : undefined;
  } catch {
    return undefined;
  }
}

function findAntiTranscript(brainDir: string, sessionId: string): string | undefined {
  const logsDir = join(brainDir, sessionId, '.system_generated', 'logs');
  return safeLogPath(brainDir, join(logsDir, 'transcript_full.jsonl'))
    ?? safeLogPath(brainDir, join(logsDir, 'transcript.jsonl'));
}

function probeAntiNativeTranscript(
  relay: RoomRelayRecord,
  sessionId: string,
  nativeId: string,
  brainDir = DEFAULT_ANTI_BRAIN_DIR
): RoomRelayReconciliationResult | undefined {
  const checkedAt = Date.now();
  if (!isSafeSessionId(sessionId)) return undefined;
  const transcriptPath = findAntiTranscript(brainDir, sessionId);
  if (!transcriptPath) return undefined;

  try {
    const raw = readFileSync(transcriptPath, 'utf8');
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const marker = `[DSH_REQ:${nativeId}]`;
    let startIdx = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i]!.includes(marker)) continue;
      try {
        const step = JSON.parse(lines[i]!) as Record<string, unknown>;
        if (typeof step.content === 'string' && step.content.includes(marker)
          && (isAntiUserRecord(step) || step.type === 'SYSTEM_MESSAGE')) {
          startIdx = i;
          break;
        }
      } catch { continue; }
    }
    if (startIdx < 0) return undefined;

    let endIdx = lines.length;
    for (let i = startIdx + 1; i < lines.length; i++) {
      let step: Record<string, unknown>;
      try {
        step = JSON.parse(lines[i]!) as Record<string, unknown>;
      } catch {
        continue;
      }
      const src = String(step.source ?? '');
      const contentStr = typeof step.content === 'string' ? step.content : '';
      if (isAntiUserRecord(step) || (src === 'SYSTEM' && contentStr.includes('[DSH_REQ:') && !contentStr.includes(marker))) {
        endIdx = i;
        break;
      }
    }

    let anyPendingStep = false;
    let lastPlannerStep: Record<string, unknown> | undefined;
    for (let i = startIdx + 1; i < endIdx; i++) {
      let step: Record<string, unknown>;
      try {
        step = JSON.parse(lines[i]!) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (String(step.status ?? 'DONE') !== 'DONE') {
        anyPendingStep = true;
      }
      if (String(step.source ?? '') === 'MODEL' && String(step.type ?? '') === 'PLANNER_RESPONSE') {
        lastPlannerStep = step;
      }
    }

    if (!lastPlannerStep) {
      if (endIdx < lines.length) return undefined;
      return {
        relayId: relay.relayId,
        tool: relay.toTool,
        targetSessionId: sessionId,
        nativeRequestId: nativeId,
        checkedAt,
        probeStatus: 'running',
        sourcePath: transcriptPath,
        reason: `Antigravity 原会话已接收 ${nativeId}，正在思考执行中`,
      };
    }

    const toolCalls = Array.isArray(lastPlannerStep.tool_calls) ? lastPlannerStep.tool_calls : [];
    const replyContent = typeof lastPlannerStep.content === 'string' ? lastPlannerStep.content.trim() : '';
    const stepCreatedMs = Date.parse(String(lastPlannerStep.created_at ?? ''));
    if (anyPendingStep || toolCalls.length > 0) {
      if (endIdx < lines.length) return undefined;
      return {
        relayId: relay.relayId,
        tool: relay.toTool,
        targetSessionId: sessionId,
        nativeRequestId: nativeId,
        checkedAt,
        probeStatus: 'running',
        sourcePath: transcriptPath,
        reason: `Antigravity 原会话 ${nativeId} 正在执行工具链中`,
      };
    }

    if (replyContent && (!Number.isFinite(stepCreatedMs) || stepCreatedMs >= relay.createdAt - 5_000)) {
      return {
        relayId: relay.relayId,
        tool: relay.toTool,
        targetSessionId: sessionId,
        nativeRequestId: nativeId,
        checkedAt,
        probeStatus: 'completed',
        reply: replyContent,
        sourcePath: transcriptPath,
        reason: `已从 Antigravity 原会话日志核实 ${nativeId} 正常完成并自动补录`,
      };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** A missing receipt leaves the delivery ambiguous and never authorizes another send. */
export function readAntiRelayReceipt(
  relay: RoomRelayRecord,
  receiptsDir = DEFAULT_ANTI_RECEIPTS_DIR
): { reply: string; sessionId: string; resumedOriginal: true } | undefined {
  const probed = probeAntiRelayReceipt(relay, receiptsDir);
  if (probed.probeStatus === 'completed' && probed.reply && probed.targetSessionId) {
    return { reply: probed.reply, sessionId: probed.targetSessionId, resumedOriginal: true };
  }
  return undefined;
}

/** Read-only probe for Antigravity Stop Hook response receipt. Fail-closed on missing/mismatched proof. */
export function probeAntiRelayReceipt(
  relay: RoomRelayRecord,
  receiptsDir = DEFAULT_ANTI_RECEIPTS_DIR,
  antigravityBrainDir?: string
): RoomRelayReconciliationResult {
  const checkedAt = Date.now();
  const nativeId = relay.nativeRequestId;
  const sessionId = relay.targetSessionId;
  const base: Omit<RoomRelayReconciliationResult, 'probeStatus' | 'reason'> = {
    relayId: relay.relayId,
    tool: relay.toTool,
    targetSessionId: sessionId,
    nativeRequestId: nativeId,
    checkedAt,
  };
  if (
    relay.toTool !== 'antigravity' ||
    !nativeId ||
    !/^dshreq_[A-Za-z0-9_]+$/.test(nativeId) ||
    nativeId.trim() !== nativeId ||
    !sessionId || !isSafeSessionId(sessionId) ||
    !Number.isFinite(relay.createdAt)
  ) {
    return {
      ...base,
      probeStatus: 'unknown',
      reason: '缺少有效的 Antigravity 原请求号或原会话绑定，无法确认终态（禁止自动重发）',
    };
  }

  const filePath = join(receiptsDir, nativeId + '.json');
  try {
    if (!existsSync(filePath)) {
      if (antigravityBrainDir || receiptsDir === DEFAULT_ANTI_RECEIPTS_DIR) {
        const fromTranscript = probeAntiNativeTranscript(
          relay,
          sessionId.trim(),
          nativeId,
          antigravityBrainDir ?? DEFAULT_ANTI_BRAIN_DIR
        );
        if (fromTranscript) return fromTranscript;
      }
      return {
        ...base,
        probeStatus: 'unknown',
        sourcePath: filePath,
        reason: `尚未查到 Stop Hook 终态回执 ${nativeId}.json，结果不明（禁止自动重发）`,
      };
    }
    const value: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return {
        ...base,
        probeStatus: 'unknown',
        sourcePath: filePath,
        reason: 'Stop Hook 回执格式无效，结果不明（禁止自动重发）',
      };
    }
    const receipt = value as Record<string, unknown>;
    if (receipt.requestId !== nativeId || receipt.conversationId !== sessionId) {
      return {
        ...base,
        probeStatus: 'unknown',
        sourcePath: filePath,
        reason: '回执 requestId 或 conversationId 与原请求不匹配，已拒绝采信（禁止自动重发）',
      };
    }
    const terminationReason = typeof receipt.terminationReason === 'string' ? receipt.terminationReason : '';
    const timeWindowValid = typeof receipt.dispatchedAt === 'number' && Number.isFinite(receipt.dispatchedAt)
      && receipt.dispatchedAt >= relay.createdAt && typeof receipt.completedAt === 'number'
      && Number.isFinite(receipt.completedAt) && receipt.completedAt >= receipt.dispatchedAt
      && receipt.completedAt <= checkedAt + 5_000;
    const terminalError = /^(ERROR|(?:USER_)?CANCEL(?:L)?ED|ABORTED|INTERRUPTED)$/.test(terminationReason);
    const stopReason = typeof receipt.reason === 'string' ? receipt.reason : '';
    const stopPrefix = `回合未以正常空闲态结束 (terminationReason=${terminationReason}, fullyIdle=true`;
    const boundStopError = receipt.status === 'needs_review'
      && (stopReason.startsWith(stopPrefix + ', error=') || stopReason.startsWith(stopPrefix + ')'));
    if (timeWindowValid && receipt.fullyIdle === true && terminalError && (receipt.status === 'error' || boundStopError)) {
      const abortedReason = redactText((typeof receipt.error === 'string' && receipt.error.trim()) || stopReason || terminationReason).slice(0, 400);
      return {
        ...base,
        probeStatus: 'aborted',
        abortedReason,
        sourcePath: filePath,
        reason: `Antigravity 原会话回执确认本轮异常终止 (${abortedReason})，无正常完成回复，可按失败/中断核清并续队`,
      };
    }
    if (
      receipt.status !== 'ok' ||
      receipt.fullyIdle !== true ||
      !terminationReason || terminalError || /ERROR|CANCEL|ABORT/i.test(terminationReason) ||
      !timeWindowValid ||
      typeof receipt.reply !== 'string' ||
      !receipt.reply.trim()
    ) {
      return {
        ...base,
        probeStatus: 'unknown',
        sourcePath: filePath,
        reason: '回执缺少完整终态或时间窗不符，结果不明（禁止自动重发）',
      };
    }
    return {
      ...base,
      probeStatus: 'completed',
      reply: receipt.reply,
      sourcePath: filePath,
      reason: `Antigravity 原会话已核实正常完成 (${terminationReason})`,
    };
  } catch {
    return {
      ...base,
      probeStatus: 'unknown',
      sourcePath: filePath,
      reason: '读取 Antigravity 原会话回执失败或尚未落盘，结果不明（禁止自动重发）',
    };
  }
}

function findCodexRolloutFileForSession(codexSessionsDir: string, sessionId: string, strict = false): string | undefined {
  if (!sessionId.trim() || !existsSync(codexSessionsDir)) return undefined;
  const suffix = `${sessionId.trim()}.jsonl`;
  const candidates: Array<{ path: string; mtimeMs: number }> = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.name.endsWith('.jsonl') && (strict
        ? entry.name === suffix || entry.name.endsWith(`-${suffix}`)
        : entry.name.endsWith(suffix) || entry.name.includes(sessionId))) {
        try {
          const path = strict ? safeLogPath(codexSessionsDir, full) : full;
          if (path) candidates.push({ path, mtimeMs: statSync(path).mtimeMs });
        } catch {
          // ignore race
        }
      }
    }
  };
  walk(codexSessionsDir, 0);
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.path;
}

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.text === 'string' && obj.text.trim()) parts.push(obj.text.trim());
  }
  return parts.join('\n').trim();
}

/**
 * Read-only probe for Codex original session rollout JSONL.
 * Strictly binds BOTH targetSessionId AND nativeRequestId (Codex turn_id):
 * - task_complete with matching turn_id + non-empty reply -> 'completed'
 * - turn_aborted with matching turn_id -> 'aborted' (never auto-resends; surfaces verified interrupt for resolution)
 * - task_started only -> 'running' (fail-closed)
 * - missing session file / missing turn_id -> 'unknown' (fail-closed)
 */
export function probeCodexRelayReceipt(
  relay: RoomRelayRecord,
  codexSessionsDir = join(homedir(), '.codex', 'sessions')
): RoomRelayReconciliationResult {
  const checkedAt = Date.now();
  const sessionId = relay.targetSessionId?.trim();
  const nativeTurnId = relay.nativeRequestId?.trim();
  const base: Omit<RoomRelayReconciliationResult, 'probeStatus' | 'reason'> = {
    relayId: relay.relayId,
    tool: relay.toTool,
    targetSessionId: sessionId,
    nativeRequestId: nativeTurnId,
    checkedAt,
  };
  if (relay.toTool !== 'codex' || !sessionId) {
    return {
      ...base,
      probeStatus: 'unknown',
      reason: '缺少 Codex 原会话 ID，无法只读对账（禁止自动重发）',
    };
  }
  const rolloutPath = findCodexRolloutFileForSession(codexSessionsDir, sessionId);
  if (!rolloutPath) {
    return {
      ...base,
      probeStatus: 'unknown',
      reason: `未在本机 Codex 日志目录找到会话 ${sessionId} 的 rollout 日志，结果不明（禁止自动重发）`,
    };
  }

  try {
    const raw = readFileSync(rolloutPath, 'utf8');
    const lines = raw.split(/\r?\n/);
    let verifiedSessionMeta = false;
    let sawTaskStarted = false;
    let inMatchingTurn = false;
    let lastAssistantInTurn = '';
    let completedReply = '';
    let completedAtTs: number | undefined;
    let abortedReason: string | undefined;

    for (const line of lines) {
      if (!line.trim()) continue;
      let rec: Record<string, unknown>;
      try {
        rec = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const recType = String(rec.type ?? '');
      const payload = (rec.payload && typeof rec.payload === 'object' ? rec.payload : {}) as Record<string, unknown>;
      if (recType === 'session_meta') {
        if (String(payload.id ?? '') === sessionId) verifiedSessionMeta = true;
        continue;
      }

      if (!nativeTurnId) {
        // Without nativeTurnId we cannot safely attribute a turn to this specific relay (fail-closed!).
        // However, if a user message literally contains this relayId, we can discover its turn_id strictly within this session.
        continue;
      }

      const pType = String(payload.type ?? '');
      const pTurnId = typeof payload.turn_id === 'string' ? payload.turn_id.trim() : '';
      const pRootTurnId = typeof payload.root_turn_id === 'string' ? payload.root_turn_id.trim() : '';

      if (recType === 'event_msg' && pType === 'task_started' && pTurnId === nativeTurnId) {
        sawTaskStarted = true;
        inMatchingTurn = true;
        continue;
      }
      if (recType === 'turn_context' && pTurnId === nativeTurnId) {
        sawTaskStarted = true;
        inMatchingTurn = true;
        continue;
      }
      if (inMatchingTurn && recType === 'response_item' && pType === 'message' && String(payload.role ?? '') === 'assistant') {
        const text = extractMessageText(payload.content);
        if (text) lastAssistantInTurn = text;
        continue;
      }
      if (inMatchingTurn && recType === 'event_msg' && pType === 'agent_message' && typeof payload.message === 'string') {
        if (payload.message.trim()) lastAssistantInTurn = payload.message.trim();
        continue;
      }
      if (recType === 'event_msg' && pType === 'task_complete' && pTurnId === nativeTurnId) {
        const msg = typeof payload.last_agent_message === 'string' && payload.last_agent_message.trim()
          ? payload.last_agent_message
          : lastAssistantInTurn;
        if (msg.trim()) {
          completedReply = msg;
          completedAtTs = typeof payload.completed_at === 'number' ? payload.completed_at : Date.parse(String(rec.timestamp ?? ''));
        }
        inMatchingTurn = false;
        continue;
      }
      if (
        recType === 'event_msg' &&
        pType === 'turn_aborted' &&
        (pTurnId === nativeTurnId || (!pTurnId && (pRootTurnId === nativeTurnId || inMatchingTurn)))
      ) {
        abortedReason = typeof payload.reason === 'string' && payload.reason.trim() ? payload.reason.trim() : 'interrupted';
        inMatchingTurn = false;
        continue;
      }
      if (inMatchingTurn && recType === 'event_msg' && pType === 'task_started' && pTurnId && pTurnId !== nativeTurnId) {
        // Another turn started after our turn
        inMatchingTurn = false;
      }
    }

    if (!nativeTurnId) {
      return {
        ...base,
        probeStatus: 'unknown',
        sourcePath: rolloutPath,
        reason: '该 Codex 请求尚未记录原会话 turn_id（nativeRequestId），无法确认是否送达，结果不明（禁止自动重发）',
      };
    }

    if (completedReply.trim()) {
      const tsValid = !Number.isFinite(completedAtTs) || !Number.isFinite(relay.createdAt) || (completedAtTs! >= relay.createdAt - 5_000);
      if (tsValid) {
        return {
          ...base,
          probeStatus: 'completed',
          reply: completedReply,
          sourcePath: rolloutPath,
          reason: `已只读核实 Codex 原会话 (${verifiedSessionMeta ? '会话头匹配' : '文件名匹配'}) turn=${nativeTurnId} 正常完成 (task_complete)`,
        };
      }
    }

    if (abortedReason) {
      return {
        ...base,
        probeStatus: 'aborted',
        abortedReason,
        sourcePath: rolloutPath,
        reason: `已只读核实 Codex 原会话 turn=${nativeTurnId} 存在明确 turn_aborted (${abortedReason})，无正常完成记录；可保留失败现场并核清续队`,
      };
    }

    if (sawTaskStarted) {
      return {
        ...base,
        probeStatus: 'running',
        sourcePath: rolloutPath,
        reason: `Codex 原会话 turn=${nativeTurnId} 已启动 (task_started) 但未见到 task_complete 或 turn_aborted，可能仍在执行或中途断连（禁止自动重发）`,
      };
    }

    return {
      ...base,
      probeStatus: 'unknown',
      sourcePath: rolloutPath,
      reason: `Codex 原会话日志中未找到 turn=${nativeTurnId} 的终态记录，结果不明（禁止自动重发）`,
    };
  } catch {
    return {
      ...base,
      probeStatus: 'unknown',
      sourcePath: rolloutPath,
      reason: '读取 Codex 原会话日志失败，结果不明（禁止自动重发）',
    };
  }
}

export function reconcileLocalRelayReceipt(
  relay: RoomRelayRecord,
  opts?: { antigravityReceiptsDir?: string; codexSessionsDir?: string }
): RoomRelayReconciliationResult {
  if (relay.toTool === 'antigravity') {
    return probeAntiRelayReceipt(relay, opts?.antigravityReceiptsDir);
  }
  if (relay.toTool === 'codex') {
    return probeCodexRelayReceipt(relay, opts?.codexSessionsDir);
  }
  return {
    relayId: relay.relayId,
    tool: relay.toTool,
    targetSessionId: relay.targetSessionId,
    nativeRequestId: relay.nativeRequestId,
    probeStatus: 'unsupported',
    reason: `当前工具 (${relay.toTool ?? 'unknown'}) 暂不支持自动原会话日志对账，请人工核对后再核清`,
    checkedAt: Date.now(),
  };
}

export interface LocalOriginalSessionTail {
  status: 'running' | 'idle' | 'unknown';
  lastUpdatedAt?: number;
  messages: Array<{ role: 'user' | 'assistant'; text: string; ts?: number }>;
}

function readLogTail(path: string, maxLines: number): {
  mtimeMs: number;
  records: Record<string, unknown>[];
  incomplete: boolean;
} {
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd);
    const records: Record<string, unknown>[] = [];
    if (!stat.isFile() || !stat.size) return { mtimeMs: stat.mtimeMs, records, incomplete: true };
    const window = Buffer.alloc(Math.min(stat.size, 512 * 1024));
    const offset = stat.size - window.length;
    const bytesRead = readSync(fd, window, 0, window.length, offset);
    const bytes = window.subarray(0, bytesRead);
    const firstNewline = offset === 0 ? -1 : bytes.indexOf(0x0a);
    if (offset > 0 && firstNewline < 0) return { mtimeMs: stat.mtimeMs, records, incomplete: true };
    const after = fstatSync(fd);
    let incomplete = bytesRead !== window.length || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs;
    for (const line of bytes.subarray(firstNewline + 1).toString('utf8').trimEnd().split(/\r?\n/).slice(-maxLines)) {
      if (!line.trim()) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) incomplete = true;
        else records.push(parsed as Record<string, unknown>);
      } catch {
        incomplete = true;
      }
    }
    return { mtimeMs: stat.mtimeMs, records, incomplete };
  } finally {
    closeSync(fd);
  }
}

/**
 * 极速只读摘取本机 Antigravity / Codex 原对话末尾几条真实消息与当前忙闲态（供 DSH Flash 主脑实时观测原对话）。
 * 日志忙闲仅供观察，不能证明某条接力未投递；缺少终态时安全降级为 unknown。
 */
export function readLocalOriginalSessionTail(opts: {
  tool?: string;
  sessionId?: string;
  maxMessages?: number;
  antigravityBrainDir?: string;
  codexSessionsDir?: string;
}): LocalOriginalSessionTail {
  const sid = opts.sessionId?.trim();
  const requestedMessages = opts.maxMessages ?? 2;
  const maxMessages = Number.isSafeInteger(requestedMessages) ? Math.min(6, Math.max(1, requestedMessages)) : 2;
  if (!sid || !isSafeSessionId(sid) || (opts.tool !== 'antigravity' && opts.tool !== 'codex')) {
    return { status: 'unknown', messages: [] };
  }

  const messages: LocalOriginalSessionTail['messages'] = [];
  const noteMessage = (role: 'user' | 'assistant', content: string, timestamp: unknown) => {
    const text = redactText(content.trim()).slice(0, 1_200);
    if (!text) return;
    const prev = messages.at(-1);
    if (prev?.role === role && prev.text === text) return;
    const ts = Date.parse(String(timestamp ?? ''));
    messages.push({ role, text, ts: Number.isFinite(ts) ? ts : undefined });
  };

  if (opts.tool === 'antigravity') {
    const brainDir = opts.antigravityBrainDir ?? DEFAULT_ANTI_BRAIN_DIR;
    const targetPath = findAntiTranscript(brainDir, sid);
    if (!targetPath) return { status: 'unknown', messages: [] };
    try {
      const { mtimeMs, records, incomplete } = readLogTail(targetPath, 60);
      let status: LocalOriginalSessionTail['status'] = 'unknown';
      for (const step of records) {
        const content = typeof step.content === 'string' ? step.content.trim() : '';
        if (isAntiUserRecord(step)) {
          noteMessage('user', content, step.created_at);
          status = 'unknown';
        } else if (step.source === 'MODEL' && step.type === 'PLANNER_RESPONSE') {
          noteMessage('assistant', content, step.created_at);
          const toolCalls = Array.isArray(step.tool_calls) && step.tool_calls.length > 0;
          if (step.status === 'DONE' && toolCalls) status = 'running';
          else if (step.status === 'DONE' && content) status = 'idle';
        }
        if (/^(RUNNING|PENDING|IN_PROGRESS|QUEUED)$/.test(String(step.status ?? ''))) status = 'running';
        else if (/^(ERROR|CANCEL(?:L)?ED|ABORTED)$/.test(String(step.status ?? ''))) status = 'unknown';
      }
      return {
        status: incomplete || (status === 'running' && Date.now() - mtimeMs >= 180_000) ? 'unknown' : status,
        lastUpdatedAt: Math.floor(mtimeMs),
        messages: messages.slice(-maxMessages),
      };
    } catch {
      return { status: 'unknown', messages: [] };
    }
  }

  if (opts.tool === 'codex') {
    const codexDir = opts.codexSessionsDir ?? join(homedir(), '.codex', 'sessions');
    const rolloutPath = findCodexRolloutFileForSession(codexDir, sid, true);
    if (!rolloutPath) return { status: 'unknown', messages: [] };
    try {
      const { mtimeMs, records, incomplete } = readLogTail(rolloutPath, 120);
      let status: LocalOriginalSessionTail['status'] = 'unknown';
      let turnId: string | undefined;
      for (const rec of records) {
        const recType = String(rec.type ?? '');
        const payload = (rec.payload && typeof rec.payload === 'object' ? rec.payload : {}) as Record<string, unknown>;
        if (recType === 'session_meta' && typeof payload.id === 'string' && payload.id !== sid) {
          return { status: 'unknown', messages: [] };
        }
        const evType = String(payload.type ?? '');
        const eventTurn = String(payload.turn_id ?? '');
        if ((recType === 'turn_context' && eventTurn) || (recType === 'event_msg' && evType === 'task_started')) {
          turnId = eventTurn;
          status = 'running';
        } else if (recType === 'event_msg' && (evType === 'task_complete' || evType === 'turn_aborted')) {
          const completedTurn = eventTurn || String(payload.root_turn_id ?? '');
          if (status !== 'running' || turnId === completedTurn) {
            status = 'idle';
            turnId = undefined;
          }
          if (evType === 'task_complete' && typeof payload.last_agent_message === 'string') {
            noteMessage('assistant', payload.last_agent_message, rec.timestamp);
          }
        } else if (recType === 'response_item' && String(payload.type ?? '') === 'message') {
          const role = String(payload.role ?? '');
          if (role === 'user' || role === 'assistant') {
            noteMessage(role, extractMessageText(payload.content), rec.timestamp);
            if (role === 'user' && status === 'idle') status = 'unknown';
          }
        }
      }
      return {
        status: incomplete || (status === 'running' && Date.now() - mtimeMs >= 300_000) ? 'unknown' : status,
        lastUpdatedAt: Math.floor(mtimeMs),
        messages: messages.slice(-maxMessages),
      };
    } catch {
      return { status: 'unknown', messages: [] };
    }
  }

  return { status: 'unknown', messages: [] };
}

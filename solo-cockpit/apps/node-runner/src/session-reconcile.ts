import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ExternalToolKind, RoomRelayReconciliationResult } from '@cockpit/contracts';

export interface ReconcileSessionTurnInput {
  relayId: string;
  tool: ExternalToolKind;
  targetSessionId?: string;
  nativeRequestId?: string;
  createdAt?: number;
  antigravityReceiptsDir?: string;
  codexSessionsDir?: string;
}

function findCodexRolloutPath(codexSessionsDir: string, sessionId: string): string | undefined {
  if (!sessionId.trim() || !existsSync(codexSessionsDir)) return undefined;
  const candidates: Array<{ path: string; mtimeMs: number }> = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.name.endsWith('.jsonl') && e.name.includes(sessionId)) {
        try {
          candidates.push({ path: full, mtimeMs: statSync(full).mtimeMs });
        } catch {
          // ignore
        }
      }
    }
  };
  walk(codexSessionsDir, 0);
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.path;
}

function extractPartsText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
      ? String((part as { text: string }).text).trim()
      : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}

/**
 * Node-side read-only reconciliation for Codex & Antigravity original sessions.
 * Fail-closed: never modifies session files and never authorizes auto-resend when outcome is unknown.
 */
export function reconcileLocalSessionTurn(input: ReconcileSessionTurnInput): RoomRelayReconciliationResult {
  const checkedAt = Date.now();
  const base = {
    relayId: input.relayId,
    tool: input.tool,
    targetSessionId: input.targetSessionId?.trim() || undefined,
    nativeRequestId: input.nativeRequestId?.trim() || undefined,
    checkedAt,
  };

  if (input.tool === 'antigravity') {
    const receiptsDir =
      input.antigravityReceiptsDir || join(homedir(), '.gemini', 'config', 'sidecars', 'dsh-bridge', 'state', 'responses');
    const nativeId = base.nativeRequestId;
    const sessionId = base.targetSessionId;
    if (!nativeId || !/^dshreq_[A-Za-z0-9_]+$/.test(nativeId) || !sessionId) {
      return { ...base, probeStatus: 'unknown', reason: '缺少 Antigravity 原请求号或原会话 ID（禁止自动重发）' };
    }
    const filePath = join(receiptsDir, `${nativeId}.json`);
    if (!existsSync(filePath)) {
      return { ...base, probeStatus: 'unknown', sourcePath: filePath, reason: `未查到 Stop Hook 回执 ${nativeId}.json（禁止自动重发）` };
    }
    try {
      const receipt = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
      if (receipt.requestId !== nativeId || receipt.conversationId !== sessionId) {
        return { ...base, probeStatus: 'unknown', sourcePath: filePath, reason: 'Stop Hook 回执会话/请求号不匹配，已拒收' };
      }
      const term = typeof receipt.terminationReason === 'string' ? receipt.terminationReason : '';
      if (receipt.status === 'error' || /ERROR|CANCEL|ABORT/i.test(term)) {
        const abortedReason = typeof receipt.error === 'string' && receipt.error.trim() ? receipt.error.trim() : term || 'ERROR';
        return {
          ...base,
          probeStatus: 'aborted',
          abortedReason,
          sourcePath: filePath,
          reason: `Antigravity 原会话确认异常终止 (${abortedReason})，无正常完成回复`,
        };
      }
      if (receipt.status === 'ok' && receipt.fullyIdle === true && typeof receipt.reply === 'string' && receipt.reply.trim()) {
        return {
          ...base,
          probeStatus: 'completed',
          reply: receipt.reply,
          sourcePath: filePath,
          reason: `Antigravity 原会话已核实正常完成 (${term || 'ok'})`,
        };
      }
      return { ...base, probeStatus: 'unknown', sourcePath: filePath, reason: 'Stop Hook 回执缺少完整终态，结果不明' };
    } catch {
      return { ...base, probeStatus: 'unknown', sourcePath: filePath, reason: '读取 Antigravity 回执失败，结果不明' };
    }
  }

  if (input.tool === 'codex') {
    const codexDir = input.codexSessionsDir || join(homedir(), '.codex', 'sessions');
    const sessionId = base.targetSessionId;
    const turnId = base.nativeRequestId;
    if (!sessionId) {
      return { ...base, probeStatus: 'unknown', reason: '缺少 Codex 原会话 ID，无法只读对账' };
    }
    const rolloutPath = findCodexRolloutPath(codexDir, sessionId);
    if (!rolloutPath) {
      return { ...base, probeStatus: 'unknown', reason: `未在节点找到 Codex 会话 ${sessionId} 日志，结果不明` };
    }
    if (!turnId) {
      return { ...base, probeStatus: 'unknown', sourcePath: rolloutPath, reason: '缺少 Codex turn_id (nativeRequestId)，无法确认是否送达' };
    }
    try {
      const lines = readFileSync(rolloutPath, 'utf8').split(/\r?\n/);
      let sawStarted = false;
      let inTurn = false;
      let assistantFallback = '';
      let completedReply = '';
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
        const p = (rec.payload && typeof rec.payload === 'object' ? rec.payload : {}) as Record<string, unknown>;
        const pType = String(p.type ?? '');
        const pTurn = typeof p.turn_id === 'string' ? p.turn_id.trim() : '';
        const pRoot = typeof p.root_turn_id === 'string' ? p.root_turn_id.trim() : '';
        if ((recType === 'event_msg' && pType === 'task_started' && pTurn === turnId) || (recType === 'turn_context' && pTurn === turnId)) {
          sawStarted = true;
          inTurn = true;
        } else if (inTurn && recType === 'response_item' && pType === 'message' && String(p.role ?? '') === 'assistant') {
          const text = extractPartsText(p.content);
          if (text) assistantFallback = text;
        } else if (recType === 'event_msg' && pType === 'task_complete' && pTurn === turnId) {
          const msg = typeof p.last_agent_message === 'string' && p.last_agent_message.trim() ? p.last_agent_message : assistantFallback;
          if (msg.trim()) completedReply = msg;
          inTurn = false;
        } else if (
          recType === 'event_msg' &&
          pType === 'turn_aborted' &&
          (pTurn === turnId || (!pTurn && (pRoot === turnId || inTurn)))
        ) {
          abortedReason = typeof p.reason === 'string' && p.reason.trim() ? p.reason.trim() : 'interrupted';
          inTurn = false;
        } else if (inTurn && recType === 'event_msg' && pType === 'task_started' && pTurn && pTurn !== turnId) {
          inTurn = false;
        }
      }
      if (completedReply.trim()) {
        return {
          ...base,
          probeStatus: 'completed',
          reply: completedReply,
          sourcePath: rolloutPath,
          reason: `已只读核实 Codex 原会话 turn=${turnId} 正常完成 (task_complete)`,
        };
      }
      if (abortedReason) {
        return {
          ...base,
          probeStatus: 'aborted',
          abortedReason,
          sourcePath: rolloutPath,
          reason: `已只读核实 Codex 原会话 turn=${turnId} 存在明确 turn_aborted (${abortedReason})，无正常完成记录`,
        };
      }
      if (sawStarted) {
        return {
          ...base,
          probeStatus: 'running',
          sourcePath: rolloutPath,
          reason: `Codex 原会话 turn=${turnId} 已启动但尚未见到终态事件，结果不明（禁止自动重发）`,
        };
      }
      return {
        ...base,
        probeStatus: 'unknown',
        sourcePath: rolloutPath,
        reason: `Codex 原会话日志未找到 turn=${turnId} 的记录，结果不明（禁止自动重发）`,
      };
    } catch {
      return { ...base, probeStatus: 'unknown', sourcePath: rolloutPath, reason: '读取 Codex 原会话日志失败' };
    }
  }

  return {
    ...base,
    probeStatus: 'unsupported',
    reason: `工具 ${input.tool} 暂不支持节点自动只读对账`,
  };
}

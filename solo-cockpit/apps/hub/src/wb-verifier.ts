/**
 * WorkBuddy 目标原会话只读核验器（M47 / M50 V3 定稿实现）
 * --------------------------------------------------------------------
 * 铁律：
 * 1. 仅读取目标 sessionId 对应的单个 .jsonl 文件，严禁扫描其他无关会话日志；
 * 2. 仅核对派单时间（minTs）之后新增的完整 assistant 原文，避开任何接口层截断；
 * 3. 逐项核对 requestId、公开一次性核对码（verifyCode）、正文匹配与表决信号；
 * 4. _meta.baggage 中的 buddyId= 仅作旁证记录，绝不单独作为通过或失败依据。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DialogueSignal } from '@cockpit/contracts';

export interface VerifyWorkBuddyTargetJsonlInput {
  sessionId: string;
  wbConfigDir?: string;
  minTs: number;
  requestId: string;
  verifyCode: string;
  expectedContent?: string;
  expectedSignal?: DialogueSignal;
}

export interface VerifyWorkBuddyTargetJsonlResult {
  status: 'verified' | 'pending_verify';
  jsonlPath?: string;
  matchedMessageId?: string;
  matchedTs?: number;
  buddyIdCorroborated: boolean;
  reason: string;
}

export function resolveWorkBuddyProjectsDir(wbConfigDir?: string): string {
  const base = (wbConfigDir ?? process.env.WORKBUDDY_CONFIG_DIR ?? join(homedir(), '.workbuddy')).trim();
  return join(base, 'projects');
}

export function findTargetWorkBuddyJsonlPath(sessionId: string, wbConfigDir?: string): string | null {
  const sid = sessionId.trim();
  if (!sid || /[\\/:*?"<>|]/.test(sid)) return null;
  const projectsDir = resolveWorkBuddyProjectsDir(wbConfigDir);
  if (!existsSync(projectsDir)) return null;
  const targetFilename = `${sid}.jsonl`;
  try {
    for (const entry of readdirSync(projectsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const cand = join(projectsDir, entry.name, targetFilename);
      if (existsSync(cand)) return cand;
    }
  } catch {
    return null;
  }
  return null;
}

function extractFullAssistantText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const rec = block as Record<string, unknown>;
    if (rec.type !== undefined && rec.type !== 'text' && rec.type !== 'output_text') continue;
    if (typeof rec.text === 'string') {
      parts.push(rec.text);
    } else if (typeof rec.output_text === 'string') {
      parts.push(rec.output_text);
    }
  }
  return parts.join('\n');
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/** The two header lines and the final vote delimit the body, including its indentation and blank lines. */
export function parseWorkBuddyReply(
  text: string,
  requestId: string,
  verifyCode: string
): { content: string; signal: DialogueSignal } | undefined {
  const lines = normalizeLineEndings(text).split('\n');
  if (lines.at(-1) === '') lines.pop(); // The vote line may have a terminating newline.
  if (!requestId || !verifyCode || lines.length < 4 || lines[0] !== requestId || lines[1] !== verifyCode) {
    return undefined;
  }
  const vote = /^\[SIGNAL: (AGREE|ASK_PEER|ESCALATE)\]$/.exec(lines.at(-1)!);
  if (!vote) return undefined;
  const content = lines.slice(2, -1).join('\n');
  if (!content.trim()) return undefined;
  return { content, signal: vote[1] as DialogueSignal };
}

export function verifyWorkBuddyTargetJsonl(
  input: VerifyWorkBuddyTargetJsonlInput
): VerifyWorkBuddyTargetJsonlResult {
  const jsonlPath = findTargetWorkBuddyJsonlPath(input.sessionId, input.wbConfigDir);
  if (!jsonlPath) {
    return {
      status: 'pending_verify',
      buddyIdCorroborated: false,
      reason: `未找到目标 WorkBuddy 会话日志（${input.sessionId}.jsonl），保持待核对`,
    };
  }

  let rawText = '';
  try {
    const st = statSync(jsonlPath);
    if (st.size <= 0) {
      return {
        status: 'pending_verify',
        jsonlPath,
        buddyIdCorroborated: false,
        reason: '目标会话日志为空，保持待核对',
      };
    }
    rawText = readFileSync(jsonlPath, 'utf8');
  } catch (err) {
    return {
      status: 'pending_verify',
      jsonlPath,
      buddyIdCorroborated: false,
      reason: `读取目标会话日志失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const lines = rawText.split(/\r?\n/);
  const { requestId, verifyCode, minTs, expectedContent, expectedSignal } = input;
  if (!Number.isFinite(minTs) || !expectedContent || !expectedSignal) {
    return { status: 'pending_verify', jsonlPath, buddyIdCorroborated: false, reason: '派单时间、暂存正文或末行表决缺失，保持待核对' };
  }
  const stagedText = normalizeLineEndings(expectedContent);

  // 从末尾向前扫描派单后新增的完整 assistant 消息（不截断）
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line || !line.startsWith('{')) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (rec.type !== 'message' || rec.role !== 'assistant') continue;
    if (rec.status !== undefined && rec.status !== 'completed') continue;

    const rawTs = rec.timestamp;
    const ts =
      typeof rawTs === 'number' && Number.isFinite(rawTs)
        ? rawTs
        : typeof rawTs === 'string'
          ? Date.parse(rawTs)
          : NaN;
    if (!Number.isFinite(ts) || ts < minTs) continue;

    const fullText = extractFullAssistantText(rec.content);
    if (!fullText) continue;

    const reply = parseWorkBuddyReply(fullText, requestId, verifyCode);
    if (!reply || reply.signal !== expectedSignal) continue;
    // Older callers may have staged the entire receipt rather than only its body.
    if (reply.content !== stagedText && normalizeLineEndings(fullText) !== stagedText) continue;

    const metaObj = (rec._meta as Record<string, unknown> | undefined) ?? undefined;
    const baggage = typeof metaObj?.baggage === 'string' ? metaObj.baggage : '';
    const buddyIdCorroborated = baggage.includes('buddyId=');

    return {
      status: 'verified',
      jsonlPath,
      matchedMessageId: typeof rec.id === 'string' ? rec.id : undefined,
      matchedTs: ts,
      buddyIdCorroborated,
      reason: buddyIdCorroborated
        ? '目标会话派单后新增 assistant 原文已通过 requestId/核对码/正文/表决核验（buddyId 旁证一致）'
        : '目标会话派单后新增 assistant 原文已通过 requestId/核对码/正文/表决核验（无 buddyId 旁证）',
    };
  }

  return {
    status: 'pending_verify',
    jsonlPath,
    buddyIdCorroborated: false,
    reason: `目标日志中尚未找到请求 ${requestId} 的完整匹配回执，保持待核对`,
  };
}

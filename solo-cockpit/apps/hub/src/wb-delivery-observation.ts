import { readFileSync } from 'node:fs';
import { findTargetWorkBuddyJsonlPath } from './wb-verifier.js';

function userText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if ((block?.type === 'text' || block?.type === 'input_text') && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

/** A matching inbound message is evidence to keep waiting; its absence cannot authorize a resend. */
export function observeWorkBuddyInput(
  sessionId: string,
  wbConfigDir: string | undefined,
  minTs: number,
  requestId: string,
  verifyCode: string
): boolean {
  if (!requestId || !verifyCode || !Number.isFinite(minTs)) return false;
  const file = findTargetWorkBuddyJsonlPath(sessionId, wbConfigDir);
  if (!file) return false;
  let lines: string[];
  try {
    lines = readFileSync(file, 'utf8').split('\n');
  } catch {
    return false;
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line);
    } catch {
      continue; // The active writer may still be appending the last record.
    }
    if (record?.type !== 'message' || record.role !== 'user') continue;
    if (record.status !== undefined && record.status !== 'completed') continue;
    const ts = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : record.timestamp;
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts < minTs) continue;
    const tokens: string[] = userText(record.content).match(/[a-zA-Z0-9_-]+/g) ?? [];
    if (tokens.includes(requestId) && tokens.includes(verifyCode)) return true;
  }
  return false;
}

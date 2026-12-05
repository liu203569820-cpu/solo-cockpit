import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { findTargetWorkBuddyJsonlPath, resolveWorkBuddyProjectsDir } from './wb-verifier.js';

type Activity = 'busy' | 'idle' | 'unknown';

/** A transcript can still contain yesterday's final answer when the desktop starts a new run. */
function hostActivity(sessionId: string, wbConfigDir?: string): 'busy' | 'unknown' | 'inspect-log' {
  const path = join(resolveWorkBuddyProjectsDir(wbConfigDir), '..', 'workbuddy.db');
  if (!statSync(path, { throwIfNoEntry: false })) return 'inspect-log';
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare('SELECT status FROM sessions WHERE id=? AND deleted_at IS NULL').get(sessionId);
    switch (String(row?.status ?? '').toLowerCase()) {
      case 'running': case 'processing': case 'in_progress': case 'waiting_for_approval':
        return 'busy';
      case 'idle': case 'completed': case 'ready':
        return 'inspect-log';
      default:
        return 'unknown';
    }
  } finally {
    db.close();
  }
}

// undefined denotes one of the known metadata records that does not indicate turn activity.
function messageActivity(line: string, sessionId: string): Activity | undefined {
  const record = JSON.parse(line) as Record<string, unknown> | null;
  if (!record || (record.sessionId !== undefined && record.sessionId !== sessionId)) return 'unknown';
  switch (record.type) {
    case 'file-history-snapshot': case 'session-meta': case 'ai-title':
      return undefined;
    case 'reasoning': case 'function_call': case 'function_call_result':
      return 'busy';
    case 'message':
      if (record.role === 'user' || record.role === 'tool') return 'busy';
      if (record.role !== 'assistant') return 'unknown';
      if (record.status === 'incomplete' || record.status === 'in_progress') return 'busy';
      if (record.status !== 'completed') return 'unknown';
      if (typeof record.content === 'string') return record.content.trim() ? 'idle' : 'unknown';
      if (!Array.isArray(record.content)) return 'unknown';
      if (record.content.some(block => ['tool_use', 'tool_call', 'function_call'].includes(block?.type))) return 'busy';
      if (record.content.some(block => block?.type !== 'output_text' && block?.type !== 'text')) return 'unknown';
      return record.content.some(block => typeof block.text === 'string' && block.text.trim()) ? 'idle' : 'unknown';
    default:
      return 'unknown';
  }
}

function transcriptActivity(path: string, sessionId: string): Activity {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    // Read only the tail of long transcripts. Grow the window for long UTF-8 records or a metadata-only tail.
    for (let window = 8192; size > 0; window *= 2) {
      const bytes = Buffer.allocUnsafe(Math.min(window, size));
      const offset = size - bytes.length;
      if (readSync(fd, bytes, 0, bytes.length, offset) !== bytes.length) return 'unknown';
      const lines = bytes.toString('utf8').split('\n');
      const start = offset > 0 ? 1 : 0;
      for (let i = lines.length - 1; i >= start; i--) {
        if (!lines[i]!.trim()) continue;
        const activity = messageActivity(lines[i]!, sessionId);
        if (activity !== undefined) return activity;
      }
      if (offset === 0) break;
    }
    return 'unknown';
  } finally {
    closeSync(fd);
  }
}

export function readWorkBuddyActivity(sessionId: string, wbConfigDir?: string): Activity {
  try {
    const host = hostActivity(sessionId, wbConfigDir);
    if (host !== 'inspect-log') return host;
    const path = findTargetWorkBuddyJsonlPath(sessionId, wbConfigDir);
    return path ? transcriptActivity(path, sessionId) : 'unknown';
  } catch {
    // A locked database, partial trailing JSON record or unavailable log cannot establish idleness.
    return 'unknown';
  }
}

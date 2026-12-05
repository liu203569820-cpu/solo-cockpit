import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { readWorkBuddyActivity } from './wb-session-activity.js';

test('WB native activity: only a completed final text frees a session after manual input or tools', t => {
  const root = mkdtempSync(join(tmpdir(), 'wb-activity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionId = 'hello';
  const project = join(root, 'projects', 'desktop');
  mkdirSync(project, { recursive: true });
  const log = join(project, sessionId + '.jsonl');
  const read = () => readWorkBuddyActivity(sessionId, root);
  const append = (record: object) => appendFileSync(log, JSON.stringify({ sessionId, ...record }) + '\n');
  const final = { type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: 'Finished' }] };

  assert.equal(read(), 'unknown');
  append({ type: 'session-meta' });
  assert.equal(read(), 'unknown');
  append(final);
  append({ type: 'file-history-snapshot' });
  assert.equal(read(), 'idle');
  append({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Another question' }] });
  assert.equal(read(), 'busy');
  append({ ...final, status: 'incomplete' });
  assert.equal(read(), 'busy');
  for (const type of ['reasoning', 'function_call', 'function_call_result']) {
    append({ type });
    assert.equal(read(), 'busy', type);
  }
  append({ ...final, content: [{ type: 'output_text', text: 'Checking' }, { type: 'tool_use' }] });
  assert.equal(read(), 'busy');
  // A long final text may span the entire first read window and contain multibyte characters.
  append({ ...final, content: [{ type: 'output_text', text: '确认'.repeat(50_000) }] });
  assert.equal(read(), 'idle');
  appendFileSync(log, '{"type":"message"');
  assert.equal(read(), 'unknown');
  writeFileSync(log, JSON.stringify({ sessionId: 'another-session', ...final }) + '\n');
  assert.equal(read(), 'unknown');
});

test('WB native activity: workbuddy.db running state takes precedence over historical final text', t => {
  const root = mkdtempSync(join(tmpdir(), 'wb-host-activity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'projects', 'desktop');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'target.jsonl'), JSON.stringify({
    type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Past reply' }],
  }) + '\n');
  const db = new DatabaseSync(join(root, 'workbuddy.db'));
  try {
    db.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, deleted_at INTEGER); INSERT INTO sessions VALUES ('target','running',NULL)");
    assert.equal(readWorkBuddyActivity('target', root), 'busy');
    db.exec("UPDATE sessions SET status='completed'");
    assert.equal(readWorkBuddyActivity('target', root), 'idle');
    db.exec("UPDATE sessions SET deleted_at=1");
    assert.equal(readWorkBuddyActivity('target', root), 'unknown');
  } finally {
    db.close();
  }
});

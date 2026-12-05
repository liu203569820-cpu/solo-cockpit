import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { observeWorkBuddyInput } from './wb-delivery-observation.js';

test('WB delivery observation matches only complete fresh user input in the designated conversation', t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-wb-observation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'projects', 'test-project');
  mkdirSync(project, { recursive: true });
  const minTs = Date.now();
  const requestId = 'wbreq_fixture01';
  const verifyCode = 'CHK-320156';
  const text = `请求：${requestId}；公开核对码：${verifyCode}。`;
  const message = { type: 'message', role: 'user', timestamp: minTs, status: 'completed', content: text };
  const observe = () => observeWorkBuddyInput('target', root, minTs, requestId, verifyCode);
  const target = join(project, 'target.jsonl');
  writeFileSync(join(project, 'other.jsonl'), JSON.stringify(message) + '\n');
  assert.equal(observe(), false);
  for (const record of [
    { ...message, role: 'assistant' },
    { ...message, type: 'tool_result' },
    { ...message, status: 'incomplete' },
    { ...message, timestamp: minTs - 1 },
    { ...message, timestamp: undefined },
    { ...message, content: `x${requestId} ${verifyCode}` },
    { ...message, content: `${requestId} ${verifyCode}-extra` },
    { ...message, content: [{ type: 'thinking', text }] },
    { ...message, content: '', metadata: { requestId, verifyCode } },
  ]) {
    writeFileSync(target, JSON.stringify(record) + '\n');
    assert.equal(observe(), false);
  }
  writeFileSync(target, JSON.stringify(message).slice(0, -1));
  assert.equal(observe(), false);
  writeFileSync(target, JSON.stringify(message) + '\n');
  assert.equal(observe(), true);
  writeFileSync(target, JSON.stringify({ ...message, status: undefined, timestamp: new Date(minTs).toISOString(),
    content: [{ type: 'text', text: requestId }, { type: 'input_text', text: verifyCode }] }) + '\n{');
  assert.equal(observe(), true);
});

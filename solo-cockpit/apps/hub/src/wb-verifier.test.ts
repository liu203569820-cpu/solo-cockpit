import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { verifyWorkBuddyTargetJsonl, type VerifyWorkBuddyTargetJsonlInput } from './wb-verifier.js';

const requestId = 'wbreq_123';
const verifyCode = 'CHK-765432';
const signalLine = '[SIGNAL: AGREE]';
const dispatchTime = 1_800_000_000_000;
const stagedBody = '  if (ready) {\n    publish();\n  }  \n';
const envelope = (body: string) => [requestId, verifyCode, body, signalLine].join('\n');

function createFixture(t: TestContext) {
  const wbConfigDir = mkdtempSync(join(tmpdir(), 'wb-verifier-test-'));
  t.after(() => rmSync(wbConfigDir, { recursive: true, force: true }));
  const workspace = join(wbConfigDir, 'projects', 'fixture');
  mkdirSync(workspace, { recursive: true });
  const sessionId = 'target-session';
  const input: VerifyWorkBuddyTargetJsonlInput = {
    wbConfigDir, sessionId, minTs: dispatchTime, requestId, verifyCode,
    expectedContent: stagedBody, expectedSignal: 'AGREE',
  };
  return function verify(content: unknown, options: Partial<VerifyWorkBuddyTargetJsonlInput> = {},
    record: Record<string, unknown> = {}) {
    writeFileSync(join(workspace, sessionId + '.jsonl'), JSON.stringify({
      type: 'message', role: 'assistant', id: 'completed-reply', timestamp: dispatchTime + 3,
      content, ...record,
    }) + '\n', 'utf8');
    return verifyWorkBuddyTargetJsonl({ ...input, ...options });
  };
}

test('verifies the real desktop envelope and preserves every body character except line endings', (t) => {
  const verify = createFixture(t);
  const result = verify([{ type: 'text', text: envelope(stagedBody).replaceAll('\n', '\r\n') }]);
  assert.equal(result.status, 'verified');
  assert.equal(result.matchedMessageId, 'completed-reply');
  for (const changed of [stagedBody.trimStart(), stagedBody.trimEnd(),
    stagedBody.replace('    publish', '  publish'), stagedBody.replace('}  ', '}')]) {
    assert.equal(verify(envelope(changed)).status, 'pending_verify', JSON.stringify(changed));
  }
});

test('matches the entire staged body even if the first 24 characters agree', (t) => {
  const verify = createFixture(t);
  const common = 'The complete project verification report records the following decision: ';
  assert.equal(verify(envelope(common + 'declined'), { expectedContent: common + 'approved' }).status,
    'pending_verify');
});

test('requires exact request, public code and stand-alone terminal vote', (t) => {
  const verify = createFixture(t);
  const original = envelope(stagedBody);
  for (const changed of [
    original.replace(requestId, requestId + 'abc'),
    original.replace(verifyCode, verifyCode + '0'),
    original.replace(signalLine, 'AGREE'),
    original + '\npostscript',
    original.replace(signalLine, '[SIGNAL: ASK_PEER]'),
  ]) {
    assert.equal(verify(changed).status, 'pending_verify', JSON.stringify(changed));
  }
});

test('supports a fully staged envelope and matches signal-like lines inside the body literally', (t) => {
  const verify = createFixture(t);
  const body = 'Example:\n[SIGNAL: ESCALATE]\nEnd.';
  assert.equal(verify(envelope(body), { expectedContent: body }).status, 'verified');
  assert.equal(verify(envelope(body), { expectedContent: envelope(body) }).status, 'verified');
  assert.equal(verify(envelope(body.replace('ESCALATE', 'AGREE')), { expectedContent: body }).status,
    'pending_verify');
});

test('requires complete assistant text from the target session at or after dispatch', (t) => {
  const verify = createFixture(t);
  const content = envelope(stagedBody);
  for (const record of [{ timestamp: dispatchTime - 1 }, { timestamp: null }, { status: 'incomplete' },
    { role: 'user' }]) {
    assert.equal(verify(content, {}, record).status, 'pending_verify');
  }
  assert.equal(verify([{type: 'thinking', text: content}]).status, 'pending_verify');
  assert.equal(verify(content, { sessionId: 'different-session' }).status, 'pending_verify');
  assert.equal(verify(content, { expectedContent: undefined }).status, 'pending_verify');
  assert.equal(verify(content, { expectedSignal: undefined }).status, 'pending_verify');
});

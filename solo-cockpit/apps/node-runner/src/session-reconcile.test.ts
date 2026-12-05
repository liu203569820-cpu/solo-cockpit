import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { reconcileLocalSessionTurn } from './session-reconcile.js';

test('reconcileLocalSessionTurn: Codex rollout JSONL detects task_complete, turn_aborted, running, and fails closed on unknown', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cockpit-runner-reconcile-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sessionId = '01a22100-aaaa-bbbb-cccc-000000000001';
  const rollout = join(dir, `rollout-2026-11-28T08-00-00-${sessionId}.jsonl`);
  writeFileSync(
    rollout,
    [
      JSON.stringify({ type: 'session_meta', payload: { id: sessionId } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn_ok' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn_ok', last_agent_message: '已完成任务交付' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn_abort' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 'turn_abort', reason: 'interrupted' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn_live' } }),
    ].join('\n') + '\n',
    'utf8'
  );

  const ok = reconcileLocalSessionTurn({
    relayId: 'relay_ok',
    tool: 'codex',
    targetSessionId: sessionId,
    nativeRequestId: 'turn_ok',
    codexSessionsDir: dir,
  });
  assert.equal(ok.probeStatus, 'completed');
  assert.equal(ok.reply, '已完成任务交付');

  const aborted = reconcileLocalSessionTurn({
    relayId: 'relay_abort',
    tool: 'codex',
    targetSessionId: sessionId,
    nativeRequestId: 'turn_abort',
    codexSessionsDir: dir,
  });
  assert.equal(aborted.probeStatus, 'aborted');
  assert.equal(aborted.abortedReason, 'interrupted');

  const running = reconcileLocalSessionTurn({
    relayId: 'relay_live',
    tool: 'codex',
    targetSessionId: sessionId,
    nativeRequestId: 'turn_live',
    codexSessionsDir: dir,
  });
  assert.equal(running.probeStatus, 'running');

  const missingTurn = reconcileLocalSessionTurn({
    relayId: 'relay_unknown',
    tool: 'codex',
    targetSessionId: sessionId,
    nativeRequestId: 'turn_not_found',
    codexSessionsDir: dir,
  });
  assert.equal(missingTurn.probeStatus, 'unknown');
});

test('reconcileLocalSessionTurn: Antigravity Stop Hook receipt validates conversationId and flags ERROR as aborted', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cockpit-runner-anti-reconcile-'));
  mkdirSync(dir, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  writeFileSync(
    join(dir, 'dshreq_1001_ok.json'),
    JSON.stringify({
      requestId: 'dshreq_1001_ok',
      conversationId: 'conv-1',
      status: 'ok',
      fullyIdle: true,
      terminationReason: 'NO_TOOL_CALL',
      reply: 'Anti 正常完成回复',
    })
  );
  writeFileSync(
    join(dir, 'dshreq_1002_err.json'),
    JSON.stringify({
      requestId: 'dshreq_1002_err',
      conversationId: 'conv-1',
      status: 'error',
      fullyIdle: true,
      terminationReason: 'ERROR',
      error: 'transport error',
    })
  );

  const ok = reconcileLocalSessionTurn({
    relayId: 'r_ok',
    tool: 'antigravity',
    targetSessionId: 'conv-1',
    nativeRequestId: 'dshreq_1001_ok',
    antigravityReceiptsDir: dir,
  });
  assert.equal(ok.probeStatus, 'completed');
  assert.equal(ok.reply, 'Anti 正常完成回复');

  const mismatch = reconcileLocalSessionTurn({
    relayId: 'r_bad',
    tool: 'antigravity',
    targetSessionId: 'conv-other',
    nativeRequestId: 'dshreq_1001_ok',
    antigravityReceiptsDir: dir,
  });
  assert.equal(mismatch.probeStatus, 'unknown');

  const err = reconcileLocalSessionTurn({
    relayId: 'r_err',
    tool: 'antigravity',
    targetSessionId: 'conv-1',
    nativeRequestId: 'dshreq_1002_err',
    antigravityReceiptsDir: dir,
  });
  assert.equal(err.probeStatus, 'aborted');
  assert.equal(err.abortedReason, 'transport error');
});

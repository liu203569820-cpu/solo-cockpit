import assert from 'node:assert/strict';
import childProcess, { type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join, parse } from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { sendMessageToLocalToolSession } from './session-sender.js';
import { captureCodexSandboxRestore, resolveCodexTaskSandbox } from './codex-task-scope.js';

function fixture(t: TestContext, failure?: 'turn' | 'restore' | 'baseline', emitStarted = false) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'codex-task-scope-'));
  const originalCwd = join(dir, 'original-workspace');
  const writeRoot = join(dir, 'approved-workspace');
  mkdirSync(originalCwd);
  mkdirSync(writeRoot);
  const oldBin = process.env.COCKPIT_CODEX_BIN;
  const oldPath = process.env.PATH;
  if (process.platform === 'win32') process.env.COCKPIT_CODEX_BIN = process.execPath;
  else {
    writeFileSync(join(dir, 'codex'), '#!/bin/sh\n', { mode: 0o755 });
    process.env.PATH = [dir, oldPath].filter(Boolean).join(delimiter);
  }
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const environments = [
    { environmentId: 'local', cwd: originalCwd, runtimeWorkspaceRoots: [originalCwd] },
    { environmentId: 'secondary', cwd: originalCwd, runtimeWorkspaceRoots: [] },
  ];
  const progress: { phase: string; nativeRequestId?: string; targetSessionId?: string }[] = [];
  const spawn = t.mock.method(childProcess, 'spawn', (): ChildProcess => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true,
    });
    const emit = (message: unknown) => child.stdout.write(JSON.stringify(message) + '\n');
    child.stdin.on('data', (buffer: Buffer) => {
      const request = JSON.parse(String(buffer)) as { id?: number; method: string; params: Record<string, unknown> };
      calls.push(request);
      if (request.id === undefined) return;
      const threadId = request.method === 'thread/resume' ? request.params.threadId : 'new-thread';
      const result = request.method === 'thread/start' || request.method === 'thread/resume'
        ? { thread: { id: threadId, status: { type: 'idle' }, environments: failure === 'baseline' ? null : environments }, cwd: request.params.cwd ?? originalCwd,
          sandbox: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'on-request', model: 'test-model' }
        : request.method === 'turn/start' ? { turn: { id: 'test-turn' } } : {};
      queueMicrotask(() => {
        if ((failure === 'turn' && request.method === 'turn/start') || (failure === 'restore' && request.method === 'thread/settings/update')) {
          emit({ id: request.id, error: { code: -32000, message: 'Permission denied by native policy' } });
          return;
        }
        if (emitStarted && request.method === 'turn/start') emit({ method: 'turn/started', params: {
          threadId: request.params.threadId, turn: { id: 'test-turn' },
        } });
        emit({ id: request.id, result });
        if (request.method === 'turn/start') emit({ method: 'turn/completed', params: {
          threadId: request.params.threadId, turn: { id: 'test-turn', status: 'completed', items: [{ type: 'agentMessage', text: 'Fixture reply' }] },
        } });
      });
    });
    child.stdin.on('finish', () => child.emit('exit', 0, null));
    return child as unknown as ChildProcess;
  });
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
    if (oldBin === undefined) delete process.env.COCKPIT_CODEX_BIN;
    else process.env.COCKPIT_CODEX_BIN = oldBin;
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  });
  const send = (options: { roots?: string[]; sessionId?: string; relayId?: string }) => sendMessageToLocalToolSession({
    tool: 'codex', cwd: originalCwd, message: 'test message', allowFallback: false,
    sessionId: options.sessionId, relayId: options.relayId,
    onProgress: (phase, _detail, meta) => progress.push({ phase, ...meta }),
    ...('roots' in options ? { approvedCodexTaskScope: { taskId: 'st_fixture', writableRoots: options.roots, allowSandboxedCommands: true } } : {}),
  });
  return { originalCwd, writeRoot, environments, calls, progress, send, spawn };
}

test('approved Codex task replaces only the running turn policy and restores original session settings', async (t) => {
  const f = fixture(t, undefined, true);
  const result = await f.send({ roots: [f.writeRoot], sessionId: 'original-thread', relayId: 'relay-test' });
  assert.equal(result.sessionId, 'original-thread');
  assert.equal(result.resumedOriginal, true);
  assert.deepEqual(f.calls.find(call => call.method === 'thread/resume')?.params, { threadId: 'original-thread' });
  const turn = f.calls.find(call => call.method === 'turn/start')?.params;
  assert.equal(turn?.threadId, 'original-thread');
  assert.equal(turn?.cwd, f.writeRoot);
  assert.deepEqual(turn?.sandboxPolicy, {
    type: 'workspaceWrite', writableRoots: [f.writeRoot], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true,
  });
  assert.deepEqual(turn?.environments, [{ environmentId: 'local', cwd: f.writeRoot, runtimeWorkspaceRoots: [f.writeRoot] }]);
  assert.equal(turn?.approvalPolicy, 'never');
  const restored = f.calls.find(call => call.method === 'thread/settings/update')?.params;
  assert.deepEqual(restored, { threadId: 'original-thread', cwd: f.originalCwd, environments: f.environments,
    sandboxPolicy: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'on-request' });
  assert.equal(f.calls.filter(call => call.method === 'turn/start').length, 1);
  assert.equal(f.progress.filter(item => item.phase === 'accepted').length, 1);
});

test('unverifiable scoped baseline reports a proven pre-start rejection with zero submitted turns', async (t) => {
  const f = fixture(t, 'baseline');
  await assert.rejects(f.send({ roots: [f.writeRoot], sessionId: 'original-thread', relayId: 'relay-test' }), /^Error: \[CODEX_SCOPE_NOT_STARTED\]/);
  assert.equal(f.calls.filter(call => call.method === 'turn/start').length, 0);
  assert.equal(f.progress.filter(item => item.phase === 'accepted').length, 0);
});

test('worktree intersection never grants its parent checkout and commands require an explicit scope grant', (t) => {
  const f = fixture(t);
  const worktree = join(f.writeRoot, 'worktree');
  mkdirSync(worktree);
  const grant = { taskId: 'st_fixture', writableRoots: [f.writeRoot], worktreePath: worktree, allowSandboxedCommands: true };
  const scoped = resolveCodexTaskSandbox(grant, 'codex', 'relay-test', f.writeRoot);
  assert.equal(scoped?.cwd, worktree);
  assert.deepEqual(scoped?.sandboxPolicy.writableRoots, [worktree]);
  assert.throws(() => resolveCodexTaskSandbox({ ...grant, worktreePath: f.originalCwd }, 'codex', 'relay-test', f.writeRoot), /PERMISSION_DENIED/);
  assert.throws(() => resolveCodexTaskSandbox({ ...grant, allowSandboxedCommands: undefined }, 'codex', 'relay-test', f.writeRoot), /PERMISSION_DENIED/);
});

test('unknown or malformed native permissions cannot create a scoped turn', (t) => {
  const f = fixture(t);
  const valid = { cwd: f.originalCwd, approvalPolicy: 'on-request', sandbox: { type: 'readOnly', networkAccess: false },
    thread: { id: 'original-thread', status: { type: 'idle' }, environments: [] } };
  assert.deepEqual(captureCodexSandboxRestore('original-thread', valid).environments, []);
  for (const invalid of [
    { ...valid, approvalPolicy: 'anything' },
    { ...valid, sandbox: { type: 'readOnly' } },
    { ...valid, sandbox: { type: 'workspaceWrite', writableRoots: ['relative'], networkAccess: false, excludeSlashTmp: true, excludeTmpdirEnvVar: true } },
    { ...valid, thread: { ...valid.thread, status: { type: 'notLoaded' } } },
    { ...valid, thread: { ...valid.thread, environments: null } },
    { ...valid, thread: { ...valid.thread, environments: [{ environmentId: 'local', cwd: f.originalCwd }] } },
  ]) assert.throws(() => captureCodexSandboxRestore('original-thread', invalid), /PERMISSION_DENIED/);
});

test('ordinary Codex messages keep current policy and can start a new thread', async (t) => {
  const f = fixture(t);
  await f.send({ sessionId: 'ordinary-thread' });
  assert.equal(f.calls.find(call => call.method === 'turn/start')?.params.sandboxPolicy, undefined);
  assert.ok(!f.calls.some(call => call.method === 'thread/settings/update'));
  f.calls.length = 0;
  assert.equal((await f.send({})).sessionId, 'new-thread');
  assert.equal(f.calls.filter(call => call.method === 'thread/start').length, 1);
  assert.equal(f.calls.find(call => call.method === 'turn/start')?.params.sandboxPolicy, undefined);
});

test('scoped Codex delivery needs a bound original session before any native call', async (t) => {
  const f = fixture(t);
  for (const sessionId of [undefined, ' \t ']) {
    await assert.rejects(f.send({ roots: [f.writeRoot], relayId: 'relay-no-original', sessionId }),
      /^Error: \[CODEX_SCOPE_NOT_STARTED\]/);
  }
  assert.equal(f.spawn.mock.callCount(), 0);
  assert.deepEqual(f.calls, []);
});

test('invalid Codex task roots or missing dispatch context fail before native submission', async (t) => {
  const f = fixture(t);
  const alias = join(f.originalCwd, 'aliased-root');
  symlinkSync(f.writeRoot, alias, process.platform === 'win32' ? 'junction' : 'dir');
  for (const roots of [[], ['relative'], [parse(f.writeRoot).root], [join(f.writeRoot, 'missing')], [alias]]) {
    await assert.rejects(f.send({ roots, relayId: 'relay-bad' }), /PERMISSION_DENIED/);
  }
  await assert.rejects(f.send({ roots: [f.writeRoot] }), /PERMISSION_DENIED/);
  assert.equal(f.spawn.mock.callCount(), 0);
});

test('native policy refusal and unconfirmed restoration remain failures without retry', async (t) => {
  for (const failure of ['turn', 'restore'] as const) {
    await t.test(failure, async (subtest) => {
      const f = fixture(subtest, failure);
      await assert.rejects(f.send({ roots: [f.writeRoot], sessionId: 'original-thread', relayId: 'relay-test' }),
        failure === 'turn' ? /Permission denied by native policy/ : /NEEDS_REVIEW/);
      assert.equal(f.calls.filter(call => call.method === 'turn/start').length, 1);
      assert.equal(f.calls.filter(call => call.method === 'thread/settings/update').length, 1);
      assert.equal(f.spawn.mock.callCount(), 1);
      const accepted = f.progress.filter(item => item.phase === 'accepted');
      if (failure === 'restore') {
        // The fake server returns turn/start successfully without a turn/started notification.
        assert.deepEqual(accepted, [{ phase: 'accepted', nativeRequestId: 'test-turn', targetSessionId: 'original-thread' }]);
      } else {
        assert.deepEqual(accepted, []);
      }
    });
  }
});

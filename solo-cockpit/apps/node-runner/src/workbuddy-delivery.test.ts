import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { sendMessageToLocalToolSession } from './session-sender.js';

const sessionId = 'wb-test-original-session';
const request = 'wbreq-test-01';

function fixture(t: TestContext, program: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cockpit-wb-delivery-'));
  const script = join(dir, 'local-test-cli.cjs');
  const attemptsPath = join(dir, 'received.jsonl');
  // Simulate a CLI persisting its input before it reports a turn result.
  writeFileSync(script, [
    "const { appendFileSync } = require('node:fs');",
    `appendFileSync(${JSON.stringify(attemptsPath)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
    'const emit = event => console.log(JSON.stringify(event));',
    program,
  ].join('\n'));
  const oldBin = process.env.COCKPIT_WORKBUDDY_BIN;
  const oldConfig = process.env.WORKBUDDY_CONFIG_DIR;
  const oldFullBin = process.env.COCKPIT_WORKBUDDY_FULL_CLI_BIN;
  const oldCliConfig = process.env.CODEBUDDY_CONFIG_DIR;
  process.env.COCKPIT_WORKBUDDY_BIN = script;
  process.env.WORKBUDDY_CONFIG_DIR = dir;
  t.after(() => {
    if (oldBin === undefined) delete process.env.COCKPIT_WORKBUDDY_BIN;
    else process.env.COCKPIT_WORKBUDDY_BIN = oldBin;
    if (oldConfig === undefined) delete process.env.WORKBUDDY_CONFIG_DIR;
    else process.env.WORKBUDDY_CONFIG_DIR = oldConfig;
    if (oldFullBin === undefined) delete process.env.COCKPIT_WORKBUDDY_FULL_CLI_BIN;
    else process.env.COCKPIT_WORKBUDDY_FULL_CLI_BIN = oldFullBin;
    if (oldCliConfig === undefined) delete process.env.CODEBUDDY_CONFIG_DIR;
    else process.env.CODEBUDDY_CONFIG_DIR = oldCliConfig;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return {
    dir,
    script,
    sendFull: () => sendMessageToLocalToolSession({
      tool: 'workbuddy', sessionId, message: request, cwd: dir, workBuddyFullCli: true,
    }),
    send: (onProgress?: (phase: string) => void) => sendMessageToLocalToolSession({
      tool: 'workbuddy', sessionId, message: request, cwd: dir, onProgress,
    }),
    attempts: (): string[][] => existsSync(attemptsPath)
      ? readFileSync(attemptsPath, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
      : [],
  };
}

test('only a confirmed failure to launch is marked WB_NOT_STARTED', async t => {
  const cli = fixture(t, '');
  // A directory exists (the override is selected) but no OS can execute it.
  process.env.COCKPIT_WORKBUDDY_BIN = cli.dir;
  await assert.rejects(cli.send, { message: /^\[WB_NOT_STARTED\]/ });
  assert.deepEqual(cli.attempts(), []);
});

test('full CLI dispatch preserves CLI authentication namespace and resumes only the requested ID', async t => {
  const cli = fixture(t, [
    "const valid = process.env.CODEBUDDY_CONFIG_DIR === 'isolated-cli-config';",
    `emit({type:'result',session_id:${JSON.stringify(sessionId)},result:valid ? 'authenticated namespace' : 'wrong config'});`,
  ].join('\n'));
  process.env.COCKPIT_WORKBUDDY_FULL_CLI_BIN = cli.script;
  process.env.CODEBUDDY_CONFIG_DIR = 'isolated-cli-config';
  const result = await cli.sendFull();
  assert.equal(result.reply, 'authenticated namespace');
  assert.deepEqual(cli.attempts()[0]!.slice(-2), ['--resume', sessionId]);
});

test('an invalid explicit full CLI fails before dispatch without trying the working lite fixture', async t => {
  const cli = fixture(t, "emit({type:'result',session_id:'wrong',result:'wrong route'});");
  process.env.COCKPIT_WORKBUDDY_FULL_CLI_BIN = join(cli.dir, 'missing-codebuddy.exe');
  await assert.rejects(cli.sendFull, { message: /^\[WB_NOT_STARTED\]/ });
  assert.deepEqual(cli.attempts(), []);
});

test('the npm shim uses the official package bin as a direct Node script', async t => {
  const cli = fixture(t, '');
  const root = join(cli.dir, 'node_modules', '@tencent-ai', 'codebuddy-code');
  mkdirSync(join(root, 'bin'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@tencent-ai/codebuddy-code', bin: { codebuddy: 'bin/codebuddy' } }));
  writeFileSync(join(root, 'bin', 'codebuddy'), `#!/usr/bin/env node\nconsole.log(${JSON.stringify(JSON.stringify({
    type: 'result', session_id: sessionId, result: 'official package entry',
  }))});\n`);
  const wrapper = join(cli.dir, 'codebuddy.ps1');
  writeFileSync(wrapper, 'unused wrapper: do not execute');
  process.env.COCKPIT_WORKBUDDY_FULL_CLI_BIN = wrapper;
  assert.equal((await cli.sendFull()).reply, 'official package entry');
  assert.deepEqual(cli.attempts(), []);
});

test('post-start authentication failure retains a reviewable outcome and never resends the prompt', async t => {
  const cli = fixture(t, "emit({type:'result',is_error:true,result:'Authentication required'}); process.exitCode=1;");
  await assert.rejects(cli.send, { message: /^\[WB_AUTH_REQUIRED\].*投递待核对/ });
  const attempts = cli.attempts();
  assert.equal(attempts.length, 1);
  assert.ok(attempts[0]!.includes(request));
  assert.ok(attempts[0]!.includes(sessionId));
});

test('a launched CLI printing ENOENT or a timeout cannot trigger a fork or fresh delivery', async t => {
  const cli = fixture(t, "process.stderr.write('ENOENT: result file missing after execution timeout'); process.exitCode=1;");
  await assert.rejects(cli.send, { message: /^\[NEEDS_REVIEW\]/ });
  assert.equal(cli.attempts().length, 1);
});

test('a different session or a receipt without session identity cannot confirm resuming the original', async t => {
  for (const [name, identity] of [['different', 'another-session'], ['absent', undefined]] as const) {
    await t.test(name, async sub => {
      const event = { type: 'result', result: 'answer', session_id: identity };
      const cli = fixture(sub, `emit(${JSON.stringify(event)});`);
      await assert.rejects(cli.send, { message: /^\[NEEDS_REVIEW\]/ });
      assert.equal(cli.attempts().length, 1);
    });
  }
});

test('a partial answer followed by a crashed process is not a completed turn', async t => {
  const cli = fixture(t, [
    `emit({type:'system',session_id:${JSON.stringify(sessionId)}});`,
    "emit({type:'assistant',message:{content:[{type:'text',text:'partial answer'}]}});",
    'process.exitCode=1;',
  ].join('\n'));
  await assert.rejects(cli.send, { message: /^\[NEEDS_REVIEW\]/ });
  assert.equal(cli.attempts().length, 1);
});

test('an explicit failed receipt with no diagnostic text still fails after partial output', async t => {
  const cli = fixture(t, [
    "emit({type:'assistant',message:{content:[{type:'text',text:'partial answer'}]}});",
    `emit({type:'result',session_id:${JSON.stringify(sessionId)},is_error:true,errors:[]});`,
  ].join('\n'));
  await assert.rejects(cli.send, { message: /^\[NEEDS_REVIEW\]/ });
  assert.equal(cli.attempts().length, 1);
});

test('an actual reply timer expiring after receipt never starts another process', async t => {
  const cli = fixture(t, [
    "emit({type:'assistant',message:{content:[{type:'tool_use',name:'test-progress'}]}});",
    'setInterval(() => {}, 1000);',
  ].join('\n'));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let sent!: () => void;
  const running = new Promise<void>(resolve => { sent = resolve; });
  const delivery = cli.send(phase => { if (phase === 'tool') sent(); });
  const rejection = assert.rejects(delivery, { message: /^\[NEEDS_REVIEW\]/ });
  await running;
  t.mock.timers.runAll();
  await rejection;
  assert.equal(cli.attempts().length, 1);
});

test('a complete reply in the requested session preserves indentation', async t => {
  const body = '  line one\nline two  ';
  const cli = fixture(t, `emit(${JSON.stringify({ type: 'result', session_id: sessionId, result: body })});`);
  const result = await cli.send();
  assert.equal(result.sessionId, sessionId);
  assert.equal(result.resumedOriginal, true);
  assert.equal(result.reply, body);
  assert.equal(cli.attempts().length, 1);
});

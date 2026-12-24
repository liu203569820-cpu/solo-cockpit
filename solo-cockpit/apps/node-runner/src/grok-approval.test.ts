import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { sendMessageToLocalToolSession } from './session-sender.js';

function fakeAcp(t: TestContext, supportsAsk: boolean) {
  const cwd = mkdtempSync(join(tmpdir(), 'cockpit-acp-'));
  const bin = join(cwd, 'fake-acp.mjs');
  const priorCli = process.env.COCKPIT_CURSOR_AGENT_BIN;
  const priorProxy = process.env.HTTPS_PROXY;
  t.after(async () => {
    if (priorCli === undefined) delete process.env.COCKPIT_CURSOR_AGENT_BIN;
    else process.env.COCKPIT_CURSOR_AGENT_BIN = priorCli;
    if (priorProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = priorProxy;
    // Windows keeps the process working directory locked until the fixture exits.
    await rm(cwd, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  writeFileSync(bin, `
    import { createInterface } from 'node:readline';
    const send = (msg) => console.log(JSON.stringify({ jsonrpc: '2.0', ...msg }));
    let pending;
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, result, params } = JSON.parse(line);
      if (method === 'initialize') send({ id, result: {} });
      else if (method === 'session/new') send({ id, result: { sessionId: 'fixture' } });
      else if (method === 'session/set_mode') {
        if (${supportsAsk} && params.modeId === 'ask') send({ id, result: {} });
        else send({ id, error: { code: -32601, message: 'unavailable' } });
      } else if (method === 'session/prompt') {
        pending = id;
        send({ id: 'permission', method: 'session/request_permission',
          params: { options: [{ optionId: 'yes', kind: 'allow_always' }] } });
      } else if (id === 'permission') {
        send({ method: 'session/update',
          params: { update: { sessionUpdate: 'agent_message_chunk', text: result.outcome.outcome } } });
        send({ id: pending, result: { stopReason: 'end_turn' } });
      } else process.exit(1);
    }
  `);
  process.env.COCKPIT_CURSOR_AGENT_BIN = bin;
  process.env.HTTPS_PROXY = 'http://127.0.0.1:1';
  return cwd;
}

test('headless Grok ACP never grants permission, even if every offered option allows access', async t => {
  const cwd = fakeAcp(t, true);
  for (const readOnlyMode of [true, false]) {
    const result = await sendMessageToLocalToolSession({ tool: 'grok', cwd, message: 'fixture', readOnlyMode });
    assert.equal(result.reply, 'cancelled');
  }
});

test('read-only Grok ACP stops before prompting when ask mode is unavailable', async t => {
  const cwd = fakeAcp(t, false);
  const phases: string[] = [];
  await assert.rejects(sendMessageToLocalToolSession({
    tool: 'grok', cwd, message: 'fixture', readOnlyMode: true, onProgress: phase => phases.push(phase),
  }), /未确认只读 ask 模式/);
  assert.equal(phases.includes('accepted'), false);
});

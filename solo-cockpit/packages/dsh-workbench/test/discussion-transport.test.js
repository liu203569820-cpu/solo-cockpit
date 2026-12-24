import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import * as bridge from '../lib/index.js';

const roomUrl = 'http://local.test/api/rooms/test';
const headers = { 'x-cockpit-desktop-bridge': 'test-bridge', 'content-type': 'application/json' };

test('browser room chat binds the native target before one submission, even if that submission accepts and throws', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const dir = mkdtempSync(join(tmpdir(), 'dsh-room-bridge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'bootstrap'));
  writeFileSync(join(dir, 'bootstrap', 'local-credentials.json'), JSON.stringify({ desktopBridgeToken: 'test-bridge' }));
  let handler;
  const steps = [];
  const liveAgent = { followup: () => steps.push(['followup']) };
  let rejectBinding = false;
  let hangs = false;
  let receivedSignal;
  const deadline = new AbortController();
  const signalTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', (ms) => ms > 3000 ? deadline.signal : signalTimeout(ms));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, `${roomUrl}/claim-dsh-turn/target`);
    assert.equal(options.headers['x-cockpit-desktop-bridge'], 'test-bridge');
    const body = JSON.parse(options.body);
    steps.push(['bind', body.targetSessionId, body.claimKey, body.previousTargetSessionId]);
    return Response.json({}, { status: rejectBinding ? 409 : 200 });
  });
  bridge.apply({
    webServer: { register: (route) => { handler = route.handler; } },
    effect: (start) => { t.after(start()); },
    agents: {
      create: async ({ sessionId }) => { steps.push(['create', sessionId]); return { agent: liveAgent }; },
      get: (sid) => sid === 'selected' ? liveAgent : undefined,
    },
    get: (name) => name === 'sessionController' ? {
      prompt: async ({ sessionId }, signal) => {
        steps.push(['accepted', sessionId]);
        if (hangs) {
          receivedSignal = signal;
          deadline.abort(new Error('test deadline'));
          if (signal !== deadline.signal) throw new Error('missing test deadline');
          return new Promise(() => {});
        }
        throw new Error('native acknowledgement lost');
      },
    } : undefined,
  }, { dataDir: dir, hubUrl: 'http://local.test' });
  const call = async (body) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ cwd: dir, ...body }))]), {
      method: 'POST', url: '/api/solo-cockpit/dsh-chat', headers: { 'x-solo-cockpit-workbench': '1' },
    });
    const res = { writeHead: (status) => { res.status = status; }, end() {} };
    await handler(req, res, { principal: { kind: 'owner' }, signal: new AbortController().signal });
    return res.status;
  };

  const roomChat = { roomId: 'test', claimKey: 'claim', singleSubmission: true, message: '[ROOM_TURN:test:r1:rev1]\nPrompt' };
  assert.equal(await call(roomChat), 500);
  const sid = steps[0]?.[1];
  assert.ok(sid?.startsWith('session-'));
  assert.deepEqual(steps.splice(0), [['create', sid], ['bind', sid, 'claim', undefined], ['accepted', sid]]);
  assert.equal(await call({ ...roomChat, sessionId: 'selected' }), 500);
  assert.deepEqual(steps.splice(0), [['bind', 'selected', 'claim', undefined], ['accepted', 'selected']]);
  assert.equal(await call({ ...roomChat, previousTargetSessionId: 'selected' }), 500);
  const handoffSid = steps[0]?.[1];
  assert.notEqual(handoffSid, sid);
  assert.deepEqual(steps.splice(0), [['create', handoffSid], ['bind', handoffSid, 'claim', 'selected'], ['accepted', handoffSid]]);
  rejectBinding = true;
  assert.equal(await call({ ...roomChat, sessionId: 'selected' }), 500);
  assert.deepEqual(steps.splice(0), [['bind', 'selected', 'claim', undefined]]);
  assert.equal(await call({ sessionId: 'selected', message: 'manual chat' }), 200);
  assert.deepEqual(steps.splice(0), [['accepted', 'selected'], ['followup']]);
  rejectBinding = false;
  hangs = true;
  assert.equal(await call({ ...roomChat, sessionId: 'selected' }), 500);
  assert.equal(receivedSignal, deadline.signal);
  assert.deepEqual(steps, [['bind', 'selected', 'claim', undefined], ['accepted', 'selected']]);
});

test('a resume observer leaves capability mismatch for the fresh owner to hand off once', async () => {
  const mismatch = { error: { code: 'CAPABILITY_SNAPSHOT_MISMATCH' } };
  const replies = [];
  let handoffs = 0;
  async function run(mayHandoff) {
    const action = bridge.dshRoomReceiptAction(mismatch, mayHandoff, true);
    if (action === 'pending') return;
    if (action === 'post') replies.push('old-session');
    else {
      handoffs++;
      await Promise.resolve();
      const receipt = { reply: { text: 'new-session' } };
      if (bridge.dshRoomReceiptAction(receipt, false, true) === 'post') replies.push(receipt.reply.text);
    }
  }
  await Promise.all([run(true), run(false)]);
  assert.equal(handoffs, 1);
  assert.deepEqual(replies, ['new-session']);
  assert.equal(bridge.dshRoomReceiptAction(mismatch, false, false), 'post');
});

test('an inconclusive native poll cannot create an ordinary writeback and a late exact reply can', () => {
  const anchor = '[ROOM_TURN:test:r1:rev1]';
  const messages = [{ role: 'user', text: anchor, turnState: 'pending' }];
  assert.equal(bridge.readDshRoomReceipt({ messages, isRunning: false }, anchor), null);
  messages.push({ role: 'assistant', text: 'partial' });
  assert.equal(bridge.readDshRoomReceipt({ messages, isRunning: false }, anchor), null);
  messages[0].turnState = 'finished';
  messages.push({ role: 'assistant', text: 'late native reply' });
  assert.equal(bridge.readDshRoomReceipt({ messages, isRunning: false }, anchor)?.reply.text, 'late native reply');
  messages[0] = { role: 'user', text: anchor, turnState: 'failed', turnError: { code: 'FAILED' } };
  assert.equal(bridge.readDshRoomReceipt({ messages, isRunning: false }, anchor)?.error.code, 'FAILED');
  const user = { type: 'user/message', data: { content: [{ type: 'text', text: ` ${anchor}` }] } };
  const assistant = { type: 'assistant/message', data: { content: [{ type: 'text', text: 'other reply' }] } };
  const end = { type: 'turn/end', data: { reason: { kind: 'completed' } } };
  assert.equal(bridge.readDshRoomReceipt(bridge.extractMessagesFromDshEvents([user, assistant, end]), anchor), null);
});

function nativeTurnWithTimeContext(anchor, reply) {
  return [
    { seq: 44, type: 'turn/start', data: { turn: 4 } },
    { seq: 46, type: 'step/start', data: { turn: 4, step: 1 } },
    { seq: 47, type: 'user/message', data: {
      id: 'anchor-user', role: 'user', source: { kind: 'user', rpcId: 'request-id' },
      content: [{ type: 'text', text: `${anchor}\nTest prompt` }],
    } },
    { seq: 48, type: 'user/message', data: {
      id: 'runtime-context', role: 'user', source: { kind: 'time-context' },
      content: [{ type: 'text', text: 'Runtime time context' }],
    } },
    { seq: 49, type: 'session-log-deepseek/delivery-accepted', data: { throughSeq: 48 } },
    { seq: 50, type: 'assistant/message', data: {
      turn: 4, step: 1, message: { id: 'native-reply', role: 'assistant', source: { kind: 'model' },
        content: [{ type: 'text', text: reply }] },
    } },
    { seq: 51, type: 'step/end', data: { turn: 4, step: 1 } },
    { seq: 52, type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } },
  ];
}

test('DSH time context does not detach the terminal reply from the submitted discussion anchor', () => {
  const anchor = '[ROOM_TURN:test:r1:rev1]';
  const events = nativeTurnWithTimeContext(anchor, 'Verified native reply');
  const live = bridge.extractMessagesFromDshEvents(events);
  assert.equal(live.messages.find(message => message.id === 'anchor-user')?.turnState, 'finished');
  assert.equal(bridge.readDshRoomReceipt(live, anchor)?.reply.id, 'native-reply');
});

test('DSH Turn-1 runtime-context and skill-catalog injections do not detach the anchored reply', () => {
  const anchor = '[ROOM_BRAIN:br_turn1_test]';
  const events = [
    { seq: 5, type: 'turn/start', data: { turn: 1 } },
    { seq: 9, type: 'user/message', data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: `${anchor}\n进度汇报` }] } },
    { seq: 10, type: 'user/message', data: { id: 'u2', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '<system-reminder>cwd</system-reminder>' }] } },
    { seq: 11, type: 'user/message', data: { id: 'u3', source: { kind: 'skill-catalog' }, content: [{ type: 'text', text: '<system-reminder>skills</system-reminder>' }] } },
    { seq: 12, type: 'user/message', data: { id: 'u4', source: { kind: 'time-context' }, content: [{ type: 'text', text: 'Time sampled...' }] } },
    { seq: 17, type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'reasoning', text: 'thinking' }, { type: 'text', text: '主脑实测完整回复' }] } } },
    { seq: 19, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const live = bridge.extractMessagesFromDshEvents(events);
  assert.equal(live.messages.filter(m => m.role === 'user').length, 1);
  assert.equal(live.messages[0]?.turnState, 'finished');
  assert.equal(bridge.readDshRoomReceipt(live, anchor)?.reply?.text, '主脑实测完整回复');
});

test('another genuine user message in the same native step still bounds the anchor', () => {
  const anchor = '[ROOM_TURN:test:r1:rev1]';
  const events = nativeTurnWithTimeContext(anchor, 'Reply to the other user input');
  events[3] = { seq: 48, type: 'user/message', data: {
    id: 'next-user', role: 'user', source: { kind: 'user', rpcId: 'other-request' },
    content: [{ type: 'text', text: 'Another real input' }],
  } };
  const live = bridge.extractMessagesFromDshEvents(events);
  assert.equal(live.messages.find(message => message.id === 'next-user')?.turnState, 'finished');
  assert.equal(bridge.readDshRoomReceipt(live, anchor), null);
});

test('a claimed DSH host summary reconciles through injected time context without another submission', async () => {
  const rawSummary = '标题：测试\n已决定：采纳\n分歧：无\n下一步：核对交付';
  const live = bridge.extractMessagesFromDshEvents(nativeTurnWithTimeContext('[ROOM_SUMMARY:req-1]', rawSummary));
  const completions = [];
  const pending = { pending: true, claimed: true, requestId: 'req-1', hostRunId: 'host',
    prompt: 'Test prompt', targetSessionId: 'original-session' };
  const args = {
    roomUrl, headers, hostRunId: 'host', sessionId: 'original-session', requests: new Map(),
    inspect: async () => live,
    send: async () => assert.fail('A durable claim must not cause another model submission'),
    fetchImpl: async (url, options) => {
      if (url.endsWith('/claim')) return Response.json({ ...pending, claimed: false, resumeOnly: true });
      if (url.endsWith('/complete')) {
        completions.push(JSON.parse(options.body));
        return Response.json({ committed: true });
      }
      return Response.json(pending);
    },
  };
  await bridge.driveDshHostSummary(args);
  await bridge.driveDshHostSummary(args);
  assert.deepEqual(completions, [{ requestId: 'req-1', rawSummary }]);
});

test('DSH accepts only a valid authoritative prompt and a positively acknowledged turn claim', async () => {
  assert.equal(typeof bridge.loadClaimedDshDialoguePrompt, 'function');
  const prompt = '原文。'.repeat(280) + '末尾证据';
  const scenarios = [
    { promptStatus: 401, promptBody: { prompt }, claimStatus: 200, claimBody: { claimed: true }, expected: null, calls: 1 },
    { promptStatus: 200, promptBody: {}, claimStatus: 200, claimBody: { claimed: true }, expected: null, calls: 1 },
    { promptStatus: 200, promptBody: { prompt }, claimStatus: 503, claimBody: { claimed: true }, expected: null, calls: 2 },
    { promptStatus: 200, promptBody: { prompt }, claimStatus: 200, claimBody: {}, expected: null, calls: 2 },
    { promptStatus: 200, promptBody: { prompt }, claimStatus: 200, claimBody: { claimed: 'true' }, expected: null, calls: 2 },
    { promptStatus: 200, promptBody: { prompt }, claimStatus: 200, claimBody: { claimed: false }, expected: null, calls: 2 },
    { promptStatus: 200, promptBody: { prompt }, claimStatus: 200, claimBody: { claimed: true, claimKey: 'turn-claim' }, expected: { prompt, claimKey: 'turn-claim', resumeOnly: false, targetSessionId: undefined }, calls: 2 },
    { promptStatus: 200, promptBody: { prompt }, claimStatus: 200, claimBody: { claimed: false, resumeOnly: true, claimKey: 'turn-claim', targetSessionId: 'original' }, expected: { prompt, claimKey: 'turn-claim', resumeOnly: true, targetSessionId: 'original' }, calls: 2 },
  ];
  for (const sample of scenarios) {
    const calls = [];
    const actual = await bridge.loadClaimedDshDialoguePrompt({
      roomUrl, headers, speakerRunId: 'speaker', revision: 8,
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        if (options.method === 'POST') return Response.json(sample.claimBody, { status: sample.claimStatus });
        return Response.json(sample.promptBody, { status: sample.promptStatus });
      },
    });
    assert.deepEqual(actual, sample.expected);
    assert.equal(calls.length, sample.calls);
    assert.equal(calls[0].options.headers['x-cockpit-desktop-bridge'], 'test-bridge');
    const query = new URL(calls[0].url).searchParams;
    assert.equal(query.get('speakerRunId'), 'speaker');
    assert.equal(query.get('revision'), '8');
  }
});

test('a resumed ordinary turn may reconcile only the persisted target with an exact native anchor', async () => {
  assert.equal(typeof bridge.prepareClaimedDshDialogue, 'function');
  const request = {
    claim: { resumeOnly: true, claimKey: 'turn-claim', targetSessionId: 'persisted' },
    preferredSessionId: 'different-session', anchor: '[ROOM_TURN:room:r1:rev1]',
    send: async () => assert.fail('恢复中的轮次不可再次投递'),
    recordTarget: async () => assert.fail('恢复中的轮次无需重绑目标'),
  };
  const unrelated = await bridge.prepareClaimedDshDialogue({
    ...request,
    inspect: async (sessionId) => {
      assert.equal(sessionId, 'persisted');
      return { messages: [{ role: 'user', text: '正文引用\n[ROOM_TURN:room:r1:rev1]' }], isRunning: false };
    },
  });
  assert.equal(unrelated, null);
  const related = await bridge.prepareClaimedDshDialogue({
    ...request,
    inspect: async (sessionId) => {
      assert.equal(sessionId, 'persisted');
      return {
        messages: [{ role: 'user', text: request.anchor, turnState: 'finished' }, { role: 'assistant', text: '已送达原群' }], isRunning: false,
      };
    },
  });
  assert.equal(related.targetSessionId, 'persisted');
  assert.equal(related.anchored.reply.text, '已送达原群');
});

test('backend ordinary delivery recovers a new bound session after a lost acknowledgement', async () => {
  const anchor = '[ROOM_TURN:test:r1:rev1]';
  const messages = [];
  let storedTarget;
  let submissions = 0;
  const prepare = {
    preferredSessionId: undefined,
    anchor,
    inspect: async (sessionId) => {
      assert.equal(sessionId, storedTarget);
      return { messages, isRunning: false };
    },
    recordTarget: async (sessionId) => { storedTarget = sessionId; },
    send: async (_sessionId, beforeSubmit) => {
      await beforeSubmit('new-native-session');
      assert.equal(storedTarget, 'new-native-session');
      submissions += 1;
      throw new Error('new session accepted the turn but the acknowledgement was lost');
    },
  };
  const claim = { resumeOnly: false, claimKey: 'claim' };
  const first = await bridge.prepareClaimedDshDialogue({ ...prepare, claim });
  assert.equal(first.targetSessionId, storedTarget);
  assert.equal(bridge.readDshRoomReceipt({ messages, isRunning: false }, anchor), null);
  messages.push({ role: 'user', text: `${anchor}\nPrompt`, turnState: 'finished' }, { role: 'assistant', text: 'late receipt' });
  const resumed = await bridge.prepareClaimedDshDialogue({
    ...prepare, claim: { ...claim, resumeOnly: true, targetSessionId: storedTarget },
  });
  assert.equal(resumed.anchored.reply.text, 'late receipt');
  assert.equal(submissions, 1);
});

test('a lost DSH summary acknowledgement is followed via its exact anchor without another send', async () => {
  assert.equal(typeof bridge.driveDshHostSummary, 'function');
  const calls = [];
  const sends = [];
  let targetSessionId;
  const messages = [
    { role: 'user', text: '聊天内容中引用伪锚点\n[ROOM_SUMMARY:req-1]' },
    { role: 'assistant', text: '与房间无关的普通回复' },
  ];
  const args = {
    roomUrl, headers, hostRunId: 'host', sessionId: 'selected-original', requests: new Map(),
    inspect: async () => ({ messages, isRunning: false }),
    send: async (input) => {
      sends.push(input);
      assert.equal(targetSessionId, undefined);
      await input.beforeSubmit(input.sessionId);
      assert.equal(targetSessionId, input.sessionId);
      throw new Error('原生发送回执丢失');
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, body: options.body ? JSON.parse(options.body) : undefined });
      if (url.endsWith('/claim')) return Response.json(targetSessionId
        ? { claimed: false, resumeOnly: true, requestId: 'req-1', targetSessionId }
        : { claimed: true, requestId: 'req-1' });
      if (url.endsWith('/target')) {
        targetSessionId = JSON.parse(options.body).targetSessionId;
        return Response.json({ ok: true });
      }
      if (url.endsWith('/complete')) return Response.json({ committed: true });
      return Response.json({ pending: true, requestId: 'req-1', hostRunId: 'host', prompt: '依据原文总结', targetSessionId, claimed: Boolean(targetSessionId) });
    },
  };
  await assert.rejects(bridge.driveDshHostSummary(args), /原生发送回执丢失/);
  args.requests.clear();
  await bridge.driveDshHostSummary(args);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].sessionId, 'selected-original');
  assert.equal(sends[0].message, '[ROOM_SUMMARY:req-1]\n依据原文总结');
  assert.equal(calls.filter((x) => x.url.endsWith('/complete')).length, 0);

  messages.push(
    { role: 'user', text: '[ROOM_SUMMARY:req-1]\n依据原文总结', turnState: 'finished' },
    { role: 'assistant', text: '已核对证据的主持总结。' },
    { role: 'user', text: '普通话题' },
    { role: 'assistant', text: '下一个话题的回答' },
  );
  await bridge.driveDshHostSummary(args);
  await bridge.driveDshHostSummary(args);
  assert.equal(sends.length, 1);
  assert.equal(calls.filter((x) => x.url.endsWith('/claim')).length, 2);
  assert.equal(calls.filter((x) => x.url.endsWith('/target')).length, 1);
  assert.deepEqual(calls.filter((x) => x.url.endsWith('/complete')).map((x) => x.body), [
    { requestId: 'req-1', rawSummary: '已核对证据的主持总结。' },
  ]);
});

test('DSH summary does not send on a denied or mismatched claim or while the original session is busy', async () => {
  assert.equal(typeof bridge.driveDshHostSummary, 'function');
  for (const sample of [
    { running: true, status: 200, claim: { claimed: true, requestId: 'req-1' }, claims: 0 },
    { running: false, status: 503, claim: { claimed: true, requestId: 'req-1' }, claims: 1 },
    { running: false, status: 200, claim: { claimed: false, requestId: 'req-1' }, claims: 1 },
    { running: false, status: 200, claim: { claimed: true, requestId: 'req-2' }, claims: 1 },
  ]) {
    let claimCalls = 0;
    await bridge.driveDshHostSummary({
      roomUrl, headers, hostRunId: 'host', sessionId: 'selected-original', requests: new Map(),
      inspect: async () => ({ messages: [], isRunning: sample.running }),
      send: async () => assert.fail('不应向原会话发起调用'),
      fetchImpl: async (url) => {
        if (url.endsWith('/claim')) {
          claimCalls += 1;
          return Response.json(sample.claim, { status: sample.status });
        }
        return Response.json({ pending: true, requestId: 'req-1', hostRunId: 'host', prompt: '依据原文总结' });
      },
    });
    assert.equal(claimCalls, sample.claims);
  }
});

test('a restarted bridge reconciles a server-claimed summary without starting a fresh native call', async () => {
  assert.equal(typeof bridge.driveDshHostSummary, 'function');
  const messages = [];
  const completions = [];
  const args = {
    roomUrl, headers, hostRunId: 'host', sessionId: 'selected-original', requests: new Map(),
    inspect: async () => ({ messages, isRunning: false }),
    send: async () => assert.fail('恢复旧认领时不能新发'),
    fetchImpl: async (url, options) => {
      if (url.endsWith('/claim')) return Response.json({ claimed: false, resumeOnly: true, requestId: 'req-1' });
      if (url.endsWith('/complete')) {
        completions.push(JSON.parse(options.body));
        return Response.json({ committed: true });
      }
      return Response.json({ pending: true, claimed: true, requestId: 'req-1', hostRunId: 'host', prompt: '继续核对' });
    },
  };
  await bridge.driveDshHostSummary(args);
  assert.deepEqual(completions, []);
  messages.push(
    { role: 'user', text: '[ROOM_SUMMARY:req-1]\n继续核对', turnState: 'finished' },
    { role: 'assistant', text: '恢复收到的总结' },
  );
  await bridge.driveDshHostSummary(args);
  assert.deepEqual(completions, [{ requestId: 'req-1', rawSummary: '恢复收到的总结' }]);
});

test('partial assistant text in a failed summary turn remains uncommittable after a later native turn', async () => {
  const message = (role, text) => ({ type: `${role}/message`, data: { content: [{ type: 'text', text }] } });
  const live = bridge.extractMessagesFromDshEvents([
    message('user', '[ROOM_SUMMARY:req-1]\n原文'),
    message('assistant', '旧回合未完成草稿'),
    { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'STOPPED' } } } },
    message('user', '另一个话题'),
    message('assistant', '另一个回复'),
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ]);
  await bridge.driveDshHostSummary({
    roomUrl, headers, hostRunId: 'host', sessionId: 'selected-original', requests: new Map(),
    inspect: async () => live,
    send: async () => assert.fail('同一个原生锚点不能重发'),
    fetchImpl: async (url) => {
      if (url.endsWith('/complete')) assert.fail('发生错误的回合不能回传其未完成草稿');
      if (url.endsWith('/claim')) return Response.json({ claimed: false, resumeOnly: true, requestId: 'req-1' });
      return Response.json({ pending: true, claimed: true, requestId: 'req-1', hostRunId: 'host', prompt: '原文' });
    },
  });
});

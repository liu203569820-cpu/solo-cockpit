import assert from 'node:assert/strict';
import test from 'node:test';
import { dshRoomReceiptAction, fetchDshChatResponse, inspectDshRoomTurn } from '../src/core/dsh-room-turn.ts';

const anchor = '[ROOM_TURN:room:r2:rev7]';
const user = (text: string, turnState?: 'pending' | 'failed' | 'finished') =>
  ({ role: 'user' as const, text, turnState });
const assistant = (text: string) => ({ role: 'assistant' as const, text });

test('room receipt needs the exact first-line marker and a finished native user turn', () => {
  const inspect = (messages: Parameters<typeof inspectDshRoomTurn>[2]['messages']) =>
    inspectDshRoomTurn('native', anchor, { sessionId: 'native', messages });
  for (const start of [user(`quoted\n${anchor}`, 'finished'), user(`prefix ${anchor}`, 'finished'),
    user(`${anchor} suffix`, 'finished'), user(anchor), user(anchor, 'pending')]) {
    assert.equal(inspect([start, assistant('partial')]).reply, undefined);
  }
  const terminalError = { code: 'STOPPED', message: 'native turn failed' };
  const later = [user('unrelated', 'finished'), assistant('unrelated reply')];
  const failed = inspect([{ ...user(anchor, 'failed'), turnError: terminalError }, assistant('failed partial'), ...later]);
  assert.equal(failed.reply, undefined);
  assert.deepEqual(failed.error, terminalError);
  const reply = assistant('verified reply');
  assert.deepEqual(inspect([user(`${anchor}\r\nPrompt`, 'finished'), reply, ...later]),
    { expectedMinSeq: 2, seq: 2, reply });
  assert.deepEqual(inspectDshRoomTurn('wrong', anchor, { sessionId: 'native', messages: [user(anchor, 'finished'), reply] }), {});
});

test('browser room fetch has a deadline and submits once even when no acknowledgement arrives', async (t) => {
  const deadline = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  let submissions = 0;
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    submissions++;
    if (!request.signal) return Response.json({ ok: true });
    return new Promise((_resolve, reject) => {
      request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
      deadline.abort(new Error('test deadline'));
    });
  });
  await assert.rejects(fetchDshChatResponse('/dsh-chat', { method: 'POST' }, true), /test deadline/);
  assert.equal(submissions, 1);
  assert.equal((await fetchDshChatResponse('/dsh-chat', { method: 'POST' }, false)).ok, true);
  assert.equal(submissions, 2);
});

test('browser observer does not post a capability mismatch reserved for the handoff owner', () => {
  const mismatch = { error: { code: 'CAPABILITY_SNAPSHOT_MISMATCH' } };
  assert.equal(dshRoomReceiptAction(mismatch, false, true), 'pending');
  assert.equal(dshRoomReceiptAction(mismatch, true, true), 'handoff');
  assert.equal(dshRoomReceiptAction(mismatch, false, false), 'post');
});

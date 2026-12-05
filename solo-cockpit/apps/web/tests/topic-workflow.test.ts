import assert from 'node:assert/strict';
import test from 'node:test';
import type { RoomRecord, StudioDivisionDraft, StudioGroupRecord } from '@cockpit/contracts';
import { createSingleFlight, describeTopicWorkflow, groupTopicRooms, isTopicSyncEvent } from '../src/core/topic-workflow.ts';
import type { TopicRoomExtras } from '../src/core/topic-workflow.ts';

type TopicRoom = Pick<RoomRecord, 'status' | 'activeGroupId' | 'hostTerm'> & TopicRoomExtras;
const room = (status: TopicRoom['status'], extra: Partial<TopicRoom> = {}): TopicRoom => ({ status, ...extra });
const group = (groupId: string, status: StudioGroupRecord['status'], createdAt = 1) =>
  ({ groupId, status, createdAt }) as StudioGroupRecord;
const draft = (hostTerm: number, status: StudioDivisionDraft['status'] = 'pending_review') =>
  ({ hostTerm, status }) as StudioDivisionDraft;

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test('pausing or closing discussion does not prove delivery', () => {
  for (const status of ['paused', 'pause_pending', 'closed'] as const) {
    const view = describeTopicWorkflow(room(status));
    assert.equal(view.delivered, false, status);
    assert.notEqual(view.step, 3, status);
    assert.equal(view.paused, status !== 'closed', status);
  }
});

test('a previous integrated group cannot complete the active group', () => {
  const view = describeTopicWorkflow(room('executing', { activeGroupId: 'current' }), [
    group('previous', 'integrated', 100),
    group('current', 'active', 1),
  ]);
  assert.equal(view.delivered, false);
  assert.equal(view.step, 2);
});

test('an unresolved active group must not fall back to an old integrated group', () => {
  const view = describeTopicWorkflow(room('executing', { activeGroupId: 'missing' }), [group('old', 'integrated')]);
  assert.equal(view.delivered, false);
  assert.equal(view.step, 2);
});

test('the current integrated group is delivery, even after the topic closes', () => {
  const view = describeTopicWorkflow(room('closed', { activeGroupId: 'current' }), [
    group('current', 'integrated'),
    group('newer', 'active', 100),
  ], [], true);
  assert.equal(view.delivered, true);
  assert.equal(view.step, 3);
  assert.equal(view.label, '交付');
});

test('only a pending draft from the current host term requests confirmation', () => {
  const topic = room('active', { hostTerm: 2 });
  assert.equal(describeTopicWorkflow(topic, [], [draft(1)]).step, 0);
  assert.equal(describeTopicWorkflow(topic, [], [draft(2, 'approved')]).step, 0);
  const current = describeTopicWorkflow(topic, [], [draft(1), draft(2)]);
  assert.equal(current.step, 1);
  assert.equal(current.label, '确认分工');
  assert.equal(describeTopicWorkflow(room('active'), [], [draft(1)]).step, 1);
});

test('execution without a passed integration stays in execution collaboration', () => {
  for (const topic of [room('executing'), room('paused', { activeGroupId: 'current' })]) {
    const view = describeTopicWorkflow(topic, [group('current', 'active')]);
    assert.equal(view.step, 2);
    assert.equal(view.label, '执行协作');
    assert.equal(view.delivered, false);
  }
});

test('topics share a team while legacy rooms remain distinct even with matching titles', () => {
  const topics = [
    { roomId: 'topic-a', topic: '需求讨论', teamGroupId: 'team', teamGroupName: '交付团队' },
    { roomId: 'legacy-a', topic: '旧话题' },
    { roomId: 'topic-b', topic: '联调验证', teamGroupId: 'team', teamGroupName: '交付团队' },
    { roomId: 'legacy-b', topic: '旧话题' },
  ];
  const teams = groupTopicRooms(topics);
  assert.equal(teams.length, 3);
  assert.equal(teams[0].id, 'team');
  assert.equal(teams[0].label, '交付团队');
  assert.deepEqual(teams[0].rooms.map((topic) => topic.roomId), ['topic-a', 'topic-b']);
  assert.deepEqual(teams.slice(1).map((team) => team.rooms.map((topic) => topic.roomId)), [['legacy-a'], ['legacy-b']]);
});

test('topic pause is visible even while the native execution status remains executing', () => {
  const view = describeTopicWorkflow(room('executing', { topicPaused: true, activeGroupId: 'current' }), [group('current', 'active')]);
  assert.equal(view.paused, true);
  assert.equal(view.step, 2);
  assert.equal(view.delivered, false);
  assert.match(view.notice, /已暂停/);
});

test('withdrawal closes future dispatch without claiming delivery or rollback', () => {
  const view = describeTopicWorkflow(room('closed', { topicWithdrawn: true }));
  assert.equal(view.delivered, false);
  assert.notEqual(view.step, 3);
  assert.match(view.notice, /已撤回/);
  assert.match(view.notice, /投递已停止/);
  assert.match(view.notice, /不自动回滚/);
});

test('a delivered topic stage alone cannot substitute for an integration record', () => {
  const view = describeTopicWorkflow(room('closed', { topicStage: 'delivered' }));
  assert.equal(view.delivered, false);
  assert.notEqual(view.step, 3);
});

test('business events invalidate topic state while live traces do not', () => {
  for (const kind of ['room.status', 'room.turn', 'studio.task', 'approval.decided', 'run.completed']) {
    assert.equal(isTopicSyncEvent({ kind, roomId: 'topic' }), true, kind);
    assert.equal(isTopicSyncEvent({ kind, roomId: 'topic', body: { liveTrace: true } }), false, kind);
  }
  assert.equal(isTopicSyncEvent({ kind: 'system.notice', roomId: 'topic' }), true);
  assert.equal(isTopicSyncEvent({ kind: 'system.notice' }), false);
  assert.equal(isTopicSyncEvent({ kind: 'system.notice', roomId: 'topic', body: { liveTrace: true } }), false);
  assert.equal(isTopicSyncEvent({ kind: 'token.delta', roomId: 'topic' }), false);
});

test('simultaneous dispatches share one request and release the key after success', async () => {
  const singleFlight = createSingleFlight();
  const pending = deferred<number>();
  let calls = 0;
  const first = singleFlight('topic:plan', () => { calls++; return pending.promise; });
  const second = singleFlight('topic:plan', async () => { calls++; return 99; });
  await Promise.resolve();
  assert.equal(calls, 1);
  pending.resolve(42);
  assert.deepEqual(await Promise.all([first, second]), [42, 42]);
  assert.equal(await singleFlight('topic:plan', async () => { calls++; return 43; }), 43);
  assert.equal(calls, 2);
});

test('a rejected request is shared and allows an explicit retry', async () => {
  const singleFlight = createSingleFlight();
  const pending = deferred<number>();
  let calls = 0;
  const first = singleFlight('topic:plan', () => { calls++; return pending.promise; });
  const second = singleFlight('topic:plan', async () => { calls++; return 99; });
  const checks = [assert.rejects(first, /offline/), assert.rejects(second, /offline/)];
  pending.reject(new Error('offline'));
  await Promise.all(checks);
  assert.equal(calls, 1);
  assert.equal(await singleFlight('topic:plan', async () => { calls++; return 42; }), 42);
  assert.equal(calls, 2);
});

test('different topics dispatch independently', async () => {
  const singleFlight = createSingleFlight();
  const left = deferred<string>();
  const right = deferred<string>();
  const started: string[] = [];
  const first = singleFlight('left', () => { started.push('left'); return left.promise; });
  const second = singleFlight('right', () => { started.push('right'); return right.promise; });
  await Promise.resolve();
  assert.deepEqual(started, ['left', 'right']);
  right.resolve('right done');
  assert.equal(await second, 'right done');
  left.resolve('left done');
  assert.equal(await first, 'left done');
});

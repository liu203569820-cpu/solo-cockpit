import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HubDatabase } from './db.js';
import { DialogueRoomEngine } from './rooms.js';
import { StudioEngine } from './studio.js';
import { studioTaskAccepted } from './plan-dispatch.js';
import type { StudioTaskRecord } from '@cockpit/contracts';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'plan-boundary-'));
  const db = new HubDatabase(join(dir, 'db'));
  const rooms = new DialogueRoomEngine(db, () => {});
  const studio = new StudioEngine(db, rooms);
  const room = db.transaction(() => rooms.openRoomInTx({
    topic: 'plan boundary', question: 'task-scoped acceptance', playbook: 'roundtable',
    maxRounds: 3, unsealed: true, participants: [
      { runId: 'owner', taskId: 'room', nodeId: 'local', profileId: 'codex', roleLabel: 'Owner', tool: 'codex', cwd: dir, sourceSessionId: 'approved-plan-owner' },
      { runId: 'reviewer', taskId: 'room', nodeId: 'local', profileId: 'dsh', roleLabel: 'Review', tool: 'dsh', cwd: dir },
    ],
  })).room;
  const started = studio.startStudioGroup({ roomId: room.roomId, actorId: 'human', tasks: [
    { title: 'A', deliverable: 'a', ownerRunId: 'owner', authScope: { allowWrite: [dir], allowCmdDefault: true } },
    { title: 'B', deliverable: 'b', ownerRunId: 'owner', authScope: { allowWrite: [dir], allowCmdDefault: true } },
    { title: 'C', deliverable: 'c', ownerRunId: 'owner', authScope: { allowWrite: [dir], allowCmdDefault: true } },
  ] });
  const [a, b, c] = started.tasks as [StudioTaskRecord, StudioTaskRecord, StudioTaskRecord];
  studio.updateDispatchTaskDefinition({ roomId: room.roomId, taskId: b.taskId, actorId: 'human',
    dependsOn: [{ taskId: a.taskId, handoffRev: 1 }] });
  const approve = () => studio.approveDispatchPlan({ roomId: room.roomId, groupId: started.group.groupId,
    actorId: 'human', onlineNodeIds: new Set(['local']) }).items;
  const reconcile = () => studio.reconcileDispatchPlan({ roomId: room.roomId, onlineNodeIds: new Set(['local']) });
  const acceptA = () => {
    writeFileSync(join(dir, 'a.txt'), 'accepted artifact');
    studio.deliverTask({ roomId: room.roomId, taskId: a.taskId, actorLabel: 'owner', cwd: dir,
      relPath: 'a.txt', submitForReview: true });
    return studio.reviewTask({ roomId: room.roomId, taskId: a.taskId, handoffRev: 1,
      reviewerRunId: 'reviewer', reviewerLabel: 'Review', verdict: 'approved' }).task;
  };
  return { dir, db, rooms, studio, room, group: started.group, a, b, c, approve, reconcile, acceptA,
    close: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('contract upgrades retain unchanged task authorization without reviving a human cancellation', () => {
  const f = fixture();
  try {
    const initial = f.approve();
    f.acceptA();
    f.studio.cancelPlanDispatch({ roomId: f.room.roomId, taskId: f.b.taskId, actorId: 'human' });
    const group = f.studio.getGroup(f.group.groupId)!;
    f.db.db.prepare('UPDATE studio_groups SET state_json = ? WHERE group_id = ?')
      .run(JSON.stringify({ ...group, contractVersion: (group.contractVersion ?? 1) + 1 }), group.groupId);
    const reconciled = f.reconcile();
    assert.equal(reconciled.find(item => item.taskId === f.c.taskId)?.status, 'queued');
    assert.equal(reconciled.find(item => item.taskId === f.a.taskId)?.status, 'completed');
    assert.equal(reconciled.find(item => item.taskId === f.b.taskId)?.status, 'cancelled');
    const again = f.approve();
    for (const task of [f.a, f.b, f.c]) {
      assert.equal(again.find(item => item.taskId === task.taskId)?.idempotencyKey,
        initial.find(item => item.taskId === task.taskId)?.idempotencyKey);
    }
    assert.equal(again.find(item => item.taskId === f.b.taskId)?.status, 'cancelled');
    const pending = again.find(item => item.taskId === f.c.taskId)!;
    f.db.transaction(() => {
      f.studio.recordPlanDispatchRelayInTx({ roomId: f.room.roomId, taskId: f.c.taskId,
        idempotencyKey: pending.idempotencyKey, relayId: 'unchanged-c' });
      assert.equal(f.studio.canSendPlanDispatchInTx({ roomId: f.room.roomId, taskId: f.c.taskId,
        idempotencyKey: pending.idempotencyKey, relayId: 'unchanged-c', onlineNodeIds: new Set(['local']) }).allowed, true);
    });
  } finally { f.close(); }
});

test('changing an accepted upstream definition blocks downstream until the changed definition is reviewed', () => {
  const f = fixture();
  try {
    f.approve();
    f.acceptA();
    const accepted = f.studio.getTask(f.a.taskId)!;
    assert.equal(f.reconcile().find(item => item.taskId === f.b.taskId)?.status, 'queued');
    const changed = f.studio.updateDispatchTaskDefinition({ roomId: f.room.roomId, taskId: f.a.taskId,
      actorId: 'human', executionInstruction: 'new substantive execution requirement' });
    assert.equal(studioTaskAccepted(changed), false);
    assert.equal(changed.currentStep, 'developing');
    assert.deepEqual(changed.latestHandoff, accepted.latestHandoff);
    assert.deepEqual(changed.reviews, accepted.reviews);
    assert.deepEqual(changed.handoffHistory, accepted.handoffHistory);
    assert.equal(f.reconcile().find(item => item.taskId === f.b.taskId)?.status, 'waiting_dependency');
    assert.equal(f.approve().find(item => item.taskId === f.b.taskId)?.status, 'waiting_dependency');
    const review = { roomId: f.room.roomId, taskId: f.a.taskId, handoffRev: 1,
      reviewerRunId: 'reviewer', reviewerLabel: 'Review', verdict: 'approved' as const };
    assert.throws(() => f.studio.reviewTask(review), /已有验收结论/);
    assert.throws(() => f.studio.reviewTask({ ...review, expectedTaskRevision: accepted.revision }), /任务已更新/);
    const expectedTaskRevision = f.studio.getTask(f.a.taskId)!.revision;
    const reviewed = f.studio.reviewTask({ ...review, expectedTaskRevision }).task;
    assert.throws(() => f.studio.reviewTask({ ...review, expectedTaskRevision: reviewed.revision }), /已有验收结论/);
    assert.equal(studioTaskAccepted(reviewed), true);
    assert.notEqual(reviewed.acceptedDefinitionDigest, accepted.acceptedDefinitionDigest);
    assert.equal(reviewed.reviews.at(-1)?.acceptedDefinitionDigest, reviewed.acceptedDefinitionDigest);
    assert.equal(f.reconcile().find(item => item.taskId === f.b.taskId)?.status, 'queued');
  } finally { f.close(); }
});

test('a persisted scope change cannot reuse acceptance bound to the earlier work directory', () => {
  const f = fixture();
  try {
    f.approve();
    const accepted = f.acceptA();
    f.db.db.prepare('UPDATE studio_tasks SET state_json = ? WHERE task_id = ?').run(JSON.stringify({
      ...accepted, authScope: { ...accepted.authScope, worktreePath: join(f.dir, 'new-worktree') },
    }), f.a.taskId);
    assert.equal(studioTaskAccepted(f.studio.getTask(f.a.taskId)!), false);
    assert.equal(f.reconcile().find(item => item.taskId === f.b.taskId)?.status, 'waiting_dependency');
  } finally { f.close(); }
});

test('reassigning an accepted upstream task invalidates its acceptance through the ordinary mutation entrypoint', () => {
  const f = fixture();
  try {
    f.approve();
    f.acceptA();
    const changed = f.studio.reassignTask({ roomId: f.room.roomId, taskId: f.a.taskId,
      ownerRunId: 'reviewer', actorLabel: 'human' });
    assert.equal(studioTaskAccepted(changed), false);
    assert.equal(f.reconcile().find(item => item.taskId === f.b.taskId)?.status, 'waiting_dependency');
  } finally { f.close(); }
});

test('legacy valid acceptance survives title changes and is invalidated only by a substantive change', () => {
  const f = fixture();
  try {
    f.approve();
    const accepted = f.acceptA();
    // Model data persisted before definition-qualified reviews were introduced.
    const legacy = { ...accepted } as StudioTaskRecord & { acceptedDefinitionDigest?: string };
    delete legacy.acceptedDefinitionDigest;
    legacy.reviews = legacy.reviews.map(review => {
      const old = { ...review } as typeof review & { acceptedDefinitionDigest?: string };
      delete old.acceptedDefinitionDigest;
      return old;
    });
    f.db.db.prepare('UPDATE studio_tasks SET state_json = ? WHERE task_id = ?').run(JSON.stringify(legacy), f.a.taskId);
    const renamed = f.studio.updateDispatchTaskDefinition({ roomId: f.room.roomId, taskId: f.a.taskId,
      actorId: 'human', title: 'A display label only' });
    assert.equal(studioTaskAccepted(renamed), true);
    assert.equal(f.reconcile().find(item => item.taskId === f.b.taskId)?.status, 'queued');
    const changed = f.studio.updateDispatchTaskDefinition({ roomId: f.room.roomId, taskId: f.a.taskId,
      actorId: 'human', inputVersion: 'new-input-v2' });
    assert.equal(studioTaskAccepted(changed), false);
    assert.equal(f.reconcile().find(item => item.taskId === f.b.taskId)?.status, 'waiting_dependency');
  } finally { f.close(); }
});

test('definition and acceptance invalidation roll back atomically with task updates', () => {
  const f = fixture();
  try {
    f.approve();
    const before = f.acceptA();
    f.db.db.exec(`CREATE TEMP TRIGGER fail_definition_event BEFORE INSERT ON events
      WHEN NEW.kind = 'system.notice' BEGIN SELECT RAISE(ABORT, 'abort definition edit'); END;`);
    assert.throws(() => {
      f.studio.updateDispatchTaskDefinition({ roomId: f.room.roomId, taskId: f.a.taskId,
        actorId: 'human', deliverable: 'changed deliverable' });
    }, /abort definition edit/);
    assert.equal(f.studio.getTask(f.a.taskId)!.deliverable, before.deliverable);
    assert.equal(studioTaskAccepted(f.studio.getTask(f.a.taskId)!), true);
    assert.equal(f.reconcile().find(item => item.taskId === f.b.taskId)?.status, 'queued');
  } finally { f.close(); }
});

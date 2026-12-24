import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { StudioTaskRecord } from '@cockpit/contracts';
import { HubDatabase } from './db.js';
import { DialogueRoomEngine } from './rooms.js';
import { StudioEngine } from './studio.js';
import { RelayLedger } from './relay-ledger.js';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'plan-send-guard-'));
  const worktree = join(dir, 'worktree');
  mkdirSync(join(dir, '.git'));
  mkdirSync(worktree);
  const db = new HubDatabase(join(dir, 'db'));
  const rooms = new DialogueRoomEngine(db, () => {});
  const studio = new StudioEngine(db, rooms);
  const room = db.transaction(() => rooms.openRoomInTx({
    topic: 'send guard', question: 'temporary conditions', playbook: 'roundtable', unsealed: true,
    participants: [
      { runId: 'owner', taskId: 'owner-room', nodeId: 'local', roleLabel: 'Owner', profileId: 'anti',
        tool: 'antigravity', sessionId: 'original', sourceSessionId: 'original', cwd: dir },
      { runId: 'review', taskId: 'review-room', nodeId: 'local', roleLabel: 'Review', profileId: 'dsh',
        tool: 'dsh', cwd: dir },
    ],
  })).room;
  const started = studio.startStudioGroup({ roomId: room.roomId, actorId: 'human', tasks: [
    { title: 'A', deliverable: 'a.txt', ownerRunId: 'owner', reviewerRunId: 'review',
      authScope: { allowWrite: [dir] } },
    { title: 'B', deliverable: 'b.txt', ownerRunId: 'owner', reviewerRunId: 'review',
      authScope: { allowWrite: [dir], worktreePath: worktree } },
  ] });
  const [a, b] = started.tasks as [StudioTaskRecord, StudioTaskRecord];
  studio.updateDispatchTaskDefinition({ roomId: room.roomId, taskId: b.taskId, actorId: 'human',
    dependsOn: [{ taskId: a.taskId, handoffRev: 1 }] });
  studio.approveDispatchPlan({ roomId: room.roomId, groupId: started.group.groupId, actorId: 'human',
    onlineNodeIds: new Set(['local']) });
  writeFileSync(join(dir, 'a.txt'), 'accepted artifact');
  studio.deliverTask({ roomId: room.roomId, taskId: a.taskId, actorLabel: 'Owner',
    cwd: dir, relPath: 'a.txt', submitForReview: true });
  function review(verdict: 'approved' | 'rejected') {
    // A prior approval is final for its definition. Invalidate it via an explicit requirements change.
    if (verdict === 'rejected') studio.updateDispatchTaskDefinition({ roomId: room.roomId, taskId: a.taskId,
      actorId: 'human', acceptanceCriteria: 'verify the updated requirements' });
    studio.reviewTask({ roomId: room.roomId, taskId: a.taskId, handoffRev: 1,
      expectedTaskRevision: studio.getTask(a.taskId)!.revision,
      reviewerRunId: 'review', reviewerLabel: 'Review', verdict,
      reproSteps: verdict === 'rejected' ? 'corrected review rejects the prior result' : undefined });
  }
  review('approved');
  const reconcile = (onlineNodeIds = new Set(['local'])) => studio.reconcileDispatchPlan({
    roomId: room.roomId, onlineNodeIds,
  }).find(item => item.taskId === b.taskId)!;
  const approved = reconcile();
  const relayId = 'relay-b';
  db.transaction(() => {
    studio.recordPlanDispatchRelayInTx({ roomId: room.roomId, taskId: b.taskId,
      idempotencyKey: approved.idempotencyKey, relayId });
    db.db.prepare(`INSERT INTO room_relay_queue (
      relay_id,room_id,group_id,task_id,from_run_id,from_label,to_run_id,to_label,kind,content,
      round_depth,max_depth,idempotency_key,status,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'queued',?,?)`).run(
        relayId, room.roomId, started.group.groupId, b.taskId, 'human', 'Human', 'owner', 'Owner',
        'plan_task', approved.instruction, 1, 3, approved.idempotencyKey, Date.now(), Date.now());
  });
  const guard = (onlineNodeIds = new Set(['local'])) => db.transaction(() => studio.canSendPlanDispatchInTx({
    roomId: room.roomId, taskId: b.taskId, relayId, idempotencyKey: approved.idempotencyKey, onlineNodeIds,
  }));
  db.db.prepare(`UPDATE room_relay_queue SET target_node_id='local', target_tool='antigravity',
    target_session_id='original', target_snapshot_json=? WHERE relay_id=?`)
    .run(JSON.stringify(room.participants.find(member => member.runId === 'owner')), relayId);
  const ledger = new RelayLedger(db, rooms, () => {}, () => {}, () => studio.canSendPlanDispatchInTx({
    roomId: room.roomId, taskId: b.taskId, relayId, idempotencyKey: approved.idempotencyKey,
    onlineNodeIds: new Set(['local']),
  }));
  return { dir, worktree, db, studio, room, a, b, approved, relayId, reconcile, review, guard, ledger,
    close: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('a queued transport retains its approval while upstream acceptance temporarily fails', () => {
  const f = fixture();
  try {
    assert.equal(f.guard().allowed, true);
    f.review('rejected');
    const blocked = f.reconcile();
    assert.equal(blocked.status, 'waiting_dependency');
    assert.equal(blocked.relayId, f.relayId);
    assert.equal(f.guard().allowed, false);
    assert.notEqual(f.guard().cancelled, true);
    f.review('approved');
    const recovered = f.reconcile();
    assert.equal(recovered.status, 'queued');
    assert.equal(recovered.idempotencyKey, f.approved.idempotencyKey);
    assert.equal(recovered.relayId, f.relayId);
    assert.equal(f.guard().allowed, true);
  } finally { f.close(); }
});

test('offline nodes and missing worktrees block a queued transport without cancelling its approved request', () => {
  const f = fixture();
  try {
    assert.equal(f.reconcile(new Set()).status, 'blocked');
    assert.equal(f.guard(new Set()).allowed, false);
    assert.notEqual(f.guard(new Set()).cancelled, true);
    assert.equal(f.reconcile().status, 'queued');
    rmdirSync(f.worktree);
    assert.equal(f.reconcile().status, 'blocked');
    assert.notEqual(f.guard().cancelled, true);
    mkdirSync(f.worktree);
    assert.equal(f.reconcile().status, 'queued');
    assert.equal(f.guard().allowed, true);
    assert.equal(f.reconcile().idempotencyKey, f.approved.idempotencyKey);
  } finally { f.close(); }
});

test('explicit cancellation or changed definition invalidates a queued request permanently', () => {
  for (const change of ['cancel', 'definition'] as const) {
    const f = fixture();
    try {
      if (change === 'cancel') {
        f.studio.cancelPlanDispatch({ roomId: f.room.roomId, taskId: f.b.taskId, actorId: 'human' });
      } else {
        f.studio.updateDispatchTaskDefinition({ roomId: f.room.roomId, taskId: f.b.taskId,
          actorId: 'human', executionInstruction: 'new approved work is needed' });
      }
      const denied = f.guard();
      assert.equal(denied.allowed, false);
      assert.equal(denied.cancelled, true);
      assert.equal(f.reconcile().status, 'cancelled');
    } finally { f.close(); }
  }
});

test('an unknown transport outcome cannot become eligible after temporary dependencies recover', () => {
  const f = fixture();
  try {
    f.db.db.prepare("UPDATE room_relay_queue SET status='timeout_needs_review' WHERE relay_id=?").run(f.relayId);
    f.review('rejected');
    f.review('approved');
    assert.equal(f.reconcile().status, 'dispatched');
    const denied = f.guard();
    assert.equal(denied.allowed, false);
    assert.notEqual(denied.cancelled, true);
    assert.match(denied.reason!, /核对/);
  } finally { f.close(); }
});

test('the transport ledger keeps a temporarily blocked request queued and claims the same request after recovery', () => {
  const f = fixture();
  try {
    f.review('rejected');
    assert.equal(f.ledger.claim(f.room.roomId, 'owner'), undefined);
    const row = () => f.db.db.prepare('SELECT status,rpc_req_id FROM room_relay_queue WHERE relay_id=?').get(f.relayId)!;
    assert.equal(row().status, 'queued');
    assert.equal(row().rpc_req_id, null);
    f.review('approved');
    f.reconcile();
    const claimed = f.ledger.claim(f.room.roomId, 'owner');
    assert.equal(claimed?.relay.relayId, f.relayId);
    assert.equal(row().status, 'dispatched');
    assert.ok(row().rpc_req_id);
    assert.equal(f.ledger.claim(f.room.roomId, 'owner'), undefined);
  } finally { f.close(); }
});

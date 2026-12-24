import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { EventRecord, StudioTaskRecord } from '@cockpit/contracts';
import { HubDatabase } from './db.js';
import { DialogueRoomEngine } from './rooms.js';
import { RelayLedger } from './relay-ledger.js';
import { StudioEngine } from './studio.js';

function fixture(dependentHead = false) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-queue-scan-'));
  const db = new HubDatabase(join(dir, 'db'));
  const rooms = new DialogueRoomEngine(db, () => {});
  const studio = new StudioEngine(db, rooms);
  const room = db.transaction(() => rooms.openRoomInTx({
    topic: 'queued task scan', question: 'independent work continues', playbook: 'roundtable', unsealed: true,
    participants: [
      { runId: 'owner', taskId: 'owner-room', nodeId: 'local', roleLabel: 'Owner',
        profileId: 'anti', tool: 'antigravity', sessionId: 'original', sourceSessionId: 'original', cwd: dir },
      { runId: 'review', taskId: 'review-room', nodeId: 'local', roleLabel: 'Review',
        profileId: 'dsh', tool: 'dsh', cwd: dir },
    ],
  })).room;
  const group = studio.startStudioGroup({
    roomId: room.roomId, actorId: 'human',
    tasks: ['A', 'B', 'C'].map(title => ({
      title, deliverable: title.toLowerCase() + '.txt', ownerRunId: 'owner', reviewerRunId: 'review',
      authScope: { allowWrite: [dir] },
    })),
  });
  assert.ok(group.group, 'explicit nonempty fixture must create a group');
  const tasks = Object.fromEntries(group.tasks.map(task => [task.title, task])) as Record<'A' | 'B' | 'C', StudioTaskRecord>;

  function review(title: 'A' | 'B' | 'C', verdict: 'approved' | 'rejected') {
    if (verdict === 'rejected') studio.updateDispatchTaskDefinition({ roomId: room.roomId,
      taskId: tasks[title].taskId, actorId: 'human', acceptanceCriteria: 'verify the updated requirements' });
    const task = studio.getTask(tasks[title].taskId)!;
    studio.reviewTask({
      roomId: room.roomId, taskId: task.taskId, handoffRev: task.handoffRev, expectedTaskRevision: task.revision,
      reviewerRunId: 'review', reviewerLabel: 'Review', verdict,
      reproSteps: verdict === 'rejected' ? 'upstream evidence is no longer accepted' : undefined,
    });
  }
  function accept(title: 'A' | 'B' | 'C') {
    writeFileSync(join(dir, title.toLowerCase() + '.txt'), 'accepted artifact ' + title);
    studio.deliverTask({
      roomId: room.roomId, taskId: tasks[title].taskId, actorLabel: 'Owner',
      cwd: dir, relPath: title.toLowerCase() + '.txt', submitForReview: true,
    });
    review(title, 'approved');
  }
  if (dependentHead) {
    accept('A');
    studio.updateDispatchTaskDefinition({
      roomId: room.roomId, taskId: tasks.B.taskId, actorId: 'human',
      dependsOn: [{ taskId: tasks.A.taskId, handoffRev: 1 }],
    });
  }
  const approved = studio.approveDispatchPlan({
    roomId: room.roomId, groupId: group.group.groupId, actorId: 'human', onlineNodeIds: new Set(['local']),
  });
  const owner = room.participants.find(member => member.runId === 'owner')!;
  const titles = dependentHead ? ['B', 'C'] as const : ['A', 'B', 'C'] as const;
  for (const [index, title] of titles.entries()) {
    const task = tasks[title];
    const item = approved.items.find(record => record.taskId === task.taskId)!;
    assert.equal(item.status, 'queued');
    const relayId = 'relay-' + title;
    db.transaction(() => {
      const events: EventRecord[] = [];
      const turn = rooms.createExecRelayTurn({
        roomId: room.roomId, speakerRunId: 'human', speakerLabel: 'Human', nodeId: 'hub',
        content: item.instruction, causedBy: relayId,
        execRelay: { relayId, kind: 'plan_task', fromRunId: 'human', fromLabel: 'Human',
          toRunId: 'owner', toLabel: 'Owner', toTool: 'antigravity', taskId: task.taskId,
          status: 'queued', roundDepth: 1, maxDepth: 3, updatedAt: Date.now() },
      }, events);
      db.db.prepare(`INSERT INTO room_relay_queue (
        relay_id,room_id,group_id,task_id,from_run_id,from_label,to_run_id,to_label,kind,content,
        relay_turn_id,round_depth,max_depth,idempotency_key,status,created_at,updated_at,
        target_node_id,target_tool,target_session_id,target_snapshot_json,spec_digest,task_handoff_rev)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,1,3,?,'queued',?,?,'local','antigravity','original',?,?,?)`)
        .run(relayId, room.roomId, group.group.groupId, task.taskId, 'human', 'Human', 'owner', 'Owner',
          'plan_task', item.instruction, turn.turnId, item.idempotencyKey, index + 1, index + 1,
          JSON.stringify(owner), item.specDigest, item.handoffRev);
      assert.equal(studio.recordPlanDispatchRelayInTx({
        roomId: room.roomId, taskId: task.taskId, idempotencyKey: item.idempotencyKey, relayId,
      }), true);
    });
  }
  const ledger = new RelayLedger(db, rooms, () => {}, () => {}, row => studio.canSendPlanDispatchInTx({
    roomId: room.roomId, taskId: String(row.task_id), idempotencyKey: String(row.idempotency_key),
    relayId: String(row.relay_id), onlineNodeIds: new Set(['local']),
  }));
  function row(title: 'A' | 'B' | 'C') {
    return db.db.prepare('SELECT * FROM room_relay_queue WHERE relay_id=?').get('relay-' + title)!;
  }
  return { db, rooms, studio, room, tasks, approved, ledger, row, accept, review,
    reconcile: () => studio.reconcileDispatchPlan({ roomId: room.roomId, onlineNodeIds: new Set(['local']) }),
    close: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('a task accepted before dispatch ends its unsent relay and the next queued task can be claimed', () => {
  const f = fixture();
  try {
    f.accept('A');
    f.reconcile();
    const claimed = f.ledger.claim(f.room.roomId, 'owner');
    assert.equal(claimed?.relay.relayId, 'relay-B', 'an already accepted task must not starve the next task');
    assert.equal(f.row('A').status, 'cancelled');
    assert.equal(f.row('A').rpc_req_id, null, 'accepted work must not be sent again');
    assert.equal(f.row('B').status, 'dispatched');
    assert.equal(f.row('C').status, 'queued');
    assert.equal(f.ledger.claim(f.room.roomId, 'owner'), undefined, 'the now busy original session remains serial');
  } finally { f.close(); }
});

test('a temporarily blocked head keeps its stable request while independent queued work proceeds once', () => {
  const f = fixture(true);
  try {
    const originalKey = f.row('B').idempotency_key;
    f.review('A', 'rejected');
    f.reconcile();
    const independent = f.ledger.claim(f.room.roomId, 'owner');
    assert.equal(independent?.relay.relayId, 'relay-C', 'waiting on A must not prevent independent C');
    assert.equal(f.row('B').status, 'queued');
    assert.equal(f.row('B').rpc_req_id, null);
    assert.equal(f.row('B').idempotency_key, originalKey);
    f.ledger.complete('relay-C', { reply: 'C delivered', sessionId: 'original', resumedOriginal: true });
    f.review('A', 'approved');
    f.reconcile();
    const recovered = f.ledger.claim(f.room.roomId, 'owner');
    assert.equal(recovered?.relay.relayId, 'relay-B');
    assert.equal(recovered?.relay.idempotencyKey, originalKey);
    assert.equal(f.row('C').status, 'completed');
    assert.equal(f.ledger.claim(f.room.roomId, 'owner'), undefined, 'each request is claimed only once');
    assert.equal(f.rooms.getTurns(f.room.roomId).filter(turn => turn.content === 'C delivered').length, 1);
  } finally { f.close(); }
});

test('scanning past task blockers never skips an unknown delivery lock for the same original session', () => {
  const f = fixture();
  try {
    assert.equal(f.ledger.claim(f.room.roomId, 'owner')?.relay.relayId, 'relay-A');
    f.ledger.fail('relay-A', 'original response is unknown');
    assert.equal(f.row('A').status, 'timeout_needs_review');
    assert.equal(f.ledger.claim(f.room.roomId, 'owner'), undefined);
    assert.equal(f.row('B').status, 'queued');
    assert.equal(f.row('C').status, 'queued');
    assert.equal(f.row('B').rpc_req_id, null);
    assert.equal(f.row('C').rpc_req_id, null);
  } finally { f.close(); }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HubDatabase } from './db.js';
import { DialogueRoomEngine } from './rooms.js';
import { StudioEngine } from './studio.js';
import type { StudioTaskRecord } from '@cockpit/contracts';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'plan-dispatch-'));
  const db = new HubDatabase(join(dir, 'db'));
  const rooms = new DialogueRoomEngine(db, () => {});
  const studio = new StudioEngine(db, rooms);
  const room = db.transaction(() => rooms.openRoomInTx({ topic: 'plan', question: 'task dependencies',
    playbook: 'roundtable', maxRounds: 3, unsealed: true, participants: [
      { runId: 'owner', taskId: 'room', nodeId: 'local', profileId: 'codex', roleLabel: 'Owner', tool: 'codex', cwd: dir, sourceSessionId: 'approved-plan-owner' },
      { runId: 'reviewer', taskId: 'room', nodeId: 'local', profileId: 'dsh', roleLabel: 'Review', tool: 'dsh', cwd: dir },
    ] })).room;
  const started = studio.startStudioGroup({ roomId: room.roomId, actorId: 'human', tasks: [
    { title: 'A', deliverable: 'a', ownerRunId: 'owner', authScope: { allowWrite: [dir], allowCmdDefault: true } },
    { title: 'B', deliverable: 'b', ownerRunId: 'owner', authScope: { allowWrite: [dir], allowCmdDefault: true } },
    { title: 'C', deliverable: 'c', ownerRunId: 'owner', authScope: { allowWrite: [dir], allowCmdDefault: true } },
  ] });
  const [a,b,c] = started.tasks;
  function update(task: StudioTaskRecord, change: Partial<StudioTaskRecord>) {
    const updated = { ...studio.getTask(task.taskId)!, ...change };
    db.db.prepare('UPDATE studio_tasks SET state_json=? WHERE task_id=?').run(JSON.stringify(updated),task.taskId);
  }
  update(b!, { dependsOn: [{ taskId: a!.taskId, handoffRev: 1 }] });
  const approve = () => studio.approveDispatchPlan({roomId:room.roomId,groupId:started.group.groupId,actorId:'human',onlineNodeIds:new Set(['local'])});
  const reconcile = () => studio.reconcileDispatchPlan({roomId:room.roomId,onlineNodeIds:new Set(['local'])});
  function deliver(approved: boolean) {
    writeFileSync(join(dir,'a.txt'),'artifact');
    studio.deliverTask({roomId:room.roomId,taskId:a!.taskId,actorLabel:'owner',cwd:dir,relPath:'a.txt',submitForReview:true});
    studio.reviewTask({roomId:room.roomId,taskId:a!.taskId,handoffRev:1,reviewerRunId:'reviewer',reviewerLabel:'Reviewer',verdict:approved?'approved':'rejected',reproSteps:approved?undefined:'incorrect output'});
  }
  return {dir,db,studio,room,a:a!,b:b!,c:c!,group:started.group,approve,reconcile,deliver,update,
    close:()=>{db.close();rmSync(dir,{recursive:true,force:true});}};
}

test('approved plan persists dependencies, releases only verified upstream and preserves cancelled downstream',()=>{
  const f=fixture();
  try {
    const initial=f.approve().items;
    assert.equal(initial.find(x=>x.taskId===f.b.taskId)?.status,'waiting_dependency');
    assert.equal(initial.find(x=>x.taskId===f.c.taskId)?.status,'queued');
    f.deliver(false);
    assert.equal(f.reconcile().find(x=>x.taskId===f.b.taskId)?.status,'waiting_dependency');
    f.studio.cancelPlanDispatch({roomId:f.room.roomId,taskId:f.b.taskId,actorId:'human',reason:'no longer needed'});
    const review = {roomId:f.room.roomId,taskId:f.a.taskId,handoffRev:1,reviewerRunId:'reviewer',reviewerLabel:'Reviewer',verdict:'approved' as const};
    assert.throws(() => f.studio.reviewTask(review), /已有验收结论/);
    const expectedTaskRevision = f.studio.getTask(f.a.taskId)!.revision;
    f.studio.reviewTask({...review, expectedTaskRevision});
    assert.throws(() => f.studio.reviewTask({...review, expectedTaskRevision}), /已有验收结论/);
    assert.equal(f.reconcile().find(x=>x.taskId===f.b.taskId)?.status,'cancelled');
    assert.equal(f.approve().items.find(x=>x.taskId===f.b.taskId)?.status,'cancelled');
    assert.equal(f.reconcile().find(x=>x.taskId===f.c.taskId)?.status,'queued');
  } finally { f.close(); }
});

test('a transport completion and an unreviewed artifact do not satisfy task acceptance', () => {
  const f = fixture();
  try {
    const first = f.approve().items.find(item => item.taskId === f.a.taskId)!;
    f.db.transaction(() => {
      assert.equal(f.studio.recordPlanDispatchRelayInTx({
        roomId: f.room.roomId, taskId: f.a.taskId, idempotencyKey: first.idempotencyKey, relayId: 'relay-a',
      }), true);
    });
    f.studio.recordDispatchReceipt({
      roomId: f.room.roomId, taskId: f.a.taskId, handoffRev: 0,
      requestId: first.idempotencyKey, status: 'completed', summary: 'progress only',
    });
    assert.equal(f.reconcile().find(item => item.taskId === f.b.taskId)?.status, 'waiting_dependency');
    writeFileSync(join(f.dir, 'a.txt'), 'artifact');
    f.studio.deliverTask({
      roomId: f.room.roomId, taskId: f.a.taskId, actorLabel: 'owner', cwd: f.dir,
      relPath: 'a.txt', submitForReview: true,
    });
    assert.equal(f.reconcile().find(item => item.taskId === f.b.taskId)?.status, 'waiting_dependency');
    assert.equal(f.reconcile().find(item => item.taskId === f.a.taskId)?.status, 'dispatched');
    f.studio.reviewTask({
      roomId: f.room.roomId, taskId: f.a.taskId, handoffRev: 1,
      reviewerRunId: 'reviewer', reviewerLabel: 'Reviewer', verdict: 'approved',
    });
    assert.equal(f.reconcile().find(item => item.taskId === f.b.taskId)?.status, 'queued');
  } finally { f.close(); }
});

test('the transactional queue guard rechecks a revised task and receipt writes roll back together', () => {
  const f = fixture();
  try {
    const initial = f.approve().items.find(item => item.taskId === f.c.taskId)!;
    f.db.transaction(() => {
      f.studio.recordPlanDispatchRelayInTx({
        roomId: f.room.roomId, taskId: f.c.taskId,
        idempotencyKey: initial.idempotencyKey, relayId: 'relay-c',
      });
      assert.equal(f.studio.canSendPlanDispatchInTx({
        roomId: f.room.roomId, taskId: f.c.taskId,
        idempotencyKey: initial.idempotencyKey, relayId: 'relay-c', onlineNodeIds: new Set(['local']),
      }).allowed, true);
    });
    f.studio.updateDispatchTaskDefinition({
      roomId: f.room.roomId, taskId: f.c.taskId, actorId: 'human', executionInstruction: 'new instructions',
    });
    f.db.transaction(() => assert.equal(f.studio.getQueuedPlanDispatchInTx({
      roomId: f.room.roomId, taskId: f.c.taskId, idempotencyKey: initial.idempotencyKey,
      onlineNodeIds: new Set(['local']),
    }), undefined));
    f.db.transaction(() => assert.equal(f.studio.canSendPlanDispatchInTx({
      roomId: f.room.roomId, taskId: f.c.taskId,
      idempotencyKey: initial.idempotencyKey, relayId: 'relay-c', onlineNodeIds: new Set(['local']),
    }).allowed, false));
    assert.throws(() => f.db.transaction(() => {
      f.studio.recordDispatchReceiptInTx({
        roomId: f.room.roomId, taskId: f.c.taskId, handoffRev: initial.handoffRev,
        requestId: initial.idempotencyKey, status: 'completed',
      }, []);
      throw new Error('rollback');
    }), /rollback/);
    assert.equal(f.studio.getDispatchReceipt(f.c.taskId, undefined, initial.idempotencyKey), undefined);
  } finally { f.close(); }
});

test('task scoped keys survive title-only changes, only a changed task receives a new key',()=>{
 const f=fixture();
 try {
   const first=f.approve().items;
   f.deliver(true);
   const reconciled=f.reconcile();
   assert.equal(reconciled.find(x=>x.taskId===f.a.taskId)?.status,'completed');
   assert.equal(reconciled.find(x=>x.taskId===f.b.taskId)?.status,'queued');
   f.update(f.a,{title:'A new display title'});
   f.update(f.b,{executionInstruction:'B new handoff instruction'});
   const second=f.approve().items;
   assert.equal(second.find(x=>x.taskId===f.a.taskId)?.idempotencyKey,first.find(x=>x.taskId===f.a.taskId)?.idempotencyKey);
   assert.equal(second.find(x=>x.taskId===f.a.taskId)?.status,'completed');
   assert.notEqual(second.find(x=>x.taskId===f.b.taskId)?.idempotencyKey,first.find(x=>x.taskId===f.b.taskId)?.idempotencyKey);
   assert.equal(second.find(x=>x.taskId===f.c.taskId)?.idempotencyKey,first.find(x=>x.taskId===f.c.taskId)?.idempotencyKey);
   const again=f.approve().items;
   assert.equal(again.find(x=>x.taskId===f.b.taskId)?.idempotencyKey,second.find(x=>x.taskId===f.b.taskId)?.idempotencyKey);
 } finally { f.close(); }
});

test('restart resumes only approved queued tasks and task definition change blocks prior authorization',()=>{
 const f=fixture();
 try {
  const initial=f.approve().items;
  const again=new StudioEngine(f.db,new DialogueRoomEngine(f.db,()=>{}));
  assert.equal(again.reconcileDispatchPlan({roomId:f.room.roomId,onlineNodeIds:new Set(['local'])}).find(x=>x.taskId===f.c.taskId)?.idempotencyKey,initial.find(x=>x.taskId===f.c.taskId)?.idempotencyKey);
  f.update(f.c,{deliverable:'changed deliverable'});
  assert.equal(f.reconcile().find(x=>x.taskId===f.c.taskId)?.status,'cancelled');
  assert.equal(f.approve().items.find(x=>x.taskId===f.c.taskId)?.status,'queued');
 } finally {f.close();}
});

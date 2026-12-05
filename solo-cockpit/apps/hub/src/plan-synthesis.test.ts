import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { DialogueSignal, RoomTurnRecord } from '@cockpit/contracts';
import { HubDatabase } from './db.js';
import { DialogueRoomEngine } from './rooms.js';
import { buildStudioTaskInstruction } from './plan-dispatch.js';
import { StudioEngine } from './studio.js';

function fixture(t: { after: (cleanup: () => void) => void }, seats = ['host', 'author', 'dsh'], offline?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'studio-synthesis-'));
  const db = new HubDatabase(join(dir, 'db'));
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const rooms = new DialogueRoomEngine(db, () => {});
  const studio = new StudioEngine(db, rooms);
  const room = db.transaction(() => rooms.openRoomInTx({
    topic: 'Decision record', question: 'What should we adopt?', playbook: 'roundtable',
    maxRounds: 20, unsealed: true,
    participants: seats.map((runId, index) => ({
      runId, taskId: 'room', nodeId: 'local', profileId: runId, roleLabel: runId,
      tool: runId === 'dsh' ? 'dsh' as const : 'codex' as const, cwd: dir, seatNumber: index + 1, online: runId !== offline,
    })),
  })).room;
  const turn = (speakerRunId: string, content: string, extras: {
    version?: number; roomId?: string; deferSummary?: boolean; replyToTurnId?: string; signal?: DialogueSignal; nodeId?: string;
  } = {}) =>
    rooms.recordTurn({
      roomId: extras.roomId ?? room.roomId, speakerRunId, speakerLabel: speakerRunId, nodeId: extras.nodeId ?? 'local',
      artifactRevision: `v${extras.version ?? 1}`, content, signal: extras.signal ?? 'AGREE', replyToTurnId: extras.replyToTurnId,
      deferCloseForHostSummary: extras.deferSummary ?? true,
    }).turn;
  const cite = (message: RoomTurnRecord, quote = message.content, useShortId = false) =>
    ({ turnId: useShortId ? message.shortId! : message.turnId, quote });
  const source = turn('author', 'Build an import validator and document two malformed input examples.');
  const adoption = turn('host', 'Adopt both the input validator and the malformed input examples.', { replyToTurnId: source.turnId });
  const task = {
    title: 'Validate imports', deliverable: 'Import validator',
    acceptanceCriteria: 'Reject incomplete imports',
    source: cite(source, 'Build an import validator', true),
    adoption: cite(adoption, 'Adopt both the input validator'),
  };
  const propose = (tasks?: Array<Partial<typeof task> & { title: string; ownerRunId?: string }>, proposalVersion = 1) =>
    studio.proposeDivisionDraft({ roomId: room.roomId, proposedByRunId: room.hostRunId!, proposalVersion, tasks });
  const approve = (
    draftId: string,
    taskOverrides?: Array<{ draftTaskKey: string; ownerRunId: string; rationale?: string }>,
  ) => studio.approveDivisionDraft({ roomId: room.roomId, draftId, approvedBy: 'human:owner', taskOverrides });
  return { db, rooms, studio, room, turn, cite, source, adoption, task, propose, approve };
}

test('structured plan parser accepts one fenced plan and refuses model-selected owners', async () => {
  const { buildStudioPlanInstructions, parseStudioPlan } = await import('./plan-synthesis.js');
  const task = {
    title: 'Validate imports', deliverable: 'Validator', acceptanceCriteria: 'Reject invalid input',
    source: { turnId: 'M7', quote: 'Build the validator' },
    adoption: { turnId: 'M8', quote: 'Adopt the validator' },
  };
  const block = (tasks: unknown[]) => 'Decided\n```studio-plan\n' + JSON.stringify({ tasks }) + '\n```\nNext';
  assert.deepEqual(parseStudioPlan(block([task])).tasks, [task]);
  assert.ok(parseStudioPlan(block([{ ...task, ownerRunId: 'author' }])).error);
  assert.ok(parseStudioPlan(block([{ ...task, adoption: { turnId: 'M8', quote: '   ' } }])).error);
  assert.ok(parseStudioPlan(block(new Array(20_000).fill(task))).error);
  assert.ok(parseStudioPlan(block([task]) + '\n' + block([task])).error);
  assert.equal(parseStudioPlan('Ordinary summary only.').tasks, undefined);
  assert.match(buildStudioPlanInstructions(), /studio-plan/);
});

test('assigns several adopted tasks to their persisted speaker across seat order changes', (t) => {
  for (const seats of [['host', 'author', 'dsh'], ['dsh', 'host', 'author']]) {
    const f = fixture(t, seats);
    const draft = f.propose([f.task, {
      ...f.task, title: 'Document malformed examples', deliverable: 'Two examples',
      source: f.cite(f.source, 'document two malformed input examples'),
      adoption: f.cite(f.adoption, 'the malformed input examples'),
    }]).draft!;
    assert.equal(draft.blockedReason, undefined);
    assert.deepEqual(draft.tasks.map(task => task.ownerRunId), ['author', 'author']);
    for (const task of draft.tasks) {
      assert.equal(task.provenance?.proposerRunId, 'author');
      assert.equal(task.provenance?.source.turnId, f.source.turnId);
      assert.equal(task.provenance?.adoption.turnId, f.adoption.turnId);
      assert.notEqual(task.reviewerRunId, 'author');
    }
    assert.equal(f.studio.listGroups(f.room.roomId).length, 0);
  }
});

test('leaves missing structured input visible and blocks approval and generated starts', (t) => {
  const f = fixture(t);
  f.turn('dsh', 'I agree with the current proposal.', { deferSummary: false });
  assert.equal(f.rooms.getRoom(f.room.roomId)?.status, 'consensus');
  const automatic = f.studio.ensureConsensusDivisionDraft(f.room.roomId);
  assert.equal(automatic.created, true);
  assert.ok(automatic.draft?.blockedReason);
  assert.deepEqual(f.studio.ensureConsensusDivisionDraft(f.room.roomId), { created: false, draft: automatic.draft });
  const first = f.studio.startStudioGroup({ roomId: f.room.roomId, actorId: 'human:owner' });
  assert.equal(first.draft?.draftId, automatic.draft?.draftId);
  const empty = f.propose().draft!;
  assert.equal(empty.status, 'pending_review');
  assert.ok(empty.blockedReason);
  assert.equal(empty.tasks.length, 0);
  assert.equal(f.approve(empty.draftId).ok, false);
  assert.equal(f.studio.listGroups(f.room.roomId).length, 0);
  assert.equal(f.studio.listTasks(f.room.roomId).length, 0);
  const ready = f.propose([f.task]).draft!;
  assert.equal(f.studio.getRoomDrafts(f.room.roomId).find(draft => draft.draftId === empty.draftId)?.status, 'superseded');
  assert.equal(f.approve(empty.draftId).ok, false);
  assert.equal(f.approve(ready.draftId).ok, true);
});

test('rejects forged, foreign and stale citations plus caller-supplied automatic owners', (t) => {
  const f = fixture(t);
  const otherRoom = f.db.transaction(() => f.rooms.openRoomInTx({
    topic: 'Other discussion', question: 'Separate room', playbook: 'roundtable',
    participants: f.room.participants, unsealed: true,
  })).room;
  const otherSource = f.turn('author', f.source.content, { roomId: otherRoom.roomId });
  for (const task of [
    { ...f.task, source: f.cite(f.source, 'Quote that was never said') },
    { ...f.task, adoption: f.cite(f.adoption, 'Invented adoption') },
    { ...f.task, source: f.cite(otherSource, f.task.source.quote) },
    { ...f.task, ownerRunId: 'host' },
    { ...f.task, source: undefined },
  ]) {
    const rejected = f.propose([task]);
    assert.ok(rejected.draft?.blockedReason);
    assert.equal(rejected.draft?.tasks.length, 0);
    assert.equal(f.approve(rejected.draft!.draftId).ok, false);
  }
  const stale = f.propose([f.task]).draft!;
  const newSource = f.turn('author', 'A new version of the validator is proposed.', { version: 2 });
  assert.equal(f.rooms.getRoom(f.room.roomId)?.proposalVersion, 2);
  assert.equal(f.propose([f.task], 1).ok, false);
  assert.equal(f.approve(stale.draftId).ok, false);
  const current = f.propose([{ ...f.task, source: f.cite(newSource) }], 2).draft!;
  assert.ok(current.blockedReason);
  assert.equal(f.studio.listGroups(f.room.roomId).length, 0);
});

test('adoption must explicitly link the proposal and come from a distinct agreeing speaker', (t) => {
  const f = fixture(t);
  const reject = (adoption: RoomTurnRecord) => {
    const result = f.propose([{ ...f.task, adoption: f.cite(adoption) }]);
    assert.ok(result.draft?.blockedReason);
    assert.equal(result.draft.tasks.length, 0);
  };
  reject(f.turn('host', 'Reject the validator in favor of manual checks.', {
    signal: 'ASK_PEER', replyToTurnId: f.source.turnId,
  }));
  reject(f.turn('author', 'Adopt my own validator proposal.', { replyToTurnId: f.source.turnId }));
  reject(f.turn('host', `Adopt the unrelated alternative in ${f.source.shortId}0.`));
  reject(f.turn('host', 'Adopt an unconnected validator.', { nodeId: 'different-node', replyToTurnId: f.source.turnId }));

  const linked = f.turn('host', `采纳（${f.source.shortId}）的输入校验器。`);
  const valid = f.propose([{ ...f.task, adoption: f.cite(linked) }]);
  assert.equal(valid.draft?.tasks[0]?.provenance?.adoption.turnId, linked.turnId);
});

test('human reassignment retains provenance and retries reuse the approved group', (t) => {
  const f = fixture(t);
  const original = f.propose([f.task]).draft!;
  const [spec] = original.tasks;
  assert.ok(spec);
  assert.equal(f.approve(original.draftId, [{ draftTaskKey: spec.draftTaskKey, ownerRunId: 'missing' }]).ok, false);
  assert.equal(f.studio.listGroups(f.room.roomId).length, 0);
  const override = { draftTaskKey: spec.draftTaskKey, ownerRunId: 'dsh', rationale: 'Operator delegates while author is away' };
  const approved = f.approve(original.draftId, [override]);
  assert.equal(approved.ok, true);
  const task = approved.tasks?.[0];
  assert.equal(task?.ownerRunId, 'dsh');
  assert.notEqual(task?.reviewerRunId, 'dsh');
  assert.equal(task?.provenance?.source.turnId, f.source.turnId);
  assert.equal(task?.provenance?.proposerRunId, 'author');
  assert.equal(task?.provenance?.ownerOverride?.rationale, override.rationale);
  assert.equal(task?.provenance?.ownerOverride?.approvedBy, 'human:owner');
  assert.deepEqual(approved.draft?.tasks[0]?.provenance, task?.provenance);
  const retry = f.approve(original.draftId, [override]);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.group?.groupId, approved.group?.groupId);
  assert.equal(f.approve(original.draftId, [{ ...override, ownerRunId: 'host' }]).ok, false);
  assert.equal(f.studio.listGroups(f.room.roomId).length, 1);
});

test('one-click instructions explain only the approved reassignment matching the current owner', (t) => {
  const f = fixture(t);
  const draft = f.propose([f.task]).draft!;
  const rationale = 'The approved owner has the required access.';
  const approved = f.approve(draft.draftId, [{ draftTaskKey: draft.tasks[0]!.draftTaskKey, ownerRunId: 'dsh', rationale }]);
  const task = approved.tasks![0]!;
  const item = f.studio.approveDispatchPlan({ roomId: f.room.roomId, groupId: task.groupId, actorId: 'human:dispatcher' }).items[0]!;
  assert.match(item.instruction, /【人审改派】/);
  assert.match(item.instruction, /原负责人：author → 当前负责人：dsh/);
  assert.ok(item.instruction.includes(`独立验收人：${task.reviewerRunId}`));
  assert.match(item.instruction, /批准来源：人审分工草案（human:owner）/);
  assert.ok(item.instruction.includes(`批准理由：${rationale}`));
  assert.ok(item.instruction.includes(`原提议：V1 ${f.source.shortId}（author）`));
  assert.match(item.instruction, /执行与验收职责以本次已批准任务卡为准/);
  assert.match(item.instruction, /本地命令：禁止/);
  assert.doesNotMatch(item.instruction, /human:dispatcher/);

  const provenance = task.provenance!;
  const changed = [
    { ...task, provenance: undefined },
    { ...task, provenance: { ...provenance, ownerOverride: undefined } },
    { ...task, provenance: { ...provenance, ownerOverride: { ...provenance.ownerOverride!, toRunId: 'author' } } },
  ];
  for (const ordinary of changed) {
    const text = buildStudioTaskInstruction(ordinary);
    assert.doesNotMatch(text, /【人审改派】|批准理由|human:owner/);
    assert.match(text, /独立验收人：/);
  }
  const permitted = { ...task, authScope: { ...task.authScope, allowCmdDefault: true } };
  assert.match(buildStudioTaskInstruction(permitted), /本地命令：允许.*写入仍限任务批准目录/);
  const listed = { ...task, authScope: { ...task.authScope, allowCmd: [{
    executable: process.execPath, subcommands: ['--version', 'token=example-fixture-secret-1234'],
  }] } };
  const listedText = buildStudioTaskInstruction(listed);
  assert.match(listedText, /本地命令：仅允许列出的命令/);
  assert.match(listedText, /--version/);
  assert.doesNotMatch(listedText, /example-fixture-secret/);
});

test('only explicit human draft approval records new local command consent', (t) => {
  for (const allowLocalCommands of [undefined, false, true] as const) {
    const f = fixture(t);
    const draft = f.propose([f.task]).draft!;
    const approval = { roomId: f.room.roomId, draftId: draft.draftId, approvedBy: 'human:owner', allowLocalCommands };
    assert.equal(f.studio.approveDivisionDraft({ ...approval, approvedBy: 'agent:host', allowLocalCommands: true }).ok, false);
    const approved = f.studio.approveDivisionDraft(approval);
    assert.equal(approved.ok, true);
    assert.equal(approved.draft?.allowLocalCommands, allowLocalCommands === true);
    assert.equal(approved.tasks?.[0]?.authScope.allowCmdDefault, allowLocalCommands === true);
    assert.deepEqual(approved.tasks?.[0]?.authScope.allowCmd, []);
    assert.equal(approved.tasks?.[0]?.provenance?.source.turnId, f.source.turnId);
    const recorded = f.db.getEventsAfter(0, 100).find(event => event.body?.draftId === draft.draftId);
    assert.equal(recorded?.body.allowLocalCommands, allowLocalCommands === true);
    if (allowLocalCommands !== true) {
      assert.equal(f.studio.approveDivisionDraft({ ...approval, allowLocalCommands: true }).ok, false);
      assert.equal(f.studio.getTask(approved.tasks![0]!.taskId)?.authScope.allowCmdDefault, false);
    } else {
      assert.equal(f.studio.approveDivisionDraft({ ...approval, allowLocalCommands: false }).ok, false);
      assert.equal(f.studio.approveDivisionDraft({ ...approval, allowLocalCommands: undefined }).duplicate, true);
    }
  }
  const f = fixture(t);
  const proposed = f.studio.proposeDivisionDraft({ roomId: f.room.roomId, proposedByRunId: 'human:owner', tasks: [{
    title: 'Manual prefilled command scope', deliverable: 'Report', ownerRunId: 'author',
    authScope: { allowCmdDefault: true, allowCmd: [{ executable: process.execPath, subcommands: ['--version'] }] },
  }] }).draft!;
  const denied = f.studio.approveDivisionDraft({ roomId: f.room.roomId, draftId: proposed.draftId,
    approvedBy: 'human:owner', allowLocalCommands: false });
  assert.equal(denied.tasks?.[0]?.authScope.allowCmdDefault, false);
  assert.deepEqual(denied.tasks?.[0]?.authScope.allowCmd, []);

  const legacy = fixture(t);
  const legacyDraft = legacy.studio.proposeDivisionDraft({ roomId: legacy.room.roomId, proposedByRunId: 'human:owner', tasks: [{
    title: 'Legacy manual command scope', deliverable: 'Report', ownerRunId: 'author',
    authScope: { allowCmdDefault: true },
  }] }).draft!;
  const legacyApproval = { roomId: legacy.room.roomId, draftId: legacyDraft.draftId, approvedBy: 'human:owner' };
  assert.equal(legacy.studio.approveDivisionDraft(legacyApproval).tasks?.[0]?.authScope.allowCmdDefault, true);
  assert.equal(legacy.studio.approveDivisionDraft({ ...legacyApproval, allowLocalCommands: false }).ok, false);
  assert.equal(legacy.studio.approveDivisionDraft(legacyApproval).duplicate, true);
});

test('a persisted owner round trip never revives the initial override or its frozen dispatch text', (t) => {
  const f = fixture(t);
  const draft = f.propose([f.task]).draft!;
  assert.equal(draft.tasks[0]?.ownerRunId, 'author');
  const rationale = 'Initial reassignment only';
  const approved = f.approve(draft.draftId, [{ draftTaskKey: draft.tasks[0]!.draftTaskKey, ownerRunId: 'dsh', rationale }]);
  const task = approved.tasks![0]!;
  const params = { roomId: f.room.roomId, groupId: task.groupId, actorId: 'human:dispatcher' };
  const initial = f.studio.approveDispatchPlan(params).items[0]!;
  assert.ok(initial.instruction.includes(rationale));

  const reassign = (ownerRunId: string) => f.studio.reassignTask({
    roomId: f.room.roomId, taskId: task.taskId, ownerRunId, actorLabel: '后续操作者',
  });
  assert.ok(buildStudioTaskInstruction(reassign('dsh')).includes(rationale), 'no actual owner change');
  assert.equal(f.studio.approveDispatchPlan(params).items[0]?.idempotencyKey, initial.idempotencyKey);
  assert.equal(reassign('host').ownerRunId, 'host');
  assert.equal(reassign('dsh').ownerRunId, 'dsh');

  const reopened = new StudioEngine(f.db, f.rooms);
  const current = reopened.getTask(task.taskId)!;
  assert.deepEqual(current.provenance, task.provenance, 'immutable proposal and approval audit');
  assert.doesNotMatch(buildStudioTaskInstruction(current), /【人审改派】|Initial reassignment only|human:owner/);
  const currentDispatch = reopened.approveDispatchPlan(params).items[0]!;
  assert.notEqual(currentDispatch.idempotencyKey, initial.idempotencyKey);
  assert.doesNotMatch(currentDispatch.instruction, /【人审改派】|Initial reassignment only|human:owner/);
  assert.ok(reopened.getTask(task.taskId)!.planDispatches!.some(saved => saved.idempotencyKey === initial.idempotencyKey && saved.instruction === initial.instruction));

  // A legacy copy has generic timeline entries rather than a typed assignment flag.
  const legacy = { ...reopened.getTask(task.taskId)!, ownerOverrideSuperseded: undefined };
  f.db.db.prepare('UPDATE studio_tasks SET state_json = ? WHERE task_id = ?').run(JSON.stringify(legacy), task.taskId);
  assert.doesNotMatch(buildStudioTaskInstruction(reopened.getTask(task.taskId)!), /【人审改派】|Initial reassignment only|human:owner/);
});

test('legacy same-owner history preserves an independently reviewed task and its dispatch', (t) => {
  const f = fixture(t);
  const draft = f.propose([f.task]).draft!;
  const approved = f.approve(draft.draftId, [{ draftTaskKey: draft.tasks[0]!.draftTaskKey, ownerRunId: 'dsh' }]);
  const task = approved.tasks![0]!;
  const params = { roomId: f.room.roomId, groupId: task.groupId, actorId: 'human:dispatcher' };
  const first = f.studio.approveDispatchPlan(params).items[0]!;
  const cwd = task.authScope.allowWrite[0]!;
  const relPath = 'legacy-accepted.txt';
  writeFileSync(join(cwd, relPath), 'Reviewed artifact');
  f.studio.deliverTask({ roomId: f.room.roomId, taskId: task.taskId, actorRunId: task.ownerRunId, actorLabel: task.ownerLabel,
    cwd, relPath, submitForReview: true, enforceApprovedRole: true });
  const reviewed = f.studio.reviewTask({ roomId: f.room.roomId, taskId: task.taskId, handoffRev: 1,
    reviewerRunId: task.reviewerRunId!, reviewerLabel: task.reviewerLabel!, verdict: 'approved' }).task;
  assert.equal(reviewed.currentStep, 'done');
  assert.ok(reviewed.acceptedDefinitionDigest);
  assert.equal(f.studio.reconcileDispatchPlan(params)[0]?.status, 'completed');

  const sameOwner = () => f.studio.reassignTask({ roomId: f.room.roomId, taskId: task.taskId,
    ownerRunId: task.ownerRunId, actorLabel: 'Operator' });
  const legacy = { ...sameOwner(), ownerOverrideSuperseded: undefined };
  f.db.db.prepare('UPDATE studio_tasks SET state_json = ? WHERE task_id = ?').run(JSON.stringify(legacy), task.taskId);
  assert.doesNotMatch(buildStudioTaskInstruction(f.studio.getTask(task.taskId)!), /【人审改派】/);
  assert.equal(f.studio.getTask(task.taskId)?.currentStep, 'done');
  const saved = sameOwner();
  assert.equal(saved.currentStep, 'done');
  assert.equal(saved.acceptedDefinitionDigest, reviewed.acceptedDefinitionDigest);
  assert.equal(saved.ownerOverrideSuperseded, undefined);
  const again = f.studio.approveDispatchPlan(params).items[0]!;
  assert.equal(again.status, 'completed');
  assert.equal(again.idempotencyKey, first.idempotencyKey);
  assert.equal(f.studio.getTask(task.taskId)?.planDispatches?.length, 1);
});

test('approval fixes readiness to the final owner and preserves explicit human backlog', (t) => {
  for (const [offline, reassignedStep] of [['author', 'developing'], ['dsh', 'backlog']] as const) {
    const f = fixture(t, undefined, offline);
    const original = f.propose([f.task]).draft!;
    const approved = f.approve(original.draftId, [{ draftTaskKey: original.tasks[0]!.draftTaskKey, ownerRunId: 'dsh' }]);
    assert.equal(approved.tasks?.[0]?.currentStep, reassignedStep);
    assert.equal(approved.tasks?.[0]?.dispatchReceipts?.length, reassignedStep === 'developing' ? 1 : 0);
  }
  const f = fixture(t);
  const manual = f.studio.proposeDivisionDraft({
    roomId: f.room.roomId, proposedByRunId: 'human:owner',
    tasks: [{ title: 'Defer an existing review', deliverable: 'Report', ownerRunId: 'author', initialStep: 'backlog' }],
  }).draft!;
  const approved = f.approve(manual.draftId, [{ draftTaskKey: manual.tasks[0]!.draftTaskKey, ownerRunId: 'dsh' }]);
  assert.equal(approved.tasks?.[0]?.currentStep, 'backlog');
});

test('draft digest covers deliverable and acceptance, while identical approval remains idempotent', (t) => {
  const f = fixture(t);
  const first = f.propose([f.task]).draft!;
  const approved = f.approve(first.draftId);
  assert.equal(approved.ok, true);
  const repeated = f.propose([f.task]).draft!;
  assert.equal(repeated.draftDigest, first.draftDigest);
  const key = repeated.tasks[0]!.draftTaskKey;
  assert.equal(f.approve(repeated.draftId, [{ draftTaskKey: key, ownerRunId: 'dsh' }]).ok, false);
  assert.equal(f.studio.listGroups(f.room.roomId).length, 1);
  const duplicate = f.approve(repeated.draftId, [{ draftTaskKey: key, ownerRunId: 'author' }]);
  assert.equal(duplicate.group?.groupId, approved.group?.groupId);
  assert.equal(duplicate.draft?.draftId, repeated.draftId);
  assert.equal(f.studio.getRoomDrafts(f.room.roomId).find(draft => draft.draftId === repeated.draftId)?.status, 'approved');
  const modified = f.propose([{ ...f.task, deliverable: 'Validator and schema', acceptanceCriteria: 'Also reject missing schema' }]).draft!;
  assert.notEqual(modified.draftDigest, first.draftDigest);
  assert.equal(f.approve(modified.draftId).duplicate, false);
});

test('malformed override data cannot create an approved group', (t) => {
  const f = fixture(t);
  const draft = f.propose([f.task]).draft!;
  for (const taskOverrides of [null, {}, [null], [{ draftTaskKey: draft.tasks[0]!.draftTaskKey, ownerRunId: 42 }]]) {
    const result = f.studio.approveDivisionDraft({
      roomId: f.room.roomId, draftId: draft.draftId, approvedBy: 'human:owner',
      taskOverrides: taskOverrides as Parameters<StudioEngine['approveDivisionDraft']>[0]['taskOverrides'],
    });
    assert.equal(result.ok, false);
    assert.equal(f.studio.listGroups(f.room.roomId).length, 0);
  }
});

test('human-supplied tasks remain compatible and invalid explicit owners cannot create groups', (t) => {
  const f = fixture(t);
  const tasks = [{ title: 'Review an existing report', deliverable: 'Review', ownerRunId: 'author' }];
  const draft = f.studio.proposeDivisionDraft({
    roomId: f.room.roomId, proposedByRunId: 'host', allowManualTasks: true, tasks,
  }).draft!;
  assert.equal(draft.tasks[0]?.ownerRunId, 'author');
  assert.equal(f.approve(draft.draftId).ok, true);
  assert.throws(() => f.studio.startStudioGroup({
    roomId: f.room.roomId, actorId: 'human:owner', tasks: [{ ...tasks[0]!, ownerRunId: 'invalid' }],
  }), /invalid/);
  assert.equal(f.studio.listGroups(f.room.roomId).length, 1);
});

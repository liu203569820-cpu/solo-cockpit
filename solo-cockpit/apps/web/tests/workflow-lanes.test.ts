import assert from 'node:assert/strict';
import test from 'node:test';
import type { StudioGroupRecord, StudioTaskRecord } from '@cockpit/contracts';
import type { RoomStudioResponse } from '../src/core/api.ts';
import { buildWorkflowLanes, hasCurrentIndependentReview } from '../src/core/workflow-lanes.ts';

type WorkflowStudio = Pick<RoomStudioResponse, 'groups' | 'tasks' | 'closureByGroup'>;
type Closure = RoomStudioResponse['closureByGroup'][string];

function task(id = 'task-a', overrides: Partial<StudioTaskRecord> = {}): StudioTaskRecord {
  return {
    taskId: id, roomId: 'room', groupId: 'current', title: id, deliverable: 'package',
    taskKind: 'code', ownerRunId: `${id}-owner`, ownerLabel: `${id} owner`,
    reviewerRunId: `${id}-reviewer`, reviewerLabel: `${id} reviewer`,
    currentStep: 'done', handoffRev: 2, rejectCount: 0, maxRejects: 2,
    acceptedDefinitionDigest: `${id}-definition`, dependsOn: [],
    latestHandoff: {
      taskId: id, handoffRev: 2, cwd: '.', relPath: 'package.json', contentHash: `${id}-content`,
      deliveredBy: `${id}-owner`, deliveredAt: 2,
    },
    reviews: [{
      reviewId: `${id}-review`, taskId: id, handoffRev: 2,
      reviewerRunId: `${id}-reviewer`, reviewerLabel: `${id} reviewer`, verdict: 'approved',
      acceptedDefinitionDigest: `${id}-definition`, ts: 3,
    }],
    authScope: { allowWrite: [], allowCmd: [] }, handoffHistory: [], requests: [], timeline: [],
    displayStatus: 'done', blocked: false, pendingMissingCount: 0, revision: 1,
    createdAt: 1, updatedAt: 3, ...overrides,
  };
}

function group(overrides: Partial<StudioGroupRecord> = {}): StudioGroupRecord {
  return {
    groupId: 'current', roomId: 'room', title: 'current', integratorRunId: 'integrator',
    integratorLabel: 'integrator', status: 'integrated', integrationRunCount: 1,
    lastComboDigest: 'combo-v2', lastIntegrationPassed: true, finalReportCount: 1,
    createdAt: 1, updatedAt: 3, ...overrides,
  };
}

function studio(
  tasks: StudioTaskRecord[] = [task()],
  groupOverrides: Partial<StudioGroupRecord> = {},
  closureOverrides: Partial<Closure> = {},
): WorkflowStudio {
  const current = group(groupOverrides);
  return {
    groups: [current], tasks,
    closureByGroup: { [current.groupId]: {
      ready: true, comboDigest: 'combo-v2', mismatches: [], missingRequests: [],
      undeliveredTasks: [], unapprovedTasks: [], blockedTasks: [], divergedDataTasks: [],
      ...closureOverrides,
    } },
  };
}

const currentRoom = { activeGroupId: 'current' };

test('resolved review notices do not masquerade as current blockers after acceptance', () => {
  const accepted = task('accepted', { needsReviewNotice: '旧版退回，待归因', pendingMissingSummary: '旧版待补' });
  const view = buildWorkflowLanes(currentRoom, studio([accepted]));
  assert.equal(view.lanes[0].accepted, true);
  assert.doesNotMatch(view.lanes[0].reason, /旧版|待补|待归因/);
});

test('internal stop loss remains internal and cannot be mistaken for accepted work', () => {
  const held = task('held', { stopLoss: { status: 'internal_paused', triggeredAt: 3, rejectCountAtTrigger: 2, ownerRunId: 'held-owner', summary: '负责人联合验收人内部归因' } });
  const view = buildWorkflowLanes(currentRoom, studio([held]));
  assert.equal(view.lanes[0].label, '内部归因中');
  assert.equal(view.lanes[0].accepted, false);
  assert.equal(view.lanes[0].blocked, true);
  assert.equal(view.delivered, false);
});

test('an explicit customer escalation does not block unrelated work', () => {
  const held = task('held', { stopLoss: { status: 'escalated_human', triggeredAt: 3, rejectCountAtTrigger: 2, ownerRunId: 'held-owner', summary: '权限变更待确认' } });
  const view = buildWorkflowLanes(currentRoom, studio([held, task('independent')]));
  assert.equal(view.lanes[0].label, '待客户取舍');
  assert.equal(view.lanes[0].blocked, true);
  assert.equal(view.lanes[1].blocked, false);
});

test('current independent review and the exact passed combination prove delivery', () => {
  const input = studio();
  assert.equal(hasCurrentIndependentReview(input.tasks[0]), true);
  const view = buildWorkflowLanes(currentRoom, input);
  assert.equal(view.delivered, true);
  assert.equal(view.lanes[0].accepted, true);
});

test('done without a review remains unverified and cannot complete the group', () => {
  const view = buildWorkflowLanes(currentRoom, studio([task('task-a', { reviews: [] })]));
  assert.equal(view.lanes[0].accepted, false);
  assert.equal(view.lanes[0].phase, 3);
  assert.equal(view.delivered, false);
});

test('missing, self-assigned, or unexpected reviewers cannot approve a handoff', () => {
  const original = task();
  const variants = [
    task('task-a', { reviewerRunId: undefined }),
    task('task-a', { reviewerRunId: original.ownerRunId }),
    task('task-a', { reviews: [{ ...original.reviews[0], reviewerRunId: 'unexpected-reviewer' }] }),
  ];
  variants.forEach((candidate, index) => assert.equal(hasCurrentIndependentReview(candidate), false, `variant ${index}`));
});

test('an approval of an earlier handoff revision cannot approve the current handoff', () => {
  const original = task();
  const candidate = task('task-a', { reviews: [{ ...original.reviews[0], handoffRev: 1 }] });
  assert.equal(hasCurrentIndependentReview(candidate), false);
  assert.equal(buildWorkflowLanes(currentRoom, studio([candidate])).delivered, false);
});

test('missing or changed definition digests invalidate an otherwise current approval', () => {
  const original = task();
  for (const digest of [undefined, 'different-definition']) {
    const candidate = task('task-a', { acceptedDefinitionDigest: digest });
    assert.equal(hasCurrentIndependentReview(candidate), false);
  }
  assert.equal(hasCurrentIndependentReview(task('task-a', {
    reviews: [{ ...original.reviews[0], acceptedDefinitionDigest: undefined }],
  })), false);
});

test('an archived approval cannot establish current acceptance', () => {
  const original = task();
  const candidate = task('task-a', { reviews: [{ ...original.reviews[0], staleArchived: true }] });
  assert.equal(hasCurrentIndependentReview(candidate), false);
});

test('a later rejection of the same revision overrides an earlier approval', () => {
  const original = task();
  const candidate = task('task-a', { reviews: [
    original.reviews[0],
    { ...original.reviews[0], reviewId: 'later-rejection', verdict: 'rejected', ts: 4 },
  ] });
  assert.equal(hasCurrentIndependentReview(candidate), false);
  assert.equal(buildWorkflowLanes(currentRoom, studio([candidate])).delivered, false);
});

test('a handoff submitted by its reviewer cannot be independently accepted', () => {
  const original = task();
  for (const deliveredBy of [original.reviewerRunId!, original.reviewerLabel!]) {
    const candidate = task('task-a', { latestHandoff: { ...original.latestHandoff!, deliveredBy } });
    assert.equal(hasCurrentIndependentReview(candidate), false, deliveredBy);
  }
});

test('individual acceptance can coexist with a group still waiting for integration', () => {
  const view = buildWorkflowLanes(currentRoom, studio([task()], {
    status: 'active', lastIntegrationPassed: false, integrationRunCount: 0,
  }));
  assert.equal(view.lanes[0].accepted, true);
  assert.equal(view.lanes[0].phase, 4);
  assert.equal(view.delivered, false);
});

test('integration requires current closure, matching digest, a passed run, and nonempty work', () => {
  const invalidInputs = [
    studio([task()], {}, { ready: false }),
    studio([task()], {}, { comboDigest: 'new-combination' }),
    studio([task()], { lastIntegrationPassed: false }),
    studio([task()], { lastComboDigest: undefined }),
    studio([task()], { status: 'active' }),
    studio([]),
  ];
  invalidInputs.forEach((input, index) => assert.equal(buildWorkflowLanes(currentRoom, input).delivered, false, `variant ${index}`));
});

test('an integrated previous group cannot complete the explicitly active group', () => {
  const input = studio([task()], { status: 'active', createdAt: 1 });
  input.groups.push(group({ groupId: 'previous', status: 'integrated', createdAt: 100 }));
  input.tasks.push(task('previous-task', { groupId: 'previous' }));
  const view = buildWorkflowLanes(currentRoom, input);
  assert.equal(view.group?.groupId, 'current');
  assert.equal(view.delivered, false);
  assert.deepEqual(view.lanes.map((lane) => lane.task.taskId), ['task-a']);
});

test('an unresolved active group does not fall back to a completed previous group', () => {
  const view = buildWorkflowLanes({ activeGroupId: 'missing' }, studio());
  assert.equal(view.group, undefined);
  assert.deepEqual(view.lanes, []);
  assert.equal(view.delivered, false);
});

test('another group cannot contribute a lane or contaminate the current closure', () => {
  const input = studio();
  input.groups.push(group({ groupId: 'other', status: 'active' }));
  input.tasks.push(task('other-task', { groupId: 'other', blocked: true, reviews: [] }));
  const view = buildWorkflowLanes(currentRoom, input);
  assert.deepEqual(view.lanes.map((lane) => lane.task.taskId), ['task-a']);
  assert.equal(view.delivered, true);
});

test('a blocked task does not mark an unrelated branch as blocked', () => {
  const input = studio([
    task('blocked-task', { blocked: true, blockedReason: 'upstream not ready', currentStep: 'developing', reviews: [] }),
    task('independent-task', { currentStep: 'developing', reviews: [] }),
  ]);
  const view = buildWorkflowLanes(currentRoom, input);
  assert.equal(view.lanes.find((lane) => lane.task.taskId === 'blocked-task')?.blocked, true);
  assert.equal(view.lanes.find((lane) => lane.task.taskId === 'independent-task')?.blocked, false);
  assert.equal(view.delivered, false);
});

test('missing and cross-group dependencies remain unresolved instead of borrowing an unrelated task', () => {
  const downstream = task('downstream', { dependsOn: [
    { taskId: 'missing-task', handoffRev: 1 },
    { taskId: 'foreign-task', handoffRev: 2 },
  ] });
  const input = studio([downstream, task('foreign-task', { groupId: 'other' })]);
  const view = buildWorkflowLanes(currentRoom, input);
  assert.deepEqual(view.lanes[0].dependencies.map(({ taskId, missing }) => ({ taskId, missing })), [
    { taskId: 'missing-task', missing: true },
    { taskId: 'foreign-task', missing: true },
  ]);
  assert.equal(view.delivered, false, 'unresolved dependencies cannot prove the current combination complete');
});

test('dependency revision drift blocks delivery even when the closure claims readiness', () => {
  const upstream = task('upstream');
  const downstream = task('downstream', { dependsOn: [{ taskId: upstream.taskId, handoffRev: 1 }] });
  const input = studio([upstream, downstream]);
  const drifted = buildWorkflowLanes(currentRoom, input);
  assert.equal(input.closureByGroup.current.ready, true);
  assert.equal(drifted.lanes.every((lane) => lane.accepted), true, 'each independent review is current');
  assert.equal(drifted.lanes.find((lane) => lane.task.taskId === 'downstream')?.dependencies[0].versionMismatch, true);
  assert.equal(drifted.delivered, false);

  const matched = studio([upstream, task('downstream', { dependsOn: [{ taskId: upstream.taskId, handoffRev: upstream.handoffRev }] })]);
  assert.equal(buildWorkflowLanes(currentRoom, matched).delivered, true, 'matching the exact approved input removes only this blocker');
});

test('changing the active dispatch definition invalidates its previous review', () => {
  const original = task();
  const dispatch = {
    idempotencyKey: 'current-dispatch', specDigest: 'current-spec', definitionDigest: original.acceptedDefinitionDigest!,
    approvedPlanVersion: 1, approvedBy: 'human', approvedAt: 1, handoffRev: original.handoffRev,
    instruction: 'approved work', status: 'completed' as const, updatedAt: 3,
  };
  const matched = task('task-a', { activePlanDispatchKey: dispatch.idempotencyKey, planDispatches: [dispatch] });
  assert.equal(hasCurrentIndependentReview(matched), true);
  assert.equal(buildWorkflowLanes(currentRoom, studio([matched])).delivered, true);

  const changed = task('task-a', {
    activePlanDispatchKey: dispatch.idempotencyKey,
    planDispatches: [{ ...dispatch, definitionDigest: 'new-approved-definition' }],
  });
  assert.equal(changed.handoffRev, original.handoffRev, 'a definition change may preserve the artifact revision');
  assert.equal(hasCurrentIndependentReview(changed), false);
  assert.equal(buildWorkflowLanes(currentRoom, studio([changed])).delivered, false);
});

test('primary_tampered worktree blocks only the affected task and surfaces conflict peers & lastEvidencedAction', () => {
  const tampered = task('task-wt', {
    currentStep: 'developing',
    worktree: {
      repoPath: 'C:/repo',
      worktreePath: 'C:/repo/.worktrees/wt-1',
      branch: 'studio/wt-1',
      baseSha: '11111111',
      state: 'primary_tampered',
      mode: 'semi_auto_manual_cwd',
      lastPrimaryCheck: {
        ok: false,
        headSha: '11111111',
        branch: 'main',
        headChanged: false,
        branchChanged: false,
        addedDirtyFiles: [],
        modifiedBaselineFiles: ['primary-dirty.ts'],
        removedBaselineFiles: [],
        reason: '主仓既有脏文件 SHA-256 发生变化：primary-dirty.ts',
        checkedAt: 10,
      },
      updatedAt: 10,
    },
  });
  const peer = task('task-clean', {
    currentStep: 'developing',
    timeline: [{ entryId: 'tl1', kind: 'created', actorLabel: '操作者', summary: '已派单开工', ts: 5 }],
  });
  const base = studio([tampered, peer]);
  const view = buildWorkflowLanes(currentRoom, {
    ...base,
    conflictsByTask: {
      'task-wt': [{ taskId: 'task-clean', title: 'task-clean', ownerLabel: 'task-clean owner', files: ['shared.ts'] }],
    },
  });
  const laneWt = view.lanes.find((l) => l.task.taskId === 'task-wt')!;
  const laneClean = view.lanes.find((l) => l.task.taskId === 'task-clean')!;
  assert.equal(laneWt.blocked, true);
  assert.equal(laneWt.label, '主仓防串写告警');
  assert.match(laneWt.lastEvidencedAction ?? '', /primary-dirty\.ts/);
  assert.equal(laneWt.fileConflictPeers.length, 1);
  assert.equal(laneClean.blocked, false);
  assert.match(laneClean.lastEvidencedAction ?? '', /已派单开工/);
});

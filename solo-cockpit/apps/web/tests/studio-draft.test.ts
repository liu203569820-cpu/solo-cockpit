import assert from 'node:assert/strict';
import test from 'node:test';
import type { RoomParticipant, StudioDivisionDraft, StudioDraftTaskSpec } from '@cockpit/contracts';
import { buildStudioDraftOwnerOverrides, studioDraftBlockReason, studioDraftOwnerOptions } from '../src/core/studio-draft.ts';

const room = { hostTerm: 2, proposalVersion: 3 };
const task: StudioDraftTaskSpec = {
  draftTaskKey: 'task-1',
  title: 'Retry receipt',
  deliverable: 'Retry result',
  ownerRunId: 'author',
  ownerLabel: 'Author',
  acceptanceCriteria: 'A repeated request creates a single receipt',
  provenance: {
    proposalVersion: 3,
    proposerRunId: 'author',
    proposerLabel: 'Author',
    source: { turnId: 'turn-9', shortId: 'M9', quote: 'Reuse the request identifier.' },
    adoption: { turnId: 'turn-10', shortId: 'M10', quote: 'Implement the request identifier.' },
  },
};

function draft(values: Partial<StudioDivisionDraft> = {}): StudioDivisionDraft {
  return {
    draftId: 'draft-1',
    roomId: 'room-1',
    title: 'Plan',
    proposedByRunId: 'host',
    proposedByLabel: 'Host',
    ...room,
    voteSummary: '2/2',
    integratorRunId: 'host',
    integratorLabel: 'Host',
    tasks: [task],
    planOrigin: 'discussion',
    draftDigest: 'digest',
    status: 'pending_review',
    createdAt: 1,
    updatedAt: 1,
    ...values,
  };
}

function participant(runId: string): RoomParticipant {
  return { runId, taskId: 'task', nodeId: 'node', profileId: 'profile', roleLabel: runId };
}

test('only current nonempty discussion drafts with provenance and explicit human drafts are ready', () => {
  assert.equal(studioDraftBlockReason(draft(), room), undefined);
  assert.equal(studioDraftBlockReason(draft({ blockedReason: 'Wait for adoption citation' }), room), 'Wait for adoption citation');
  assert.ok(studioDraftBlockReason(draft({ tasks: [] }), room));
  assert.ok(studioDraftBlockReason(draft(), { ...room, proposalVersion: 4 }));
  assert.ok(studioDraftBlockReason(draft(), { ...room, hostTerm: 4 }));

  const manualTask = { ...task, provenance: undefined };
  assert.ok(studioDraftBlockReason(draft({ planOrigin: undefined, tasks: [manualTask] }), room));
  assert.equal(studioDraftBlockReason(draft({ planOrigin: 'human', tasks: [manualTask] }), room), undefined);
});

test('owner overrides include only active task choices for real room members and preserve cited provenance', () => {
  const eligible = studioDraftOwnerOptions(['replacement', 'human', 'author', 'human:operator'].map(participant));
  assert.deepEqual(eligible.map(({ runId }) => runId), ['replacement', 'author']);
  const plan = draft({ tasks: [task, { ...task, draftTaskKey: 'unchanged' }, { ...task, draftTaskKey: 'unknown' }] });
  assert.deepEqual(buildStudioDraftOwnerOverrides(plan, {
    'task-1': 'replacement',
    unchanged: 'author',
    unknown: 'human:operator',
    'other-draft-task': 'replacement',
  }, eligible), [{ draftTaskKey: 'task-1', ownerRunId: 'replacement', rationale: '操作者在分工卡改派' }]);
  assert.equal(plan.tasks[0]?.ownerRunId, 'author');
  assert.equal(plan.tasks[0]?.provenance?.proposerRunId, 'author');
  assert.equal(plan.tasks[0]?.provenance?.source.shortId, 'M9');
  assert.equal(plan.tasks[0]?.provenance?.adoption.shortId, 'M10');
});

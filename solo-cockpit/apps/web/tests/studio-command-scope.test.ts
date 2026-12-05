import assert from 'node:assert/strict';
import test from 'node:test';
import type { RoomParticipant, RoomRelayCardMeta, StudioDraftTaskSpec, StudioTaskRecord } from '@cockpit/contracts';
import { draftCodexTaskScopeBlockReason, studioDraftScopeRows, studioRelayRetryPolicy } from '../src/core/studio-command-scope.ts';
import * as commandPolicy from '../src/core/studio-command-scope.ts';

const owner = {
  runId: 'codex-seat',
  tool: 'codex',
  sourceSessionId: 'original-thread',
  cwd: 'C:/approved',
} satisfies Partial<RoomParticipant>;

const task = {
  revision: 3,
  activePlanDispatchKey: 'attempt-1',
  planDispatches: [{ idempotencyKey: 'attempt-1', relayId: 'failed-1' }],
  authScope: { allowWrite: ['C:/approved', 'D:/another-root'], allowCmdDefault: false, allowCmd: [] },
} satisfies Pick<StudioTaskRecord, 'revision' | 'activePlanDispatchKey' | 'authScope'> & { planDispatches: Array<{ idempotencyKey: string; relayId: string }> };

const failed = {
  relayId: 'failed-1',
  kind: 'plan_task',
  status: 'failed',
  errorReason: '[CODEX_SCOPE_NOT_STARTED] incompatible scope',
} satisfies Partial<RoomRelayCardMeta>;

test('draft preflight uses the selected owner and explicitly selected command permission', () => {
  const draftTask = { ownerRunId: 'initial-owner', authScope: undefined } satisfies Partial<StudioDraftTaskSpec>;
  assert.match(draftCodexTaskScopeBlockReason(draftTask, owner, false) ?? '', /命令/);
  assert.equal(draftCodexTaskScopeBlockReason(draftTask, owner, true), undefined);
  assert.equal(draftCodexTaskScopeBlockReason(draftTask, { ...owner, tool: 'antigravity' }, false), undefined);
  assert.match(draftCodexTaskScopeBlockReason(draftTask, { ...owner, sourceSessionId: undefined }, true) ?? '', /原会话/);
  assert.match(draftCodexTaskScopeBlockReason({ ...draftTask, authScope: { allowWrite: [] } }, owner, false) ?? '', /只读|写目录/);
});

test('draft preflight marks only the incompatible task after a human reassigns an owner', () => {
  const antigravity = { ...owner, runId: 'anti-seat', tool: 'antigravity' } as RoomParticipant;
  const first = { draftTaskKey: 'dt-1', ownerRunId: antigravity.runId } as StudioDraftTaskSpec;
  const second = { ...first, draftTaskKey: 'dt-2' };
  const rows = studioDraftScopeRows([first, second], [antigravity, owner as RoomParticipant], [
    { draftTaskKey: 'dt-1', ownerRunId: owner.runId },
  ], false);
  assert.equal(rows[0]?.ownerRunId, owner.runId);
  assert.match(rows[0]?.blockReason ?? '', /命令/);
  assert.equal(rows[1]?.ownerRunId, antigravity.runId);
  assert.equal(rows[1]?.blockReason, undefined);
});

test('only the current failed Codex plan with a bound original session can grant commands for retry', () => {
  const policy = studioRelayRetryPolicy(failed, task, owner);
  assert.match(policy.blockReason ?? '', /命令/);
  assert.deepEqual(policy.commandApproval, {
    currentCommands: '禁止本地命令',
    writableRoots: task.authScope.allowWrite,
    confirmation: { allowSandboxedCommands: true, expectedTaskRevision: 3, expectedActivePlanDispatchKey: 'attempt-1' },
  });
  const unbound = studioRelayRetryPolicy(failed, task, { ...owner, sourceSessionId: undefined });
  assert.match(unbound.blockReason ?? '', /原会话/);
  assert.equal(unbound.commandApproval, undefined);
  const stale = studioRelayRetryPolicy({ ...failed, relayId: 'old-attempt' }, task, owner);
  assert.match(stale.blockReason ?? '', /当前批次/);
  assert.equal(stale.commandApproval, undefined);
  assert.equal(studioRelayRetryPolicy(failed, undefined, owner).commandApproval, undefined);
  assert.equal(studioRelayRetryPolicy(failed, task, { ...owner, tool: 'antigravity' }).commandApproval, undefined);
  assert.equal(studioRelayRetryPolicy({ ...failed, errorReason: 'other error' }, task, owner).commandApproval, undefined);
});

test('retry discloses the previous allowlist and requires no grant for compatible scopes', () => {
  const allowlist = [{ executable: 'C:/tools/git.exe', subcommands: ['status'] }];
  const worktreePath = 'C:/approved/worktree';
  const listed = studioRelayRetryPolicy(failed, { ...task, authScope: { ...task.authScope, allowCmd: allowlist, worktreePath } }, owner);
  assert.match(listed.commandApproval?.currentCommands ?? '', /白名单.*C:\/tools\/git.exe status/);
  assert.equal(listed.commandApproval?.worktreePath, worktreePath);
  assert.equal(studioRelayRetryPolicy(failed, { ...task, authScope: { ...task.authScope, allowCmdDefault: true } }, owner).blockReason, undefined);
  assert.equal(studioRelayRetryPolicy({ ...failed, kind: 'mention_qa' }, task, owner).blockReason, undefined);
});

test('only blocked approved tasks without a relay can request an unsent command grant', () => {
  const { studioUnsentCommandApproval } = commandPolicy;
  assert.equal(studioUnsentCommandApproval(task, owner), undefined);
  const beforeDispatch = { ...task, planDispatches: [{ idempotencyKey: 'attempt-1', status: 'blocked' as const }] };
  const blocked = studioUnsentCommandApproval(beforeDispatch, owner);
  assert.equal(blocked?.confirmation.expectedActivePlanDispatchKey, 'attempt-1');
  assert.deepEqual(blocked?.writableRoots, task.authScope.allowWrite);
  assert.ok(studioUnsentCommandApproval({
    ...beforeDispatch, planDispatches: [{ idempotencyKey: 'attempt-1', status: 'waiting_dependency' }],
  }, owner));
  assert.equal(studioUnsentCommandApproval({
    ...beforeDispatch, planDispatches: [{ idempotencyKey: 'attempt-1', status: 'queued' }],
  }, owner), undefined);
  assert.equal(studioUnsentCommandApproval(beforeDispatch, { ...owner, sourceSessionId: undefined }), undefined);
});

test('read-only native tasks cannot request either kind of command grant', () => {
  const readOnly = { ...task, authScope: { ...task.authScope, allowWriteDefault: false } };
  const policy = studioRelayRetryPolicy(failed, readOnly, owner);
  assert.match(policy.blockReason ?? '', /只读|写目录/);
  assert.equal(policy.commandApproval, undefined);
  assert.equal(commandPolicy.studioUnsentCommandApproval({
    ...readOnly, planDispatches: [{ idempotencyKey: 'attempt-1', status: 'blocked' }],
  }, owner), undefined);
});

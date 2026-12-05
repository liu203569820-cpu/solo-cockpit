import type { RoomParticipant, RoomRecord, StudioDivisionDraft } from '@cockpit/contracts';

type DraftVersion = Pick<RoomRecord, 'hostTerm' | 'proposalVersion'>;

export function isCurrentStudioDraft(draft: StudioDivisionDraft, room: DraftVersion): boolean {
  return draft.hostTerm === (room.hostTerm ?? 1) && draft.proposalVersion === (room.proposalVersion ?? 1);
}

export function studioDraftBlockReason(draft: StudioDivisionDraft, room: DraftVersion): string | undefined {
  if (!isCurrentStudioDraft(draft, room)) return '主持任期或提案版本已变更，请核对当前分工草案。';
  if (draft.blockedReason) return draft.blockedReason;
  if (!draft.tasks.length) return '待补分工任务。请补充交付物、验收条件及提议和采纳引用。';
  if (draft.planOrigin !== 'human' && draft.tasks.some((task) =>
    task.provenance?.proposalVersion !== draft.proposalVersion || task.provenance.proposerRunId !== task.ownerRunId
  )) return '草案缺少当前提案的任务来源，请根据讨论重新拟定分工。';
  return undefined;
}

export function studioDraftOwnerOptions(participants: readonly RoomParticipant[]): RoomParticipant[] {
  return participants.filter(({ runId }) => runId !== 'human' && !runId.startsWith('human:'));
}

export function buildStudioDraftOwnerOverrides(
  draft: StudioDivisionDraft,
  choices: Readonly<Record<string, string>> | undefined,
  owners: readonly RoomParticipant[]
): Array<{ draftTaskKey: string; ownerRunId: string; rationale: string }> {
  return draft.tasks.flatMap(({ draftTaskKey, ownerRunId }) => {
    const selectedRunId = choices?.[draftTaskKey];
    return selectedRunId && selectedRunId !== ownerRunId && owners.some(({ runId }) => runId === selectedRunId)
      ? [{ draftTaskKey, ownerRunId: selectedRunId, rationale: '操作者在分工卡改派' }]
      : [];
  });
}

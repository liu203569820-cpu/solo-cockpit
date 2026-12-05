import type { RoomRecord, StudioGroupRecord, StudioDivisionDraft } from '@cockpit/contracts';

export const TOPIC_STEPS = ['讨论', '确认分工', '执行协作', '交付'] as const;
export interface TopicWorkflowView {
  step: 0 | 1 | 2 | 3;
  label: string;
  notice: string;
  paused: boolean;
  delivered: boolean;
}
export interface TopicRoomExtras {
  teamGroupId?: string;
  teamGroupName?: string;
  topicStage?: 'discussing' | 'confirm_plan' | 'executing' | 'delivered';
  topicPaused?: boolean;
  topicWithdrawn?: boolean;
}

export function groupTopicRooms<T extends Pick<RoomRecord, 'roomId' | 'topic'> & TopicRoomExtras>(rooms: T[]) {
  const teams = new Map<string, { id: string; label: string; rooms: T[] }>();
  for (const room of rooms) {
    const id = room.teamGroupId || room.roomId;
    if (!teams.has(id)) teams.set(id, { id, label: room.teamGroupName || room.topic, rooms: [] });
    teams.get(id)!.rooms.push(room);
  }
  return [...teams.values()];
}

/** The Hub's current integration record, not a stopped discussion or a worker reply, proves delivery. */
export function describeTopicWorkflow(
  room: Pick<RoomRecord, 'status' | 'activeGroupId' | 'hostTerm'> & TopicRoomExtras,
  groups: StudioGroupRecord[] = [],
  drafts: StudioDivisionDraft[] = [],
  deliveryVerified = false,
): TopicWorkflowView {
  const group = room.activeGroupId
    ? groups.find((g) => g.groupId === room.activeGroupId)
    : [...groups].sort((a, b) => b.createdAt - a.createdAt)[0];
  const paused = room.topicPaused || room.status === 'paused' || room.status === 'pause_pending';
  const delivered =
    (group?.status === 'integrated' && deliveryVerified) ||
    Boolean(group?.status === 'integrated' && group?.humanQuickCompleted && group?.lastIntegrationPassed);
  const pending = drafts.some((d) => d.status === 'pending_review' && d.hostTerm === (room.hostTerm ?? 1));
  const step = delivered ? 3 : group || room.status === 'executing' || room.topicStage === 'executing' ? 2 : pending || room.status === 'consensus' || room.topicStage === 'confirm_plan' ? 1 : 0;
  const notice = delivered
    ? '交付与联测记录已确认，可在原话题查看结果。'
    : room.topicWithdrawn
      ? '已撤回，后续投递已停止；已执行或在途工作的影响保留，不自动回滚。'
      : paused
      ? room.status === 'pause_pending' ? '正在暂停后续调度，已开始的工作仍需核对结果。' : '已暂停；已执行的影响保留，不自动回滚。'
      : room.status === 'closed'
        ? '话题已关闭；尚无当前交付通过记录。'
        : room.status === 'escalated'
          ? '有待取舍的问题，请在本话题确认。'
          : step === 2
            ? '成员按分工执行；可在本话题 @同事协作，进展与交付回到这里。'
            : step === 1 ? '确认目标、分工与验收条件后，点一次即可开工。' : '成员讨论方案并整理分工，你可随时补充目标。';
  return { step, label: TOPIC_STEPS[step], notice, paused: Boolean(paused), delivered };
}

/** Ignore token/progress traces; business changes invalidate both the room and its task view. */
export function isTopicSyncEvent(e: { kind: string; roomId?: string; body?: Record<string, unknown> }): boolean {
  if (e.body?.liveTrace) return false;
  return e.kind.startsWith('room.') || e.kind.startsWith('studio.') ||
    (e.kind === 'system.notice' && Boolean(e.roomId)) ||
    ['approval.required', 'approval.decided', 'node.status', 'run.completed', 'run.failed'].includes(e.kind);
}

/** Shared across duplicate UI entry points; failed requests release the key for an explicit retry. */
export function createSingleFlight() {
  const pending = new Map<string, Promise<unknown>>();
  return function singleFlight<T>(key: string, run: () => Promise<T>): Promise<T> {
    const existing = pending.get(key);
    if (existing) return existing as Promise<T>;
    const promise = Promise.resolve().then(run);
    pending.set(key, promise);
    void promise.finally(() => { if (pending.get(key) === promise) pending.delete(key); }).catch(() => {});
    return promise;
  };
}

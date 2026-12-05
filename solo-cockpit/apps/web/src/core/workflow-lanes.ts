import type { RoomRecord, StudioGroupRecord, StudioTaskRecord, StudioTaskWorktreeMeta } from '@cockpit/contracts';
import type { RoomStudioResponse } from './api.js';

export const WORKFLOW_PHASES = ['对齐目标', '确认分工', '执行协作', '独立验收', '集成交付'] as const;
export interface WorkflowLane {
  task: StudioTaskRecord;
  phase: 1 | 2 | 3 | 4;
  label: string;
  accepted: boolean;
  blocked: boolean;
  reason: string;
  lastEvidencedAction?: string;
  worktreeBranch?: string;
  worktreeState?: StudioTaskWorktreeMeta['state'];
  worktreeMode?: StudioTaskWorktreeMeta['mode'];
  fileConflictPeers: Array<{ taskId: string; title: string; ownerLabel: string; files: string[] }>;
  dependencies: Array<{ taskId: string; title: string; missing: boolean; versionMismatch: boolean }>;
}
export interface WorkflowLanesView {
  group?: StudioGroupRecord;
  lanes: WorkflowLane[];
  delivered: boolean;
  integrationLabel: string;
}

/** A green handoff is bound to the current revision, definition, and independent reviewer. */
export function hasCurrentIndependentReview(task: StudioTaskRecord): boolean {
  if (task.handoffRev < 1 || !task.reviewerRunId || task.reviewerRunId === task.ownerRunId) return false;
  const deliveredBy = task.latestHandoff?.deliveredBy;
  if (deliveredBy && (deliveredBy === task.reviewerRunId || deliveredBy === task.reviewerLabel)) return false;
  const review = [...(task.reviews ?? [])].reverse().find((r) => !r.staleArchived && r.handoffRev === task.handoffRev);
  if (!review || review.verdict !== 'approved' || review.reviewerRunId !== task.reviewerRunId || review.reviewerRunId === task.ownerRunId) return false;
  const currentDispatch = task.planDispatches?.find((p) => p.idempotencyKey === task.activePlanDispatchKey);
  if (currentDispatch?.definitionDigest && currentDispatch.definitionDigest !== task.acceptedDefinitionDigest) return false;
  return Boolean(task.acceptedDefinitionDigest && review.acceptedDefinitionDigest === task.acceptedDefinitionDigest);
}

/** Read-only projection. It cannot approve a task, release a dependency, or change execution. */
export function buildWorkflowLanes(
  room: Pick<RoomRecord, 'activeGroupId'>,
  studio: Pick<RoomStudioResponse, 'groups' | 'tasks' | 'closureByGroup' | 'conflictsByTask'>,
): WorkflowLanesView {
  const group = room.activeGroupId
    ? studio.groups.find((g) => g.groupId === room.activeGroupId)
    : [...studio.groups].sort((a, b) => b.createdAt - a.createdAt)[0];
  const tasks = group ? studio.tasks.filter((t) => t.groupId === group.groupId) : [];
  const groupQuickDone = Boolean(group?.humanQuickCompleted && group?.status === 'integrated' && group?.lastIntegrationPassed);
  const lanes: WorkflowLane[] = tasks.map((task) => {
    const fileConflictPeers = studio.conflictsByTask?.[task.taskId] ?? [];
    const latestTimeline = task.timeline[task.timeline.length - 1];
    const worktreeBranch = task.worktree?.branch ?? task.authScope.branch;
    const worktreeState = task.worktree?.state;
    const worktreeMode =
      task.worktree?.mode ??
      (task.ownerTool === 'workbuddy' ? (task.authScope.workbuddyStage ?? 'readonly_review') : undefined);
    const primaryTampered = worktreeState === 'primary_tampered';
    const lastEvidencedAction = primaryTampered
      ? `主仓防串写告警：${task.worktree?.lastPrimaryCheck?.reason ?? '主仓相对开工基线存在未授权变动'}`
      : task.needsReviewNotice
        ? task.needsReviewNotice
        : latestTimeline
          ? `${latestTimeline.actorLabel}：${latestTimeline.summary}`
          : task.latestHandoff
            ? `${task.latestHandoff.deliveredBy}：交付 V${task.latestHandoff.handoffRev} (${task.latestHandoff.relPath})`
            : undefined;

    if (groupQuickDone) {
      return {
        task,
        phase: 4,
        label: '已确认交付',
        accepted: true,
        blocked: false,
        reason: '操作者已直接确认完成交付结案。',
        lastEvidencedAction,
        worktreeBranch,
        worktreeState,
        worktreeMode,
        fileConflictPeers,
        dependencies: task.dependsOn.map((dep) => {
          const upstream = studio.tasks.find((t) => t.taskId === dep.taskId && t.groupId === task.groupId);
          return { taskId: dep.taskId, title: upstream?.title || dep.taskId, missing: false, versionMismatch: false };
        }),
      };
    }
    const internalPaused = task.stopLoss?.status === 'internal_paused';
    const needsCustomer = task.stopLoss?.status === 'escalated_human';
    const accepted = !internalPaused && !needsCustomer && !primaryTampered && task.currentStep === 'done' && hasCurrentIndependentReview(task);
    const phase = accepted ? 4 : task.currentStep === 'integration_review' || task.currentStep === 'done' ? 3 : task.currentStep === 'backlog' ? 1 : 2;
    const dispatch = task.planDispatches?.find((p) => p.idempotencyKey === task.activePlanDispatchKey);
    const label = primaryTampered
      ? '主仓防串写告警'
      : internalPaused
        ? '内部归因中'
        : needsCustomer
          ? '待客户取舍'
          : accepted
            ? '独立验收已通过'
            : task.currentStep === 'done'
              ? '验收证据待核实'
              : phase === 3
                ? '待独立验收'
                : phase === 1
                  ? '等待执行'
                  : task.rejectCount > 0
                    ? '返工中'
                    : '执行中';
    const reason = primaryTampered
      ? `主仓防串写校验未通过（已保留现场，绝不自动回滚）：${task.worktree?.lastPrimaryCheck?.reason ?? '主仓存在未授权变动'}`
      : accepted && !task.blocked
        ? '本项当前版本已独立验收，组合结论见下方。'
        : task.blockedReason || task.stopLoss?.summary || task.needsReviewNotice || task.pendingMissingSummary || dispatch?.reason || '';
    return {
      task, phase, label, accepted, reason,
      lastEvidencedAction,
      worktreeBranch,
      worktreeState,
      worktreeMode,
      fileConflictPeers,
      blocked: primaryTampered || internalPaused || needsCustomer || task.blocked || dispatch?.status === 'blocked' || dispatch?.status === 'waiting_dependency',
      dependencies: task.dependsOn.map((dep) => {
        const upstream = studio.tasks.find((t) => t.taskId === dep.taskId && t.groupId === task.groupId);
        return { taskId: dep.taskId, title: upstream?.title || dep.taskId, missing: !upstream, versionMismatch: Boolean(upstream && dep.handoffRev !== upstream.handoffRev) };
      }),
    };
  });
  const closure = group ? studio.closureByGroup[group.groupId] : undefined;
  const delivered = groupQuickDone || Boolean(group && tasks.length && lanes.every((l) => l.accepted && !l.blocked && l.dependencies.every((d) => !d.missing && !d.versionMismatch)) &&
    group.status === 'integrated' && group.lastIntegrationPassed && closure?.ready &&
    group.lastComboDigest && group.lastComboDigest === closure.comboDigest);
  return {
    group, lanes, delivered,
    integrationLabel: groupQuickDone ? '操作者已确认完成交付' : delivered ? '当前组合验收已通过' : group?.status === 'integrated' ? '组合版本或验收证据待核实' : '整组待集成验收',
  };
}

import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRightLeft,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  FileDiff,
  FolderGit2,
  GitBranch,
  GitMerge,
  Layers,
  Loader2,
  MessageSquare,
  Paperclip,
  Play,
  Plus,
  RotateCcw,
  Send,
  Shield,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  QuotaPoolBucketRecord,
  RoomParticipant,
  RoomRelayKind,
  StudioGroupRecord,
  StudioPlanDispatchRecord,
  StudioPreflightReport,
  StudioTaskRecord,
  WorktreeInspectResult,
} from '@cockpit/contracts';
import {
  addStudioTask,
  approveStudioDivisionDraft,
  cancelStudioTaskDispatch,
  createStudioRequest,
  decideStudioChangeCard,
  deliverStudioTask,
  dispatchStudioPlan,
  dispatchStudioTask,
  fetchQuotaPools,
  fetchStudioPreflight,
  fetchStudioTaskReceipt,
  fetchStudioTaskWorktreeDiff,
  integrateStudioGroup,
  mergeStudioTaskWorktree,
  postRoomRelay,
  postStudioTaskMessage,
  prepareStudioTaskWorktree,
  proposeStudioDivisionDraft,
  reassignStudioTask,
  requestStudioTaskIntegration,
  respondStudioRequest,
  reviewStudioTask,
  rotateStudioLead,
  setStudioTaskWorkBuddyStage,
  updateStudioTaskDefinition,
  updateStudioTaskMessageState,
  verifyStudioTaskWorktreePrimary,
  type RoomStudioResponse,
} from '../core/api.js';
import { draftCommandConsentLabel, studioDraftScopeRows } from '../core/studio-command-scope.js';
import { buildStudioDraftOwnerOverrides, studioDraftOwnerOptions } from '../core/studio-draft.js';
import { ToolBadge } from './ToolBadge.js';
import {
  WorktreeDiffDrawer,
  formatWorkBuddyStageLabel,
  formatWorktreeStateLabel,
  type FileConflictPeer,
} from './WorktreeDiffDrawer.js';

export interface TaskPlanDispatchView {
  dispatch: StudioPlanDispatchRecord;
  label: string;
  reason?: string;
  color: string;
  bg: string;
  reused: boolean;
  cancellable: boolean;
}

/** 统一从 task.planDispatches 与 task.activePlanDispatchKey 派生计划派发态、阻塞原因与沿用验收标记 */
export function describeTaskPlanDispatch(t: StudioTaskRecord): TaskPlanDispatchView | null {
  const list = t.planDispatches ?? [];
  const d =
    (t.activePlanDispatchKey
      ? list.find((x) => x.idempotencyKey === t.activePlanDispatchKey)
      : undefined) ?? list[list.length - 1];
  if (!d) return null;
  const approvedRev = [...(t.reviews ?? [])]
    .reverse()
    .find((r) => !r.staleArchived && r.handoffRev === t.handoffRev && r.verdict === 'approved');
  const isReused = Boolean(
    d.status === 'completed' &&
      ((d.reason && /沿用|定义未变|有效验收/.test(d.reason)) || (t.displayStatus === 'done' && approvedRev && !d.relayId))
  );
  if (d.status === 'waiting_dependency') {
    return {
      dispatch: d,
      label: '等依赖',
      reason: d.reason || t.blockedReason || '等待上游任务验收通过',
      color: 'var(--appr)',
      bg: 'rgba(240,160,32,0.16)',
      reused: false,
      cancellable: true,
    };
  }
  if (d.status === 'queued') {
    return {
      dispatch: d,
      label: '排队中',
      reason: d.reason || '等待目标原会话空闲后单次投递',
      color: 'var(--appr)',
      bg: 'rgba(240,160,32,0.16)',
      reused: false,
      cancellable: true,
    };
  }
  if (d.status === 'dispatched') {
    return {
      dispatch: d,
      label: '已派发',
      reason: d.reason || t.needsReviewNotice || '已入队投递，等待原会话回执',
      color: 'var(--accent)',
      bg: 'rgba(88,166,255,0.16)',
      reused: false,
      cancellable: false,
    };
  }
  if (d.status === 'completed') {
    return {
      dispatch: d,
      label: isReused ? '沿用已验收' : approvedRev ? '已验收' : '已回群待验',
      reason: d.reason || (isReused ? '任务定义与输入版本未变，沿用原验收记录' : undefined),
      color: '#2da44e',
      bg: 'rgba(45,164,78,0.15)',
      reused: isReused,
      cancellable: false,
    };
  }
  if (d.status === 'cancelled') {
    return {
      dispatch: d,
      label: '已撤销',
      reason: d.reason || '计划任务已撤销',
      color: 'var(--muted)',
      bg: 'var(--panel-2)',
      reused: false,
      cancellable: false,
    };
  }
  return {
    dispatch: d,
    label: '已阻塞',
    reason: d.reason || t.blockedReason || '环境或前提条件未就绪',
    color: 'var(--fail)',
    bg: 'rgba(248,81,73,0.16)',
    reused: false,
    cancellable: true,
  };
}

const STATUS_META: Record<
  StudioTaskRecord['displayStatus'],
  { label: string; color: string; bg: string }
> = {
  todo: { label: '待领', color: 'var(--muted)', bg: 'var(--panel-2)' },
  in_progress: { label: '进行', color: 'var(--accent)', bg: 'rgba(88,166,255,0.14)' },
  review: { label: '待审', color: '#8b5cf6', bg: 'rgba(139,92,246,0.16)' },
  blocked: { label: '阻塞', color: 'var(--fail)', bg: 'rgba(248,81,73,0.15)' },
  done: { label: '已完成', color: 'var(--run)', bg: 'rgba(45,164,78,0.15)' },
};

export interface StudioBoardProps {
  roomId: string;
  hostTerm?: number;
  participants: RoomParticipant[];
  studio: RoomStudioResponse | null;
  draftOwnerChoices: Readonly<Record<string, Record<string, string>>>;
  draftCommandOptOuts: ReadonlySet<string>;
  onDraftCommandChoice: (draftId: string, allowed: boolean) => void;
  loading?: boolean;
  focusedTaskId?: string | null;
  onClearFocus?: () => void;
  onClose: () => void;
  onRefresh: () => Promise<void>;
  onToast: (kind: 'ok' | 'err' | 'info' | 'warn', text: string) => void;
}

export function StudioBoard({
  roomId,
  hostTerm = 1,
  participants,
  studio,
  draftOwnerChoices,
  draftCommandOptOuts,
  onDraftCommandChoice,
  loading,
  focusedTaskId,
  onClearFocus,
  onClose,
  onRefresh,
  onToast,
}: StudioBoardProps) {
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [showDoneTasks, setShowDoneTasks] = useState(false);
  const [showAddForm, setShowAddForm] = useState(false);
  const [showIntegrateBar, setShowIntegrateBar] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // 新增任务卡表单
  const [newTitle, setNewTitle] = useState('');
  const [newDeliverable, setNewDeliverable] = useState('');
  const [newOwnerRunId, setNewOwnerRunId] = useState(participants[0]?.runId ?? '');
  const [newTaskKind, setNewTaskKind] = useState<'code' | 'data_audit'>('code');

  // 交付微型表单（按当前展开卡）
  const [deliverCwd, setDeliverCwd] = useState('');
  const [deliverRelPath, setDeliverRelPath] = useState('');
  const [deliverHash, setDeliverHash] = useState('');
  const [deliverSummary, setDeliverSummary] = useState('');

  // 卡内提问 / 协件微型表单
  const [reqKind, setReqKind] = useState<'question' | 'artifact_request'>('question');
  const [reqToRunId, setReqToRunId] = useState(participants[1]?.runId ?? participants[0]?.runId ?? '');
  const [reqNeed, setReqNeed] = useState('');
  const [reqStep, setReqStep] = useState<'developing' | 'integration_review'>('integration_review');
  const [reqSupersedesId, setReqSupersedesId] = useState('');

  // 回复请求表单
  const [replyingReqId, setReplyingReqId] = useState<string | null>(null);
  const [replyText, setReplyText] = useState('');
  const [replyCwd, setReplyCwd] = useState('');
  const [replyRelPath, setReplyRelPath] = useState('');
  const [replyHash, setReplyHash] = useState('');
  const [replyRev, setReplyRev] = useState('1');

  // 退回验收表单
  const [rejectRepro, setRejectRepro] = useState('');
  const [showRejectInput, setShowRejectInput] = useState(false);

  // 整组联测摘要
  const [integrateSummary, setIntegrateSummary] = useState('全部依赖闭包校验一致，组合联测通过');

  // 运行中卡内消息 / 紧急插话表单
  const [msgPriority, setMsgPriority] = useState<'normal' | 'urgent'>('normal');
  const [msgContent, setMsgContent] = useState('');
  const [msgAffectedScope, setMsgAffectedScope] = useState('');
  const [quotaPools, setQuotaPools] = useState<QuotaPoolBucketRecord[]>([]);
  const [preflight, setPreflight] = useState<StudioPreflightReport | null>(null);
  const [relayToRunId, setRelayToRunId] = useState(participants[0]?.runId ?? '');
  const [relayKind, setRelayKind] = useState<RoomRelayKind>('mention_qa');
  const [relayContent, setRelayContent] = useState('');

  // 单项任务定义编辑表单（PATCH /studio/tasks/:tid/definition）
  const [editingDefTaskId, setEditingDefTaskId] = useState<string | null>(null);
  const [defTitle, setDefTitle] = useState('');
  const [defDeliverable, setDefDeliverable] = useState('');
  const [defInstruction, setDefInstruction] = useState('');
  const [defInputVersion, setDefInputVersion] = useState('');
  const [defAcceptance, setDefAcceptance] = useState('');
  const [worktreeDiffByTask, setWorktreeDiffByTask] = useState<
    Record<string, { inspection: WorktreeInspectResult; conflicts: FileConflictPeer[] }>
  >({});

  useEffect(() => {
    let alive = true;
    void fetchQuotaPools(roomId)
      .then((res) => {
        if (alive) setQuotaPools(res.buckets ?? []);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [roomId, studio?.tasks.length, studio?.groups.length]);

  const pendingDraft = useMemo(
    () => (studio?.drafts ?? []).find((d) => d.status === 'pending_review'),
    [studio]
  );
  const allowDraftCommands = pendingDraft ? !draftCommandOptOuts.has(pendingDraft.draftId) : false;
  const draftOwners = pendingDraft ? studioDraftOwnerOptions(participants) : [];
  const draftOverrides = pendingDraft
    ? buildStudioDraftOwnerOverrides(pendingDraft, draftOwnerChoices[pendingDraft.draftId], draftOwners)
    : [];
  const draftTaskScopes = pendingDraft ? studioDraftScopeRows(pendingDraft.tasks, draftOwners, draftOverrides, allowDraftCommands) : [];
  const allDraftScopesBlocked = draftTaskScopes.length > 0 && draftTaskScopes.every(({ blockReason }) => Boolean(blockReason));
  const draftApprovalBusy = pendingDraft
    && (busyKey === `approve_dispatch:${pendingDraft.draftId}` || busyKey === `approve_draft:${pendingDraft.draftId}`);

  const activeGroup: StudioGroupRecord | undefined = studio?.groups[0];
  const groupTasks = useMemo(
    () => (studio?.tasks ?? []).filter((t) => !activeGroup || t.groupId === activeGroup.groupId),
    [studio, activeGroup]
  );

  useEffect(() => {
    if (!activeGroup) {
      setPreflight(null);
      return;
    }
    let alive = true;
    void fetchStudioPreflight(roomId, activeGroup.groupId)
      .then((rep) => {
        if (alive) setPreflight(rep);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [roomId, activeGroup?.groupId, studio?.tasks.length, studio?.summary.doneTasks, studio?.summary.blockedTasks]);

  useEffect(() => {
    if (!relayToRunId && participants[0]?.runId) {
      setRelayToRunId(participants[0].runId);
    }
  }, [participants, relayToRunId]);

  const preflightByTaskId = useMemo(() => {
    const map = new Map<string, StudioPreflightReport['items'][number]>();
    for (const item of preflight?.items ?? []) {
      map.set(item.taskId, item);
    }
    return map;
  }, [preflight]);
  const activeTasks = useMemo(() => groupTasks.filter((t) => t.displayStatus !== 'done'), [groupTasks]);
  const doneTasks = useMemo(() => groupTasks.filter((t) => t.displayStatus === 'done'), [groupTasks]);
  const closure = activeGroup ? studio?.closureByGroup[activeGroup.groupId] : undefined;
  const mismatchTaskIds = useMemo(
    () => new Set((closure?.mismatches ?? []).map((m) => m.taskId)),
    [closure]
  );

  const effectiveExpandedId = focusedTaskId || expandedTaskId;
  const effectiveShowDone = showDoneTasks || Boolean(focusedTaskId && doneTasks.some((t) => t.taskId === focusedTaskId));
  const toggleExpand = (taskId: string) => {
    if (focusedTaskId === taskId && onClearFocus) {
      onClearFocus();
      setExpandedTaskId(null);
      return;
    }
    setExpandedTaskId((cur) => (cur === taskId ? null : taskId));
    setShowRejectInput(false);
    setReplyingReqId(null);
  };

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusyKey(key);
    try {
      await fn();
      await onRefresh();
    } catch (err) {
      onToast('err', err instanceof Error ? err.message : '操作失败');
    } finally {
      setBusyKey(null);
    }
  };

  if (!activeGroup && !pendingDraft) {
    return null;
  }

  const integratedCount = studio?.summary.integratedGroups ?? (activeGroup?.status === 'integrated' ? 1 : 0);
  const totalGroups = studio?.summary.totalGroups ?? (activeGroup ? 1 : 0);

  const renderTaskRow = (t: StudioTaskRecord) => {
    const st = STATUS_META[t.displayStatus];
    const isExpanded = effectiveExpandedId === t.taskId;
    const hasMismatch = mismatchTaskIds.has(t.taskId);
    const mismatchMsg = closure?.mismatches.find((m) => m.taskId === t.taskId)?.reason;
    const pf = preflightByTaskId.get(t.taskId);
    const pfBlocked = Boolean(pf && !pf.ready);
    const planInfo = describeTaskPlanDispatch(t);
    const oneLineHint = planInfo?.reason
      ? planInfo.reason
      : pfBlocked
        ? `缺条件：${pf!.blockReasons[0] ?? '环境未就绪'}`
        : t.blocked
          ? t.blockedReason
          : hasMismatch
            ? mismatchMsg
            : pf?.mode === 'manual_pickup'
              ? 'WB 原会话手动取件（网页主动唤醒 NOT_RUN）'
              : t.needsReviewNotice
                ? t.needsReviewNotice
                : t.pendingMissingSummary
                  ? `进行中 · ${t.pendingMissingSummary}`
                  : t.handoffRev > 0
                    ? `V${t.handoffRev}${t.displayStatus === 'review' ? ' 待审' : ''}`
                    : '未交付';

    const openArtifactRequests = t.requests.filter(
      (r) => r.kind === 'artifact_request' && !r.supersededByRequestId && r.status !== 'superseded'
    );

    return (
      <div
        key={t.taskId}
        data-studio-task-id={t.taskId}
        className="rounded-xl border transition"
        style={{
          background: isExpanded ? 'var(--panel)' : 'var(--bg)',
          borderColor:
            isExpanded
              ? 'var(--accent)'
              : pfBlocked || t.blocked || hasMismatch
                ? 'rgba(248,81,73,0.55)'
                : 'var(--border)',
        }}
      >
        {/* 极简主行：4态 + 标题 + 负责人应用框 + 仅 1 条关键信息 */}
        <button
          type="button"
          onClick={() => toggleExpand(t.taskId)}
          className="w-full px-3 py-1.5 flex items-center justify-between gap-2 text-left text-[12px] cursor-pointer hover:opacity-90"
        >
          <div className="flex items-center gap-2 min-w-0 flex-1">
            {isExpanded ? (
              <ChevronDown className="w-3.5 h-3.5 shrink-0 opacity-70" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5 shrink-0 opacity-70" />
            )}
            <span
              className="px-1.5 py-0.5 rounded text-[10.5px] font-semibold shrink-0"
              style={{ background: st.bg, color: st.color }}
            >
              {st.label}
            </span>
            {planInfo && (
              <span
                data-testid={`studio-task-plan-status-${t.taskId}`}
                className="px-1.5 py-0.5 rounded text-[10px] font-semibold shrink-0"
                style={{ background: planInfo.bg, color: planInfo.color }}
                title={planInfo.reason || `计划派发键：${planInfo.dispatch.idempotencyKey}`}
              >
                {planInfo.label}
              </span>
            )}
            {pfBlocked && (
              <span
                className="px-1.5 py-0.5 rounded text-[10px] font-semibold shrink-0"
                style={{ background: 'rgba(248,81,73,0.16)', color: 'var(--fail)' }}
                title={pf!.blockReasons.join('；')}
              >
                缺条件标红
              </span>
            )}
            {!pfBlocked && pf?.mode === 'manual_pickup' && (
              <span
                className="px-1.5 py-0.5 rounded text-[10px] font-semibold shrink-0"
                style={{ background: 'rgba(139,92,246,0.16)', color: '#8b5cf6' }}
              >
                WB手动取件
              </span>
            )}
            <span className="font-medium truncate" style={{ color: 'var(--text)' }}>
              {t.title}
            </span>
            {t.handoffRev > 0 && (
              <span className="text-[10px] font-mono px-1 rounded shrink-0" style={{ background: 'var(--panel-2)', color: 'var(--muted)' }}>
                V{t.handoffRev}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0 max-w-[52%]">
            {oneLineHint && (
              <span
                className="text-[11px] truncate"
                style={{
                  color:
                    pfBlocked || t.blocked || hasMismatch
                      ? 'var(--fail)'
                      : t.pendingMissingCount > 0 || t.needsReviewNotice
                        ? 'var(--appr)'
                        : 'var(--muted)',
                }}
                title={pfBlocked ? pf!.blockReasons.join('；') : oneLineHint}
              >
                {oneLineHint}
              </span>
            )}
            <span className="inline-flex items-center gap-1 shrink-0">
              <ToolBadge tool={t.ownerTool} size="xs" />
              <span className="text-[11px] max-w-[84px] truncate" style={{ color: 'var(--muted)' }}>
                {t.ownerLabel}
              </span>
            </span>
          </div>
        </button>

        {/* 点击后展开详情抽屉（路径/哈希/worktree/权限/卡内协作/交付与验收） */}
        {isExpanded && (
          <div
            className="px-3 pb-3 pt-2 border-t space-y-2.5 text-[11.5px]"
            style={{ borderColor: 'var(--border)' }}
          >
            {/* 基础元信息与授权范围 */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div className="space-y-1">
                <div style={{ color: 'var(--muted)' }}>
                  交付物：<span style={{ color: 'var(--text)' }}>{t.deliverable}</span>
                </div>
                {t.authScope.branch && (
                  <div className="inline-flex items-center gap-1 text-[11px]" style={{ color: 'var(--muted)' }}>
                    <GitBranch className="w-3 h-3" />
                    <span>独立 worktree：{t.authScope.branch}</span>
                  </div>
                )}
                {t.latestHandoff && (
                  <div
                    className="rounded-lg px-2 py-1 text-[11px] font-mono break-all"
                    style={{ background: 'var(--panel-2)', color: 'var(--text)' }}
                  >
                    V{t.latestHandoff.handoffRev} · {t.latestHandoff.relPath} (hash={t.latestHandoff.contentHash.slice(0, 10)})
                    {t.latestHandoff.summary ? ` · ${t.latestHandoff.summary}` : ''}
                  </div>
                )}
              </div>

              <div className="space-y-1">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span style={{ color: 'var(--muted)' }}>改派负责人：</span>
                  <select
                    aria-label="改派负责人"
                    value={t.ownerRunId}
                    onChange={(e) => {
                      const nextOwner = e.target.value;
                      void runAction(`reassign:${t.taskId}`, async () => {
                        const res = await reassignStudioTask(roomId, t.taskId, { ownerRunId: nextOwner });
                        onToast(
                          'ok',
                          `已联动改派：负责人 ${res.task.ownerLabel} · 验收人 ${res.task.reviewerLabel ?? '待指定'}`
                        );
                      });
                    }}
                    className="rounded border px-1.5 py-0.5 text-[11px]"
                    style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
                  >
                    {participants.map((p) => (
                      <option key={p.runId} value={p.runId}>
                        {p.roleLabel}
                      </option>
                    ))}
                  </select>
                  <span style={{ color: 'var(--muted)' }}>改派验收人：</span>
                  <select
                    aria-label="改派验收人"
                    value={t.reviewerRunId ?? ''}
                    onChange={(e) => {
                      const nextReviewer = e.target.value;
                      if (!nextReviewer) return;
                      void runAction(`reassign-reviewer:${t.taskId}`, async () => {
                        const res = await reassignStudioTask(roomId, t.taskId, { reviewerRunId: nextReviewer });
                        onToast('ok', `已将独立验收人调整为 ${res.task.reviewerLabel ?? nextReviewer}`);
                      });
                    }}
                    className="rounded border px-1.5 py-0.5 text-[11px]"
                    style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
                  >
                    {!t.reviewerRunId && <option value="">选择独立验收人</option>}
                    {participants
                      .filter((p) => p.runId !== t.ownerRunId)
                      .map((p) => (
                        <option key={p.runId} value={p.runId}>
                          {p.roleLabel}
                          {p.online === false ? '（离线）' : ''}
                        </option>
                      ))}
                  </select>
                  <button
                    type="button"
                    disabled={busyKey === `dispatch:${t.taskId}`}
                    onClick={() =>
                      void runAction(`dispatch:${t.taskId}`, async () => {
                        const res = await dispatchStudioTask(roomId, t.taskId);
                        onToast('ok', res.duplicate ? '该版本任务已派单，未重复执行' : `已派单给 ${t.ownerLabel} 原通道实干`);
                      })
                    }
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] font-medium cursor-pointer hover:opacity-85 disabled:opacity-45"
                    style={{ background: 'var(--panel-2)', borderColor: 'var(--accent)', color: 'var(--accent)' }}
                  >
                    <Send className="w-3 h-3" />
                    派单原通道执行
                  </button>
                  <button
                    type="button"
                    disabled={busyKey === `receipt:${t.taskId}`}
                    onClick={() =>
                      void runAction(`receipt:${t.taskId}`, async () => {
                        const r = await fetchStudioTaskReceipt(roomId, t.taskId, { handoffRev: t.handoffRev });
                        onToast(
                          r.found ? 'info' : 'warn',
                          r.found
                            ? `查到 V${t.handoffRev} 派单回执：${JSON.stringify(r.receipt).slice(0, 120)}`
                            : `V${t.handoffRev} 暂无派单回执，可安全派单`
                        );
                      })
                    }
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:opacity-85"
                    style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--muted)' }}
                    title="断线/超时后先按任务号与版本查回执，避免重复开工"
                  >
                    查回执
                  </button>
                  <button
                    type="button"
                    data-testid={`studio-edit-def-btn-${t.taskId}`}
                    onClick={() => {
                      if (editingDefTaskId === t.taskId) {
                        setEditingDefTaskId(null);
                      } else {
                        setEditingDefTaskId(t.taskId);
                        setDefTitle(t.title);
                        setDefDeliverable(t.deliverable);
                        setDefInstruction(t.executionInstruction ?? '');
                        setDefInputVersion(t.inputVersion ?? '');
                        setDefAcceptance(t.acceptanceCriteria ?? '');
                      }
                    }}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:opacity-85"
                    style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--text)' }}
                    title="修改单项任务定义（仅改标题不重置已完成验收；改说明/输入版本/验收条件会生成新定义摘要）"
                  >
                    {editingDefTaskId === t.taskId ? '收起定义' : '改任务定义'}
                  </button>
                  {planInfo?.cancellable && (
                    <button
                      type="button"
                      data-testid={`studio-cancel-dispatch-btn-${t.taskId}`}
                      disabled={busyKey === `cancel_dispatch:${t.taskId}`}
                      onClick={() =>
                        void runAction(`cancel_dispatch:${t.taskId}`, async () => {
                          await cancelStudioTaskDispatch(roomId, t.taskId, '操作者撤销计划派发');
                          onToast('info', `已撤销「${t.title}」的计划派发（上游完成后亦不再自动派发）`);
                        })
                      }
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:opacity-85 disabled:opacity-45"
                      style={{ background: 'rgba(248,81,73,0.1)', borderColor: 'rgba(248,81,73,0.4)', color: 'var(--fail)' }}
                    >
                      {busyKey === `cancel_dispatch:${t.taskId}` ? '撤销中…' : '撤销计划派发'}
                    </button>
                  )}
                </div>
                {planInfo && (
                  <div className="text-[10.5px] break-all" style={{ color: planInfo.color }}>
                    计划状态：{planInfo.label}
                    {planInfo.reason ? ` · ${planInfo.reason}` : ''}
                    {planInfo.dispatch.relayId ? `（${planInfo.dispatch.relayId}）` : ''}
                  </div>
                )}
                {(t.executionInstruction || t.inputVersion || t.acceptanceCriteria) && (
                  <div className="text-[10.5px] space-y-0.5" style={{ color: 'var(--muted)' }}>
                    {t.executionInstruction && <div>执行说明：{t.executionInstruction}</div>}
                    {t.inputVersion && <div>输入版本：{t.inputVersion}</div>}
                    {t.acceptanceCriteria && <div>验收条件：{t.acceptanceCriteria}</div>}
                  </div>
                )}
                {editingDefTaskId === t.taskId && (
                  <div
                    className="rounded-lg border p-2 space-y-1.5 text-[11px]"
                    style={{ background: 'var(--bg)', borderColor: 'var(--accent)' }}
                  >
                    <input
                      value={defTitle}
                      onChange={(e) => setDefTitle(e.target.value)}
                      placeholder="任务标题（仅改标题保留既有验收）"
                      className="w-full rounded border px-2 py-1 text-[11px]"
                      style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                    />
                    <input
                      value={defDeliverable}
                      onChange={(e) => setDefDeliverable(e.target.value)}
                      placeholder="交付物说明"
                      className="w-full rounded border px-2 py-1 text-[11px]"
                      style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                    />
                    <input
                      value={defInstruction}
                      onChange={(e) => setDefInstruction(e.target.value)}
                      placeholder="执行说明 / 交接说明（修改会触发新版派发）"
                      className="w-full rounded border px-2 py-1 text-[11px]"
                      style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                    />
                    <div className="flex items-center gap-1.5">
                      <input
                        value={defInputVersion}
                        onChange={(e) => setDefInputVersion(e.target.value)}
                        placeholder="输入版本（如 v2）"
                        className="w-28 rounded border px-2 py-1 text-[11px]"
                        style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                      />
                      <input
                        value={defAcceptance}
                        onChange={(e) => setDefAcceptance(e.target.value)}
                        placeholder="验收条件"
                        className="flex-1 rounded border px-2 py-1 text-[11px]"
                        style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                      />
                    </div>
                    <div className="flex items-center justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => setEditingDefTaskId(null)}
                        className="px-2 py-0.5 rounded border text-[10.5px] cursor-pointer"
                        style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--muted)' }}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        disabled={busyKey === `def:${t.taskId}`}
                        onClick={() =>
                          void runAction(`def:${t.taskId}`, async () => {
                            await updateStudioTaskDefinition(roomId, t.taskId, {
                              title: defTitle.trim() || undefined,
                              deliverable: defDeliverable.trim() || undefined,
                              executionInstruction: defInstruction.trim(),
                              inputVersion: defInputVersion.trim(),
                              acceptanceCriteria: defAcceptance.trim(),
                            });
                            setEditingDefTaskId(null);
                            onToast('ok', `已更新任务「${defTitle.trim() || t.title}」定义`);
                          })
                        }
                        className="px-2.5 py-0.5 rounded text-[10.5px] font-semibold cursor-pointer disabled:opacity-45"
                        style={{ background: 'var(--accent)', color: '#fff' }}
                      >
                        {busyKey === `def:${t.taskId}` ? '保存中…' : '保存定义'}
                      </button>
                    </div>
                  </div>
                )}
                <div className="flex items-start gap-1 text-[10.5px]" style={{ color: 'var(--muted)' }}>
                  <Shield className="w-3 h-3 shrink-0 mt-0.5" />
                  <span className="break-all">
                    {t.authScope.allowWriteDefault === false
                      ? '环境默认拒绝：allow_write=false（轻评审禁写）'
                      : `allow_write: ${t.authScope.allowWrite.length > 0 ? t.authScope.allowWrite.join(', ') : '未配置（越界须拍板）'}`}
                  </span>
                </div>
                {((t.authScope.defaultCannot && t.authScope.defaultCannot.length > 0) ||
                  (t.authScope.extraCannot && t.authScope.extraCannot.length > 0)) && (
                  <div className="text-[10.5px]" style={{ color: 'var(--muted)' }}>
                    禁项约束：{[...(t.authScope.defaultCannot ?? []), ...(t.authScope.extraCannot ?? [])].join('；')}
                  </div>
                )}
                {t.dependsOn.length > 0 && (
                  <div className="text-[10.5px]" style={{ color: 'var(--muted)' }}>
                    依赖闭包：
                    {t.dependsOn
                      .map((d) => `${d.label || d.taskId}(V${d.handoffRev}${d.relPath ? `·${d.relPath}` : ''})`)
                      .join('；')}
                  </div>
                )}
              </div>
            </div>

            {/* Worktree 隔离、实时 Diff、Conflict Guard 与 WorkBuddy 三阶段受控门禁 */}
            {(() => {
              const wt = t.worktree;
              const wtBadge = formatWorktreeStateLabel(wt?.state);
              const wbStage = t.authScope.workbuddyStage ?? 'readonly_review';
              const isWbStage1 = t.ownerTool === 'workbuddy' && wbStage === 'readonly_review';
              const conflictPeers =
                worktreeDiffByTask[t.taskId]?.conflicts ?? studio?.conflictsByTask?.[t.taskId] ?? [];
              const displayWtPath = wt?.worktreePath ?? t.authScope.worktreePath;
              const ownerSeat = participants.find((p) => p.runId === t.ownerRunId);
              const primaryRepoPath = wt?.repoPath || ownerSeat?.cwd || '';
              return (
                <div
                  data-testid={`studio-worktree-panel-${t.taskId}`}
                  className="rounded-lg border p-2.5 space-y-2"
                  style={{ background: 'var(--bg)', borderColor: wt?.state === 'primary_tampered' ? '#e5534b' : 'var(--border)' }}
                >
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="inline-flex items-center gap-1.5 flex-wrap">
                      <GitBranch className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
                      <span className="font-semibold text-[11px]" style={{ color: 'var(--text)' }}>
                        独立 Worktree 隔离与实时 Diff 门禁
                      </span>
                      <span
                        className="px-1.5 py-0.5 rounded text-[10px] font-medium"
                        style={{ background: wtBadge.bg, color: wtBadge.color }}
                      >
                        {wtBadge.text}
                      </span>
                      {wt?.portBase && (
                        <span className="font-mono text-[10px]" style={{ color: 'var(--muted)' }}>
                          端口基准:{wt.portBase}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <button
                        type="button"
                        data-testid={`btn-wt-prepare-${t.taskId}`}
                        disabled={isWbStage1 || busyKey === `wt-prep:${t.taskId}`}
                        onClick={() =>
                          void runAction(`wt-prep:${t.taskId}`, async () => {
                            const res = await prepareStudioTaskWorktree(roomId, t.taskId, {
                              repoPath: primaryRepoPath || undefined,
                            });
                            onToast(
                              'ok',
                              res.worktree.reused
                                ? `已复用原 Worktree 分支 ${res.worktree.branch}（保留历史提交与现场）`
                                : `已创建独立 Worktree：${res.worktree.branch}（端口基准 ${res.worktree.portBase}）`
                            );
                          })
                        }
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10.5px] font-medium cursor-pointer hover:opacity-85 disabled:opacity-40"
                        style={{ borderColor: 'var(--accent)', color: 'var(--accent)', background: 'var(--panel-2)' }}
                        title={isWbStage1 ? 'WorkBuddy 阶段 1（只读评审）禁止绑定可写 Worktree' : '使用 -b 创建独立分支或返工复用原分支'}
                      >
                        <FolderGit2 className="w-3 h-3" />
                        {busyKey === `wt-prep:${t.taskId}`
                          ? '准备中…'
                          : wt?.state === 'rework_reused' || (wt && t.rejectCount > 0)
                            ? '返工复用 Worktree'
                            : wt
                              ? '校验/复用 Worktree'
                              : '准备 Worktree'}
                      </button>

                      <button
                        type="button"
                        data-testid={`btn-wt-diff-${t.taskId}`}
                        disabled={!wt || busyKey === `wt-diff:${t.taskId}`}
                        onClick={() =>
                          void runAction(`wt-diff:${t.taskId}`, async () => {
                            const res = await fetchStudioTaskWorktreeDiff(roomId, t.taskId);
                            setWorktreeDiffByTask((prev) => ({
                              ...prev,
                              [t.taskId]: { inspection: res.inspection, conflicts: res.conflicts },
                            }));
                            onToast(
                              res.conflicts.length > 0 ? 'warn' : 'info',
                              res.conflicts.length > 0
                                ? `实时 Diff 已刷新：改动 ${res.inspection.changedFiles.length} 个文件，检测到 ${res.conflicts.length} 处同文件冲突预警`
                                : `实时 Diff 已刷新：共改动 ${res.inspection.changedFiles.length} 个文件`
                            );
                          })
                        }
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10.5px] cursor-pointer hover:opacity-85 disabled:opacity-40"
                        style={{ borderColor: 'var(--border)', color: 'var(--text)', background: 'var(--panel-2)' }}
                      >
                        <FileDiff className="w-3 h-3" />
                        查看实时 Diff
                      </button>

                      <button
                        type="button"
                        data-testid={`btn-wt-verify-primary-${t.taskId}`}
                        disabled={!wt?.primaryBaseline || busyKey === `wt-primary:${t.taskId}`}
                        onClick={() =>
                          void runAction(`wt-primary:${t.taskId}`, async () => {
                            const res = await verifyStudioTaskWorktreePrimary(roomId, t.taskId);
                            onToast(
                              res.ok ? 'ok' : 'warn',
                              res.ok
                                ? '主仓 SHA-256 防串写复核通过（相对开工基线无未授权变动）'
                                : `主仓防串写告警（已保留现场未回滚）：${res.check.reason ?? '主仓存在变动'}`
                            );
                          })
                        }
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10.5px] cursor-pointer hover:opacity-85 disabled:opacity-40"
                        style={{ borderColor: 'var(--border)', color: 'var(--muted)', background: 'var(--panel-2)' }}
                      >
                        <ShieldCheck className="w-3 h-3" />
                        主仓 SHA-256 复核
                      </button>

                      <button
                        type="button"
                        data-testid={`btn-wt-merge-${t.taskId}`}
                        disabled={!wt || busyKey === `wt-merge:${t.taskId}`}
                        onClick={() =>
                          void runAction(`wt-merge:${t.taskId}`, async () => {
                            const res = await mergeStudioTaskWorktree(roomId, t.taskId);
                            onToast(
                              'ok',
                              res.merged.deliveryMode === 'checked_out_handoff'
                                ? `试合并通过：已产出候选提交 ${res.merged.mergedSha.slice(0, 8)}（因目标分支已检出，绝不破坏主仓现场，请人工合入）`
                                : `安全合并完成：目标分支已原子前移至 ${res.merged.mergedSha.slice(0, 8)}`
                            );
                          })
                        }
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10.5px] cursor-pointer hover:opacity-85 disabled:opacity-40"
                        style={{ borderColor: '#2da44e', color: '#2da44e', background: 'rgba(45,164,78,0.10)' }}
                      >
                        <GitMerge className="w-3 h-3" />
                        安全试合并
                      </button>
                    </div>
                  </div>

                  {/* WorkBuddy 三阶段能力控制条 */}
                  {t.ownerTool === 'workbuddy' && (
                    <div
                      data-testid={`wb-stage-bar-${t.taskId}`}
                      className="rounded-lg border px-2 py-1.5 space-y-1.5"
                      style={{ borderColor: 'var(--border)', background: 'var(--panel)' }}
                    >
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <span className="font-medium text-[10.5px]" style={{ color: 'var(--text)' }}>
                          WorkBuddy 三阶段能力门禁（当前：{formatWorkBuddyStageLabel(wbStage).text}）
                        </span>
                        <div className="flex items-center gap-1 flex-wrap">
                          <button
                            type="button"
                            data-testid={`wb-stage1-${t.taskId}`}
                            disabled={wbStage === 'readonly_review' || busyKey === `wb-stage:${t.taskId}`}
                            onClick={() =>
                              void runAction(`wb-stage:${t.taskId}`, async () => {
                                await setStudioTaskWorkBuddyStage(roomId, t.taskId, 'readonly_review');
                                onToast('ok', '已切回 WorkBuddy 阶段 1（只读评审，禁止写入）');
                              })
                            }
                            className="px-2 py-0.5 rounded border text-[10px] cursor-pointer disabled:opacity-50"
                            style={{
                              borderColor: wbStage === 'readonly_review' ? 'var(--accent)' : 'var(--border)',
                              background: wbStage === 'readonly_review' ? 'var(--accent)' : 'var(--panel-2)',
                              color: wbStage === 'readonly_review' ? '#fff' : 'var(--text)',
                            }}
                          >
                            阶段 1 · 只读评审
                          </button>
                          <button
                            type="button"
                            data-testid={`wb-stage2-${t.taskId}`}
                            disabled={wbStage === 'semi_auto_manual_cwd' || busyKey === `wb-stage:${t.taskId}`}
                            onClick={() =>
                              void runAction(`wb-stage:${t.taskId}`, async () => {
                                await setStudioTaskWorkBuddyStage(roomId, t.taskId, 'semi_auto_manual_cwd');
                                onToast('ok', '已切换为 WorkBuddy 阶段 2（人工切目录半自动 + 交付三重校验）');
                              })
                            }
                            className="px-2 py-0.5 rounded border text-[10px] cursor-pointer disabled:opacity-50"
                            style={{
                              borderColor: wbStage === 'semi_auto_manual_cwd' ? 'var(--appr)' : 'var(--border)',
                              background: wbStage === 'semi_auto_manual_cwd' ? 'rgba(240,160,32,0.2)' : 'var(--panel-2)',
                              color: wbStage === 'semi_auto_manual_cwd' ? 'var(--appr)' : 'var(--text)',
                            }}
                          >
                            阶段 2 · 人工切目录半自动
                          </button>
                          <button
                            type="button"
                            data-testid={`wb-stage3-${t.taskId}`}
                            disabled
                            className="px-2 py-0.5 rounded border text-[10px] opacity-45 cursor-not-allowed"
                            style={{ borderColor: 'var(--border)', background: 'var(--panel-2)', color: 'var(--muted)' }}
                            title="阶段 3（隔离全自动）默认锁定：须先通过四项本地隔离实测（CLI非交互鉴权/目标目录强约束/主仓防串写/Worktree写回），当前状态 NOT_RUN"
                          >
                            阶段 3 · 隔离全自动 (NOT_RUN 锁定)
                          </button>
                        </div>
                      </div>
                      <div className="text-[10.5px]" style={{ color: 'var(--muted)' }}>
                        {wbStage === 'readonly_review'
                          ? '默认只读：仅参与讨论、审阅 Diff 与给方案，禁止写工作区。如需改代码请人工切至阶段 2。'
                          : '阶段 2：先点击「准备 Worktree」并复制下方独立路径，在 WorkBuddy 桌面端手动切换工作目录；交付时自动核验目录白名单、Diff 敏感文件与主仓 SHA-256 防串写（CLI 缺登录属 WB_AUTH_REQUIRED）。'}
                      </div>
                    </div>
                  )}

                  {/* Worktree 路径展示与一键复制 */}
                  {displayWtPath && (
                    <div className="flex items-center justify-between gap-2 rounded px-2 py-1 font-mono text-[10.5px]" style={{ background: 'var(--panel)', color: 'var(--text)' }}>
                      <span className="truncate" title={displayWtPath}>
                        {wt?.branch ? `[${wt.branch}] ` : ''}
                        {displayWtPath}
                        {wt?.baseSha ? ` (base=${wt.baseSha.slice(0, 8)})` : ''}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard?.writeText(displayWtPath);
                          onToast('ok', '已复制独立 Worktree 路径');
                        }}
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] shrink-0 cursor-pointer hover:opacity-85"
                        style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}
                      >
                        <Copy className="w-3 h-3" />
                        复制路径
                      </button>
                    </div>
                  )}

                  {/* 主仓 SHA-256 核查状态条 */}
                  {wt?.lastPrimaryCheck && (
                    <div
                      data-testid={`primary-check-status-${t.taskId}`}
                      className="rounded px-2 py-1 text-[10.5px] border"
                      style={{
                        borderColor: wt.lastPrimaryCheck.ok ? 'rgba(45,164,78,0.4)' : '#e5534b',
                        background: wt.lastPrimaryCheck.ok ? 'rgba(45,164,78,0.08)' : 'rgba(229,83,75,0.12)',
                        color: wt.lastPrimaryCheck.ok ? '#2da44e' : '#e5534b',
                      }}
                    >
                      {wt.lastPrimaryCheck.ok
                        ? `主仓 SHA-256 防串写复核通过（HEAD=${wt.lastPrimaryCheck.headSha.slice(0, 8)}）`
                        : `主仓防串写告警（已保留现场，绝不自动回滚）：${wt.lastPrimaryCheck.reason ?? '主仓存在未授权变动'}`}
                    </div>
                  )}

                  {/* Conflict Guard 跨任务同文件冲突预警 */}
                  {conflictPeers.length > 0 && (
                    <div
                      data-testid={`conflict-guard-${t.taskId}`}
                      className="rounded px-2 py-1.5 text-[10.5px] border space-y-0.5"
                      style={{ borderColor: 'var(--appr)', background: 'rgba(240,160,32,0.14)', color: 'var(--appr)' }}
                    >
                      <div className="font-semibold">Conflict Guard · 跨任务同文件冲突预警</div>
                      {conflictPeers.map((peer) => (
                        <div key={peer.taskId}>
                          与「{peer.title}」（{peer.ownerLabel}）重叠改动：{peer.files.join('、')}
                        </div>
                      ))}
                    </div>
                  )}

                  {/* 内联统一 Diff 审查视图 */}
                  {worktreeDiffByTask[t.taskId] && (
                    <WorktreeDiffDrawer
                      inspection={worktreeDiffByTask[t.taskId]!.inspection}
                      conflicts={worktreeDiffByTask[t.taskId]!.conflicts}
                      onClose={() =>
                        setWorktreeDiffByTask((prev) => {
                          const next = { ...prev };
                          delete next[t.taskId];
                          return next;
                        })
                      }
                    />
                  )}
                </div>
              );
            })()}

            {/* 卡内提问与结构化协件请求 */}
            <div className="rounded-lg border p-2 space-y-2" style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}>
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="font-semibold text-[11px] inline-flex items-center gap-1" style={{ color: 'var(--text)' }}>
                  <MessageSquare className="w-3 h-3" style={{ color: 'var(--accent)' }} />
                  卡内直连协作（提问不阻塞 · 必需协件进依赖闭包）
                </span>
                <div className="flex items-center gap-1 text-[10.5px]">
                  <button
                    type="button"
                    onClick={() => setReqKind('question')}
                    className="px-1.5 py-0.5 rounded cursor-pointer"
                    style={{
                      background: reqKind === 'question' ? 'var(--accent)' : 'var(--panel-2)',
                      color: reqKind === 'question' ? '#fff' : 'var(--muted)',
                    }}
                  >
                    @提问
                  </button>
                  <button
                    type="button"
                    onClick={() => setReqKind('artifact_request')}
                    className="px-1.5 py-0.5 rounded cursor-pointer"
                    style={{
                      background: reqKind === 'artifact_request' ? '#8b5cf6' : 'var(--panel-2)',
                      color: reqKind === 'artifact_request' ? '#fff' : 'var(--muted)',
                    }}
                  >
                    索取必需协件
                  </button>
                </div>
              </div>

              {t.requests.length > 0 && (
                <div className="space-y-1">
                  {t.requests.map((r) => (
                    <div
                      key={r.requestId}
                      className="rounded-lg px-2 py-1.5 border text-[11px] space-y-1"
                      style={{
                        background: 'var(--panel)',
                        borderColor:
                          r.status === 'superseded'
                            ? 'var(--border)'
                            : r.status === 'fulfilled'
                              ? 'rgba(45,164,78,0.35)'
                              : r.required
                                ? 'rgba(240,160,32,0.4)'
                                : 'var(--border)',
                        opacity: r.status === 'superseded' ? 0.65 : 1,
                      }}
                    >
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                          <span
                            className="px-1 rounded text-[10px] font-medium"
                            style={{
                              background: r.kind === 'question' ? 'var(--panel-2)' : 'rgba(139,92,246,0.16)',
                              color: r.kind === 'question' ? 'var(--muted)' : '#8b5cf6',
                            }}
                          >
                            {r.kind === 'question' ? '提问' : r.neededAtStep === 'integration_review' ? '联测必需件' : '开发必需件'}
                          </span>
                          <span className="font-mono text-[10px] opacity-70">{r.requestId}</span>
                          <span>
                            @{r.toLabel}：{r.need}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <span
                            className="text-[10px]"
                            style={{
                              color:
                                r.status === 'fulfilled'
                                  ? 'var(--run)'
                                  : r.status === 'superseded'
                                    ? 'var(--muted)'
                                    : 'var(--appr)',
                            }}
                          >
                            {r.status === 'fulfilled'
                              ? '已闭环'
                              : r.status === 'superseded'
                                ? `已由 ${r.supersededByRequestId} 替代(留档)`
                                : r.status === 'awaiting_approval'
                                  ? '待审批'
                                  : r.status === 'rejected'
                                    ? '已拒'
                                    : '待回复'}
                          </span>
                          {r.status === 'open' && (
                            <button
                              type="button"
                              onClick={() => {
                                setReplyingReqId((cur) => (cur === r.requestId ? null : r.requestId));
                                setReplyCwd(t.latestHandoff?.cwd || t.authScope.allowWrite[0] || '');
                              }}
                              className="px-1.5 py-0.5 rounded border text-[10px] cursor-pointer"
                              style={{ borderColor: 'var(--accent)', color: 'var(--accent)' }}
                            >
                              {r.kind === 'question' ? '回复' : '交回路径'}
                            </button>
                          )}
                        </div>
                      </div>
                      {r.answerText && (
                        <div className="pl-2 border-l-2" style={{ borderColor: 'var(--accent)', color: 'var(--muted)' }}>
                          答复：{r.answerText}
                        </div>
                      )}
                      {r.deliveredArtifact && (
                        <div className="font-mono text-[10.5px]" style={{ color: 'var(--run)' }}>
                          已交回：{r.deliveredArtifact.relPath} (V{r.deliveredArtifact.handoffRev}, hash={r.deliveredArtifact.contentHash.slice(0, 8)})
                        </div>
                      )}
                      {r.lateDeliveries && r.lateDeliveries.length > 0 && (
                        <div className="text-[10.5px]" style={{ color: 'var(--appr)' }}>
                          已拦截 {r.lateDeliveries.length} 次旧单迟到交付（仅留档未生效）
                        </div>
                      )}
                      {replyingReqId === r.requestId && (
                        <div className="pt-1.5 flex items-center gap-1.5 flex-wrap">
                          {r.kind === 'question' ? (
                            <input
                              value={replyText}
                              onChange={(e) => setReplyText(e.target.value)}
                              placeholder="直接答一句（留在卡内，不改主状态）"
                              className="flex-1 min-w-[180px] rounded border px-2 py-1 text-[11px]"
                              style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
                            />
                          ) : (
                            <>
                              <input
                                value={replyCwd}
                                onChange={(e) => setReplyCwd(e.target.value)}
                                placeholder="工作目录 cwd"
                                className="w-[150px] rounded border px-2 py-1 text-[11px]"
                                style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
                              />
                              <input
                                value={replyRelPath}
                                onChange={(e) => setReplyRelPath(e.target.value)}
                                placeholder="相对路径 relPath"
                                className="w-[140px] rounded border px-2 py-1 text-[11px]"
                                style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
                              />
                              <input
                                value={replyHash}
                                onChange={(e) => setReplyHash(e.target.value)}
                                placeholder="哈希(本地存在可留空自动算)"
                                className="w-[140px] rounded border px-2 py-1 text-[11px]"
                                style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
                              />
                              <input
                                value={replyRev}
                                onChange={(e) => setReplyRev(e.target.value)}
                                placeholder="版本"
                                className="w-[46px] rounded border px-1.5 py-1 text-[11px]"
                                style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
                              />
                            </>
                          )}
                          <button
                            type="button"
                            onClick={() =>
                              void runAction(`resp:${r.requestId}`, async () => {
                                const res = await respondStudioRequest(
                                  roomId,
                                  t.taskId,
                                  r.requestId,
                                  r.kind === 'question'
                                    ? { answerText: replyText }
                                    : {
                                        cwd: replyCwd,
                                        relPath: replyRelPath,
                                        contentHash: replyHash || undefined,
                                        handoffRev: Math.max(1, Number(replyRev) || 1),
                                      }
                                );
                                setReplyingReqId(null);
                                setReplyText('');
                                setReplyRelPath('');
                                setReplyHash('');
                                onToast(
                                  'ok',
                                  res.autoUnblocked
                                    ? '协件校验通过，任务已自动解除阻塞！'
                                    : r.kind === 'question'
                                      ? '已答复提问（留在卡内）'
                                      : '协件已验真并并入依赖闭包'
                                );
                              })
                            }
                            className="px-2 py-1 rounded text-[11px] font-medium cursor-pointer"
                            style={{ background: 'var(--accent)', color: '#fff' }}
                          >
                            提交
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {/* 发起新提问或新协件单（支持无环替换旧单） */}
              <div className="flex items-center gap-1.5 flex-wrap">
                <select
                  value={reqToRunId}
                  onChange={(e) => setReqToRunId(e.target.value)}
                  className="rounded border px-1.5 py-1 text-[11px]"
                  style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                >
                  {participants.map((p) => (
                    <option key={p.runId} value={p.runId}>
                      @{p.roleLabel}
                    </option>
                  ))}
                </select>
                <input
                  value={reqNeed}
                  onChange={(e) => setReqNeed(e.target.value)}
                  placeholder={reqKind === 'question' ? '输入问题（如：失败返 400 还是 409？）' : '输入必需协件名（如：错误响应样例）'}
                  className="flex-1 min-w-[160px] rounded border px-2 py-1 text-[11px]"
                  style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                />
                {reqKind === 'artifact_request' && (
                  <>
                    <select
                      value={reqStep}
                      onChange={(e) => setReqStep(e.target.value as 'developing' | 'integration_review')}
                      className="rounded border px-1.5 py-1 text-[11px]"
                      style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                    >
                      <option value="integration_review">联测时必需</option>
                      <option value="developing">开发时必需</option>
                    </select>
                    {openArtifactRequests.length > 0 && (
                      <select
                        value={reqSupersedesId}
                        onChange={(e) => setReqSupersedesId(e.target.value)}
                        className="rounded border px-1.5 py-1 text-[11px]"
                        style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                        title="如需替换旧协件单，选择被替换旧单（旧单留档并退出阻塞计算）"
                      >
                        <option value="">不替换旧单</option>
                        {openArtifactRequests.map((old) => (
                          <option key={old.requestId} value={old.requestId}>
                            替代 {old.requestId} ({old.need.slice(0, 10)})
                          </option>
                        ))}
                      </select>
                    )}
                  </>
                )}
                <button
                  type="button"
                  disabled={!reqNeed.trim() || busyKey === `req:${t.taskId}`}
                  onClick={() =>
                    void runAction(`req:${t.taskId}`, async () => {
                      const peer = participants.find((p) => p.runId === reqToRunId) ?? participants[0]!;
                      await createStudioRequest(roomId, t.taskId, {
                        kind: reqKind,
                        toRunId: peer.runId,
                        toLabel: peer.roleLabel,
                        need: reqNeed.trim(),
                        neededAtStep: reqStep,
                        required: reqKind === 'artifact_request',
                        supersedesRequestId: reqKind === 'artifact_request' && reqSupersedesId ? reqSupersedesId : undefined,
                      });
                      setReqNeed('');
                      setReqSupersedesId('');
                      onToast('ok', reqKind === 'question' ? '已在卡内发起提问' : '已登记结构化必需协件');
                    })
                  }
                  className="px-2 py-1 rounded text-[11px] font-medium cursor-pointer disabled:opacity-40"
                  style={{ background: reqKind === 'question' ? 'var(--accent)' : '#8b5cf6', color: '#fff' }}
                >
                  发送
                </button>
              </div>
            </div>

            {/* 运行中交互收件箱：普通排队（不打断） vs 紧急插话（下次相关写入前暂停）+ 已送达/已确认/已处理 */}
            <div className="rounded-lg border p-2 space-y-1.5" style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}>
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="font-semibold text-[11px]" style={{ color: 'var(--text)' }}>
                  运行中交流（普通消息排队不打断 · 紧急插话下次相关写入前暂停）
                </span>
                <div className="flex items-center gap-1 text-[10.5px]">
                  <button
                    type="button"
                    onClick={() => setMsgPriority('normal')}
                    className="px-1.5 py-0.5 rounded cursor-pointer"
                    style={{
                      background: msgPriority === 'normal' ? 'var(--accent)' : 'var(--panel-2)',
                      color: msgPriority === 'normal' ? '#fff' : 'var(--muted)',
                    }}
                  >
                    普通排队
                  </button>
                  <button
                    type="button"
                    onClick={() => setMsgPriority('urgent')}
                    className="px-1.5 py-0.5 rounded cursor-pointer"
                    style={{
                      background: msgPriority === 'urgent' ? 'var(--fail)' : 'var(--panel-2)',
                      color: msgPriority === 'urgent' ? '#fff' : 'var(--muted)',
                    }}
                  >
                    紧急插话
                  </button>
                </div>
              </div>
              {(t.inbox ?? []).length > 0 && (
                <div className="space-y-1">
                  {(t.inbox ?? []).map((m) => (
                    <div
                      key={m.messageId}
                      className="rounded px-2 py-1 border text-[11px] flex items-center justify-between gap-2 flex-wrap"
                      style={{
                        background: 'var(--panel)',
                        borderColor: m.priority === 'urgent' && m.deliveryState === 'delivered' ? 'var(--fail)' : 'var(--border)',
                      }}
                    >
                      <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                        <span
                          className="px-1 rounded text-[10px] font-semibold"
                          style={{
                            background: m.priority === 'urgent' ? 'rgba(248,81,73,0.16)' : 'var(--panel-2)',
                            color: m.priority === 'urgent' ? 'var(--fail)' : 'var(--muted)',
                          }}
                        >
                          {m.priority === 'urgent' ? '紧急插话' : '排队'}
                        </span>
                        <span
                          className="px-1 rounded text-[10px]"
                          style={{
                            background: m.deliveryState === 'processed' ? 'rgba(45,164,78,0.15)' : 'rgba(88,166,255,0.14)',
                            color: m.deliveryState === 'processed' ? '#2da44e' : 'var(--accent)',
                          }}
                        >
                          {m.deliveryState === 'processed' ? '已处理' : m.deliveryState === 'acknowledged' ? '已确认' : '已送达'}
                        </span>
                        {m.affectedScope && (
                          <span className="font-mono text-[10px]" style={{ color: 'var(--appr)' }}>
                            [{m.affectedScope}]
                          </span>
                        )}
                        <span className="truncate">{m.fromLabel}：{m.content}</span>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        {m.deliveryState === 'delivered' && (
                          <button
                            type="button"
                            onClick={() =>
                              void runAction(`ack:${m.messageId}`, async () => {
                                await updateStudioTaskMessageState(roomId, t.taskId, m.messageId, 'acknowledge');
                                onToast('ok', '已确认消息（解除下次写入暂停）');
                              })
                            }
                            className="px-1.5 py-0.5 rounded border text-[10px] cursor-pointer"
                            style={{ borderColor: 'var(--accent)', color: 'var(--accent)' }}
                          >
                            确认已读
                          </button>
                        )}
                        {m.deliveryState !== 'processed' && (
                          <button
                            type="button"
                            onClick={() =>
                              void runAction(`proc:${m.messageId}`, async () => {
                                await updateStudioTaskMessageState(roomId, t.taskId, m.messageId, 'process');
                                onToast('ok', '已标为已处理');
                              })
                            }
                            className="px-1.5 py-0.5 rounded border text-[10px] cursor-pointer"
                            style={{ borderColor: '#2da44e', color: '#2da44e' }}
                          >
                            标已处理
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
              <div className="flex items-center gap-1.5 flex-wrap">
                {msgPriority === 'urgent' && (
                  <input
                    value={msgAffectedScope}
                    onChange={(e) => setMsgAffectedScope(e.target.value)}
                    placeholder="必填：影响文件或接口（如 api.json）"
                    className="w-[180px] rounded border px-2 py-1 text-[11px]"
                    style={{ background: 'var(--panel)', borderColor: 'var(--fail)', color: 'var(--text)' }}
                  />
                )}
                <input
                  value={msgContent}
                  onChange={(e) => setMsgContent(e.target.value)}
                  placeholder={msgPriority === 'urgent' ? '说明契约变化或误写风险…' : '给运行中的负责人留言（不打断，下一步前读）'}
                  className="flex-1 min-w-[160px] rounded border px-2 py-1 text-[11px]"
                  style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                />
                <button
                  type="button"
                  disabled={!msgContent.trim() || (msgPriority === 'urgent' && !msgAffectedScope.trim())}
                  onClick={() =>
                    void runAction(`smsg:${t.taskId}`, async () => {
                      await postStudioTaskMessage(roomId, t.taskId, {
                        priority: msgPriority,
                        content: msgContent.trim(),
                        affectedScope: msgPriority === 'urgent' ? msgAffectedScope.trim() : undefined,
                      });
                      setMsgContent('');
                      setMsgAffectedScope('');
                      onToast('ok', msgPriority === 'urgent' ? '紧急插话已送达，将在下次相关写入前暂停确认' : '留言已送达队列，待对方下一步前读取');
                    })
                  }
                  className="px-2 py-1 rounded text-[11px] font-medium cursor-pointer disabled:opacity-40"
                  style={{ background: msgPriority === 'urgent' ? 'var(--fail)' : 'var(--accent)', color: '#fff' }}
                >
                  发送
                </button>
              </div>
            </div>

            {/* 交付 / 申请联测 / 第三方验收 操作行 */}
            <div className="space-y-1.5 pt-1 border-t" style={{ borderColor: 'var(--border)' }}>
              <div className="flex items-center gap-1.5 flex-wrap">
                <input
                  value={deliverCwd}
                  onChange={(e) => setDeliverCwd(e.target.value)}
                  placeholder={`工作目录(${t.worktree?.worktreePath || t.authScope.allowWrite[0] || 'cwd'})`}
                  className="w-[155px] rounded border px-2 py-1 text-[11px]"
                  style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
                />
                <input
                  value={deliverRelPath}
                  onChange={(e) => setDeliverRelPath(e.target.value)}
                  placeholder="交付相对路径 relPath"
                  className="w-[145px] rounded border px-2 py-1 text-[11px]"
                  style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
                />
                <input
                  value={deliverHash}
                  onChange={(e) => setDeliverHash(e.target.value)}
                  placeholder="内容哈希(本地文件可留空)"
                  className="w-[140px] rounded border px-2 py-1 text-[11px]"
                  style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
                />
                <input
                  value={deliverSummary}
                  onChange={(e) => setDeliverSummary(e.target.value)}
                  placeholder="变更摘要(上游换版自动提醒依赖方)"
                  className="flex-1 min-w-[140px] rounded border px-2 py-1 text-[11px]"
                  style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
                />
                <button
                  type="button"
                  disabled={!deliverRelPath.trim() || busyKey === `deliver:${t.taskId}`}
                  onClick={() =>
                    void runAction(`deliver:${t.taskId}`, async () => {
                      const cwd = deliverCwd.trim() || t.worktree?.worktreePath || t.authScope.allowWrite[0] || '';
                      const res = await deliverStudioTask(roomId, t.taskId, {
                        cwd,
                        relPath: deliverRelPath.trim(),
                        contentHash: deliverHash.trim() || undefined,
                        summary: deliverSummary.trim() || undefined,
                        submitForReview: false,
                      });
                      setDeliverRelPath('');
                      setDeliverHash('');
                      setDeliverSummary('');
                      if (res.approvalId) {
                        onToast('warn', `写入越界已被拦截，已转顶部审批 (${res.approvalId})`);
                      } else {
                        onToast(
                          'ok',
                          `已交付 V${res.task.handoffRev}${res.notifiedDownstreamTaskIds.length > 0 ? `，已精准提醒 ${res.notifiedDownstreamTaskIds.length} 个依赖任务` : ''}`
                        );
                      }
                    })
                  }
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded text-[11px] font-medium cursor-pointer disabled:opacity-40"
                  style={{ background: 'var(--accent)', color: '#fff' }}
                >
                  <Paperclip className="w-3 h-3" />
                  提交交付 (V{t.handoffRev + 1})
                </button>
              </div>

              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-1.5 flex-wrap">
                  {t.currentStep !== 'done' && (
                    <button
                      type="button"
                      disabled={busyKey === `reqint:${t.taskId}`}
                      onClick={() =>
                        void runAction(`reqint:${t.taskId}`, async () => {
                          const res = await requestStudioTaskIntegration(roomId, t.taskId);
                          onToast(
                            res.readyForIntegration ? 'ok' : 'warn',
                            res.readyForIntegration
                              ? '必需协件已齐，已进入联测/待审阶段'
                              : `申请联测触发阻塞：${res.task.blockedReason}`
                          );
                        })
                      }
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] font-medium cursor-pointer hover:opacity-85"
                      style={{ background: 'rgba(139,92,246,0.12)', borderColor: '#8b5cf6', color: '#8b5cf6' }}
                    >
                      <Play className="w-3 h-3" />
                      申请联测（核对必需件）
                    </button>
                  )}

                  {t.handoffRev > 0 && t.currentStep !== 'done' && (
                    <>
                      <button
                        type="button"
                        disabled={t.blocked || busyKey === `revok:${t.taskId}`}
                        onClick={() =>
                          void runAction(`revok:${t.taskId}`, async () => {
                            await reviewStudioTask(roomId, t.taskId, {
                              expectedTaskRevision: t.revision,
                              handoffRev: t.handoffRev,
                              verdict: 'approved',
                            });
                            onToast('ok', `V${t.handoffRev} 单卡验收通过（已折叠至已完成）`);
                          })
                        }
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] font-medium cursor-pointer disabled:opacity-40"
                        style={{ background: 'rgba(45,164,78,0.14)', borderColor: 'rgba(45,164,78,0.45)', color: '#2da44e' }}
                      >
                        <CheckCircle2 className="w-3 h-3" />
                        验收通过 V{t.handoffRev}
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowRejectInput((v) => !v)}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] cursor-pointer"
                        style={{ background: 'rgba(248,81,73,0.12)', borderColor: 'rgba(248,81,73,0.4)', color: 'var(--fail)' }}
                      >
                        <RotateCcw className="w-3 h-3" />
                        退回修正
                      </button>
                    </>
                  )}
                </div>
                <span className="text-[10.5px]" style={{ color: 'var(--muted)' }}>
                  已退回 {t.rejectCount}/{t.maxRejects} 次 · 卡片 ID：{t.taskId}
                </span>
              </div>

              {showRejectInput && (
                <div className="flex items-center gap-1.5 pt-1">
                  <input
                    value={rejectRepro}
                    onChange={(e) => setRejectRepro(e.target.value)}
                    placeholder="填写必附复现步骤（如：请求空 body 时未返回 400）"
                    className="flex-1 rounded border px-2 py-1 text-[11px]"
                    style={{ background: 'var(--bg)', borderColor: 'var(--fail)', color: 'var(--text)' }}
                  />
                  <button
                    type="button"
                    disabled={!rejectRepro.trim()}
                    onClick={() =>
                      void runAction(`revrej:${t.taskId}`, async () => {
                        await reviewStudioTask(roomId, t.taskId, {
                          expectedTaskRevision: t.revision,
                          handoffRev: t.handoffRev,
                          verdict: 'rejected',
                          reproSteps: rejectRepro.trim(),
                        });
                        setRejectRepro('');
                        setShowRejectInput(false);
                        onToast('warn', `已退回给 ${t.ownerLabel} 修正`);
                      })
                    }
                    className="px-2.5 py-1 rounded text-[11px] font-medium cursor-pointer disabled:opacity-40"
                    style={{ background: 'var(--fail)', color: '#fff' }}
                  >
                    确认退回
                  </button>
                </div>
              )}
            </div>

            {/* 精简审计时间线（最新 5 条） */}
            {t.timeline.length > 0 && (
              <div className="pt-1 border-t space-y-0.5 text-[10.5px]" style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}>
                <div className="font-medium">卡内记录（最近 {Math.min(5, t.timeline.length)} 条）：</div>
                {t.timeline.slice(-5).map((entry) => (
                  <div key={entry.entryId} className="truncate" title={entry.summary}>
                    · [{entry.actorLabel}] {entry.summary}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <section
      data-testid="studio-board"
      className="cq-studio-board border-t border-b px-4 py-2.5 space-y-2 shrink-0 max-h-[46vh] overflow-y-auto"
      style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
    >
      {/* 顶条：整组 INTEGRATED 口径 + 单卡进度 + 拟分工草案/拆单/整合联测 */}
      <div className="studio-narrow-stack flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap min-w-0">
          <FolderGit2 className="w-4 h-4 shrink-0" style={{ color: '#8b5cf6' }} />
          <span className="font-semibold text-[13px] truncate">{activeGroup?.title ?? pendingDraft?.title ?? '工作室'}</span>
          {activeGroup && (
            <>
              <span
                data-testid="studio-integrated-badge"
                className="px-2 py-0.5 rounded-full text-[11px] font-semibold"
                style={{
                  background: activeGroup.status === 'integrated' ? 'rgba(45,164,78,0.16)' : 'rgba(139,92,246,0.14)',
                  color: activeGroup.status === 'integrated' ? '#2da44e' : '#8b5cf6',
                }}
                title="对外进度严格以整组依赖闭包一致且联测通过（INTEGRATED）为准"
              >
                INTEGRATED {integratedCount}/{totalGroups}
              </span>
              <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
                单卡完成 {doneTasks.length}/{groupTasks.length}
              </span>
            </>
          )}
          {loading && <Loader2 className="w-3.5 h-3.5 animate-spin" style={{ color: 'var(--muted)' }} />}
        </div>

        <div className="flex items-center gap-1.5 flex-wrap shrink-0">
          <button
            type="button"
            disabled={busyKey === 'propose_draft'}
            onClick={() =>
              void runAction('propose_draft', async () => {
                await proposeStudioDivisionDraft(roomId, { hostTerm });
                onToast('ok', '主持已按专长与额度标签拟定分工草案，审核后点击「按此开工」即可');
              })
            }
            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] cursor-pointer hover:opacity-85 disabled:opacity-45"
            style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--text)' }}
          >
            <Sparkles className="w-3 h-3" style={{ color: '#8b5cf6' }} />
            拟定分工草案
          </button>
          {activeGroup && (
            <>
              <button
                type="button"
                onClick={() => setShowAddForm((v) => !v)}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] cursor-pointer hover:opacity-85"
                style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--text)' }}
              >
                <Plus className="w-3 h-3" />
                拆新卡
              </button>
              <button
                type="button"
                onClick={() => setShowIntegrateBar((v) => !v)}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-[11px] font-medium cursor-pointer hover:opacity-90"
                style={{
                  background: closure?.ready ? 'rgba(45,164,78,0.15)' : 'rgba(240,160,32,0.14)',
                  borderColor: closure?.ready ? 'rgba(45,164,78,0.45)' : 'rgba(240,160,32,0.45)',
                  color: closure?.ready ? '#2da44e' : 'var(--appr)',
                }}
              >
                <ArrowRightLeft className="w-3 h-3" />
                {closure?.ready ? '闭包齐 · 整合联测' : '核对闭包 / 联测'}
              </button>
            </>
          )}
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded hover:opacity-80 cursor-pointer"
            style={{ color: 'var(--muted)' }}
            title="收起工作室任务板"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* 工作室组长统筹栏：当前组长与轮值、文件锁心跳、3轮短聊与待批变更卡 */}
      {activeGroup && (
        <div
          data-testid="studio-lead-bar"
          className="rounded-xl border px-2.5 py-1.5 space-y-1.5 text-[11px]"
          style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2 flex-wrap" style={{ color: 'var(--muted)' }}>
              <span className="font-semibold" style={{ color: 'var(--text)' }}>
                组长统筹：{activeGroup.leadLabel ?? activeGroup.integratorLabel}
              </span>
              <span>契约 V{activeGroup.contractVersion ?? 1}</span>
              <span>
                文件锁 {(studio?.fileLeases ?? []).filter((l) => l.status === 'active').length} 活
                {(studio?.fileLeases ?? []).filter((l) => l.status === 'expired').length > 0
                  ? ` / ${(studio?.fileLeases ?? []).filter((l) => l.status === 'expired').length} 超时回收`
                  : ''}
              </span>
              <span>
                短聊 {(studio?.threads ?? []).filter((th) => th.status === 'open').length} 进行中
              </span>
              {(activeGroup.leadDecisions?.length ?? 0) > 0 && (
                <span>放行审计 {activeGroup.leadDecisions!.length} 条</span>
              )}
            </div>
            <button
              type="button"
              disabled={busyKey === 'rotate_lead'}
              onClick={() =>
                void runAction('rotate_lead', async () => {
                  const res = await rotateStudioLead(roomId, {
                    groupId: activeGroup.groupId,
                    reason: '手动触发组长跨商轮值',
                  });
                  onToast('ok', `工作室组长已轮值：${res.handover.fromLabel} → ${res.handover.toLabel}`);
                })
              }
              className="px-2 py-0.5 rounded border text-[10.5px] cursor-pointer hover:opacity-85 disabled:opacity-45"
              style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--text)' }}
              title="当 AI 组长受限或离线时触发跨商轮值，并落库谁接、几时接"
            >
              跨商轮值组长
            </button>
          </div>
          {(studio?.changeCards ?? [])
            .filter((c) => c.status === 'pending_human_approval')
            .map((cc) => (
              <div
                key={cc.changeCardId}
                data-testid={`change-card-${cc.changeCardId}`}
                className="flex items-center justify-between gap-2 flex-wrap rounded-lg border px-2 py-1"
                style={{ background: 'rgba(240,160,32,0.08)', borderColor: 'rgba(240,160,32,0.45)' }}
              >
                <div className="min-w-0 flex-1">
                  <span className="font-semibold mr-1.5" style={{ color: 'var(--appr)' }}>
                    [待批变更卡 · {cc.scopeKind}]
                  </span>
                  <span style={{ color: 'var(--text)' }}>{cc.title}</span>
                  <span className="ml-1.5 opacity-80" style={{ color: 'var(--muted)' }}>
                    {cc.summary}
                  </span>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    disabled={busyKey === `chg:${cc.changeCardId}`}
                    onClick={() =>
                      void runAction(`chg:${cc.changeCardId}`, async () => {
                        await decideStudioChangeCard(roomId, cc.changeCardId, { decision: 'reject' });
                        onToast('info', '已拒绝该方案变更卡');
                      })
                    }
                    className="px-2 py-0.5 rounded border text-[10.5px] cursor-pointer"
                    style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--fail)' }}
                  >
                    拒绝
                  </button>
                  <button
                    type="button"
                    disabled={busyKey === `chg:${cc.changeCardId}`}
                    onClick={() =>
                      void runAction(`chg:${cc.changeCardId}`, async () => {
                        const res = await decideStudioChangeCard(roomId, cc.changeCardId, { decision: 'approve' });
                        onToast(
                          'ok',
                          res.duplicate
                            ? '该变更卡已批准'
                            : `已批准变更（契约升至 V${res.contractVersion ?? 2}，仅通知 ${res.notifiedTaskIds.length} 个下游卡）`
                        );
                      })
                    }
                    className="px-2 py-0.5 rounded text-[10.5px] font-semibold cursor-pointer"
                    style={{ background: '#2da44e', color: '#fff' }}
                  >
                    批准并升契约
                  </button>
                </div>
              </div>
            ))}
        </div>
      )}

      {/* 置顶计划体检、一键派发与群内 @同事协作栏 */}
      {activeGroup && (
        <div
          data-testid="studio-plan-dispatch-bar"
          className="rounded-xl border px-2.5 py-2 space-y-2 text-[11px]"
          style={{
            background: 'var(--bg)',
            borderColor: (preflight?.blockedCount ?? 0) > 0 ? 'rgba(248,81,73,0.45)' : 'rgba(45,164,78,0.4)',
          }}
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-semibold" style={{ color: 'var(--text)' }}>
                执行计划一键派发
              </span>
              {preflight ? (
                <>
                  <span
                    className="px-1.5 py-0.5 rounded font-medium"
                    style={{ background: 'rgba(45,164,78,0.14)', color: '#2da44e' }}
                  >
                    就绪 {preflight.readyCount}
                  </span>
                  {preflight.queuedByDepCount > 0 && (
                    <span
                      className="px-1.5 py-0.5 rounded font-medium"
                      style={{ background: 'var(--panel-2)', color: 'var(--muted)' }}
                    >
                      等依赖 {preflight.queuedByDepCount}
                    </span>
                  )}
                  {preflight.items.filter((i) => i.mode === 'manual_pickup' || i.mode === 'dsh_relay').length > 0 && (
                    <span
                      className="px-1.5 py-0.5 rounded font-medium"
                      style={{ background: 'rgba(139,92,246,0.15)', color: '#8b5cf6' }}
                    >
                      手动/DSH {preflight.items.filter((i) => i.mode === 'manual_pickup' || i.mode === 'dsh_relay').length}
                    </span>
                  )}
                  {preflight.blockedCount > 0 && (
                    <span
                      className="px-1.5 py-0.5 rounded font-semibold"
                      style={{ background: 'rgba(248,81,73,0.16)', color: 'var(--fail)' }}
                    >
                      缺条件标红 {preflight.blockedCount}（不卡其余项）
                    </span>
                  )}
                </>
              ) : (
                <span style={{ color: 'var(--muted)' }}>正在体检各卡目录、节点与权限…</span>
              )}
            </div>
            <button
              type="button"
              data-testid="studio-dispatch-plan-btn"
              disabled={busyKey === 'dispatch_plan'}
              onClick={() =>
                void runAction('dispatch_plan', async () => {
                  const res = await dispatchStudioPlan(roomId, activeGroup.groupId);
                  setPreflight(res.report);
                  onToast(
                    res.blocked.length > 0 ? 'warn' : 'ok',
                    `一键派发计划完成：已派/排队 ${res.dispatched.length} 项，等依赖 ${res.queuedByDep.length} 项，手动/DSH ${res.manualPickup.length} 项，标红 ${res.blocked.length} 项`
                  );
                })
              }
              className="inline-flex items-center gap-1 px-3 py-1 rounded-lg text-[11.5px] font-semibold cursor-pointer hover:opacity-90 disabled:opacity-45"
              style={{ background: '#2da44e', color: '#fff' }}
            >
              <Play className="w-3 h-3" />
              {busyKey === 'dispatch_plan' ? '派发中…' : '一键派发计划'}
            </button>
          </div>

          {/* 群内 @同事协作快捷条（立即上群聊，闲直发、忙排队、回群挂原消息） */}
          <div className="flex items-center gap-1.5 flex-wrap pt-1 border-t" style={{ borderColor: 'var(--border)' }}>
            <span className="text-[10.5px] shrink-0" style={{ color: 'var(--muted)' }}>
              群内 @协作：
            </span>
            <select
              value={relayToRunId}
              onChange={(e) => setRelayToRunId(e.target.value)}
              className="rounded border px-1.5 py-0.5 text-[11px]"
              style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
            >
              {participants.map((p) => (
                <option key={p.runId} value={p.runId}>
                  @{p.roleLabel}
                </option>
              ))}
            </select>
            <select
              value={relayKind}
              onChange={(e) => setRelayKind(e.target.value as RoomRelayKind)}
              className="rounded border px-1.5 py-0.5 text-[11px]"
              style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
            >
              <option value="mention_qa">提问</option>
              <option value="mention_handoff">交件</option>
              <option value="mention_review">复核</option>
            </select>
            <input
              value={relayContent}
              onChange={(e) => setRelayContent(e.target.value)}
              placeholder="输入给同事的协作消息（立即上主群聊；对方忙自动排队、空了直发原会话）"
              className="flex-1 min-w-[180px] rounded border px-2 py-0.5 text-[11px]"
              style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
            />
            <button
              type="button"
              disabled={!relayContent.trim() || !relayToRunId || busyKey === 'send_relay'}
              onClick={() =>
                void runAction('send_relay', async () => {
                  const res = await postRoomRelay(roomId, {
                    groupId: activeGroup.groupId,
                    toRunId: relayToRunId,
                    kind: relayKind,
                    content: relayContent.trim(),
                  });
                  setRelayContent('');
                  onToast(
                    res.ok ? 'ok' : 'warn',
                    res.ok
                      ? res.relay?.status === 'queued'
                        ? '已发到主群聊，对方当前忙碌已自动进入排队队列'
                        : '已发到主群聊并推往目标原会话'
                      : res.error ?? '已进入待拍板状态'
                  );
                })
              }
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium cursor-pointer disabled:opacity-40"
              style={{ background: 'var(--accent)', color: '#fff' }}
            >
              <Send className="w-3 h-3" />
              群内 @发送
            </button>
          </div>
        </div>
      )}

      {/* 共享模型池健康度与在途重活预占微条（诚实展示剩余未知/低额/冷却/在途占位） */}
      {quotaPools.length > 0 && (
        <div
          data-testid="studio-quota-pools"
          className="flex items-center gap-1.5 flex-wrap text-[10.5px]"
          style={{ color: 'var(--muted)' }}
        >
          <span className="font-medium shrink-0">共享池健康度：</span>
          {quotaPools.slice(0, 6).map((b) => {
            const labelMap: Record<QuotaPoolBucketRecord['healthState'], { text: string; color: string; bg: string }> = {
              abundant: { text: '充裕', color: '#2da44e', bg: 'rgba(45,164,78,0.14)' },
              tight: { text: '偏紧', color: 'var(--appr)', bg: 'rgba(240,160,32,0.16)' },
              cooling_down: { text: '429冷却中', color: 'var(--fail)', bg: 'rgba(248,81,73,0.16)' },
              unknown_low: { text: '低额未知·轻评', color: '#8b5cf6', bg: 'rgba(139,92,246,0.15)' },
            };
            const st = labelMap[b.healthState];
            return (
              <span
                key={b.poolKey}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border"
                style={{ background: st.bg, borderColor: 'var(--border)', color: st.color }}
                title={`池 ${b.poolKey} · 今日请求 ${b.requestCountToday} 次 · 今日用量 ${b.usedTokensToday} tokens · 余额状态 ${b.remainingStatus === 'known' ? `${Math.round((b.remainingRatio ?? 0) * 100)}%` : '未知'} · 在途重活 ${b.inFlightHeavyCount} 个`}
              >
                <span className="font-mono">{b.poolKey}</span>
                <span>{st.text}</span>
                {b.inFlightHeavyCount > 0 && <span>· 在途{b.inFlightHeavyCount}</span>}
              </span>
            );
          })}
        </div>
      )}

      {/* 待审分工草案一审条（支持「2/4 同意」未全员表态直接一审「按此开工」，防双击重派） */}
      {pendingDraft && (
        <div
          data-testid="studio-pending-draft"
          className="rounded-xl border p-2.5 space-y-2 text-[11.5px]"
          style={{ background: 'rgba(240,160,32,0.08)', borderColor: 'rgba(240,160,32,0.48)' }}
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="font-semibold flex items-center gap-1.5 flex-wrap" style={{ color: 'var(--appr)' }}>
              <span>主持「{pendingDraft.proposedByLabel}」分工草案待你一审</span>
              <span className="text-[10.5px] px-1.5 py-0.5 rounded-full" style={{ background: 'var(--panel)', color: 'var(--text)' }}>
                {pendingDraft.voteSummary}
              </span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                data-testid="studio-draft-approve-dispatch-btn"
                disabled={draftApprovalBusy || allDraftScopesBlocked}
                onClick={() =>
                  void runAction(`approve_dispatch:${pendingDraft.draftId}`, async () => {
                    const res = await dispatchStudioPlan(roomId, {
                      draftId: pendingDraft.draftId,
                      expectedHostTerm: pendingDraft.hostTerm,
                      allowLocalCommands: allowDraftCommands,
                      taskOverrides: draftOverrides,
                    });
                    setPreflight(res.report);
                    onToast(
                      res.blocked.length > 0 ? 'warn' : 'ok',
                      `已批准草案并一键切入执行态：${res.dispatched.length} 项已入队，${res.queuedByDep.length} 项等依赖，${res.blocked.length} 项标红`
                    );
                  })
                }
                className="px-3 py-1 rounded-lg text-[11.5px] font-semibold cursor-pointer disabled:opacity-45"
                style={{ background: '#2da44e', color: '#fff' }}
              >
                {busyKey === `approve_dispatch:${pendingDraft.draftId}` ? '下发中…' : '一键批准并下发'}
              </button>
              <button
                type="button"
                disabled={draftApprovalBusy}
                onClick={() =>
                  void runAction(`approve_draft:${pendingDraft.draftId}`, async () => {
                    const res = await approveStudioDivisionDraft(roomId, pendingDraft.draftId, {
                      expectedHostTerm: pendingDraft.hostTerm,
                      allowLocalCommands: allowDraftCommands,
                      taskOverrides: draftOverrides,
                    });
                    onToast('ok', res.duplicate ? '该分工草案已开工，未重复派单' : '已批准按此开工，并行任务卡已上线');
                  })
                }
                className="px-2.5 py-1 rounded-lg border text-[11px] font-medium cursor-pointer disabled:opacity-45"
                style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
              >
                {busyKey === `approve_draft:${pendingDraft.draftId}` ? '开工中…' : '仅建卡不开派'}
              </button>
            </div>
          </div>
          <label className="flex items-start gap-2 leading-relaxed" style={{ color: 'var(--text)' }}>
            <input
              type="checkbox"
              data-testid="studio-draft-allow-local-commands"
              className="mt-0.5 shrink-0 accent-[#2da44e]"
              checked={allowDraftCommands}
              disabled={draftApprovalBusy}
              onChange={(event) => onDraftCommandChoice(pendingDraft.draftId, event.currentTarget.checked)}
            />
            <span>{draftCommandConsentLabel}</span>
          </label>
          <div className="space-y-1">
            {draftTaskScopes.map(({ task: dt, owner, blockReason }) => (
              <div
                key={dt.draftTaskKey}
                className="space-y-1 px-2 py-1 rounded-lg border text-[11px]"
                style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0 flex-1">
                    <ToolBadge tool={owner?.tool ?? dt.ownerTool} size="xs" />
                    <span className="font-medium truncate">{dt.title}</span>
                    <span className="truncate opacity-70">· {dt.deliverable}</span>
                  </div>
                  <span className="shrink-0 text-[10.5px]" style={{ color: 'var(--muted)' }}>
                    {owner?.roleLabel ?? dt.ownerLabel}
                    {dt.initialStep === 'backlog' ? '（未开工）' : ''}
                  </span>
                </div>
                {blockReason && (
                  <p data-testid={`studio-draft-scope-block-${dt.draftTaskKey}`} style={{ color: 'var(--appr)' }}>{blockReason}</p>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 拆新卡微型条 */}
      {showAddForm && activeGroup && (
        <div className="rounded-xl border p-2.5 flex items-center gap-1.5 flex-wrap text-xs" style={{ background: 'var(--bg)', borderColor: 'var(--accent)' }}>
          <input
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            placeholder="任务标题（如：实现错误码接口与单测）"
            className="flex-1 min-w-[160px] rounded border px-2 py-1 text-[11.5px]"
            style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
          />
          <input
            value={newDeliverable}
            onChange={(e) => setNewDeliverable(e.target.value)}
            placeholder="交付物说明"
            className="flex-1 min-w-[140px] rounded border px-2 py-1 text-[11.5px]"
            style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
          />
          <select
            value={newOwnerRunId}
            onChange={(e) => setNewOwnerRunId(e.target.value)}
            className="rounded border px-2 py-1 text-[11.5px]"
            style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
          >
            {participants.map((p) => (
              <option key={p.runId} value={p.runId}>
                {p.roleLabel}
              </option>
            ))}
          </select>
          <select
            value={newTaskKind}
            onChange={(e) => setNewTaskKind(e.target.value as 'code' | 'data_audit')}
            className="rounded border px-2 py-1 text-[11.5px]"
            style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
          >
            <option value="code">开发任务</option>
            <option value="data_audit">数据巡检任务</option>
          </select>
          <button
            type="button"
            disabled={!newTitle.trim() || busyKey === 'add_task'}
            onClick={() =>
              void runAction('add_task', async () => {
                await addStudioTask(roomId, {
                  groupId: activeGroup.groupId,
                  title: newTitle.trim(),
                  deliverable: newDeliverable.trim() || '按群聊结论交付产物',
                  ownerRunId: newOwnerRunId || participants[0]!.runId,
                  taskKind: newTaskKind,
                });
                setNewTitle('');
                setNewDeliverable('');
                setShowAddForm(false);
                onToast('ok', '已新增工作室任务卡');
              })
            }
            className="px-3 py-1 rounded text-[11.5px] font-medium cursor-pointer disabled:opacity-40"
            style={{ background: '#8b5cf6', color: '#fff' }}
          >
            创建
          </button>
        </div>
      )}

      {/* 整组闭包校验 & 组合联测发布终报条 */}
      {showIntegrateBar && activeGroup && closure && (
        <div className="rounded-xl border p-2.5 space-y-2 text-[11.5px]" style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}>
          {!closure.ready ? (
            <div className="space-y-1">
              <div className="font-semibold flex items-center gap-1.5" style={{ color: 'var(--appr)' }}>
                <AlertTriangle className="w-3.5 h-3.5" />
                <span>依赖闭包或必需件未齐，当前阻止启动整组联测：</span>
              </div>
              {closure.mismatches.map((m, i) => (
                <div key={`m_${i}`} style={{ color: 'var(--fail)' }}>
                  · [版本漂移] {m.reason}
                </div>
              ))}
              {closure.missingRequests.map((m, i) => (
                <div key={`r_${i}`} style={{ color: 'var(--appr)' }}>
                  · [缺必需件] 「{m.taskTitle}」等 {m.toLabel} 提交 {m.need}
                </div>
              ))}
              {closure.undeliveredTasks.map((u, i) => (
                <div key={`u_${i}`} style={{ color: 'var(--muted)' }}>
                  · [未交付] 「{u.title}」({u.ownerLabel}) 尚未提交产物
                </div>
              ))}
              {closure.blockedTasks.map((b, i) => (
                <div key={`b_${i}`} style={{ color: 'var(--fail)' }}>
                  · [阻塞中] 「{b.title}」{b.reason}
                </div>
              ))}
            </div>
          ) : (
            <div className="space-y-2">
              <div className="flex items-center gap-1.5 font-medium" style={{ color: '#2da44e' }}>
                <Sparkles className="w-3.5 h-3.5" />
                <span>依赖闭包全部一致（组合指纹 {closure.comboDigest.slice(0, 10)}），可执行整组联测并仅发 1 份实测终报：</span>
              </div>
              <div className="flex items-center gap-1.5 flex-wrap">
                <input
                  value={integrateSummary}
                  onChange={(e) => setIntegrateSummary(e.target.value)}
                  className="flex-1 min-w-[200px] rounded border px-2 py-1 text-[11.5px]"
                  style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                />
                <button
                  type="button"
                  disabled={busyKey === 'integrate_pass'}
                  onClick={() =>
                    void runAction('integrate_pass', async () => {
                      const res = await integrateStudioGroup(roomId, {
                        groupId: activeGroup.groupId,
                        testSummary: integrateSummary.trim(),
                        passed: true,
                      });
                      setShowIntegrateBar(false);
                      onToast(
                        'ok',
                        res.alreadyIntegrated
                          ? '该有效版本组合已联测通过并发布过终报，未重复发送'
                          : `整组联测通过！已晋级 INTEGRATED 并在群内发布唯一实测终报 ${res.reportShortId ?? ''}`
                      );
                    })
                  }
                  className="px-3 py-1 rounded text-[11.5px] font-medium cursor-pointer"
                  style={{ background: '#2da44e', color: '#fff' }}
                >
                  联测通过 → 发布唯一终报
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* 默认一屏极简任务列表（最多展示 10 条活跃卡 + 已完成折叠行，严格 ≤ 12 行） */}
      <div className="space-y-1">
        {activeTasks.slice(0, 10).map((t) => renderTaskRow(t))}
        {doneTasks.length > 0 && (
          <div className="pt-0.5 space-y-1">
            <button
              type="button"
              onClick={() => setShowDoneTasks((v) => !v)}
              className="w-full px-2.5 py-1 rounded-lg border text-[11px] flex items-center justify-between cursor-pointer hover:opacity-85"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--muted)' }}
            >
              <span className="inline-flex items-center gap-1.5">
                {effectiveShowDone ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                <Layers className="w-3 h-3" style={{ color: '#2da44e' }} />
                <span>已完成（DONE，默认折叠）· {doneTasks.length} 张任务卡</span>
              </span>
              <span>{effectiveShowDone ? '收起' : '展开查看'}</span>
            </button>
            {effectiveShowDone && doneTasks.map((t) => renderTaskRow(t))}
          </div>
        )}
      </div>
    </section>
  );
}

import { useState } from 'react';
import type { RoomRecord, WorktreeInspectResult } from '@cockpit/contracts';
import { fetchStudioTaskWorktreeDiff, type RoomStudioResponse } from '../core/api.js';
import { buildWorkflowLanes, WORKFLOW_PHASES } from '../core/workflow-lanes.js';
import {
  WorktreeDiffDrawer,
  formatWorkBuddyStageLabel,
  formatWorktreeStateLabel,
  type FileConflictPeer,
} from './WorktreeDiffDrawer.js';

export function WorkflowSwimlanes({ room, studio, onOpenTask, onOpenReport, onOpenStudioBoard, onRefresh }: {
  room: RoomRecord;
  studio: RoomStudioResponse;
  onOpenTask: (taskId: string) => void;
  onOpenReport: (turnId: string) => void;
  onOpenStudioBoard?: () => void;
  onRefresh?: () => void;
}) {
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [showDependencies, setShowDependencies] = useState(false);
  const [diffLoadingTaskId, setDiffLoadingTaskId] = useState<string | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffByTask, setDiffByTask] = useState<
    Record<string, { inspection: WorktreeInspectResult; conflicts: FileConflictPeer[] }>
  >({});

  const view = buildWorkflowLanes(room, studio);
  if (!view.group || !view.lanes.length) return null;
  const selected = view.lanes.find((lane) => lane.task.taskId === selectedTaskId);

  const handleLoadDiff = async (taskId: string) => {
    setDiffLoadingTaskId(taskId);
    setDiffError(null);
    try {
      const res = await fetchStudioTaskWorktreeDiff(room.roomId, taskId);
      setDiffByTask((prev) => ({
        ...prev,
        [taskId]: { inspection: res.inspection, conflicts: res.conflicts },
      }));
    } catch (err) {
      setDiffError(err instanceof Error ? err.message : '读取 Worktree Diff 失败');
    } finally {
      setDiffLoadingTaskId(null);
    }
  };

  return (
    <section data-testid="workflow-swimlanes" aria-label="任务泳道" className="rounded-2xl border p-3 space-y-3" style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}>
      <div className="flex justify-between items-center gap-2 flex-wrap">
        <div className="text-xs space-y-1"><h2 className="font-semibold">分工与执行泳道</h2><p style={{ color: 'var(--muted)' }}>各项分别推进；返工与异常只暂停受影响任务，独立任务照常推进。</p></div>
        <div className="flex items-center gap-2.5 flex-wrap">
          <label className="text-xs flex items-center gap-1 cursor-pointer"><input type="checkbox" checked={showDependencies} onChange={(e) => setShowDependencies(e.target.checked)} />展开依赖与阻塞</label>
          {onRefresh && (
            <button type="button" data-testid="workflow-refresh-btn" onClick={onRefresh} className="px-2 py-1 rounded-lg border text-xs cursor-pointer hover:opacity-85" style={{ borderColor: 'var(--border)', color: 'var(--muted)', background: 'var(--panel-2)' }}>
              刷新泳道
            </button>
          )}
          {onOpenStudioBoard && (
            <button type="button" data-testid="workflow-open-studio-board" onClick={onOpenStudioBoard} className="px-2.5 py-1 rounded-lg border text-xs cursor-pointer hover:opacity-85" style={{ borderColor: 'var(--accent)', color: 'var(--accent)', background: 'var(--panel-2)' }}>
              交件与验收面板
            </button>
          )}
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full table-fixed text-xs border-separate border-spacing-y-1" style={{ minWidth: 680 }}>
          <caption className="sr-only">每项任务归属负责人，点击当前阶段查看验收人、最后有证据动作、Worktree 分支、实时 Diff 与冲突预警。</caption>
          <thead><tr><th className="text-left font-medium py-1 pr-2" style={{ width: 175 }}>负责人 / 任务</th>{WORKFLOW_PHASES.map((p) => <th key={p} className="font-normal py-1 px-1" style={{ color: 'var(--muted)' }}>{p}</th>)}</tr></thead>
          <tbody>{view.lanes.map((lane) => {
            const wtBadge = lane.worktreeState ? formatWorktreeStateLabel(lane.worktreeState) : null;
            const wbBadge = lane.task.ownerTool === 'workbuddy'
              ? formatWorkBuddyStageLabel(lane.task.authScope.workbuddyStage)
              : null;
            return (
              <tr key={lane.task.taskId} data-testid={`workflow-lane-${lane.task.taskId}`}>
                <th className="text-left font-normal py-1 pr-2 align-top">
                  <div className="font-medium">{lane.task.ownerLabel}</div>
                  <div style={{ color: 'var(--muted)' }}>{lane.task.title}</div>
                  <div className="text-[10.5px] mt-0.5 flex items-center gap-1.5 flex-wrap" style={{ color: 'var(--muted)' }}>
                    <span
                      style={{
                        color:
                          lane.task.reviewerRunId && lane.task.reviewerRunId === lane.task.ownerRunId
                            ? 'var(--fail)'
                            : 'var(--muted)',
                      }}
                    >
                      验收：{lane.task.reviewerLabel || '待指定'}
                      {lane.task.reviewerRunId && lane.task.reviewerRunId === lane.task.ownerRunId ? '（自审冲突）' : ''}
                    </span>
                    <span
                      className="px-1 rounded text-[10px]"
                      style={{
                        background:
                          lane.task.authScope.allowWrite.length > 0 ? 'rgba(45,164,78,0.14)' : 'rgba(240,160,32,0.16)',
                        color: lane.task.authScope.allowWrite.length > 0 ? '#2da44e' : 'var(--appr)',
                      }}
                      title={
                        lane.task.authScope.allowWrite.length > 0
                          ? `授权写目录：${lane.task.authScope.allowWrite.join('、')}`
                          : '当前任务无授权写目录（只读）'
                      }
                    >
                      {lane.task.authScope.allowWrite.length > 0 ? '可写' : '只读'}
                    </span>
                  </div>
                  <div className="flex items-center gap-1 flex-wrap mt-1">
                    {lane.worktreeBranch && (
                      <span
                        className="px-1.5 py-0.5 rounded text-[10px] font-mono truncate max-w-[155px]"
                        style={{
                          background: wtBadge?.bg ?? 'var(--panel-2)',
                          color: wtBadge?.color ?? 'var(--muted)',
                        }}
                        title={`独立 Worktree 分支：${lane.worktreeBranch}`}
                      >
                        wt:{lane.worktreeBranch.replace(/^studio\//, '')}
                      </span>
                    )}
                    {wbBadge && (
                      <span
                        className="px-1.5 py-0.5 rounded text-[10px]"
                        style={{ background: wbBadge.bg, color: wbBadge.color }}
                      >
                        {wbBadge.text}
                      </span>
                    )}
                    {lane.fileConflictPeers.length > 0 && (
                      <span
                        data-testid={`workflow-conflict-badge-${lane.task.taskId}`}
                        className="px-1.5 py-0.5 rounded text-[10px] font-semibold"
                        style={{ background: 'rgba(240,160,32,0.18)', color: 'var(--appr)' }}
                        title={`同文件冲突预警：与 ${lane.fileConflictPeers.map((p) => p.title).join('、')} 改动了同一文件`}
                      >
                        同文件冲突 ({lane.fileConflictPeers.length})
                      </span>
                    )}
                  </div>
                </th>
                {WORKFLOW_PHASES.map((p, phase) => <td key={p} className="text-center align-top break-words px-1 py-1">
                  {phase === lane.phase ? <button type="button" data-testid={`workflow-node-${lane.task.taskId}`} aria-expanded={selectedTaskId === lane.task.taskId} onClick={() => setSelectedTaskId((id) => id === lane.task.taskId ? null : lane.task.taskId)} className="px-2 py-2 rounded-lg border cursor-pointer w-full" style={{ borderColor: lane.blocked ? 'var(--appr)' : 'var(--accent)', background: 'var(--panel-2)', color: lane.blocked ? 'var(--appr)' : 'var(--text)' }}>
                    <span>{lane.blocked ? '已阻塞 · ' : ''}{lane.label}</span>
                  </button> : <span aria-label={phase < lane.phase ? '已进入后续阶段' : '尚未进入'} style={{ color: 'var(--muted)' }}>{phase < lane.phase ? '·' : '—'}</span>}
                  {showDependencies && phase === lane.phase && <div className="pt-1 text-left space-y-1" style={{ color: 'var(--muted)' }}>
                    <div>{lane.dependencies.length ? `依赖：${lane.dependencies.map((d) => d.title + (d.missing ? '（待核实）' : d.versionMismatch ? '（版本不匹配）' : '')).join('、')}` : '无前置依赖'}</div>
                    {lane.reason && <div>{lane.reason}</div>}
                  </div>}
                </td>)}
              </tr>
            );
          })}</tbody>
        </table>
      </div>
      <div data-testid="workflow-integration-state" role="status" className="text-xs flex justify-between gap-2 flex-wrap" style={{ color: view.delivered ? 'var(--run)' : 'var(--muted)' }}>
        <span>{view.integrationLabel}</span>
        {view.group.finalReportTurnId && <button type="button" onClick={() => onOpenReport(view.group!.finalReportTurnId!)} className="underline cursor-pointer">查看原群交付记录</button>}
      </div>
      {selected && <div data-testid="workflow-task-detail" className="border-t pt-3 text-xs space-y-2" style={{ borderColor: 'var(--border)' }}>
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="font-medium">{selected.task.title}</div>
          <div className="flex items-center gap-2 flex-wrap">
            {selected.task.worktree && (
              <button
                type="button"
                data-testid={`workflow-view-diff-${selected.task.taskId}`}
                disabled={diffLoadingTaskId === selected.task.taskId}
                onClick={() => void handleLoadDiff(selected.task.taskId)}
                className="px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:opacity-85 disabled:opacity-50"
                style={{ borderColor: 'var(--accent)', color: 'var(--accent)', background: 'var(--panel-2)' }}
              >
                {diffLoadingTaskId === selected.task.taskId ? '读取 Diff 中…' : '查看实时 Diff'}
              </button>
            )}
            <button type="button" onClick={() => onOpenTask(selected.task.taskId)} className="underline cursor-pointer" style={{ color: 'var(--accent)' }}>在工作室面板管理</button>
          </div>
        </div>
        <div>负责人：{selected.task.ownerLabel} · 独立验收 / 核验人：{selected.task.reviewerLabel || '尚未指定'}</div>
        {selected.lastEvidencedAction && (
          <div data-testid="workflow-last-evidenced-action" style={{ color: 'var(--text)' }}>
            最后有证据的动作：{selected.lastEvidencedAction}
          </div>
        )}
        <div>通过条件：{selected.task.acceptanceCriteria || '按已批准分工中的交付条件核验；未单独填写验收说明。'}</div>
        <div>交件版本：{selected.task.handoffRev > 0 ? `v${selected.task.handoffRev}` : '尚未交件'} · 已退回 {selected.task.rejectCount} 次</div>
        {selected.task.worktree && (
          <div className="font-mono text-[11px] break-all" style={{ color: 'var(--muted)' }}>
            Worktree：{selected.task.worktree.branch} · {selected.task.worktree.worktreePath}
            {selected.task.worktree.portBase ? ` · 端口基准 ${selected.task.worktree.portBase}` : ''}
            {selected.task.worktree.lastPrimaryCheck
              ? ` · 主仓防串写：${selected.task.worktree.lastPrimaryCheck.ok ? '通过' : '异常（保留现场未回滚）'}`
              : ''}
          </div>
        )}
        {selected.fileConflictPeers.length > 0 && (
          <div
            data-testid="workflow-detail-conflict-guard"
            className="rounded-lg border px-2 py-1.5"
            style={{ borderColor: 'var(--appr)', background: 'rgba(240,160,32,0.14)', color: 'var(--appr)' }}
          >
            Conflict Guard 同文件冲突预警：
            {selected.fileConflictPeers.map((peer) => `与「${peer.title}」(${peer.ownerLabel}) 重叠修改 ${peer.files.join('、')}`).join('；')}
          </div>
        )}
        {selected.task.latestHandoff && <div className="break-all">产物：{selected.task.latestHandoff.relPath}</div>}
        {selected.reason && <div style={{ color: selected.blocked ? 'var(--appr)' : 'var(--muted)' }}>{selected.reason}</div>}
        {selected.task.needsReviewNotice && (
          <div style={{ color: 'var(--appr)' }}>原请求已保留，不盲目重发；其他独立任务照常推进。</div>
        )}
        {diffError && <div style={{ color: '#e5534b' }}>{diffError}</div>}
        {diffByTask[selected.task.taskId] && (
          <WorktreeDiffDrawer
            inspection={diffByTask[selected.task.taskId]!.inspection}
            conflicts={diffByTask[selected.task.taskId]!.conflicts}
            onClose={() =>
              setDiffByTask((prev) => {
                const next = { ...prev };
                delete next[selected.task.taskId];
                return next;
              })
            }
          />
        )}
        <p style={{ color: 'var(--muted)' }}>反复返工先由负责人和验收人归因；改变目标、预算、权限或验收条件才需要客户拍板。</p>
      </div>}
    </section>
  );
}

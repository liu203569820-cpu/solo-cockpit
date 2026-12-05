import { useSyncExternalStore } from 'react';
import { AlertTriangle, CheckCircle2, Clock, MessageSquare, ShieldAlert, XCircle } from 'lucide-react';
import type { ApprovalRecord, RoomRecord, TaskRecord } from '@cockpit/contracts';
import { useCockpitStore } from '../state/store.js';
import { eventStore } from '../core/event-store.js';
import { submitCommand } from '../core/api.js';

export interface AttentionItem {
  id: string;
  priority: number;
  kind: 'approval' | 'failed' | 'room_escalated' | 'awaiting_input' | 'review';
  targetPaneId: string;
  targetType: 'task' | 'room';
  title: string;
  summary: string;
  sinceTs: number;
  approval?: ApprovalRecord;
}

export function buildAttentionQueue(
  approvals: ApprovalRecord[],
  tasks: TaskRecord[],
  rooms: RoomRecord[]
): AttentionItem[] {
  const items: AttentionItem[] = [];

  for (const a of approvals) {
    if (a.status !== 'pending') continue;
    items.push({
      id: `appr:${a.approvalId}`,
      priority: 1,
      kind: 'approval',
      targetPaneId: a.taskId,
      targetType: 'task',
      title: `审批 · ${a.taskId.slice(-6)}`,
      summary: a.actionSummary,
      sinceTs: a.createdAt,
      approval: a,
    });
  }

  for (const t of tasks) {
    if (t.status === 'failed' || t.status === 'outcome_unknown') {
      items.push({
        id: `fail:${t.taskId}`,
        priority: 2,
        kind: 'failed',
        targetPaneId: t.taskId,
        targetType: 'task',
        title: t.status === 'outcome_unknown' ? `结果待核对 · ${t.title}` : `失败 · ${t.title}`,
        summary: t.status === 'outcome_unknown' ? '执行节点中断，禁止自动重跑，请人工核对现场' : '任务异常结束，点开查看报错',
        sinceTs: t.updatedAt,
      });
    } else if (t.status === 'awaiting_input') {
      items.push({
        id: `ask:${t.taskId}`,
        priority: 4,
        kind: 'awaiting_input',
        targetPaneId: t.taskId,
        targetType: 'task',
        title: `等待回复 · ${t.title}`,
        summary: 'Agent 回合已结束并等待进一步指示',
        sinceTs: t.updatedAt,
      });
    } else if (t.status === 'ready_for_review') {
      items.push({
        id: `rev:${t.taskId}`,
        priority: 5,
        kind: 'review',
        targetPaneId: t.taskId,
        targetType: 'task',
        title: `待审阅 · ${t.title}`,
        summary: t.mode === 'code' ? `候选 ${t.candidateSha?.slice(0, 8) ?? '待确认'}，可检查 Diff 与合并` : '纯对话结论已就绪',
        sinceTs: t.updatedAt,
      });
    }
  }

  for (const r of rooms) {
    if (r.status === 'escalated' || r.status === 'capped') {
      items.push({
        id: `room:${r.roomId}`,
        priority: 3,
        kind: 'room_escalated',
        targetPaneId: r.roomId,
        targetType: 'room',
        title: `联调需裁决 · ${r.topic}`,
        summary: r.conclusion ?? `第 ${r.currentRound}/${r.maxRounds} 轮待裁决`,
        sinceTs: r.updatedAt,
      });
    }
  }

  return items.sort((a, b) => a.priority - b.priority || a.sinceTs - b.sinceTs);
}

function MiniSparkline({ taskId }: { taskId: string }) {
  const snap = useSyncExternalStore(
    (cb) => eventStore.subscribeTask(taskId, cb),
    () => eventStore.getTaskSnapshot(taskId)
  );
  const pts = snap.sparkline
    .map((v, i) => `${(i * 100) / Math.max(1, snap.sparkline.length - 1)},${16 - Math.min(14, v * 1.4)}`)
    .join(' ');
  return (
    <svg viewBox="0 0 100 18" className="w-16 h-4 shrink-0">
      <polyline fill="none" stroke="var(--think)" strokeWidth="1.5" points={pts} />
    </svg>
  );
}

export function AttentionSidebar({
  onOpenPane,
  onRefreshSnapshot,
}: {
  onOpenPane: (id: string, kind: 'task' | 'room') => void;
  onRefreshSnapshot: () => Promise<void>;
}) {
  const { approvals, tasks, rooms, nodes, selectedInboxId, setSelectedInbox, focusedPaneId, pushToast } = useCockpitStore();
  const queue = buildAttentionQueue(approvals, tasks, rooms);

  const decideApproval = async (a: ApprovalRecord, decision: 'allow_once' | 'deny') => {
    try {
      await submitCommand({
        kind: 'approval.decide',
        targetId: a.approvalId,
        expectedRevision: a.revision,
        payload: { decision, actionDigest: a.actionDigest, reason: decision === 'deny' ? '队列快捷拒绝' : undefined },
      });
      pushToast('ok', decision === 'deny' ? '已拒绝该权限请求' : '已批准一次（正下发至节点生效）');
      await onRefreshSnapshot();
    } catch (err) {
      pushToast('err', err instanceof Error ? err.message : '提交审批失败');
    }
  };

  const formatWait = (ts: number) => {
    const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (sec < 60) return `${sec}秒`;
    return `${Math.floor(sec / 60)}分`;
  };

  const statusVisual = (st: TaskRecord['status']) => {
    switch (st) {
      case 'running':
      case 'verifying':
        return { icon: '●', color: 'var(--run)', label: '运行' };
      case 'awaiting_approval':
        return { icon: '◉', color: 'var(--appr)', label: '审批', pulse: true };
      case 'awaiting_input':
        return { icon: '?', color: 'var(--ask)', label: '提问', pulse: true };
      case 'ready_for_review':
      case 'completed':
        return { icon: '✓', color: 'var(--accent)', label: st === 'completed' ? '完成' : '待审' };
      case 'failed':
      case 'outcome_unknown':
        return { icon: '✕', color: 'var(--fail)', label: st === 'outcome_unknown' ? '待核对' : '失败' };
      default:
        return { icon: '○', color: 'var(--dim)', label: st };
    }
  };

  return (
    <aside
      className="w-[272px] shrink-0 border-r flex flex-col h-full overflow-hidden"
      style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
    >
      {/* 上半：注意力队列 */}
      <div className="flex flex-col min-h-0 flex-1 border-b" style={{ borderColor: 'var(--border)' }}>
        <div className="px-3 py-2 flex items-center justify-between border-b text-xs font-semibold" style={{ borderColor: 'var(--border)' }}>
          <span className="flex items-center gap-1.5">
            <ShieldAlert className="w-3.5 h-3.5" style={{ color: queue.length > 0 ? 'var(--appr)' : 'var(--muted)' }} />
            注意力队列 ({queue.length})
          </span>
          <span className="font-mono-cn text-[11px]" style={{ color: 'var(--dim)' }}>
            J/K · Enter
          </span>
        </div>

        <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
          {queue.length === 0 ? (
            <div className="text-xs text-center py-6 px-3" style={{ color: 'var(--muted)' }}>
              当前无待处理阻塞项。
              <div className="mt-1 text-[11px]" style={{ color: 'var(--dim)' }}>
                有审批、失败或联调分歧时会自动置顶于此。
              </div>
            </div>
          ) : (
            queue.map((item) => {
              const selected = selectedInboxId === item.id;
              const waitMin = Math.floor((Date.now() - item.sinceTs) / 60_000);
              return (
                <div
                  key={item.id}
                  onClick={() => {
                    setSelectedInbox(item.id);
                    onOpenPane(item.targetPaneId, item.targetType);
                  }}
                  className={`rounded-lg border p-2 cursor-pointer transition-colors ${item.kind === 'approval' ? 'pulse-attention' : ''}`}
                  style={{
                    background: selected ? 'rgba(88,166,255,0.12)' : 'var(--panel-2)',
                    borderColor: selected ? 'var(--accent)' : item.kind === 'approval' ? 'var(--appr)' : 'var(--border)',
                  }}
                >
                  <div className="flex items-center justify-between gap-1 text-xs font-medium">
                    <span className="flex items-center gap-1 truncate">
                      {item.kind === 'approval' && <ShieldAlert className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--appr)' }} />}
                      {item.kind === 'failed' && <XCircle className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--fail)' }} />}
                      {item.kind === 'room_escalated' && <AlertTriangle className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--ask)' }} />}
                      {item.kind === 'review' && <CheckCircle2 className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />}
                      <span className="truncate">{item.title}</span>
                    </span>
                    <span
                      className="text-[11px] font-mono-cn shrink-0 inline-flex items-center gap-0.5"
                      style={{ color: waitMin >= 5 ? 'var(--fail)' : 'var(--muted)' }}
                    >
                      <Clock className="w-2.5 h-2.5" />
                      {formatWait(item.sinceTs)}
                    </span>
                  </div>

                  <p className="text-[11px] mt-1 line-clamp-2 font-mono-cn" style={{ color: 'var(--muted)' }}>
                    {item.summary}
                  </p>

                  {item.approval && (
                    <div className="mt-2 flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                      <button
                        onClick={() => void decideApproval(item.approval!, 'allow_once')}
                        className="flex-1 py-0.5 rounded text-[11px] font-medium cursor-pointer"
                        style={{ background: 'rgba(63,185,80,0.2)', color: 'var(--run)', border: '1px solid var(--run)' }}
                      >
                        批准一次
                      </button>
                      <button
                        onClick={() => void decideApproval(item.approval!, 'deny')}
                        className="flex-1 py-0.5 rounded text-[11px] font-medium cursor-pointer"
                        style={{ background: 'rgba(248,81,73,0.16)', color: 'var(--fail)', border: '1px solid var(--fail)' }}
                      >
                        拒绝
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* 下半：任务与联调房状态卡墙 */}
      <div className="flex flex-col min-h-0 flex-1">
        <div className="px-3 py-2 flex items-center justify-between border-b text-xs font-semibold" style={{ borderColor: 'var(--border)' }}>
          <span>状态卡墙 ({tasks.length + rooms.length})</span>
          <span className="text-[11px]" style={{ color: 'var(--dim)' }}>
            点击打开 / 聚焦
          </span>
        </div>

        <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
          {rooms.map((r) => (
            <div
              key={r.roomId}
              onClick={() => onOpenPane(r.roomId, 'room')}
              className="rounded-lg border p-2 cursor-pointer"
              style={{
                background: focusedPaneId === r.roomId ? 'rgba(163,113,247,0.14)' : 'var(--panel-2)',
                borderColor: focusedPaneId === r.roomId ? 'var(--ask)' : 'var(--border)',
              }}
            >
              <div className="flex items-center justify-between text-xs font-medium">
                <span className="flex items-center gap-1 truncate">
                  <MessageSquare className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--ask)' }} />
                  <span className="truncate">{r.topic}</span>
                </span>
                <span className="font-mono-cn text-[11px] shrink-0" style={{ color: 'var(--muted)' }}>
                  {r.currentRound}/{r.maxRounds}轮
                </span>
              </div>
              <div className="mt-1 flex items-center justify-between text-[11px]" style={{ color: 'var(--muted)' }}>
                <span>{r.participants.length}位参与者 · {r.artifactRevision}</span>
                <span>{r.status}</span>
              </div>
            </div>
          ))}

          {tasks.map((t) => {
            const vis = statusVisual(t.status);
            const node = nodes.find((n) => n.nodeId === t.nodeId);
            const active = focusedPaneId === t.taskId;
            return (
              <div
                key={t.taskId}
                onClick={() => onOpenPane(t.taskId, 'task')}
                className="rounded-lg border p-2 cursor-pointer"
                style={{
                  background: active ? 'rgba(88,166,255,0.12)' : 'var(--panel-2)',
                  borderColor: active ? 'var(--accent)' : 'var(--border)',
                }}
              >
                <div className="flex items-center justify-between gap-1 text-xs">
                  <span className="flex items-center gap-1.5 truncate font-medium">
                    <span style={{ color: vis.color }}>{vis.icon}</span>
                    <span className="truncate">{t.title}</span>
                  </span>
                  <span className="text-[11px] shrink-0" style={{ color: vis.color }}>
                    {vis.label}
                  </span>
                </div>
                <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px]" style={{ color: 'var(--muted)' }}>
                  <span className="truncate">
                    {node?.os === 'win2019' ? '☁️' : '💻'}
                    {t.nodeId} · {t.profileId}
                  </span>
                  <MiniSparkline taskId={t.taskId} />
                </div>
              </div>
            );
          })}

          {tasks.length === 0 && rooms.length === 0 && (
            <div className="text-xs text-center py-6 px-2" style={{ color: 'var(--dim)' }}>
              暂无活跃任务。点击顶栏「模拟回放」零 Token 体验，或点「新建」直接派单。
            </div>
          )}
        </div>
      </div>
    </aside>
  );
}

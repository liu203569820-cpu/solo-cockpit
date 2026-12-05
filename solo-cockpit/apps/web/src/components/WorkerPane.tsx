import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  ArrowDown,
  CheckCircle2,
  Copy,
  GitBranch,
  Send,
  Share2,
  Shield,
  Square,
  TestTube2,
  AlertOctagon,
  FileDiff,
} from 'lucide-react';
import { useCockpitStore } from '../state/store.js';
import { eventStore, type FoldedEventItem } from '../core/event-store.js';
import { submitCommand } from '../core/api.js';

export function WorkerPane({ taskId, onRefreshSnapshot }: { taskId: string; onRefreshSnapshot: () => Promise<void> }) {
  const { tasks, runs, leases, nodes, approvals, setDrawerTab, setRelayDraft, pushToast } = useCockpitStore();
  const task = tasks.find((t) => t.taskId === taskId);
  const taskRuns = runs.filter((r) => r.taskId === taskId).sort((a, b) => a.attempt - b.attempt);
  const currentRun = taskRuns.find((r) => r.runId === task?.activeRunId) ?? taskRuns[taskRuns.length - 1];
  const lease = leases.find((l) => l.leaseId === task?.activeLeaseId);
  const node = nodes.find((n) => n.nodeId === task?.nodeId);
  const profile = node?.profiles.find((p) => p.profileId === task?.profileId);
  const pendingApproval = approvals.find((a) => a.taskId === taskId && a.status === 'pending');

  // React 外部高频事件仓库订阅（rAF 合并，不卡输入框）
  const evSnap = useSyncExternalStore(
    (cb) => eventStore.subscribeTask(taskId, cb),
    () => eventStore.getTaskSnapshot(taskId)
  );

  const [steerInput, setSteerInput] = useState('');
  const [denyReason, setDenyReason] = useState('');
  const [showDenyBox, setShowDenyBox] = useState(false);
  const [busyCmd, setBusyCmd] = useState(false);
  const [stickyBottom, setStickyBottom] = useState(true);
  const [unseenCount, setUnseenCount] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);
  const prevLenRef = useRef(evSnap.folded.length);

  useEffect(() => {
    const diff = evSnap.folded.length - prevLenRef.current;
    prevLenRef.current = evSnap.folded.length;
    if (stickyBottom && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      setUnseenCount(0);
    } else if (diff > 0) {
      setUnseenCount((c) => c + diff);
    }
  }, [evSnap.version, stickyBottom, evSnap.folded.length]);

  if (!task) {
    return (
      <div className="h-full flex items-center justify-center text-xs" style={{ color: 'var(--muted)' }}>
        该任务已归档或不存在 ({taskId})
      </div>
    );
  }

  const steerCap = profile?.capabilities.steer ?? 'none';
  const steerPlaceholder =
    steerCap === 'native'
      ? '原生插话（不中断当前轮，回车发送，Shift+Enter 换行）'
      : steerCap === 'interrupt-resend'
        ? '插话（将中断当前轮并带上下文重发）'
        : steerCap === 'queue'
          ? '插话（将在本轮结束后发送）'
          : '此档位仅观察，不支持运行中插话';

  const handleSendSteer = async () => {
    const text = steerInput.trim();
    if (!text || !currentRun || busyCmd || steerCap === 'none') return;
    setBusyCmd(true);
    try {
      await submitCommand({
        kind: 'run.steer',
        targetId: task.taskId,
        payload: { runId: currentRun.runId, instruction: text },
      });
      setSteerInput('');
      pushToast('ok', '插话已被 Hub 受理，正送往执行节点');
    } catch (err) {
      pushToast('err', err instanceof Error ? err.message : '插话发送失败');
    } finally {
      setBusyCmd(false);
    }
  };

  const handleApproval = async (decision: 'allow_once' | 'allow_task' | 'deny') => {
    if (!pendingApproval || busyCmd) return;
    setBusyCmd(true);
    try {
      await submitCommand({
        kind: 'approval.decide',
        targetId: pendingApproval.approvalId,
        expectedRevision: pendingApproval.revision,
        payload: {
          decision,
          actionDigest: pendingApproval.actionDigest,
          reason: decision === 'deny' ? denyReason.trim() || '操作者拒绝' : undefined,
        },
      });
      setShowDenyBox(false);
      setDenyReason('');
      pushToast('ok', decision === 'deny' ? '已拒绝该请求' : '已批准（等待节点确认生效）');
      await onRefreshSnapshot();
    } catch (err) {
      pushToast('err', err instanceof Error ? err.message : '审批提交失败');
    } finally {
      setBusyCmd(false);
    }
  };

  const handleCancelRun = async () => {
    if (!currentRun || busyCmd) return;
    setBusyCmd(true);
    try {
      await submitCommand({
        kind: 'run.cancel',
        targetId: task.taskId,
        payload: { runId: currentRun.runId, reason: '操作者在窗格请求取消' },
      });
      pushToast('warn', '已发送取消指令（状态：正在取消，待节点确认）');
      await onRefreshSnapshot();
    } catch (err) {
      pushToast('err', err instanceof Error ? err.message : '取消失败');
    } finally {
      setBusyCmd(false);
    }
  };

  const handleVerifyGate = async () => {
    setBusyCmd(true);
    try {
      await submitCommand({
        kind: 'task.verify',
        targetId: task.taskId,
        payload: { gateId: task.gateId ?? 'default-gate' },
      });
      pushToast('info', '已触发预登记门禁验证');
      await onRefreshSnapshot();
    } catch (err) {
      pushToast('err', err instanceof Error ? err.message : '门禁触发失败');
    } finally {
      setBusyCmd(false);
    }
  };

  const openRelayForItem = (item: FoldedEventItem) => {
    setRelayDraft({
      sourceTaskId: task.taskId,
      sourceLabel: `${task.title} (#${item.globalSeq})`,
      text: `[${item.title}]\n${item.text.slice(0, 600)}`,
    });
  };

  const isolationBadge =
    profile?.capabilities.isolation === 'L2_SANDBOX'
      ? { label: '🛡 L2 沙箱', tip: '启用了引擎原生工作区沙箱，仍建议人工核查凭据隔离' }
      : profile?.capabilities.isolation === 'L1_CLIENT_PROXY'
        ? { label: '🛡 L1 代理', tip: '代理覆盖的文件/工具受控，不含未代理的本地 Shell' }
        : { label: '⚠ L0 Git提醒', tip: '此档位 Shell 运行在节点当前身份下，仅具备 Git 误推提醒' };

  return (
    <div className="cockpit-pane-container">
      {/* ① 窗格头部 */}
      <div
        className="px-3 py-2 border-b flex items-center justify-between gap-2 shrink-0"
        style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
      >
        <div className="min-w-0 flex flex-col gap-0.5">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="font-semibold text-xs truncate">{task.title}</span>
            <span
              className="px-1.5 py-0.2 rounded text-[11px] font-mono-cn"
              style={{ background: 'var(--panel-2)', color: 'var(--accent)', border: '1px solid var(--border)' }}
            >
              {task.profileId}
              {profile ? `·${profile.architecture}` : ''}
            </span>
            <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
              {node?.os === 'win2019' ? '☁️' : '💻'}
              {task.nodeId}
            </span>
            <span
              className="pane-medium-only px-1.5 rounded text-[11px] cursor-help"
              style={{ background: 'var(--panel-2)', color: 'var(--muted)' }}
              title={isolationBadge.tip}
            >
              {isolationBadge.label}
            </span>
            {currentRun?.sourceKind === 'synthetic' && (
              <span className="px-1.5 rounded text-[10px] font-medium" style={{ background: 'rgba(57,197,207,0.16)', color: 'var(--think)' }}>
                模拟回放
              </span>
            )}
          </div>

          <div className="pane-wide-only flex items-center gap-2 text-[11px] font-mono-cn" style={{ color: 'var(--muted)' }}>
            {task.mode === 'code' ? (
              <span className="inline-flex items-center gap-1">
                <GitBranch className="w-3 h-3" />
                {lease?.branch ?? `agent/${task.taskId}`} (代次 e{lease?.leaseEpoch ?? 1})
              </span>
            ) : (
              <span>纯对话模式（无 Git 租约）</span>
            )}
            <span>·</span>
            <span>
              用量：
              {currentRun?.usageStatus === 'reported'
                ? `$${(currentRun.costUsd ?? 0).toFixed(4)} (${currentRun.inputTokens}+${currentRun.outputTokens} tok)`
                : currentRun?.usageStatus === 'subscription'
                  ? '订阅额度'
                  : '未知'}
            </span>
            {taskRuns.length > 1 && (
              <>
                <span>·</span>
                <span style={{ color: 'var(--think)' }}>接力链：{taskRuns.map((r) => r.profileId).join(' → ')}</span>
              </>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            onClick={() => {
              const prompt = `用 solo_cockpit 查一下任务 ${task.taskId}（${task.title}，节点 ${task.nodeId} / ${task.profileId}，状态 ${task.status}）的最新摘要，并告诉我下一步怎么处理。`;
              void navigator.clipboard
                ?.writeText(prompt)
                .then(() => pushToast('ok', '已复制任务指令，切回 DeepSeek Harness 聊天框粘贴即可'))
                .catch(() => pushToast('info', prompt));
            }}
            className="inline-flex items-center gap-1 px-2 py-1 rounded border text-xs cursor-pointer"
            style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--accent)' }}
            title="复制带任务号的指令，切回 DeepSeek Harness 聊天框粘贴即可让总司令跟进"
          >
            <Copy className="w-3 h-3" />
            带回总司令
          </button>
          {task.mode === 'code' && (
            <>
              <button
                onClick={() => setDrawerTab('diff')}
                className="inline-flex items-center gap-1 px-2 py-1 rounded border text-xs cursor-pointer"
                style={{ background: 'var(--panel-2)', borderColor: 'var(--border)' }}
              >
                <FileDiff className="w-3 h-3" />
                <span className="pane-medium-only">Diff</span>
              </button>
              <button
                onClick={() => void handleVerifyGate()}
                className="pane-wide-only inline-flex items-center gap-1 px-2 py-1 rounded border text-xs cursor-pointer"
                style={{ background: 'var(--panel-2)', borderColor: 'var(--border)' }}
                title="运行预登记门禁验证"
              >
                <TestTube2 className="w-3 h-3" />
                门禁
              </button>
            </>
          )}
          <button
            onClick={() => void handleCancelRun()}
            disabled={busyCmd || !currentRun || currentRun.status === 'completed' || currentRun.status === 'cancelled'}
            className="inline-flex items-center gap-1 px-2 py-1 rounded border text-xs cursor-pointer disabled:opacity-40"
            style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--fail)' }}
            title="停止本次运行"
          >
            <Square className="w-3 h-3" />
            <span className="pane-wide-only">停止</span>
          </button>
        </div>
      </div>

      {/* ② 吸顶审批横幅（固定头部下方，不随滚动滚走） */}
      {pendingApproval && (
        <div
          className="px-3 py-2.5 border-b shrink-0 space-y-2"
          style={{ background: 'rgba(240,160,32,0.12)', borderColor: 'var(--appr)' }}
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-xs font-semibold" style={{ color: 'var(--appr)' }}>
                <Shield className="w-3.5 h-3.5 shrink-0" />
                <span>等待你的原生审批 · {pendingApproval.actionCategory}</span>
              </div>
              <div className="mt-1 text-xs font-mono-cn break-all select-all" style={{ color: 'var(--text)' }}>
                {pendingApproval.actionDetail}
              </div>
              <div className="mt-0.5 text-[11px]" style={{ color: 'var(--muted)' }}>
                目录：{pendingApproval.workingDir ?? '默认'} · 摘要：{pendingApproval.actionDigest.slice(0, 12)} · 原因：{pendingApproval.reason ?? '引擎申请'}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <button
              disabled={busyCmd}
              onClick={() => void handleApproval('allow_once')}
              className="px-2.5 py-1 rounded text-xs font-medium cursor-pointer"
              style={{ background: 'var(--run)', color: '#fff' }}
            >
              批准一次 (A)
            </button>
            {pendingApproval.supportsTaskRule && (
              <button
                disabled={busyCmd}
                onClick={() => void handleApproval('allow_task')}
                className="px-2.5 py-1 rounded text-xs font-medium cursor-pointer border"
                style={{ background: 'var(--panel)', borderColor: 'var(--run)', color: 'var(--run)' }}
              >
                本任务精确放行
              </button>
            )}
            <button
              disabled={busyCmd}
              onClick={() => setShowDenyBox((v) => !v)}
              className="px-2.5 py-1 rounded text-xs font-medium cursor-pointer border"
              style={{ background: 'var(--panel)', borderColor: 'var(--fail)', color: 'var(--fail)' }}
            >
              拒绝并说明 (D)
            </button>
          </div>

          {showDenyBox && (
            <div className="flex items-center gap-2">
              <input
                value={denyReason}
                onChange={(e) => setDenyReason(e.target.value)}
                onCompositionStart={() => (composingRef.current = true)}
                onCompositionEnd={() => (composingRef.current = false)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !composingRef.current && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    e.preventDefault();
                    void handleApproval('deny');
                  }
                }}
                placeholder="输入拒绝原因，回车提交…"
                className="flex-1 rounded border px-2 py-1 text-xs"
                style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
              />
              <button
                onClick={() => void handleApproval('deny')}
                className="px-2.5 py-1 rounded text-xs cursor-pointer"
                style={{ background: 'var(--fail)', color: '#fff' }}
              >
                确认拒绝
              </button>
            </div>
          )}
        </div>
      )}

      {/* ③ 折叠后的结构化事件流 */}
      <div
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 36;
          setStickyBottom(atBottom);
          if (atBottom) setUnseenCount(0);
        }}
        className="flex-1 overflow-y-auto p-3 space-y-2 relative"
      >
        {evSnap.folded.length === 0 ? (
          <div className="text-xs py-8 text-center" style={{ color: 'var(--muted)' }}>
            等待执行节点事件流…
          </div>
        ) : (
          evSnap.folded.map((item) => (
            <div key={item.id} className="group relative">
              {item.kind === 'thought' && (
                <details className="rounded border px-2.5 py-1.5 text-xs" style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}>
                  <summary className="cursor-pointer italic" style={{ color: 'var(--muted)' }}>
                    思考过程 · {item.text.slice(0, 64)}
                  </summary>
                  <pre className="mt-1.5 whitespace-pre-wrap text-[11px] font-mono-cn" style={{ color: 'var(--muted)' }}>
                    {item.text}
                  </pre>
                </details>
              )}

              {item.kind === 'reads_group' && (
                <details className="rounded border px-2.5 py-1 text-xs" style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}>
                  <summary className="cursor-pointer" style={{ color: 'var(--muted)' }}>
                    {item.title}
                  </summary>
                  <ul className="mt-1 pl-4 list-disc font-mono-cn text-[11px]" style={{ color: 'var(--muted)' }}>
                    {(item.paths ?? []).map((p) => (
                      <li key={p}>{p}</li>
                    ))}
                  </ul>
                </details>
              )}

              {item.kind === 'tool' && (
                <details className="rounded border px-2.5 py-1.5 text-xs" style={{ background: 'var(--panel)', borderColor: 'var(--border)' }} open={item.meta?.ok === false}>
                  <summary className="cursor-pointer flex items-center justify-between">
                    <span className="font-mono-cn">{item.title}</span>
                    <span style={{ color: item.meta?.ok === false ? 'var(--fail)' : item.meta?.ok ? 'var(--run)' : 'var(--think)' }}>
                      {item.meta?.ok === undefined ? '运行中…' : item.meta.ok ? '✓ 成功' : '✕ 失败'}
                    </span>
                  </summary>
                  <pre className="mt-1 whitespace-pre-wrap font-mono-cn text-[11px]" style={{ color: 'var(--muted)' }}>
                    {item.text}
                  </pre>
                </details>
              )}

              {item.kind === 'file_edit' && (
                <div className="rounded border overflow-hidden" style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}>
                  <div className="px-2.5 py-1 border-b text-xs font-mono-cn flex items-center justify-between" style={{ borderColor: 'var(--border)' }}>
                    <span>{item.title}</span>
                    <button
                      onClick={() => openRelayForItem(item)}
                      className="text-[11px] inline-flex items-center gap-1 cursor-pointer opacity-75 hover:opacity-100"
                      style={{ color: 'var(--accent)' }}
                    >
                      <Share2 className="w-3 h-3" />
                      传话给其他窗格
                    </button>
                  </div>
                  <pre className="p-2 text-[11px] font-mono-cn overflow-x-auto leading-relaxed">
                    {item.text.split('\n').map((line, i) => (
                      <div
                        key={i}
                        style={{
                          color: line.startsWith('+') ? 'var(--run)' : line.startsWith('-') ? 'var(--fail)' : 'var(--muted)',
                        }}
                      >
                        {line}
                      </div>
                    ))}
                  </pre>
                </div>
              )}

              {item.kind === 'message' && (
                <div className="rounded-lg border p-2.5 text-xs" style={{ background: 'var(--panel-2)', borderColor: 'var(--border)' }}>
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-[11px]" style={{ color: 'var(--dim)' }}>
                      {item.streaming ? '正在流式输出（纯文本）…' : '正文回复'}
                    </span>
                    <button
                      onClick={() => openRelayForItem(item)}
                      className="opacity-0 group-hover:opacity-100 text-[11px] inline-flex items-center gap-1 cursor-pointer"
                      style={{ color: 'var(--accent)' }}
                    >
                      <Share2 className="w-3 h-3" />
                      零Token传话
                    </button>
                  </div>
                  <div className="whitespace-pre-wrap break-words leading-relaxed">{item.text}</div>
                </div>
              )}

              {item.kind === 'steer' && (
                <div
                  className="rounded border-l-2 px-2.5 py-1.5 text-xs"
                  style={{ background: 'rgba(88,166,255,0.08)', borderColor: 'var(--accent)' }}
                >
                  <div className="text-[11px] font-medium" style={{ color: 'var(--accent)' }}>
                    {item.title}
                  </div>
                  <div className="mt-0.5 whitespace-pre-wrap">{item.text}</div>
                </div>
              )}

              {item.kind === 'gate' && (
                <div
                  className="rounded border px-2.5 py-1.5 text-xs flex items-center justify-between"
                  style={{
                    background: item.meta?.passed ? 'rgba(63,185,80,0.1)' : 'rgba(248,81,73,0.1)',
                    borderColor: item.meta?.passed ? 'var(--run)' : 'var(--fail)',
                  }}
                >
                  <span className="flex items-center gap-1.5 font-medium">
                    <CheckCircle2 className="w-3.5 h-3.5" style={{ color: item.meta?.passed ? 'var(--run)' : 'var(--fail)' }} />
                    {item.title}
                  </span>
                  <span className="font-mono-cn text-[11px]" style={{ color: 'var(--muted)' }}>
                    {item.text}
                  </span>
                </div>
              )}

              {(item.kind === 'error' || item.kind === 'gap') && (
                <div
                  className="rounded border px-2.5 py-1.5 text-xs"
                  style={{
                    background: item.kind === 'error' ? 'rgba(248,81,73,0.12)' : 'rgba(240,160,32,0.1)',
                    borderColor: item.kind === 'error' ? 'var(--fail)' : 'var(--appr)',
                  }}
                >
                  <div className="font-medium flex items-center gap-1.5">
                    <AlertOctagon className="w-3.5 h-3.5" />
                    {item.title}
                  </div>
                  <div className="mt-0.5 font-mono-cn text-[11px]">{item.text}</div>
                </div>
              )}

              {(item.kind === 'status' || item.kind === 'approval_log' || item.kind === 'handoff') && (
                <div className="text-[11px] px-2 py-0.5 flex items-center gap-2" style={{ color: 'var(--muted)' }}>
                  <span className="h-px flex-1" style={{ background: 'var(--border)' }} />
                  <span>
                    {item.title}
                    {item.text ? ` · ${item.text}` : ''}
                  </span>
                  <span className="h-px flex-1" style={{ background: 'var(--border)' }} />
                </div>
              )}
            </div>
          ))
        )}

        {!stickyBottom && unseenCount > 0 && (
          <button
            onClick={() => {
              setStickyBottom(true);
              setUnseenCount(0);
              if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
            }}
            className="sticky bottom-2 left-1/2 -translate-x-1/2 px-3 py-1 rounded-full text-xs shadow-lg inline-flex items-center gap-1 cursor-pointer"
            style={{ background: '#1f6feb', color: '#fff' }}
          >
            <ArrowDown className="w-3 h-3" />有 {unseenCount} 条新事件
          </button>
        )}
      </div>

      {/* ④ 诚实插话栏（严格遵循中文 IME isComposing 防误发） */}
      <div className="p-2 border-t flex items-center gap-2 shrink-0" style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}>
        <textarea
          rows={1}
          value={steerInput}
          disabled={steerCap === 'none' || !currentRun}
          onChange={(e) => setSteerInput(e.target.value)}
          onCompositionStart={() => (composingRef.current = true)}
          onCompositionEnd={() => (composingRef.current = false)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
              e.preventDefault();
              void handleSendSteer();
            }
          }}
          placeholder={steerPlaceholder}
          className="flex-1 rounded-lg border px-2.5 py-1.5 text-xs resize-none outline-none disabled:opacity-50"
          style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
        />
        <button
          disabled={busyCmd || !steerInput.trim() || steerCap === 'none'}
          onClick={() => void handleSendSteer()}
          className="px-2.5 py-1.5 rounded-lg text-xs font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
          style={{ background: '#1f6feb', color: '#fff' }}
        >
          <Send className="w-3.5 h-3.5" />
          发送
        </button>
      </div>
    </div>
  );
}

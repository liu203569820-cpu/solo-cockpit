import { useRef, useState } from 'react';
import { Bot, CheckSquare, Send, Sparkles, Square } from 'lucide-react';
import type { PlanRecord } from '@cockpit/contracts';
import { useCockpitStore } from '../state/store.js';
import { submitCommand } from '../core/api.js';

export function BrainDock({ onRefreshSnapshot, onOpenPane }: { onRefreshSnapshot: () => Promise<void>; onOpenPane: (id: string, kind: 'task' | 'room') => void }) {
  const { brain, plans, layoutMode, pushToast } = useCockpitStore();
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [checkedByPlan, setCheckedByPlan] = useState<Record<string, Set<string>>>({});
  const composingRef = useRef(false);

  const widthClass = layoutMode === 'command' ? 'w-[46%] min-w-[360px]' : 'w-[356px]';

  const getChecked = (plan: PlanRecord): Set<string> => {
    return checkedByPlan[plan.planId] ?? new Set(plan.steps.map((s) => s.stepId));
  };

  const toggleStep = (plan: PlanRecord, stepId: string) => {
    const cur = new Set(getChecked(plan));
    if (cur.has(stepId)) cur.delete(stepId);
    else cur.add(stepId);
    setCheckedByPlan((prev) => ({ ...prev, [plan.planId]: cur }));
  };

  const handleSend = async () => {
    const text = prompt.trim();
    if (!text || busy) return;
    setBusy(true);
    try {
      await submitCommand({
        kind: 'brain.prompt',
        targetId: 'brain',
        payload: { text },
      });
      setPrompt('');
      await onRefreshSnapshot();
    } catch (err) {
      pushToast('err', err instanceof Error ? err.message : '主脑指令失败');
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmPlan = async (plan: PlanRecord) => {
    const selectedStepIds = Array.from(getChecked(plan));
    if (selectedStepIds.length === 0) {
      pushToast('warn', '请至少勾选 1 个执行步骤');
      return;
    }
    setBusy(true);
    try {
      const res = await submitCommand({
        kind: 'plan.confirm',
        targetId: plan.planId,
        expectedRevision: plan.planRevision,
        payload: {
          planRevision: plan.planRevision,
          digest: plan.digest,
          selectedStepIds,
        },
      });
      pushToast('ok', `已确认提案 v${plan.planRevision}，按依赖与预算开始派发`);
      await onRefreshSnapshot();
      const created = (res.data?.tasks as Array<{ taskId: string }> | undefined) ?? [];
      if (created[0]) onOpenPane(created[0].taskId, 'task');
    } catch (err) {
      pushToast('err', err instanceof Error ? err.message : '确认提案失败');
    } finally {
      setBusy(false);
    }
  };

  const handleWakePolicy = async (wakePolicy: 'manual' | 'auto_debounced' | 'muted') => {
    try {
      await submitCommand({ kind: 'brain.config', targetId: 'brain', payload: { wakePolicy } });
      await onRefreshSnapshot();
    } catch (err) {
      pushToast('err', err instanceof Error ? err.message : '切换唤醒模式失败');
    }
  };

  const pendingPlans = plans.filter((p) => p.status === 'proposed');

  return (
    <aside
      className={`${widthClass} shrink-0 border-l flex flex-col h-full overflow-hidden`}
      style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
    >
      {/* 主脑头 */}
      <div className="px-3 py-2 border-b space-y-1.5 shrink-0" style={{ borderColor: 'var(--border)' }}>
        <div className="flex items-center justify-between">
          <span className="font-semibold text-xs flex items-center gap-1.5">
            <Bot className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            大管家主脑 · 拆任务与裁决
          </span>
          <select
            value={brain?.wakePolicy ?? 'manual'}
            onChange={(e) => void handleWakePolicy(e.target.value as 'manual' | 'auto_debounced' | 'muted')}
            className="rounded border px-1.5 py-0.5 text-[11px] outline-none"
            style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--text)' }}
            title="控制主脑什么时候消耗推理额度"
          >
            <option value="manual">手动唤醒（默认省钱）</option>
            <option value="auto_debounced">10秒合并自动醒</option>
            <option value="muted">完全静音待命</option>
          </select>
        </div>
        <div className="text-[11px] flex items-center justify-between" style={{ color: 'var(--muted)' }}>
          <span>当前档位：{brain?.activeProfileId ?? 'mock-brain'}</span>
          <span>提案确认后才派单 · 无审批越权</span>
        </div>
      </div>

      {/* 主脑消息 + 待确认提案卡 */}
      <div className="flex-1 overflow-y-auto p-3 space-y-3">
        {pendingPlans.map((plan) => {
          const checked = getChecked(plan);
          return (
            <div
              key={`${plan.planId}@${plan.planRevision}`}
              className="rounded-lg border p-2.5 space-y-2"
              style={{ background: 'rgba(88,166,255,0.08)', borderColor: 'var(--accent)' }}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold flex items-center gap-1">
                  <Sparkles className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
                  {plan.title}
                </span>
                <span className="text-[11px] font-mono-cn" style={{ color: 'var(--muted)' }}>
                  rev {plan.planRevision}
                </span>
              </div>

              <div className="space-y-1.5">
                {plan.steps.map((s) => {
                  const isOn = checked.has(s.stepId);
                  const missingDep = (s.dependsOn ?? []).find((d) => !checked.has(d));
                  return (
                    <div
                      key={s.stepId}
                      onClick={() => toggleStep(plan, s.stepId)}
                      className="rounded border p-2 cursor-pointer text-xs space-y-0.5"
                      style={{
                        background: 'var(--panel)',
                        borderColor: missingDep && isOn ? 'var(--fail)' : isOn ? 'var(--accent)' : 'var(--border)',
                        opacity: isOn ? 1 : 0.55,
                      }}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="flex items-center gap-1.5 font-medium">
                          {isOn ? <CheckSquare className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} /> : <Square className="w-3.5 h-3.5" />}
                          {s.title}
                        </span>
                        <span className="text-[10px] font-mono-cn" style={{ color: 'var(--muted)' }}>
                          {s.mode === 'code' ? '代码Worktree' : '纯对话'}
                        </span>
                      </div>
                      <div className="text-[11px] pl-5" style={{ color: 'var(--muted)' }}>
                        节点：{s.nodeId} · 引擎：{s.profileId} · 上限：${(s.budgetLimitUsd ?? 0).toFixed(2)}
                        {s.dependsOn.length > 0 && ` · 依赖：${s.dependsOn.join(',')}`}
                      </div>
                      {missingDep && isOn && (
                        <div className="text-[11px] pl-5" style={{ color: 'var(--fail)' }}>
                          ⚠ 前置步骤 {missingDep} 未勾选，提交将被依赖校验阻止
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              <button
                disabled={busy}
                onClick={() => void handleConfirmPlan(plan)}
                className="w-full py-1.5 rounded text-xs font-medium cursor-pointer disabled:opacity-40"
                style={{ background: '#1f6feb', color: '#fff' }}
              >
                执行勾选步骤（{checked.size}/{plan.steps.length}）
              </button>
            </div>
          );
        })}

        {(brain?.messages ?? []).map((m) => (
          <div
            key={m.id}
            className="rounded-lg border p-2.5 text-xs space-y-1"
            style={{
              background: m.role === 'user' ? 'rgba(88,166,255,0.12)' : 'var(--panel-2)',
              borderColor: 'var(--border)',
            }}
          >
            <div className="text-[11px] font-medium" style={{ color: m.role === 'user' ? 'var(--accent)' : 'var(--think)' }}>
              {m.role === 'user' ? '你' : '旗舰主脑'}
            </div>
            <div className="whitespace-pre-wrap leading-relaxed">{m.text}</div>
          </div>
        ))}
      </div>

      {/* 主脑输入框（中文 IME 防误发） */}
      <div className="p-2.5 border-t flex items-end gap-2 shrink-0" style={{ borderColor: 'var(--border)' }}>
        <textarea
          rows={2}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onCompositionStart={() => (composingRef.current = true)}
          onCompositionEnd={() => (composingRef.current = false)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
              e.preventDefault();
              void handleSend();
            }
          }}
          placeholder="告诉主脑要做什么（例：让前后端两个 Agent 联调登录空值约定）… 回车生成提案"
          className="flex-1 rounded-lg border px-2.5 py-1.5 text-xs resize-none outline-none"
          style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
        />
        <button
          disabled={busy || !prompt.trim()}
          onClick={() => void handleSend()}
          className="px-3 py-2 rounded-lg text-xs font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
          style={{ background: '#1f6feb', color: '#fff' }}
        >
          <Send className="w-3.5 h-3.5" />
          提案
        </button>
      </div>
    </aside>
  );
}

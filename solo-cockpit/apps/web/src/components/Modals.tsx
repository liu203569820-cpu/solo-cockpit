import { useMemo, useRef, useState } from 'react';
import { Command, MessageSquare, Plus, Share2, X } from 'lucide-react';
import { useCockpitStore } from '../state/store.js';
import { submitCommand } from '../core/api.js';

export function AutoDialogueModal({
  onOpenPane,
  onRefreshSnapshot,
}: {
  onOpenPane: (id: string, kind: 'task' | 'room') => void;
  onRefreshSnapshot: () => Promise<void>;
}) {
  const { autoDialogueOpen, setAutoDialogueOpen, nodes, pushToast } = useCockpitStore();
  const onlineNode = nodes.find((n) => n.status === 'online') ?? nodes[0];
  const [topic, setTopic] = useState('');
  const [nodeA, setNodeA] = useState(onlineNode?.nodeId ?? 'local-win11');
  const [profileA, setProfileA] = useState('');
  const [labelA, setLabelA] = useState('正方/架构师');
  const [nodeB, setNodeB] = useState(onlineNode?.nodeId ?? 'local-win11');
  const [profileB, setProfileB] = useState('');
  const [labelB, setLabelB] = useState('反方/挑刺审阅');
  const [maxRounds, setMaxRounds] = useState('10');
  const [busy, setBusy] = useState(false);

  if (!autoDialogueOpen) return null;

  const nA = nodes.find((n) => n.nodeId === nodeA) ?? onlineNode;
  const nB = nodes.find((n) => n.nodeId === nodeB) ?? onlineNode;
  const sortedA = [...(nA?.profiles ?? [])].sort((a, b) => (a.architecture === 'mock' ? 1 : b.architecture === 'mock' ? -1 : 0));
  const sortedB = [...(nB?.profiles ?? [])].sort((a, b) => (a.architecture === 'mock' ? 1 : b.architecture === 'mock' ? -1 : 0));
  const effA = profileA || sortedA[0]?.profileId || 'mock-harness';
  const effB = profileB || sortedB[1]?.profileId || sortedB[0]?.profileId || 'mock-harness';

  const handleStart = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!topic.trim() || busy) return;
    setBusy(true);
    try {
      const res = await submitCommand({
        kind: 'room.auto_chat',
        targetId: 'new_room',
        payload: {
          topic: topic.trim(),
          question: topic.trim(),
          maxRounds: Number(maxRounds) || 10,
          playbook: 'api_contract',
          agentA: { nodeId: nA?.nodeId ?? nodeA, profileId: effA, roleLabel: labelA.trim() || effA },
          agentB: { nodeId: nB?.nodeId ?? nodeB, profileId: effB, roleLabel: labelB.trim() || effB },
        },
      });
      pushToast('ok', '已启动双 AI 自动互聊！系统将自动轮流传话，达共识或满轮自动停止');
      setAutoDialogueOpen(false);
      setTopic('');
      await onRefreshSnapshot();
      const room = res.data?.room as { roomId?: string } | undefined;
      if (room?.roomId) onOpenPane(room.roomId, 'room');
    } catch (err) {
      pushToast('err', err instanceof Error ? err.message : '启动双 AI 互聊失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={() => setAutoDialogueOpen(false)}>
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleStart}
        className="w-full max-w-xl rounded-xl border p-5 space-y-3.5 shadow-2xl text-xs"
        style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
      >
        <div className="flex items-center justify-between font-semibold text-sm">
          <span className="flex items-center gap-1.5">
            <MessageSquare className="w-4 h-4" style={{ color: 'var(--ask)' }} />
            让两个 AI 直接自动相互对话（支持跨电脑 · 达共识提前停省钱）
          </span>
          <button type="button" onClick={() => setAutoDialogueOpen(false)} className="cursor-pointer" style={{ color: 'var(--muted)' }}>
            <X className="w-4 h-4" />
          </button>
        </div>

        <label className="block space-y-1">
          <span style={{ color: 'var(--muted)' }}>聊什么议题 / 需要联调解决什么问题？</span>
          <textarea
            rows={2}
            autoFocus
            value={topic}
            onChange={(e) => setTopic(e.target.value)}
            placeholder="例：帮我设计一套 4核8G 云电脑跨机中转方案，AI-B 专门挑安全与内存漏洞，3 轮内收敛出最终方案"
            className="w-full rounded border px-2.5 py-1.5"
            style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
          />
        </label>

        <div className="grid grid-cols-2 gap-3">
          <div className="rounded-lg border p-2.5 space-y-2" style={{ background: 'var(--panel-2)', borderColor: 'var(--border)' }}>
            <div className="font-semibold" style={{ color: 'var(--accent)' }}>
              AI-1（先发言）
            </div>
            <input
              value={labelA}
              onChange={(e) => setLabelA(e.target.value)}
              placeholder="角色名"
              className="w-full rounded border px-2 py-1"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
            />
            <select
              value={nA?.nodeId ?? nodeA}
              onChange={(e) => setNodeA(e.target.value)}
              className="w-full rounded border px-2 py-1"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
            >
              {nodes.map((n) => (
                <option key={n.nodeId} value={n.nodeId}>
                  {n.label} ({n.status})
                </option>
              ))}
            </select>
            <select
              value={effA}
              onChange={(e) => setProfileA(e.target.value)}
              className="w-full rounded border px-2 py-1"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
            >
              {sortedA.map((p) => (
                <option key={p.profileId} value={p.profileId}>
                  {p.architecture === 'mock' ? '免费模拟演练 (0 Token)' : `真实AI · ${p.label}`}
                </option>
              ))}
            </select>
          </div>

          <div className="rounded-lg border p-2.5 space-y-2" style={{ background: 'var(--panel-2)', borderColor: 'var(--border)' }}>
            <div className="font-semibold" style={{ color: 'var(--ask)' }}>
              AI-2（接棒回应/挑刺）
            </div>
            <input
              value={labelB}
              onChange={(e) => setLabelB(e.target.value)}
              placeholder="角色名"
              className="w-full rounded border px-2 py-1"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
            />
            <select
              value={nB?.nodeId ?? nodeB}
              onChange={(e) => setNodeB(e.target.value)}
              className="w-full rounded border px-2 py-1"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
            >
              {nodes.map((n) => (
                <option key={n.nodeId} value={n.nodeId}>
                  {n.label} ({n.status})
                </option>
              ))}
            </select>
            <select
              value={effB}
              onChange={(e) => setProfileB(e.target.value)}
              className="w-full rounded border px-2 py-1"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
            >
              {sortedB.map((p) => (
                <option key={p.profileId} value={p.profileId}>
                  {p.architecture === 'mock' ? '免费模拟演练 (0 Token)' : `真实AI · ${p.label}`}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="flex items-center justify-between pt-1">
          <label className="flex items-center gap-2">
            <span style={{ color: 'var(--muted)' }}>防烧钱硬上限（最多互聊几轮）</span>
            <select
              value={maxRounds}
              onChange={(e) => setMaxRounds(e.target.value)}
              className="rounded border px-2 py-1"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
            >
              <option value="2">2 轮（最省）</option>
              <option value="3">3 轮</option>
              <option value="4">4 轮</option>
              <option value="6">6 轮</option>
              <option value="10">10 轮（推荐）</option>
              <option value="20">20 轮（上限）</option>
            </select>
          </label>
          <button
            type="submit"
            disabled={busy || !topic.trim()}
            className="px-4 py-1.5 rounded font-medium cursor-pointer disabled:opacity-40"
            style={{ background: '#8957e5', color: '#fff' }}
          >
            {busy ? '正在开房派单…' : '开始自动互聊'}
          </button>
        </div>
      </form>
    </div>
  );
}

export function NewTaskModal({
  onOpenPane,
  onRefreshSnapshot,
}: {
  onOpenPane: (id: string, kind: 'task' | 'room') => void;
  onRefreshSnapshot: () => Promise<void>;
}) {
  const { newTaskOpen, setNewTaskOpen, setSettingsOpen, nodes, pushToast } = useCockpitStore();
  const defaultNode = nodes.find((n) => n.status === 'online') ?? nodes[0];
  const [mode, setMode] = useState<'chat' | 'code'>('chat');
  const [title, setTitle] = useState('');
  const [goal, setGoal] = useState('');
  const [nodeId, setNodeId] = useState(defaultNode?.nodeId ?? 'local-win11');
  const [profileId, setProfileId] = useState('');
  const [workspaceId, setWorkspaceId] = useState('');
  const [budget, setBudget] = useState('0.5');
  const [busy, setBusy] = useState(false);

  if (!newTaskOpen) return null;

  const selectedNode = nodes.find((n) => n.nodeId === nodeId) ?? defaultNode;
  // 优先展示真实 AI 引擎，把免费模拟引擎排在最后并清楚标注
  const profiles = [...(selectedNode?.profiles ?? [])].sort((a, b) => (a.architecture === 'mock' ? 1 : b.architecture === 'mock' ? -1 : 0));
  const effectiveProfileId = profileId || profiles[0]?.profileId || 'mock-harness';
  const workspaces = selectedNode?.workspaces ?? [];
  const effectiveWorkspaceId = workspaceId || workspaces[0]?.workspaceId || '';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || busy) return;
    setBusy(true);
    try {
      const res = await submitCommand({
        kind: 'task.spawn',
        targetId: 'new_task',
        payload: {
          mode,
          title: title.trim(),
          goal: goal.trim() || title.trim(),
          nodeId: selectedNode?.nodeId ?? nodeId,
          profileId: effectiveProfileId,
          budgetLimitUsd: Number(budget) || 0,
          workspaceId: mode === 'code' ? effectiveWorkspaceId || undefined : undefined,
        },
      });
      pushToast('ok', '任务已按单步骤计划派发');
      setNewTaskOpen(false);
      setTitle('');
      setGoal('');
      await onRefreshSnapshot();
      const t = res.data?.task as { taskId?: string } | undefined;
      if (t?.taskId) onOpenPane(t.taskId, 'task');
    } catch (err) {
      pushToast('err', err instanceof Error ? err.message : '创建任务失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={() => setNewTaskOpen(false)}>
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
        className="w-full max-w-lg rounded-xl border p-5 space-y-3.5 shadow-2xl"
        style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
      >
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold flex items-center gap-1.5">
            <Plus className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            新建任务（人工直派 · 走同一计划与预算事务）
          </h2>
          <button type="button" onClick={() => setNewTaskOpen(false)} className="cursor-pointer" style={{ color: 'var(--muted)' }}>
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex gap-2 text-xs">
          <button
            type="button"
            onClick={() => setMode('chat')}
            className="flex-1 py-1.5 rounded border cursor-pointer"
            style={{
              background: mode === 'chat' ? 'rgba(88,166,255,0.16)' : 'var(--panel-2)',
              borderColor: mode === 'chat' ? 'var(--accent)' : 'var(--border)',
            }}
          >
            纯对话 / 调研（零 Git 开销）
          </button>
          <button
            type="button"
            onClick={() => setMode('code')}
            className="flex-1 py-1.5 rounded border cursor-pointer"
            style={{
              background: mode === 'code' ? 'rgba(88,166,255,0.16)' : 'var(--panel-2)',
              borderColor: mode === 'code' ? 'var(--accent)' : 'var(--border)',
            }}
          >
            代码隔离（独立 Worktree + 门禁）
          </button>
        </div>

        <div className="grid grid-cols-2 gap-2.5 text-xs">
          <label className="space-y-1">
            <span style={{ color: 'var(--muted)' }}>执行电脑节点</span>
            <select
              value={selectedNode?.nodeId ?? nodeId}
              onChange={(e) => {
                setNodeId(e.target.value);
                const nextNode = nodes.find((n) => n.nodeId === e.target.value);
                if (nextNode?.profiles[0]) setProfileId(nextNode.profiles[0].profileId);
              }}
              className="w-full rounded border px-2 py-1.5"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
            >
              {nodes.map((n) => (
                <option key={n.nodeId} value={n.nodeId}>
                  {n.label} ({n.status})
                </option>
              ))}
            </select>
          </label>

          <label className="space-y-1">
            <span style={{ color: 'var(--muted)' }}>选择哪个 AI 干活</span>
            <select
              value={effectiveProfileId}
              onChange={(e) => setProfileId(e.target.value)}
              className="w-full rounded border px-2 py-1.5"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
            >
              {profiles.map((p) => (
                <option key={p.profileId} value={p.profileId}>
                  {p.architecture === 'mock' ? '免费模拟演练 (0 Token)' : `真实AI · ${p.label}`}
                </option>
              ))}
            </select>
          </label>
        </div>

        {mode === 'code' && (
          <div className="space-y-1 text-xs">
            <div className="flex items-center justify-between">
              <span style={{ color: 'var(--muted)' }}>本机代码项目（独立 Worktree 隔离修改）</span>
              <button
                type="button"
                onClick={() => {
                  setNewTaskOpen(false);
                  setSettingsOpen(true);
                }}
                className="underline cursor-pointer"
                style={{ color: 'var(--accent)' }}
              >
                去「设置」添加项目文件夹
              </button>
            </div>
            <select
              value={effectiveWorkspaceId}
              onChange={(e) => setWorkspaceId(e.target.value)}
              className="w-full rounded border px-2 py-1.5"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
            >
              {workspaces.length === 0 ? (
                <option value="">（尚未登记项目文件夹，点右上角链接添加）</option>
              ) : (
                workspaces.map((w) => (
                  <option key={w.workspaceId} value={w.workspaceId}>
                    {w.name} ({w.repoPath})
                  </option>
                ))
              )}
            </select>
          </div>
        )}

        <label className="block space-y-1 text-xs">
          <span style={{ color: 'var(--muted)' }}>任务标题</span>
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="例：检查 auth/login.ts 的空值约定"
            autoFocus
            className="w-full rounded border px-2.5 py-1.5"
            style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
          />
        </label>

        <label className="block space-y-1 text-xs">
          <span style={{ color: 'var(--muted)' }}>详细目标与约束</span>
          <textarea
            rows={3}
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            placeholder="明确交付物、边界与不需要改动的范围…"
            className="w-full rounded border px-2.5 py-1.5"
            style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
          />
        </label>

        <div className="flex items-center justify-between gap-3 text-xs">
          <label className="flex items-center gap-2">
            <span style={{ color: 'var(--muted)' }}>单任务预算上限 (USD)</span>
            <input
              value={budget}
              onChange={(e) => setBudget(e.target.value)}
              className="w-20 rounded border px-2 py-1 font-mono-cn"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
            />
          </label>
          <button
            type="submit"
            disabled={busy || !title.trim()}
            className="px-4 py-1.5 rounded font-medium cursor-pointer disabled:opacity-40"
            style={{ background: '#1f6feb', color: '#fff' }}
          >
            {busy ? '派发中…' : '确认并派发'}
          </button>
        </div>
      </form>
    </div>
  );
}

export function RelayPreviewModal({ onRefreshSnapshot }: { onRefreshSnapshot: () => Promise<void> }) {
  const { relayDraft, setRelayDraft, tasks, runs, pushToast } = useCockpitStore();
  const [targetTaskId, setTargetTaskId] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const composingRef = useRef(false);

  if (!relayDraft) return null;

  const candidates = tasks.filter((t) => t.taskId !== relayDraft.sourceTaskId && t.activeRunId);
  const effectiveTargetId = targetTaskId || candidates[0]?.taskId || '';

  const handleRelay = async () => {
    const targetTask = tasks.find((t) => t.taskId === effectiveTargetId);
    const targetRun = runs.find((r) => r.runId === targetTask?.activeRunId);
    if (!targetTask || !targetRun || busy) {
      pushToast('warn', '没有可接收传话的活跃目标任务');
      return;
    }
    setBusy(true);
    try {
      await submitCommand({
        kind: 'run.relay',
        targetId: targetTask.taskId,
        payload: {
          runId: targetRun.runId,
          sourceRef: relayDraft.sourceLabel,
          instruction: `${note.trim() ? `${note.trim()}\n\n` : ''}--- 来自 ${relayDraft.sourceLabel} ---\n${relayDraft.text}`,
        },
      });
      pushToast('ok', `已完成零 Token 传话 → ${targetTask.title}`);
      setRelayDraft(null);
      setNote('');
      await onRefreshSnapshot();
    } catch (err) {
      pushToast('err', err instanceof Error ? err.message : '传话失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={() => setRelayDraft(null)}>
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg rounded-xl border p-5 space-y-3 shadow-2xl text-xs"
        style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
      >
        <div className="flex items-center justify-between font-semibold text-sm">
          <span className="flex items-center gap-1.5">
            <Share2 className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            零 Token 传话预览（不经主脑，直达目标窗格）
          </span>
          <button onClick={() => setRelayDraft(null)} className="cursor-pointer" style={{ color: 'var(--muted)' }}>
            <X className="w-4 h-4" />
          </button>
        </div>

        <div style={{ color: 'var(--muted)' }}>出处：{relayDraft.sourceLabel}</div>
        <pre className="max-h-40 overflow-y-auto rounded border p-2 font-mono-cn text-[11px] whitespace-pre-wrap" style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}>
          {relayDraft.text}
        </pre>

        <label className="block space-y-1">
          <span style={{ color: 'var(--muted)' }}>发送给哪个任务窗格</span>
          <select
            value={effectiveTargetId}
            onChange={(e) => setTargetTaskId(e.target.value)}
            className="w-full rounded border px-2 py-1.5"
            style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
          >
            {candidates.length === 0 ? (
              <option value="">（当前无其他活跃目标窗格）</option>
            ) : (
              candidates.map((t) => (
                <option key={t.taskId} value={t.taskId}>
                  {t.title} ({t.nodeId} · {t.profileId})
                </option>
              ))
            )}
          </select>
        </label>

        <input
          value={note}
          onChange={(e) => setNote(e.target.value)}
          onCompositionStart={() => (composingRef.current = true)}
          onCompositionEnd={() => (composingRef.current = false)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !composingRef.current && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              e.preventDefault();
              void handleRelay();
            }
          }}
          placeholder="可选：附一句你的要求（回车直发）"
          className="w-full rounded border px-2.5 py-1.5"
          style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
        />

        <div className="flex justify-end gap-2">
          <button onClick={() => setRelayDraft(null)} className="px-3 py-1.5 rounded border cursor-pointer" style={{ borderColor: 'var(--border)' }}>
            取消
          </button>
          <button
            disabled={busy || !effectiveTargetId}
            onClick={() => void handleRelay()}
            className="px-3 py-1.5 rounded font-medium cursor-pointer disabled:opacity-40"
            style={{ background: '#1f6feb', color: '#fff' }}
          >
            确认传话
          </button>
        </div>
      </div>
    </div>
  );
}

export function CommandPalette({
  onOpenPane,
  onResetLayout,
}: {
  onOpenPane: (id: string, kind: 'task' | 'room') => void;
  onResetLayout: () => void;
}) {
  const { paletteOpen, setPaletteOpen, tasks, rooms, setLayoutMode, setDrawerTab, setNewTaskOpen, toggleBrain } = useCockpitStore();
  const [query, setQuery] = useState('');

  const actions = useMemo(() => {
    const base = [
      { id: 'new', label: '新建任务 (xj)', keywords: 'xinjian xj new task', run: () => setNewTaskOpen(true) },
      { id: 'm1', label: '切换到 指挥模式 (Alt+1)', keywords: 'zhihui zh command', run: () => setLayoutMode('command') },
      { id: 'm2', label: '切换到 监工模式 (Alt+2)', keywords: 'jiangong jg watch', run: () => setLayoutMode('watch') },
      { id: 'm3', label: '切换到 专注模式 (Alt+3)', keywords: 'zhuanzhu zz focus', run: () => setLayoutMode('focus') },
      { id: 'm4', label: '切换到 审阅模式 (Alt+4)', keywords: 'shenyue sy review diff', run: () => setLayoutMode('review') },
      { id: 'brain', label: '展开/收起 右侧主脑 (Ctrl+B)', keywords: 'zhunao zn brain', run: () => toggleBrain() },
      { id: 'nodes', label: '打开 节点与跨机配对抽屉', keywords: 'jiedian jd node peidui pd', run: () => setDrawerTab('nodes') },
      { id: 'budget', label: '打开 费用与预算抽屉', keywords: 'feiyong fy yusuan ys budget', run: () => setDrawerTab('budget') },
      { id: 'timeline', label: '打开 因果时间线', keywords: 'shijianxian sjx yinguo yg timeline', run: () => setDrawerTab('timeline') },
      { id: 'reset', label: '重置单窗口平铺布局', keywords: 'chongzhi cz buju bj reset layout', run: onResetLayout },
    ];
    const taskActs = tasks.map((t) => ({
      id: `t:${t.taskId}`,
      label: `打开任务：${t.title} (${t.nodeId})`,
      keywords: `renwu rw ${t.title} ${t.profileId} ${t.nodeId}`,
      run: () => onOpenPane(t.taskId, 'task'),
    }));
    const roomActs = rooms.map((r) => ({
      id: `r:${r.roomId}`,
      label: `打开联调房：${r.topic}`,
      keywords: `liantiao lt duihua dh room ${r.topic}`,
      run: () => onOpenPane(r.roomId, 'room'),
    }));
    return [...base, ...roomActs, ...taskActs];
  }, [tasks, rooms, setLayoutMode, setDrawerTab, setNewTaskOpen, toggleBrain, onOpenPane, onResetLayout]);

  if (!paletteOpen) return null;

  const q = query.trim().toLowerCase();
  const filtered = q ? actions.filter((a) => a.label.toLowerCase().includes(q) || a.keywords.toLowerCase().includes(q)) : actions;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center pt-20 bg-black/60 p-4" onClick={() => setPaletteOpen(false)}>
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg rounded-xl border overflow-hidden shadow-2xl"
        style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
      >
        <div className="px-3 py-2.5 border-b flex items-center gap-2" style={{ borderColor: 'var(--border)' }}>
          <Command className="w-4 h-4" style={{ color: 'var(--accent)' }} />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoFocus
            placeholder="搜索任务、联调房或命令（支持拼音首字母：xj / lt / sy / jd）…"
            className="flex-1 bg-transparent text-xs outline-none"
          />
          <kbd className="text-[11px] px-1.5 rounded border" style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}>
            Esc
          </kbd>
        </div>
        <div className="max-h-72 overflow-y-auto p-1.5">
          {filtered.map((a) => (
            <button
              key={a.id}
              onClick={() => {
                a.run();
                setPaletteOpen(false);
                setQuery('');
              }}
              className="w-full text-left px-3 py-2 rounded text-xs cursor-pointer hover:bg-white/5"
            >
              {a.label}
            </button>
          ))}
          {filtered.length === 0 && (
            <div className="text-xs text-center py-6" style={{ color: 'var(--muted)' }}>
              无匹配命令
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

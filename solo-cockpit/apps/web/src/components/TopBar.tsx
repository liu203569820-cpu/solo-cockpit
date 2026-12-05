import {
  Activity,
  Bot,
  Command,
  Cpu,
  ExternalLink,
  LayoutGrid,
  MessageSquare,
  Moon,
  Play,
  Plus,
  Settings,
  Sun,
  WifiOff,
  PanelRight,
  Wallet,
} from 'lucide-react';
import { useCockpitStore, type LayoutMode } from '../state/store.js';
import { IS_DSH_EMBEDDED, openStandaloneWindow, submitCommand } from '../core/api.js';

const MODES: Array<{ id: LayoutMode; label: string; keyHint: string }> = [
  { id: 'command', label: '指挥', keyHint: 'Alt+1' },
  { id: 'watch', label: '监工', keyHint: 'Alt+2' },
  { id: 'focus', label: '专注', keyHint: 'Alt+3' },
  { id: 'review', label: '审阅', keyHint: 'Alt+4' },
];

export function TopBar({ onRefreshSnapshot }: { onRefreshSnapshot: () => Promise<void> }) {
  const {
    connectionStatus,
    reconnectAttempt,
    nodes,
    tasks,
    approvals,
    budgets,
    brain,
    layoutMode,
    theme,
    brainOpen,
    setLayoutMode,
    setTheme,
    toggleBrain,
    setDrawerTab,
    setPaletteOpen,
    setNewTaskOpen,
    setAutoDialogueOpen,
    setSettingsOpen,
    pushToast,
  } = useCockpitStore();

  const runningCount = tasks.filter((t) => t.status === 'running' || t.status === 'verifying').length;
  const pendingApprovals = approvals.filter((a) => a.status === 'pending').length;
  const reviewCount = tasks.filter((t) => t.status === 'ready_for_review').length;
  const totalSpent = budgets.reduce((s, b) => s + b.spent, 0);
  const totalReserved = budgets.reduce((s, b) => s + b.reserved, 0);
  const totalUnknown = budgets.reduce((s, b) => s + b.unknownUsageCount, 0);

  const runDemoReplay = async (streams = 2) => {
    try {
      await submitCommand({
        kind: 'demo.replay',
        targetId: 'demo',
        payload: { streams },
      });
      pushToast('ok', `已启动 ${streams} 路合成回放演示（0 Token，标明模拟）`);
      await onRefreshSnapshot();
    } catch (err) {
      pushToast('err', err instanceof Error ? err.message : '启动模拟失败');
    }
  };

  return (
    <header
      className="h-11 shrink-0 border-b px-3 flex items-center justify-between gap-2 select-none"
      style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
    >
      <div className="flex items-center gap-2.5 min-w-0">
        <div className="flex items-center gap-1.5 font-bold tracking-tight shrink-0">
          <LayoutGrid className="w-4 h-4" style={{ color: 'var(--accent)' }} />
          <span>solo-cockpit</span>
        </div>

        <span className="h-4 w-px shrink-0" style={{ background: 'var(--border)' }} />

        {/* 跨电脑节点状态条 */}
        <button
          onClick={() => setDrawerTab('nodes')}
          className="flex items-center gap-2 px-2 py-1 rounded border text-xs cursor-pointer truncate hover:opacity-90"
          style={{ background: 'var(--panel-2)', borderColor: 'var(--border)' }}
          title="查看跨电脑节点负载、准入阈值与能力实测矩阵"
        >
          <Cpu className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
          {nodes.length === 0 ? (
            <span style={{ color: 'var(--muted)' }}>等待 Runner 节点连接…</span>
          ) : (
            <div className="flex items-center gap-2 truncate">
              {nodes.map((n) => {
                const usedRatio = n.metrics.commitUsedRatio;
                const dotColor =
                  n.status !== 'online'
                    ? 'var(--dim)'
                    : n.metrics.admissionState !== 'open' || usedRatio > 0.85
                      ? 'var(--fail)'
                      : usedRatio > 0.75
                        ? 'var(--appr)'
                        : 'var(--run)';
                const icon = n.os === 'win2019' ? '☁️' : '💻';
                const freeGb = (n.metrics.freeRamMb / 1024).toFixed(1);
                const totalGb = (n.metrics.totalRamMb / 1024).toFixed(0);
                return (
                  <span key={n.nodeId} className="inline-flex items-center gap-1">
                    <span className="w-2 h-2 rounded-full inline-block" style={{ background: dotColor }} />
                    <span>
                      {icon}
                      {n.label}
                    </span>
                    <span className="font-mono-cn" style={{ color: 'var(--muted)' }}>
                      余{freeGb}/{totalGb}G
                    </span>
                  </span>
                );
              })}
            </div>
          )}
        </button>

        {/* 核心计数 */}
        <div className="hidden xl:flex items-center gap-2.5 text-xs shrink-0" style={{ color: 'var(--muted)' }}>
          <span className="inline-flex items-center gap-1">
            <span style={{ color: 'var(--run)' }}>●</span> {runningCount}运行
          </span>
          <span className="inline-flex items-center gap-1 font-medium" style={{ color: pendingApprovals > 0 ? 'var(--appr)' : 'var(--muted)' }}>
            <span>◉</span> {pendingApprovals}待审批
          </span>
          <span className="inline-flex items-center gap-1">
            <span style={{ color: 'var(--accent)' }}>✓</span> {reviewCount}待审
          </span>
        </div>

        {connectionStatus !== 'connected' && (
          <span
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium"
            style={{ background: 'rgba(240,160,32,0.18)', color: 'var(--appr)' }}
          >
            <WifiOff className="w-3 h-3" />
            {connectionStatus === 'reconnecting' ? `重连中(${reconnectAttempt})` : '连接断开'}
          </span>
        )}
      </div>

      {/* 右侧控制组 */}
      <div className="flex items-center gap-1.5 shrink-0">
        {/* 预算与主脑状态 */}
        <button
          onClick={() => setDrawerTab('budget')}
          className="hidden md:inline-flex items-center gap-1.5 px-2 py-1 rounded border text-xs cursor-pointer"
          style={{ background: 'var(--panel-2)', borderColor: 'var(--border)' }}
          title="查看费用分摊、在途预留与未知用量明细"
        >
          <Wallet className="w-3.5 h-3.5" style={{ color: 'var(--think)' }} />
          <span className="font-mono-cn">
            ${totalSpent.toFixed(2)}
            {totalReserved > 0 ? ` (+$${totalReserved.toFixed(2)}预留)` : ''}
          </span>
          {totalUnknown > 0 && <span style={{ color: 'var(--appr)' }}>·{totalUnknown}未知</span>}
        </button>

        <span
          className="hidden lg:inline-flex items-center gap-1 px-2 py-1 rounded text-xs"
          style={{ color: 'var(--muted)' }}
          title="主脑唤醒模式"
        >
          <Bot className="w-3.5 h-3.5" />
          {brain?.wakePolicy === 'muted' ? '主脑静音' : brain?.wakePolicy === 'auto_debounced' ? '主脑10s合并醒' : '主脑手动'}
        </span>

        {/* 4 阶段布局切换 */}
        <div className="flex items-center rounded border overflow-hidden" style={{ borderColor: 'var(--border)' }}>
          {MODES.map((m) => (
            <button
              key={m.id}
              onClick={() => setLayoutMode(m.id)}
              title={`${m.label}模式 (${m.keyHint})`}
              className="px-2 py-1 text-xs cursor-pointer"
              style={{
                background: layoutMode === m.id ? '#1f6feb' : 'var(--panel-2)',
                color: layoutMode === m.id ? '#fff' : 'var(--muted)',
              }}
            >
              {m.label}
            </button>
          ))}
        </div>

        <button
          onClick={() => void runDemoReplay(2)}
          className="inline-flex items-center gap-1 px-2 py-1 rounded border text-xs cursor-pointer"
          style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--think)' }}
          title="启动 0 Token 合成回放（含真实阻塞审批与受控联调对话房）"
        >
          <Play className="w-3 h-3" />
          模拟回放
        </button>

        <button
          onClick={() => setAutoDialogueOpen(true)}
          className="inline-flex items-center gap-1 px-2.5 py-1 rounded text-xs font-medium cursor-pointer border"
          style={{ background: 'rgba(163,113,247,0.18)', borderColor: 'var(--ask)', color: 'var(--text)' }}
          title="选两个 AI（支持跨电脑）围绕议题自动你一句我一句直接互聊"
        >
          <MessageSquare className="w-3.5 h-3.5" style={{ color: 'var(--ask)' }} />
          双AI互聊
        </button>

        <button
          onClick={() => setNewTaskOpen(true)}
          className="inline-flex items-center gap-1 px-2.5 py-1 rounded text-xs font-medium cursor-pointer"
          style={{ background: '#1f6feb', color: '#fff' }}
        >
          <Plus className="w-3.5 h-3.5" />
          新建
        </button>

        <button
          onClick={() => setSettingsOpen(true)}
          className="inline-flex items-center gap-1 px-2 py-1 rounded border text-xs cursor-pointer"
          style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--text)' }}
          title="配置 DeepSeek/OpenAI API Key、本机代码项目与查看 DeepSeek Harness 接入状态"
        >
          <Settings className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
          设置
        </button>

        {IS_DSH_EMBEDDED && (
          <button
            onClick={() => {
              void openStandaloneWindow()
                .then(() => pushToast('ok', '已在独立全屏窗口打开 solo-cockpit（适合多窗格平铺或副屏）'))
                .catch((err) => pushToast('err', err instanceof Error ? err.message : '弹出独立窗口失败'));
            }}
            className="inline-flex items-center gap-1 px-2 py-1 rounded border text-xs cursor-pointer"
            style={{ background: 'var(--panel-2)', borderColor: 'var(--accent)', color: 'var(--accent)' }}
            title="在独立浏览器/全屏窗口打开 solo-cockpit（适合 4～6 窗格重度平铺或拖到副屏）"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            独立窗口
          </button>
        )}

        <button
          onClick={() => setPaletteOpen(true)}
          className="inline-flex items-center gap-1 px-2 py-1 rounded border text-xs cursor-pointer"
          style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--muted)' }}
          title="命令面板 (Ctrl+K)"
        >
          <Command className="w-3 h-3" />K
        </button>

        <button
          onClick={() => setDrawerTab('timeline')}
          className="p-1.5 rounded border cursor-pointer"
          style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--muted)' }}
          title="因果时间线与底部抽屉"
        >
          <Activity className="w-3.5 h-3.5" />
        </button>

        <button
          onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
          className="p-1.5 rounded border cursor-pointer"
          style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--muted)' }}
          title="切换深/浅主题"
        >
          {theme === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
        </button>

        <button
          onClick={() => toggleBrain()}
          className="p-1.5 rounded border cursor-pointer"
          style={{
            background: brainOpen ? 'rgba(88,166,255,0.18)' : 'var(--panel-2)',
            borderColor: brainOpen ? 'var(--accent)' : 'var(--border)',
            color: brainOpen ? 'var(--accent)' : 'var(--muted)',
          }}
          title="展开/收起右侧主脑 (Ctrl+B)"
        >
          <PanelRight className="w-3.5 h-3.5" />
        </button>
      </div>
    </header>
  );
}

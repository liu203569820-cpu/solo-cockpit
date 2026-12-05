import { useState, useSyncExternalStore } from 'react';
import {
  Activity,
  CheckCircle2,
  Cpu,
  DatabaseBackup,
  FileDiff,
  KeyRound,
  Terminal,
  Wallet,
  X,
  AlertTriangle,
  Ban,
} from 'lucide-react';
import { useCockpitStore, type DrawerTab } from '../state/store.js';
import { eventStore } from '../core/event-store.js';
import { issueMcpToken, issueNodePairing, submitCommand, triggerConsistentBackup } from '../core/api.js';

export function BottomDrawer({ onRefreshSnapshot }: { onRefreshSnapshot: () => Promise<void> }) {
  const { drawerTab, setDrawerTab, tasks, gateResults, nodes, budgets, focusedPaneId, pushToast } = useCockpitStore();
  const globalEv = useSyncExternalStore(
    (cb) => eventStore.subscribeGlobal(cb),
    () => eventStore.getGlobalSnapshot()
  );

  const [issuedSecret, setIssuedSecret] = useState<string>('');
  const [newNodeId, setNewNodeId] = useState('cloud-win2019');
  const [newNodeLabel, setNewNodeLabel] = useState('云电脑 Win2019 (4C8G)');
  const [budgetLimitInput, setBudgetLimitInput] = useState('10');

  if (drawerTab === 'closed') return null;

  const focusedTask = tasks.find((t) => t.taskId === focusedPaneId) ?? tasks.find((t) => t.mode === 'code') ?? tasks[0];
  const focusedGates = focusedTask ? gateResults.filter((g) => g.taskId === focusedTask.taskId) : [];
  const latestGate = focusedGates[0];

  const handleMerge = async (taskId: string, candidateSha?: string, targetOldSha?: string) => {
    try {
      await submitCommand({
        kind: 'task.merge',
        targetId: taskId,
        payload: { candidateSha: candidateSha ?? '', targetOldSha: targetOldSha ?? '' },
      });
      pushToast('ok', '已提交至目标仓库串行合并队列（校验 SHA 未漂移后合入）');
      await onRefreshSnapshot();
    } catch (err) {
      pushToast('err', err instanceof Error ? err.message : '合并被阻断');
    }
  };

  const handleIssueNodePair = async () => {
    try {
      const res = await issueNodePairing(newNodeId.trim(), newNodeLabel.trim());
      setIssuedSecret(`一次性跨机节点配对码（15 分钟有效）：${res.pairingCode}`);
      pushToast('ok', '已签发跨电脑节点配对码');
    } catch (err) {
      pushToast('err', err instanceof Error ? err.message : '签发失败');
    }
  };

  const handleIssueMcp = async () => {
    try {
      const res = await issueMcpToken('mcp:external-brain');
      setIssuedSecret(`外部主脑 MCP 凭据（仅编排无审批权）：${res.mcpToken}`);
      pushToast('ok', '已签发外部 MCP 主脑凭据');
    } catch (err) {
      pushToast('err', err instanceof Error ? err.message : '签发失败');
    }
  };

  const handleBackup = async () => {
    try {
      const res = await triggerConsistentBackup();
      setIssuedSecret(`一致性 SQLite 备份完成：${res.backupDbPath}（游标 #${res.lastGlobalSeq}，制品 ${res.artifactCount} 件）`);
      pushToast('ok', '在线一致性备份已完成');
    } catch (err) {
      pushToast('err', err instanceof Error ? err.message : '备份失败');
    }
  };

  const handleRevokeNode = async (nodeId: string) => {
    try {
      await submitCommand({ kind: 'node.revoke', targetId: nodeId, payload: {} });
      pushToast('warn', `节点 ${nodeId} 凭据已吊销并强制断连`);
      await onRefreshSnapshot();
    } catch (err) {
      pushToast('err', err instanceof Error ? err.message : '吊销失败');
    }
  };

  const handleUpdateBudget = async () => {
    const val = Number(budgetLimitInput);
    if (!Number.isFinite(val) || val < 0) return;
    try {
      await submitCommand({ kind: 'budget.update', targetId: 'default-api', payload: { accountGroup: 'default-api', dailyLimit: val } });
      pushToast('ok', `已更新日预算上限为 $${val.toFixed(2)}`);
      await onRefreshSnapshot();
    } catch (err) {
      pushToast('err', err instanceof Error ? err.message : '预算更新失败');
    }
  };

  const tabs: Array<{ id: DrawerTab; label: string; icon: React.ReactNode }> = [
    { id: 'diff', label: 'Diff 与合并队列', icon: <FileDiff className="w-3.5 h-3.5" /> },
    { id: 'timeline', label: '因果时间线', icon: <Activity className="w-3.5 h-3.5" /> },
    { id: 'nodes', label: '节点、能力矩阵与跨机配对', icon: <Cpu className="w-3.5 h-3.5" /> },
    { id: 'budget', label: '费用与预算', icon: <Wallet className="w-3.5 h-3.5" /> },
    { id: 'raw', label: '原始事件审计', icon: <Terminal className="w-3.5 h-3.5" /> },
  ];

  return (
    <section
      className="h-[270px] shrink-0 border-t flex flex-col overflow-hidden"
      style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
    >
      <div className="px-3 h-9 border-b flex items-center justify-between shrink-0" style={{ borderColor: 'var(--border)' }}>
        <div className="flex items-center gap-1">
          {tabs.map((t) => (
            <button
              key={t.id}
              onClick={() => setDrawerTab(t.id)}
              className="px-2.5 py-1 rounded text-xs inline-flex items-center gap-1.5 cursor-pointer"
              style={{
                background: drawerTab === t.id ? 'rgba(88,166,255,0.16)' : 'transparent',
                color: drawerTab === t.id ? 'var(--accent)' : 'var(--muted)',
              }}
            >
              {t.icon}
              {t.label}
            </button>
          ))}
        </div>
        <button onClick={() => setDrawerTab('closed')} className="p-1 rounded cursor-pointer" style={{ color: 'var(--muted)' }} title="关闭抽屉">
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-3 text-xs">
        {drawerTab === 'diff' && (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 h-full">
            <div className="md:col-span-2 rounded-lg border p-3 space-y-2" style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}>
              <div className="font-semibold flex items-center justify-between">
                <span>候选改动审阅 · {focusedTask ? focusedTask.title : '无代码任务'}</span>
                {focusedTask?.candidateSha && (
                  <span className="font-mono-cn text-[11px]" style={{ color: 'var(--accent)' }}>
                    候选 {focusedTask.candidateSha} → {focusedTask.targetBranch ?? 'main'}
                  </span>
                )}
              </div>
              {focusedTask ? (
                <div className="space-y-1.5">
                  {eventStore
                    .getTaskSnapshot(focusedTask.taskId)
                    .folded.filter((f) => f.kind === 'file_edit')
                    .map((ed) => (
                      <div key={ed.id} className="rounded border p-2 font-mono-cn text-[11px]" style={{ borderColor: 'var(--border)' }}>
                        <div className="font-semibold mb-1">{ed.title}</div>
                        <pre className="whitespace-pre-wrap">{ed.text}</pre>
                      </div>
                    ))}
                  {eventStore.getTaskSnapshot(focusedTask.taskId).folded.filter((f) => f.kind === 'file_edit').length === 0 && (
                    <div style={{ color: 'var(--muted)' }}>当前选中任务尚未产生文件 Diff（或为纯对话任务）。</div>
                  )}
                </div>
              ) : (
                <div style={{ color: 'var(--muted)' }}>选择一个代码任务后在此查看 Diff 与合并前门禁证据。</div>
              )}
            </div>

            <div className="rounded-lg border p-3 space-y-2.5" style={{ background: 'var(--panel-2)', borderColor: 'var(--border)' }}>
              <div className="font-semibold">门禁证据与合并出口</div>
              {latestGate ? (
                <div className="space-y-1.5">
                  <div className="flex items-center gap-1.5" style={{ color: latestGate.stale ? 'var(--appr)' : latestGate.passed ? 'var(--run)' : 'var(--fail)' }}>
                    {latestGate.stale ? <AlertTriangle className="w-4 h-4" /> : <CheckCircle2 className="w-4 h-4" />}
                    {latestGate.stale ? '门禁已过期（候选已修改），须重跑' : latestGate.passed ? '门禁通过' : `门禁失败 (码 ${latestGate.exitCode})`}
                  </div>
                  <div className="font-mono-cn text-[11px]" style={{ color: 'var(--muted)' }}>
                    gateId: {latestGate.gateId} · 耗时 {latestGate.durationMs}ms
                  </div>
                  {(latestGate.testFilesChanged.length > 0 || latestGate.protectedChanges.length > 0) && (
                    <div className="rounded p-2 text-[11px]" style={{ background: 'rgba(240,160,32,0.16)', color: 'var(--appr)' }}>
                      ⚠ 风险提示：检测到修改测试/受保护路径（{[...latestGate.testFilesChanged, ...latestGate.protectedChanges].join(', ')}），请人工重点复核！
                    </div>
                  )}
                </div>
              ) : (
                <div style={{ color: 'var(--muted)' }}>尚未运行门禁验证。</div>
              )}
              {focusedTask && focusedTask.mode === 'code' && (
                <button
                  onClick={() => void handleMerge(focusedTask.taskId, focusedTask.candidateSha, focusedTask.targetOldSha)}
                  className="w-full py-1.5 rounded text-xs font-medium cursor-pointer"
                  style={{ background: 'var(--run)', color: '#fff' }}
                >
                  批准合入本地目标分支（校验未漂移）
                </button>
              )}
            </div>
          </div>
        )}

        {drawerTab === 'timeline' && (
          <div className="space-y-1.5 font-mono-cn text-[11px]">
            {[...globalEv.events].reverse().slice(0, 80).map((e) => (
              <div key={e.globalSeq} className="flex items-center gap-2 py-1 border-b" style={{ borderColor: 'var(--border)' }}>
                <span style={{ color: 'var(--accent)' }}>#{e.globalSeq}</span>
                <span style={{ color: 'var(--muted)' }}>{new Date(e.ts).toLocaleTimeString()}</span>
                <span className="px-1.5 rounded" style={{ background: 'var(--panel-2)' }}>
                  {e.kind}
                </span>
                {e.nodeId && <span style={{ color: 'var(--think)' }}>{e.nodeId}</span>}
                {e.causedBy && <span style={{ color: 'var(--ask)' }}>← {e.causedBy}</span>}
                <span className="truncate flex-1" style={{ color: 'var(--muted)' }}>
                  {JSON.stringify(e.body).slice(0, 140)}
                </span>
              </div>
            ))}
          </div>
        )}

        {drawerTab === 'nodes' && (
          <div className="space-y-3">
            <div className="flex items-center gap-2 flex-wrap">
              <input
                value={newNodeId}
                onChange={(e) => setNewNodeId(e.target.value)}
                placeholder="新节点 ID"
                className="rounded border px-2 py-1 text-xs font-mono-cn w-36"
                style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
              />
              <input
                value={newNodeLabel}
                onChange={(e) => setNewNodeLabel(e.target.value)}
                placeholder="节点名称"
                className="rounded border px-2 py-1 text-xs w-44"
                style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
              />
              <button
                onClick={() => void handleIssueNodePair()}
                className="px-2.5 py-1 rounded text-xs inline-flex items-center gap-1 cursor-pointer"
                style={{ background: '#1f6feb', color: '#fff' }}
              >
                <KeyRound className="w-3.5 h-3.5" />
                签发跨机节点配对码
              </button>
              <button
                onClick={() => void handleIssueMcp()}
                className="px-2.5 py-1 rounded border text-xs cursor-pointer"
                style={{ background: 'var(--panel-2)', borderColor: 'var(--border)' }}
              >
                签发外部 MCP 主脑凭据
              </button>
              <button
                onClick={() => void handleBackup()}
                className="px-2.5 py-1 rounded border text-xs inline-flex items-center gap-1 cursor-pointer"
                style={{ background: 'var(--panel-2)', borderColor: 'var(--border)' }}
              >
                <DatabaseBackup className="w-3.5 h-3.5" />
                创建一致性 SQLite 备份
              </button>
            </div>

            {issuedSecret && (
              <div className="rounded border px-3 py-2 font-mono-cn text-[11px] select-all" style={{ background: 'rgba(63,185,80,0.12)', borderColor: 'var(--run)' }}>
                {issuedSecret}
              </div>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
              {nodes.map((n) => (
                <div key={n.nodeId} className="rounded-lg border p-2.5 space-y-2" style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}>
                  <div className="flex items-center justify-between">
                    <span className="font-semibold">
                      {n.os === 'win2019' ? '☁️' : '💻'} {n.label} ({n.nodeId}) · {n.status}
                    </span>
                    <button
                      onClick={() => void handleRevokeNode(n.nodeId)}
                      className="text-[11px] px-2 py-0.5 rounded border inline-flex items-center gap-1 cursor-pointer"
                      style={{ borderColor: 'var(--fail)', color: 'var(--fail)' }}
                    >
                      <Ban className="w-3 h-3" />
                      吊销凭据
                    </button>
                  </div>
                  <div className="text-[11px] font-mono-cn" style={{ color: 'var(--muted)' }}>
                    可用内存 {n.metrics.freeRamMb}/{n.metrics.totalRamMb} MB · 重CLI槽 {n.metrics.activeHeavyRuns}/{n.metrics.maxHeavySlots} · API槽{' '}
                    {n.metrics.activeApiRuns}/{n.metrics.maxApiSlots} · 准入 {n.metrics.admissionState}
                  </div>
                  <table className="w-full text-[11px] border-collapse">
                    <thead>
                      <tr className="border-b text-left" style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}>
                        <th className="py-1">档位</th>
                        <th>架构</th>
                        <th>插话</th>
                        <th>审批</th>
                        <th>隔离</th>
                        <th>来源/版本</th>
                      </tr>
                    </thead>
                    <tbody>
                      {n.profiles.map((p) => (
                        <tr key={p.profileId} className="border-b" style={{ borderColor: 'var(--border)' }}>
                          <td className="py-1 font-medium">{p.profileId}</td>
                          <td className="font-mono-cn">{p.architecture}</td>
                          <td>{p.capabilities.steer}</td>
                          <td>{p.capabilities.approvals}</td>
                          <td>{p.capabilities.isolation}</td>
                          <td className="font-mono-cn truncate max-w-[140px]" title={p.version}>
                            {p.sourceKind} · {p.version.slice(0, 16)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}
            </div>
          </div>
        )}

        {drawerTab === 'budget' && (
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <span>调整 default-api 今日上限 (USD)：</span>
              <input
                value={budgetLimitInput}
                onChange={(e) => setBudgetLimitInput(e.target.value)}
                className="w-24 rounded border px-2 py-1 font-mono-cn"
                style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
              />
              <button
                onClick={() => void handleUpdateBudget()}
                className="px-2.5 py-1 rounded text-xs cursor-pointer"
                style={{ background: '#1f6feb', color: '#fff' }}
              >
                保存限额
              </button>
            </div>
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="border-b text-left" style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}>
                  <th className="py-1.5">账号组</th>
                  <th>计费日 (时区)</th>
                  <th>已实耗</th>
                  <th>在途预留</th>
                  <th>未知挂起</th>
                  <th>日上限</th>
                  <th>未知次数</th>
                </tr>
              </thead>
              <tbody>
                {budgets.map((b) => (
                  <tr key={`${b.accountGroup}_${b.billingDate}`} className="border-b font-mono-cn" style={{ borderColor: 'var(--border)' }}>
                    <td className="py-1.5 font-sans font-medium">{b.accountGroup}</td>
                    <td>
                      {b.billingDate} ({b.timezone})
                    </td>
                    <td>${b.spent.toFixed(4)}</td>
                    <td style={{ color: 'var(--think)' }}>${b.reserved.toFixed(4)}</td>
                    <td style={{ color: b.pendingUnknown > 0 ? 'var(--appr)' : 'var(--muted)' }}>${b.pendingUnknown.toFixed(4)}</td>
                    <td>${b.dailyLimit.toFixed(2)}</td>
                    <td>{b.unknownUsageCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {drawerTab === 'raw' && (
          <pre className="font-mono-cn text-[11px] whitespace-pre-wrap leading-relaxed" style={{ color: 'var(--muted)' }}>
            {JSON.stringify(globalEv.events.slice(-40), null, 2)}
          </pre>
        )}
      </div>
    </section>
  );
}

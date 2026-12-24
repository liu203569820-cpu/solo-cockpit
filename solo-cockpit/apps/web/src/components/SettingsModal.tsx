import { useEffect, useState } from 'react';
import { CheckCircle2, Copy, FolderGit2, KeyRound, Laptop, Plus, RefreshCw, Settings, Trash2, X } from 'lucide-react';
import {
  fetchChatGptMcpConfig,
  fetchSettings,
  issueNodePairing,
  rotateChatGptMcpSecret,
  saveSettings,
  type ChatGptMcpConfig,
  type PublicSettings,
} from '../core/api.js';
import { useCockpitStore } from '../state/store.js';

export function SettingsModal({ onRefreshSnapshot }: { onRefreshSnapshot: () => Promise<void> }) {
  const { settingsOpen, setSettingsOpen, nodes, pushToast } = useCockpitStore();
  const [tab, setTab] = useState<'nodes' | 'projects' | 'api'>('nodes');
  const [data, setData] = useState<PublicSettings | null>(null);
  const [chatGptMcp, setChatGptMcp] = useState<ChatGptMcpConfig | null>(null);

  // 加新电脑向导
  const [newNodeId, setNewNodeId] = useState('pc-office');
  const [newNodeLabel, setNewNodeLabel] = useState('办公室电脑');
  const [issuedPair, setIssuedPair] = useState<{ code: string; expiresInSec: number } | null>(null);

  // 常用目录
  const [wsName, setWsName] = useState('');
  const [wsPath, setWsPath] = useState('');

  // 备用 API
  const [apiBaseUrl, setApiBaseUrl] = useState('https://api.deepseek.com/v1');
  const [brainModel, setBrainModel] = useState('deepseek-chat');
  const [workerApiModel, setWorkerApiModel] = useState('deepseek-chat');
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!settingsOpen) return;
    void fetchSettings()
      .then((res) => {
        setData(res);
        setApiBaseUrl(res.apiBaseUrl);
        setBrainModel(res.brainModel);
        setWorkerApiModel(res.workerApiModel);
      })
      .catch(() => {});
    void fetchChatGptMcpConfig()
      .then((res) => setChatGptMcp(res))
      .catch(() => {});
  }, [settingsOpen]);

  if (!settingsOpen) return null;

  const handleIssueNodePair = async () => {
    if (!newNodeId.trim()) return;
    setBusy(true);
    try {
      const res = await issueNodePairing(newNodeId.trim(), newNodeLabel.trim() || newNodeId.trim());
      setIssuedPair({ code: res.pairingCode, expiresInSec: res.expiresInSec });
      await navigator.clipboard?.writeText(res.pairingCode).catch(() => {});
      pushToast('ok', '已生成一次性新电脑配对码并复制到剪贴板（15 分钟内有效）');
    } catch (err) {
      pushToast('err', err instanceof Error ? err.message : '生成配对码失败');
    } finally {
      setBusy(false);
    }
  };

  const handleAddWorkspace = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!wsPath.trim()) return;
    setBusy(true);
    try {
      const updated = await saveSettings({
        addWorkspace: {
          name: wsName.trim() || wsPath.trim().split(/[\\/]/).pop() || '项目目录',
          repoPath: wsPath.trim(),
          defaultBranch: 'main',
          gateCommand: 'pnpm test',
          nodeId: nodes[0]?.nodeId ?? 'local-win11',
        },
      });
      setData(updated);
      setWsName('');
      setWsPath('');
      await onRefreshSnapshot();
      pushToast('ok', '已保存常用目录，新建对话时可一键点选');
    } catch (err) {
      pushToast('err', err instanceof Error ? err.message : '添加失败');
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveWorkspace = async (workspaceId: string) => {
    setBusy(true);
    try {
      const updated = await saveSettings({ removeWorkspaceId: workspaceId });
      setData(updated);
      await onRefreshSnapshot();
      pushToast('info', '已移除该目录');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveApi = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const updated = await saveSettings({
        apiBaseUrl,
        brainModel,
        workerApiModel,
        ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
      });
      setData(updated);
      setApiKeyInput('');
      pushToast('ok', '备用 API 配置已保存在本机（对外自动脱敏）');
    } catch (err) {
      pushToast('err', err instanceof Error ? err.message : '保存失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={() => setSettingsOpen(false)}>
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl rounded-2xl border overflow-hidden shadow-2xl text-xs"
        style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
      >
        <div className="px-5 py-3.5 border-b flex items-center justify-between" style={{ borderColor: 'var(--border)' }}>
          <span className="font-semibold text-sm flex items-center gap-2">
            <Settings className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            工作台设置
          </span>
          <button onClick={() => setSettingsOpen(false)} className="p-1 cursor-pointer" style={{ color: 'var(--muted)' }}>
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-5 pt-2 border-b flex items-center gap-3" style={{ borderColor: 'var(--border)' }}>
          {[
            { id: 'nodes' as const, label: `电脑与连接向导 (${nodes.filter((n) => n.status === 'online').length})`, icon: <Laptop className="w-3.5 h-3.5" /> },
            { id: 'projects' as const, label: `常用项目目录 (${data?.workspaces.length ?? 0})`, icon: <FolderGit2 className="w-3.5 h-3.5" /> },
            { id: 'api' as const, label: '备用独立 API（可选）', icon: <KeyRound className="w-3.5 h-3.5" /> },
          ].map((t) => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className="px-2 py-2 border-b-2 inline-flex items-center gap-1.5 cursor-pointer"
              style={{
                borderColor: tab === t.id ? 'var(--accent)' : 'transparent',
                color: tab === t.id ? 'var(--text)' : 'var(--muted)',
              }}
            >
              {t.icon}
              {t.label}
            </button>
          ))}
        </div>

        <div className="p-5 space-y-4 max-h-[70vh] overflow-y-auto">
          {tab === 'nodes' && (
            <div className="space-y-4">
              {/* DeepSeek Harness 主脑状态 */}
              <div className="rounded-xl border p-3.5 flex items-center justify-between gap-3" style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}>
                <div className="space-y-1">
                  <div className="font-semibold flex items-center gap-1.5">
                    <CheckCircle2 className="w-4 h-4" style={{ color: data?.dshConnected ? 'var(--run)' : 'var(--appr)' }} />
                    DeepSeek Harness（主脑 deepseek-flash）
                  </div>
                  <div className="text-[11px]" style={{ color: 'var(--muted)' }}>
                    {data?.dshConnected
                      ? '已接入本机 DeepSeek Harness MCP 与内置工作台，主脑直接复用你的 DeepSeek 账号（0 额外 API 费）。'
                      : '尚未检测到 DeepSeek Harness 接入配置。'}
                  </div>
                </div>
                <span
                  className="px-2.5 py-1 rounded-full text-[11px] shrink-0"
                  style={{
                    background: data?.dshConnected ? 'rgba(63,185,80,0.16)' : 'rgba(240,160,32,0.16)',
                    color: data?.dshConnected ? 'var(--run)' : 'var(--appr)',
                  }}
                >
                  {data?.dshConnected ? '已接入' : '未接入'}
                </span>
              </div>

              {/* Antigravity (Anti) 接入状态 */}
              <div className="rounded-xl border p-3.5 flex items-center justify-between gap-3" style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}>
                <div className="space-y-1">
                  <div className="font-semibold flex items-center gap-1.5">
                    <CheckCircle2
                      className="w-4 h-4"
                      style={{ color: data?.antigravityConnected && data?.antigravityCliInstalled ? 'var(--run)' : '#06b6d4' }}
                    />
                    Antigravity（Anti 会话同步 & 续聊引擎）
                  </div>
                  <div className="text-[11px]" style={{ color: 'var(--muted)' }}>
                    {data?.antigravityConnected
                      ? data?.antigravityCliInstalled
                        ? '已接入本机 Antigravity 会话库（项目分组/设定/思考/产物 0 Token 同步）与 agy CLI 续聊/拉群引擎。'
                        : '已接入本机 Antigravity 会话库（可实时围观所有项目会话与产物）；如需在工作台直接续聊或拉群发言，安装官方 agy CLI 即可自动解锁。'
                      : '尚未检测到本机 Antigravity 会话目录 (~/.gemini/antigravity)。'}
                  </div>
                </div>
                <span
                  className="px-2.5 py-1 rounded-full text-[11px] shrink-0"
                  style={{
                    background:
                      data?.antigravityConnected && data?.antigravityCliInstalled
                        ? 'rgba(63,185,80,0.16)'
                        : data?.antigravityConnected
                          ? 'rgba(6,182,212,0.16)'
                          : 'rgba(240,160,32,0.16)',
                    color:
                      data?.antigravityConnected && data?.antigravityCliInstalled
                        ? 'var(--run)'
                        : data?.antigravityConnected
                          ? '#06b6d4'
                          : 'var(--appr)',
                  }}
                >
                  {data?.antigravityConnected && data?.antigravityCliInstalled
                    ? '读写就绪'
                    : data?.antigravityConnected
                      ? '只读已接'
                      : '未检测'}
                </span>
              </div>

              {/* ChatGPT 聊天模式（GPT-6.2 · Extra High）受限远程 MCP 端点 */}
              {chatGptMcp && (
                <div
                  className="rounded-xl border px-3.5 py-3 space-y-2"
                  style={{ background: 'var(--bg)', borderColor: 'rgba(16,163,127,0.38)' }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <CheckCircle2 className="w-4 h-4 shrink-0" style={{ color: '#10a37f' }} />
                      <div>
                        <div className="font-medium">
                          ChatGPT 聊天模式远程 MCP（{chatGptMcp.defaultModel} · {chatGptMcp.defaultReasoningEffort}）
                        </div>
                        <div className="text-[11px] mt-0.5" style={{ color: 'var(--muted)' }}>
                          路径含访问令牌。持有链接且能连接此端点的人可以读取多个讨论室，并在轮到 ChatGPT 时发言。请妥善保存，泄露时重置令牌。
                        </div>
                      </div>
                    </div>
                    <span
                      className="px-2.5 py-1 rounded-full text-[11px] shrink-0"
                      style={{ background: 'rgba(16,163,127,0.16)', color: '#10a37f' }}
                    >
                      端点就绪
                    </span>
                  </div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <code
                      className="flex-1 min-w-[200px] px-2.5 py-1.5 rounded-lg border text-[11px] truncate font-mono-cn"
                      style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                    >
                      {chatGptMcp.localUrl.replace(chatGptMcp.endpointPath, '/mcp/chatgpt/••••••••')}
                    </code>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(chatGptMcp.endpointPath);
                          pushToast('ok', '已复制包含访问令牌的 MCP 路径，请勿公开分享');
                        } catch {
                          pushToast('err', '复制失败，请检查浏览器剪贴板权限');
                        }
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-[11px] cursor-pointer hover:opacity-85"
                      style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                    >
                      <Copy className="w-3 h-3" />
                      复制路径
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        try {
                          const next = await rotateChatGptMcpSecret();
                          setChatGptMcp(next);
                          pushToast('ok', '已轮换 ChatGPT MCP 路径令牌，旧链接已立即失效');
                        } catch (err) {
                          pushToast('err', err instanceof Error ? err.message : '轮换失败');
                        } finally {
                          setBusy(false);
                        }
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-[11px] cursor-pointer hover:opacity-85 disabled:opacity-50"
                      style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--muted)' }}
                      title="重新生成随机路径令牌并立即作废旧地址"
                    >
                      <RefreshCw className="w-3 h-3" />
                      重置令牌
                    </button>
                  </div>
                </div>
              )}

              {/* 当前已连入电脑列表 */}
              <div className="space-y-2">
                <div className="font-medium" style={{ color: 'var(--muted)' }}>
                  已登记的电脑
                </div>
                {nodes.map((n) => (
                  <div
                    key={n.nodeId}
                    className="rounded-xl border px-3.5 py-2.5 flex items-center justify-between gap-2"
                    style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
                  >
                    <div>
                      <div className="font-medium flex items-center gap-2">
                        <span
                          className="w-2 h-2 rounded-full inline-block"
                          style={{ background: n.status === 'online' ? 'var(--run)' : 'var(--muted)' }}
                        />
                        <span>{n.label}</span>
                        <span className="font-mono-cn text-[11px]" style={{ color: 'var(--muted)' }}>
                          ({n.nodeId})
                        </span>
                      </div>
                      <div className="text-[11px] mt-0.5" style={{ color: 'var(--muted)' }}>
                        已发现引擎：{n.profiles.filter((p) => p.profileId !== 'mock-harness').map((p) => p.profileId).join(' · ') || '无'}
                      </div>
                    </div>
                    <span className="text-[11px]" style={{ color: n.status === 'online' ? 'var(--run)' : 'var(--muted)' }}>
                      {n.status === 'online' ? '在线' : '离线'}
                    </span>
                  </div>
                ))}
              </div>

              {/* 后期买云服务器 / 接第二台电脑的一键向导 */}
              <div className="rounded-xl border p-4 space-y-3" style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}>
                <div>
                  <div className="font-semibold">➕ 接入新电脑（买云服务器或连第二台电脑时用）</div>
                  <div className="text-[11px] mt-0.5" style={{ color: 'var(--muted)' }}>
                    给另一台电脑生成一个一次性配对码，在那边启动轻量的 node-runner 就会自动出现在左侧会话列表里。
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <input
                    value={newNodeId}
                    onChange={(e) => setNewNodeId(e.target.value)}
                    placeholder="电脑代号，如 pc-office"
                    className="rounded-lg border px-2.5 py-1.5 outline-none"
                    style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                  />
                  <input
                    value={newNodeLabel}
                    onChange={(e) => setNewNodeLabel(e.target.value)}
                    placeholder="显示名称，如 办公室电脑"
                    className="rounded-lg border px-2.5 py-1.5 outline-none"
                    style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                  />
                </div>
                <button
                  disabled={busy || !newNodeId.trim()}
                  onClick={() => void handleIssueNodePair()}
                  className="px-3.5 py-1.5 rounded-lg font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
                  style={{ background: '#1f6feb', color: '#fff' }}
                >
                  <Plus className="w-3.5 h-3.5" />
                  生成一次性电脑配对码
                </button>
                {issuedPair && (
                  <div className="rounded-lg border p-3 space-y-1.5" style={{ background: 'var(--panel)', borderColor: 'var(--run)' }}>
                    <div className="flex items-center justify-between">
                      <span style={{ color: 'var(--run)' }}>配对码（15 分钟有效，单次使用）：</span>
                      <button
                        onClick={() => {
                          void navigator.clipboard?.writeText(issuedPair.code);
                          pushToast('ok', '已复制配对码');
                        }}
                        className="inline-flex items-center gap-1 cursor-pointer"
                        style={{ color: 'var(--accent)' }}
                      >
                        <Copy className="w-3 h-3" />
                        复制
                      </button>
                    </div>
                    <div className="font-mono-cn text-[11px] break-all select-all">{issuedPair.code}</div>
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'projects' && (
            <div className="space-y-4">
              <form onSubmit={(e) => void handleAddWorkspace(e)} className="rounded-xl border p-4 space-y-3" style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}>
                <div className="font-semibold">添加常用代码/工作目录</div>
                <div className="grid grid-cols-3 gap-2">
                  <input
                    value={wsName}
                    onChange={(e) => setWsName(e.target.value)}
                    placeholder="简称（如 量化策略）"
                    className="rounded-lg border px-2.5 py-1.5 outline-none"
                    style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                  />
                  <input
                    value={wsPath}
                    onChange={(e) => setWsPath(e.target.value)}
                    placeholder="文件夹完整路径，如 C:\Users\你的用户名\Desktop\项目"
                    className="col-span-2 rounded-lg border px-2.5 py-1.5 outline-none"
                    style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                  />
                </div>
                <button
                  type="submit"
                  disabled={busy || !wsPath.trim()}
                  className="px-3.5 py-1.5 rounded-lg font-medium cursor-pointer disabled:opacity-40"
                  style={{ background: '#1f6feb', color: '#fff' }}
                >
                  保存目录
                </button>
              </form>

              <div className="space-y-2">
                {(data?.workspaces ?? []).length === 0 ? (
                  <div className="text-center py-6" style={{ color: 'var(--muted)' }}>
                    还没有登记常用目录，添加后在「+ 新建对话」里可以一键选择。
                  </div>
                ) : (
                  (data?.workspaces ?? []).map((ws) => (
                    <div
                      key={ws.workspaceId}
                      className="rounded-xl border px-3.5 py-2.5 flex items-center justify-between gap-2"
                      style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
                    >
                      <div className="min-w-0">
                        <div className="font-medium truncate">{ws.name}</div>
                        <div className="text-[11px] font-mono-cn truncate" style={{ color: 'var(--muted)' }}>
                          {ws.repoPath}
                        </div>
                      </div>
                      <button
                        disabled={busy}
                        onClick={() => void handleRemoveWorkspace(ws.workspaceId)}
                        className="p-1.5 rounded hover:opacity-80 cursor-pointer shrink-0"
                        style={{ color: 'var(--fail)' }}
                        title="移除目录"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {tab === 'api' && (
            <form onSubmit={(e) => void handleSaveApi(e)} className="space-y-3">
              <div className="rounded-xl border p-3 text-[11px] leading-5" style={{ background: 'rgba(88,166,255,0.08)', borderColor: 'var(--border)', color: 'var(--muted)' }}>
                💡 你的置顶主脑默认直接复用 DeepSeek Harness 账号（<code className="font-mono-cn">deepseek-flash</code>），<strong>无需填写这里也能完整使用</strong>。仅当你需要额外把裸 API 模型当成独立 AI 参与互聊时，才需要填写下方 Key。
              </div>

              <label className="block space-y-1">
                <span style={{ color: 'var(--muted)' }}>接口地址（兼容 DeepSeek / OpenAI）</span>
                <input
                  value={apiBaseUrl}
                  onChange={(e) => setApiBaseUrl(e.target.value)}
                  className="w-full rounded-lg border px-3 py-2 outline-none"
                  style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
                />
              </label>

              <div className="grid grid-cols-2 gap-2">
                <label className="block space-y-1">
                  <span style={{ color: 'var(--muted)' }}>备用主脑模型名</span>
                  <input
                    value={brainModel}
                    onChange={(e) => setBrainModel(e.target.value)}
                    className="w-full rounded-lg border px-3 py-2 outline-none"
                    style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
                  />
                </label>
                <label className="block space-y-1">
                  <span style={{ color: 'var(--muted)' }}>裸 API 工兵模型名</span>
                  <input
                    value={workerApiModel}
                    onChange={(e) => setWorkerApiModel(e.target.value)}
                    className="w-full rounded-lg border px-3 py-2 outline-none"
                    style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
                  />
                </label>
              </div>

              <label className="block space-y-1">
                <span style={{ color: 'var(--muted)' }}>
                  API Key（当前：{data?.hasApiKey ? data.apiKeyMasked : '未填写'}）
                </span>
                <input
                  type="password"
                  value={apiKeyInput}
                  onChange={(e) => setApiKeyInput(e.target.value)}
                  placeholder="留空则保持不变；输入新 Key 覆盖保存"
                  className="w-full rounded-lg border px-3 py-2 outline-none"
                  style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
                />
              </label>

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={busy}
                  className="px-4 py-1.5 rounded-lg font-medium cursor-pointer disabled:opacity-40"
                  style={{ background: '#1f6feb', color: '#fff' }}
                >
                  保存配置
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}

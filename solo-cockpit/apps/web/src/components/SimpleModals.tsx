import { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  FileCode2,
  FileText,
  FolderPlus,
  Forward,
  MessageSquare,
  Paperclip,
  Plus,
  RefreshCw,
  Search,
  Users,
  X,
} from 'lucide-react';
import type {
  ExternalSessionSummary,
  ExternalToolKind,
  NodeRecord,
  RoomSquadPresetId,
  RoomTacticalRoleId,
  SessionArtifactItem,
} from '@cockpit/contracts';
import {
  SQUAD_PRESET_LIST,
  SQUAD_PRESETS,
  TACTICAL_ROLE_LIST,
  TACTICAL_ROLES,
  assignRolesForSquadPreset,
  getTacticalRoleMeta,
  inferDefaultTacticalRole,
} from '@cockpit/contracts/room-roles';
import { ToolBadge } from './ToolBadge.js';
import {
  createPathAttachment,
  formatBytes,
  readLocalFilesToAttachments,
  type MessageFileAttachment,
} from '../core/attachments.js';

const TOOL_OPTIONS: Array<{ id: ExternalToolKind; label: string; desc: string }> = [
  { id: 'dsh', label: 'DeepSeek Harness', desc: 'deepseek-flash 账号直连（需在 DSH 工作台内）' },
  { id: 'codex', label: 'Codex', desc: '本机 Codex 引擎（自动选默认模型）' },
  { id: 'antigravity', label: 'Antigravity (Anti)', desc: '本机 Antigravity 引擎（复用统一登录态）' },
  { id: 'workbuddy', label: 'WorkBuddy (WB)', desc: '本机腾讯 WorkBuddy 引擎（内置 CLI）' },
  { id: 'grok', label: 'Grok Build (ACP)', desc: '本机 Grok Build / Cursor Agent 引擎（推荐破局红队）' },
  { id: 'claude', label: 'Claude Code', desc: '本机 Claude Code 引擎' },
  { id: 'opencode', label: 'OpenCode', desc: '本机 OpenCode 引擎' },
];

export function NewChatModal({
  nodes,
  onClose,
  onCreate,
}: {
  nodes: NodeRecord[];
  onClose: () => void;
  onCreate: (opts: { nodeId: string; tool: ExternalToolKind; cwd: string; message: string }) => Promise<void>;
}) {
  const onlineNodes = nodes.filter((n) => n.status === 'online');
  const [nodeId, setNodeId] = useState(onlineNodes[0]?.nodeId ?? nodes[0]?.nodeId ?? 'local-win11');
  const [tool, setTool] = useState<ExternalToolKind>('codex');
  const [cwd, setCwd] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!message.trim()) return;
    setBusy(true);
    try {
      await onCreate({ nodeId, tool, cwd: cwd.trim(), message: message.trim() });
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div
        className="w-full max-w-md rounded-2xl border p-5 space-y-4 shadow-2xl"
        style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 font-semibold text-sm">
            <Plus className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            新建 AI 对话
          </div>
          <button onClick={onClose} className="p-1 cursor-pointer" style={{ color: 'var(--muted)' }}>
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="space-y-3 text-xs">
          <label className="block space-y-1">
            <span style={{ color: 'var(--muted)' }}>在哪台电脑上启动</span>
            <select
              value={nodeId}
              onChange={(e) => setNodeId(e.target.value)}
              className="w-full rounded-lg border px-2.5 py-2 outline-none"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
            >
              {(onlineNodes.length > 0 ? onlineNodes : nodes).map((n) => (
                <option key={n.nodeId} value={n.nodeId}>
                  {n.label} ({n.nodeId})
                </option>
              ))}
              {nodes.length === 0 && <option value="local-win11">本机主力 Win11 (local-win11)</option>}
            </select>
          </label>

          <div className="space-y-1">
            <span style={{ color: 'var(--muted)' }}>选择 AI 工具</span>
            <div className="grid grid-cols-2 gap-2">
              {TOOL_OPTIONS.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setTool(t.id)}
                  className="text-left p-2.5 rounded-lg border cursor-pointer"
                  style={{
                    background: tool === t.id ? 'rgba(88,166,255,0.14)' : 'var(--bg)',
                    borderColor: tool === t.id ? 'var(--accent)' : 'var(--border)',
                  }}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="font-medium">{t.label}</span>
                    <ToolBadge tool={t.id} size="xs" />
                  </div>
                  <div className="text-[10px] mt-0.5" style={{ color: 'var(--muted)' }}>
                    {t.desc}
                  </div>
                </button>
              ))}
            </div>
          </div>

          <label className="block space-y-1">
            <span style={{ color: 'var(--muted)' }}>工作文件夹路径（可选，不填则用默认目录）</span>
            <input
              value={cwd}
              onChange={(e) => setCwd(e.target.value)}
              placeholder="例如：C:\Users\你的用户名\Desktop\我的项目"
              className="w-full rounded-lg border px-2.5 py-2 outline-none"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
            />
            {(() => {
              const nodeWs = nodes.find((n) => n.nodeId === nodeId)?.workspaces ?? [];
              if (nodeWs.length === 0) return null;
              return (
                <div className="flex items-center gap-1.5 flex-wrap pt-1">
                  {nodeWs.map((w) => (
                    <button
                      key={w.workspaceId}
                      type="button"
                      onClick={() => setCwd(w.repoPath)}
                      className="px-2 py-0.5 rounded-full border text-[10px] cursor-pointer hover:opacity-90"
                      style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--accent)' }}
                    >
                      📁 {w.name}
                    </button>
                  ))}
                </div>
              );
            })()}
          </label>

          <label className="block space-y-1">
            <span style={{ color: 'var(--muted)' }}>第一句话（发给它开始干活）</span>
            <textarea
              rows={3}
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              placeholder="例如：帮我检查这个目录下的主要模块结构，给出优化建议…"
              className="w-full rounded-lg border px-2.5 py-2 outline-none resize-none"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
            />
          </label>
        </div>

        <div className="flex justify-end gap-2">
          <button
            onClick={onClose}
            className="px-3 py-1.5 rounded-lg border text-xs cursor-pointer"
            style={{ background: 'var(--panel-2)', borderColor: 'var(--border)' }}
          >
            取消
          </button>
          <button
            disabled={busy || !message.trim()}
            onClick={() => void submit()}
            className="px-4 py-1.5 rounded-lg text-xs font-medium cursor-pointer disabled:opacity-40"
            style={{ background: '#1f6feb', color: '#fff' }}
          >
            {busy ? '正在发送…' : '创建并发送'}
          </button>
        </div>
      </div>
    </div>
  );
}

export function ForwardModal({
  sourceLabel,
  sourceTool,
  previewText,
  availableArtifacts,
  sessions,
  nodes,
  onClose,
  onConfirm,
}: {
  sourceLabel: string;
  sourceTool?: ExternalToolKind;
  previewText: string;
  availableArtifacts?: SessionArtifactItem[];
  sessions: ExternalSessionSummary[];
  nodes: NodeRecord[];
  onClose: () => void;
  onConfirm: (target: {
    kind: 'master_brain' | 'session' | 'new_tool';
    nodeId: string;
    tool: ExternalToolKind;
    sessionId?: string;
    cwd?: string;
    instruction: string;
    attachments: MessageFileAttachment[];
  }) => Promise<void>;
}) {
  const [targetKey, setTargetKey] = useState<string>('__master_brain__');
  const [instruction, setInstruction] = useState('请阅读以下转发内容，帮我继续处理或给出评审意见：');
  const [attachments, setAttachments] = useState<MessageFileAttachment[]>([]);
  const [pathInput, setPathInput] = useState('');
  const [attachWarnings, setAttachWarnings] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const defaultNodeId = nodes.find((n) => n.status === 'online')?.nodeId ?? 'local-win11';
  const selectedSession = useMemo(
    () => (targetKey !== '__master_brain__' && !targetKey.startsWith('new:') ? sessions.find((s) => s.key === targetKey) : undefined),
    [targetKey, sessions]
  );

  const addPathFromInput = () => {
    const item = createPathAttachment(pathInput);
    if (!item) return;
    if (attachments.some((a) => a.path && a.path === item.path)) {
      setPathInput('');
      return;
    }
    if (attachments.length >= 5) {
      setAttachWarnings(['单次最多附带 5 个文件']);
      return;
    }
    setAttachments((prev) => [...prev, item]);
    setPathInput('');
    setAttachWarnings([]);
  };

  const toggleArtifactAttachment = (art: SessionArtifactItem) => {
    const exists = attachments.some((a) => a.path === art.path);
    if (exists) {
      setAttachments((prev) => prev.filter((a) => a.path !== art.path));
      return;
    }
    if (attachments.length >= 5) {
      setAttachWarnings(['单次最多附带 5 个文件']);
      return;
    }
    const item = createPathAttachment(art.path, art.name);
    if (item) {
      setAttachments((prev) => [...prev, item]);
      setAttachWarnings([]);
    }
  };

  const handlePickFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const res = await readLocalFilesToAttachments(files, attachments.length);
    if (res.attachments.length > 0) {
      setAttachments((prev) => [...prev, ...res.attachments]);
    }
    setAttachWarnings(res.warnings);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const submit = async () => {
    setBusy(true);
    try {
      if (targetKey === '__master_brain__') {
        await onConfirm({ kind: 'master_brain', nodeId: defaultNodeId, tool: 'dsh', instruction, attachments });
      } else if (targetKey.startsWith('new:')) {
        const tool = targetKey.slice(4) as ExternalToolKind;
        await onConfirm({ kind: 'new_tool', nodeId: defaultNodeId, tool, instruction, attachments });
      } else {
        const hit = sessions.find((s) => s.key === targetKey);
        if (!hit) return;
        await onConfirm({
          kind: 'session',
          nodeId: hit.nodeId,
          tool: hit.tool,
          sessionId: hit.sessionId,
          cwd: hit.cwd || undefined,
          instruction,
          attachments,
        });
      }
      onClose();
    } finally {
      setBusy(false);
    }
  };

  const recentArtifacts = useMemo(() => (availableArtifacts ?? []).slice(0, 8), [availableArtifacts]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div
        className="w-full max-w-lg rounded-2xl border p-5 space-y-4 shadow-2xl max-h-[88vh] flex flex-col"
        style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2 font-semibold text-sm">
            <Forward className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            转发内容与文件给其他会话
          </div>
          <button onClick={onClose} className="p-1 cursor-pointer" style={{ color: 'var(--muted)' }}>
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="space-y-3 text-xs overflow-y-auto pr-0.5 flex-1 min-h-0">
          <div className="rounded-lg border p-2.5 space-y-1" style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}>
            <div className="text-[11px] flex items-center gap-1.5" style={{ color: 'var(--muted)' }}>
              <span>来源：</span>
              {sourceTool && <ToolBadge tool={sourceTool} size="xs" />}
              <span className="truncate">{sourceLabel}</span>
            </div>
            <div className="line-clamp-3 whitespace-pre-wrap">{previewText.slice(0, 260)}</div>
          </div>

          <div className="space-y-1.5">
            <span style={{ color: 'var(--muted)' }}>转发给谁</span>
            <select
              value={targetKey}
              onChange={(e) => setTargetKey(e.target.value)}
              className="w-full rounded-lg border px-2.5 py-2 outline-none"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
            >
              <option value="__master_brain__">🧠 [DSH] 主脑 · DeepSeek Flash（独立总指挥会话）</option>
              <optgroup label="新建会话接收">
                <option value="new:codex">➕ [Codex] 新建 Codex 会话</option>
                <option value="new:antigravity">➕ [Anti] 新建 Antigravity 会话</option>
                <option value="new:workbuddy">➕ [WB] 新建 WorkBuddy 会话</option>
                <option value="new:grok">➕ [Grok] 新建 Grok Build 会话</option>
                <option value="new:claude">➕ [Claude] 新建 Claude Code 会话</option>
                <option value="new:opencode">➕ [OpenCode] 新建 OpenCode 会话</option>
              </optgroup>
              <optgroup label="已有会话（直接续聊）">
                {sessions.slice(0, 40).map((s) => (
                  <option key={s.key} value={s.key}>
                    [{TOOL_DOT[s.tool].short}] {s.title} ({s.nodeLabel})
                  </option>
                ))}
              </optgroup>
            </select>
            {selectedSession && (
              <div
                className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-[11px]"
                style={{ background: 'var(--panel-2)', borderColor: 'var(--border)' }}
              >
                <span style={{ color: 'var(--muted)' }}>目标确认：</span>
                <ToolBadge tool={selectedSession.tool} size="xs" />
                <span className="font-medium truncate">{selectedSession.title}</span>
                <span className="opacity-70 shrink-0">({selectedSession.nodeLabel})</span>
              </div>
            )}
          </div>

          {/* 附带文件区：支持一键勾选源会话产物 / 贴绝对路径（同机零耗直读）/ 选本地文本文件内联（跨机可见） */}
          <div
            className="rounded-xl border p-2.5 space-y-2"
            style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-medium" style={{ color: 'var(--text)' }}>
                <Paperclip className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
                附带文件（可选，最多 5 个）
              </span>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] font-medium cursor-pointer hover:opacity-90"
                style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--accent)' }}
              >
                <FileText className="w-3 h-3" />
                选择本地文件
              </button>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => void handlePickFiles(e.target.files)}
              />
            </div>

            {/* 手动粘贴同机绝对路径 */}
            <div className="flex items-center gap-1.5">
              <input
                value={pathInput}
                onChange={(e) => setPathInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addPathFromInput();
                  }
                }}
                placeholder="同机直接贴文件路径（大文件/图片/任意格式零耗时直读），回车添加"
                className="flex-1 rounded-lg border px-2.5 py-1.5 text-[11.5px] outline-none"
                style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
              />
              <button
                type="button"
                disabled={!pathInput.trim()}
                onClick={addPathFromInput}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-[11px] cursor-pointer disabled:opacity-40 shrink-0"
                style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--text)' }}
              >
                <FolderPlus className="w-3 h-3" />
                加路径
              </button>
            </div>

            {/* 源会话产物快速勾选 */}
            {recentArtifacts.length > 0 && (
              <div className="space-y-1">
                <div className="text-[10.5px]" style={{ color: 'var(--muted)' }}>
                  快捷勾选当前会话产物：
                </div>
                <div className="flex items-center gap-1.5 flex-wrap">
                  {recentArtifacts.map((art) => {
                    const picked = attachments.some((a) => a.path === art.path);
                    return (
                      <button
                        key={art.path}
                        type="button"
                        onClick={() => toggleArtifactAttachment(art)}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10.5px] cursor-pointer transition hover:opacity-90 max-w-[200px]"
                        style={{
                          background: picked ? 'rgba(88,166,255,0.16)' : 'var(--panel)',
                          borderColor: picked ? 'var(--accent)' : 'var(--border)',
                          color: picked ? 'var(--accent)' : 'var(--text)',
                        }}
                        title={art.path}
                      >
                        <FileCode2 className="w-3 h-3 shrink-0" />
                        <span className="truncate">{art.name}</span>
                        {picked && <Check className="w-3 h-3 shrink-0" />}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* 已选附件芯片 */}
            {attachments.length > 0 && (
              <div className="flex items-center gap-1.5 flex-wrap pt-1 border-t" style={{ borderColor: 'var(--border)' }}>
                {attachments.map((att) => (
                  <span
                    key={att.id}
                    className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-md border text-[11px] max-w-full"
                    style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--text)' }}
                    title={att.path || att.note || att.name}
                  >
                    <span
                      className="text-[9.5px] px-1 rounded font-medium shrink-0"
                      style={{
                        background: att.content ? 'rgba(45,164,78,0.16)' : att.path ? 'rgba(88,166,255,0.16)' : 'rgba(240,160,32,0.16)',
                        color: att.content ? '#2da44e' : att.path ? 'var(--accent)' : 'var(--appr)',
                      }}
                    >
                      {att.content ? '内联' : att.path ? '路径' : '提示'}
                    </span>
                    <span className="truncate max-w-[180px]">{att.name}</span>
                    {att.sizeBytes ? <span className="opacity-65 text-[10px]">{formatBytes(att.sizeBytes)}</span> : null}
                    <button
                      type="button"
                      onClick={() => setAttachments((prev) => prev.filter((x) => x.id !== att.id))}
                      className="p-0.5 rounded hover:opacity-75 cursor-pointer"
                      style={{ color: 'var(--muted)' }}
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            {attachWarnings.length > 0 && (
              <div className="text-[10.5px] leading-4" style={{ color: 'var(--appr)' }}>
                {attachWarnings.join('；')}
              </div>
            )}

            <div className="text-[10.5px] leading-4" style={{ color: 'var(--muted)' }}>
              同机传文件优先「勾选产物 / 贴绝对路径」（不占上下文、不限大小）；跨机传小文本/代码/MD/JSON（≤32KB）可点「选择本地文件」自动内联正文发送。
            </div>
          </div>

          <label className="block space-y-1">
            <span style={{ color: 'var(--muted)' }}>附带给对方的话</span>
            <textarea
              rows={2}
              value={instruction}
              onChange={(e) => setInstruction(e.target.value)}
              className="w-full rounded-lg border px-2.5 py-2 outline-none resize-none"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
            />
          </label>
        </div>

        <div className="flex justify-end gap-2 shrink-0 pt-1">
          <button
            onClick={onClose}
            className="px-3 py-1.5 rounded-lg border text-xs cursor-pointer"
            style={{ background: 'var(--panel-2)', borderColor: 'var(--border)' }}
          >
            取消
          </button>
          <button
            disabled={busy}
            onClick={() => void submit()}
            className="px-4 py-1.5 rounded-lg text-xs font-medium cursor-pointer disabled:opacity-40"
            style={{ background: '#1f6feb', color: '#fff' }}
          >
            {busy ? '正在转发…' : attachments.length > 0 ? `立即转发（含 ${attachments.length} 个文件）` : '立即转发'}
          </button>
        </div>
      </div>
    </div>
  );
}

export function SimpleDualChatModal({
  nodes,
  onClose,
  onStart,
}: {
  nodes: NodeRecord[];
  onClose: () => void;
  onStart: (opts: {
    topic: string;
    nodeA: string;
    profileA: string;
    labelA: string;
    nodeB: string;
    profileB: string;
    labelB: string;
    maxRounds: number;
  }) => Promise<void>;
}) {
  const online = nodes.filter((n) => n.status === 'online');
  const defaultNode = online[0]?.nodeId ?? 'local-win11';
  const [topic, setTopic] = useState('');
  const [nodeA, setNodeA] = useState(defaultNode);
  const [profileA, setProfileA] = useState('codex-app-server');
  const [nodeB, setNodeB] = useState(defaultNode);
  const [profileB, setProfileB] = useState('claude-headless');
  const [maxRounds, setMaxRounds] = useState(2);
  const [busy, setBusy] = useState(false);

  const profileChoices = (nid: string) => {
    const n = nodes.find((x) => x.nodeId === nid);
    const list = (n?.profiles ?? []).filter((p) => p.profileId !== 'hermes-acp');
    if (list.length > 0) return list;
    return [
      { profileId: 'codex-app-server', label: 'Codex' },
      { profileId: 'antigravity-acp', label: 'Antigravity (Anti)' },
      { profileId: 'workbuddy-headless', label: 'WorkBuddy (WB)' },
      { profileId: 'grok-build-acp', label: 'Grok Build (ACP)' },
      { profileId: 'claude-headless', label: 'Claude Code' },
      { profileId: 'opencode-acp', label: 'OpenCode' },
      { profileId: 'mock-harness', label: '模拟引擎 (0 Token)' },
    ];
  };

  const labelOf = (pid: string, side: '甲' | '乙') => {
    if (pid.includes('codex')) return `Codex (${side})`;
    if (pid.includes('antigravity') || pid.includes('agy')) return `Anti (${side})`;
    if (pid.includes('workbuddy')) return `WB (${side})`;
    if (pid.includes('grok') || pid.includes('cursor')) return `Grok (${side})`;
    if (pid.includes('claude')) return `Claude (${side})`;
    if (pid.includes('opencode')) return `OpenCode (${side})`;
    return `AI ${side}`;
  };

  const submit = async () => {
    if (!topic.trim()) return;
    setBusy(true);
    try {
      await onStart({
        topic: topic.trim(),
        nodeA,
        profileA,
        labelA: labelOf(profileA, '甲'),
        nodeB,
        profileB,
        labelB: labelOf(profileB, '乙'),
        maxRounds,
      });
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div
        className="w-full max-w-md rounded-2xl border p-5 space-y-4 shadow-2xl"
        style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 font-semibold text-sm">
            <MessageSquare className="w-4 h-4" style={{ color: '#a371f7' }} />
            让两个 AI 直接相互对话
          </div>
          <button onClick={onClose} className="p-1 cursor-pointer" style={{ color: 'var(--muted)' }}>
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="space-y-3 text-xs">
          <label className="block space-y-1">
            <span style={{ color: 'var(--muted)' }}>让他们讨论什么问题</span>
            <textarea
              rows={3}
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
              placeholder="例如：评审这套方案最容易出坑的地方，各自提 2 条修正并尽快达成一致"
              className="w-full rounded-lg border px-2.5 py-2 outline-none resize-none"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
            />
          </label>

          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1.5 rounded-lg border p-2.5" style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}>
              <div className="font-medium">AI 甲（先说）</div>
              <select
                value={nodeA}
                onChange={(e) => setNodeA(e.target.value)}
                className="w-full rounded border px-2 py-1"
                style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
              >
                {(online.length > 0 ? online : nodes).map((n) => (
                  <option key={n.nodeId} value={n.nodeId}>
                    {n.label}
                  </option>
                ))}
              </select>
              <select
                value={profileA}
                onChange={(e) => setProfileA(e.target.value)}
                className="w-full rounded border px-2 py-1"
                style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
              >
                {profileChoices(nodeA).map((p) => (
                  <option key={p.profileId} value={p.profileId}>
                    {p.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5 rounded-lg border p-2.5" style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}>
              <div className="font-medium">AI 乙（回应）</div>
              <select
                value={nodeB}
                onChange={(e) => setNodeB(e.target.value)}
                className="w-full rounded border px-2 py-1"
                style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
              >
                {(online.length > 0 ? online : nodes).map((n) => (
                  <option key={n.nodeId} value={n.nodeId}>
                    {n.label}
                  </option>
                ))}
              </select>
              <select
                value={profileB}
                onChange={(e) => setProfileB(e.target.value)}
                className="w-full rounded border px-2 py-1"
                style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
              >
                {profileChoices(nodeB).map((p) => (
                  <option key={p.profileId} value={p.profileId}>
                    {p.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <label className="flex items-center justify-between">
            <span style={{ color: 'var(--muted)' }}>最多互聊几轮（达成一致会提前自动停止省 Token）</span>
            <select
              value={maxRounds}
              onChange={(e) => setMaxRounds(Number(e.target.value))}
              className="rounded border px-2 py-1"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
            >
              <option value={2}>2 轮（推荐最省）</option>
              <option value={3}>3 轮</option>
              <option value={4}>4 轮</option>
            </select>
          </label>
        </div>

        <div className="flex justify-end gap-2">
          <button
            onClick={onClose}
            className="px-3 py-1.5 rounded-lg border text-xs cursor-pointer"
            style={{ background: 'var(--panel-2)', borderColor: 'var(--border)' }}
          >
            取消
          </button>
          <button
            disabled={busy || !topic.trim()}
            onClick={() => void submit()}
            className="px-4 py-1.5 rounded-lg text-xs font-medium cursor-pointer disabled:opacity-40"
            style={{ background: '#8957e5', color: '#fff' }}
          >
            {busy ? '正在拉群…' : '开始自动互聊'}
          </button>
        </div>
      </div>
    </div>
  );
}

export interface GroupMemberDraft {
  id: string;
  nodeId: string;
  tool: ExternalToolKind;
  sessionId?: string;
  cwd?: string;
  sessionTitle?: string;
  roleLabel: string;
  tacticalRole?: RoomTacticalRoleId;
  roleBrief?: string;
  model?: string;
  reasoningEffort?: string;
  writerLocked?: boolean;
  sourceStore?: 'app' | 'cli';
  isRunning?: boolean;
}

const TOOL_DOT: Record<ExternalToolKind, { short: string; color: string }> = {
  codex: { short: 'Codex', color: '#3fb950' },
  chatgpt: { short: 'ChatGPT', color: '#10a37f' },
  antigravity: { short: 'Anti', color: '#06b6d4' },
  workbuddy: { short: 'WB', color: '#ec4899' },
  grok: { short: 'Grok', color: '#f97316' },
  dsh: { short: 'DSH', color: '#a371f7' },
  claude: { short: 'Claude', color: '#f0a020' },
  opencode: { short: 'OpenCode', color: '#58a6ff' },
};

/** 升级版 AI 讨论组（群聊）建群弹窗：支持直接拉左侧已有真实会话进群（保留原模型与原对话直连）+ 临时新加 AI 成员（2~5 人） */
export function CreateGroupChatModal({
  nodes,
  sessions,
  initialDraft,
  onClose,
  onRefreshSessions,
  onCreate,
}: {
  nodes: NodeRecord[];
  sessions: ExternalSessionSummary[];
  initialDraft?: {
    sourceRoomId?: string;
    topic?: string;
    squadPreset?: RoomSquadPresetId;
    maxRounds?: number;
    members?: GroupMemberDraft[];
  } | null;
  onClose: () => void;
  onRefreshSessions?: () => Promise<void>;
  onCreate: (opts: {
    topic: string;
    squadPreset?: RoomSquadPresetId;
    maxRounds: number;
    allowFallback: boolean;
    members: Array<{
      nodeId: string;
      tool: ExternalToolKind;
      sessionId?: string;
      cwd?: string;
      sessionTitle?: string;
      roleLabel: string;
      tacticalRole?: RoomTacticalRoleId;
      roleBrief?: string;
      model?: string;
      reasoningEffort?: string;
    }>;
  }) => Promise<void>;
}) {
  const online = nodes.filter((n) => n.status === 'online');
  const defaultNode = online[0]?.nodeId ?? nodes[0]?.nodeId ?? 'local-win11';

  const [topic, setTopic] = useState(initialDraft?.topic ?? '');
  const [squadPreset, setSquadPreset] = useState<RoomSquadPresetId>(
    initialDraft?.squadPreset ?? (initialDraft?.sourceRoomId ? 'free_chat' : 'breakthrough_debate')
  );
  const [maxRounds, setMaxRounds] = useState(initialDraft?.maxRounds ?? 10);
  const [allowFallback, setAllowFallback] = useState(true);
  const [members, setMembers] = useState<GroupMemberDraft[]>(initialDraft?.members ?? []);
  const [tab, setTab] = useState<'existing' | 'new'>('existing');
  const [q, setQ] = useState('');
  const [refreshingLocks, setRefreshingLocks] = useState(false);

  // 实时用最新 sessions 同步已选成员的锁定态与存储状态（在桌面端切离对话后点击重新检测立刻变绿）
  const liveMembers = useMemo(
    () =>
      members.map((m) => {
        if (!m.sessionId) return m;
        const latest = sessions.find((s) => s.tool === m.tool && s.sessionId === m.sessionId);
        if (!latest) return m;
        return {
          ...m,
          writerLocked: latest.writerLocked,
          sourceStore: latest.sourceStore,
          model: latest.model || m.model,
          reasoningEffort: latest.reasoningEffort || m.reasoningEffort,
        };
      }),
    [members, sessions]
  );
  const lockedCodexMembers = useMemo(
    () => liveMembers.filter((m) => m.tool === 'codex' && m.sessionId && m.writerLocked),
    [liveMembers]
  );
  const isolatedAgyMembers = useMemo(
    () => liveMembers.filter((m) => m.tool === 'antigravity' && m.sessionId && m.sourceStore === 'app'),
    [liveMembers]
  );

  // 临时新增成员表单
  const [newNodeId, setNewNodeId] = useState(defaultNode);
  const [newTool, setNewTool] = useState<ExternalToolKind>('codex');
  const [newRoleLabel, setNewRoleLabel] = useState('');
  const [newTacticalRole, setNewTacticalRole] = useState<RoomTacticalRoleId | 'auto'>('auto');
  const [busy, setBusy] = useState(false);

  const applySquadPreset = (presetId: RoomSquadPresetId) => {
    setSquadPreset(presetId);
    setMembers((prev) => assignRolesForSquadPreset(prev, presetId));
  };

  const moveMember = (idx: number, dir: -1 | 1) => {
    setMembers((prev) => {
      const target = idx + dir;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [item] = next.splice(idx, 1);
      next.splice(target, 0, item!);
      return next;
    });
  };

  const updateMemberRole = (id: string, tacticalRole: RoomTacticalRoleId) => {
    setMembers((prev) => prev.map((m) => (m.id === id ? { ...m, tacticalRole } : m)));
  };

  const selectableSessions = useMemo(() => {
    const query = q.trim().toLowerCase();
    return sessions
      .filter((s) => {
        if (!query) return true;
        return (
          s.title.toLowerCase().includes(query) ||
          (s.projectName ?? '').toLowerCase().includes(query) ||
          (s.model ?? '').toLowerCase().includes(query) ||
          s.tool.toLowerCase().includes(query)
        );
      })
      .slice(0, 40);
  }, [sessions, q]);

  const toggleExistingSession = (s: ExternalSessionSummary) => {
    const exists = members.some((m) => m.sessionId && m.sessionId === s.sessionId && m.tool === s.tool);
    if (exists) {
      setMembers((prev) => prev.filter((m) => !(m.sessionId === s.sessionId && m.tool === s.tool)));
      return;
    }
    if (members.length >= 5) return;
    const prefix = s.projectName ? `${s.projectName} · ` : '';
    const shortTitle = s.title.length > 14 ? `${s.title.slice(0, 14)}…` : s.title;
    const assignedRole = inferDefaultTacticalRole({
      tool: s.tool,
      model: s.model,
      preset: squadPreset,
      existingRoles: members.map((m) => m.tacticalRole),
    });
    setMembers((prev) => [
      ...prev,
      {
        id: `ex_${s.key}`,
        nodeId: s.nodeId,
        tool: s.tool,
        sessionId: s.sessionId,
        cwd: s.cwd,
        sessionTitle: s.title,
        roleLabel: `${prefix}${shortTitle}`,
        tacticalRole: assignedRole,
        model: s.model,
        reasoningEffort: s.reasoningEffort,
        writerLocked: s.writerLocked,
        sourceStore: s.sourceStore,
        isRunning: s.status === 'running',
      },
    ]);
  };

  const toggleQuickChatGpt = () => {
    const existing = members.find((m) => m.tool === 'chatgpt' && !m.sessionId);
    if (existing) {
      setMembers((prev) => prev.filter((m) => m.id !== existing.id));
      return;
    }
    if (members.length >= 5) return;
    const assignedRole = inferDefaultTacticalRole({
      tool: 'chatgpt',
      model: 'GPT-6.2',
      preset: squadPreset,
      existingRoles: members.map((m) => m.tacticalRole),
    });
    const roleMeta = getTacticalRoleMeta(assignedRole);
    const label =
      roleMeta && assignedRole !== 'general'
        ? `ChatGPT · ${roleMeta.shortLabel}`
        : 'ChatGPT (6.2 Extra High)';
    setMembers((prev) => [
      ...prev,
      {
        id: `chatgpt_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        nodeId: defaultNode,
        tool: 'chatgpt',
        roleLabel: label,
        tacticalRole: assignedRole,
        model: 'GPT-6.2',
        reasoningEffort: 'Extra High',
      },
    ]);
  };

  const addNewRoleMember = () => {
    if (members.length >= 5) return;
    const isChatGpt = newTool === 'chatgpt';
    const assignedRole =
      newTacticalRole === 'auto'
        ? inferDefaultTacticalRole({
            tool: newTool,
            model: isChatGpt ? 'GPT-6.2' : undefined,
            preset: squadPreset,
            existingRoles: members.map((m) => m.tacticalRole),
          })
        : newTacticalRole;
    const roleMeta = getTacticalRoleMeta(assignedRole);
    const label =
      newRoleLabel.trim() ||
      (roleMeta && assignedRole !== 'general'
        ? `${TOOL_DOT[newTool].short} · ${roleMeta.shortLabel}`
        : isChatGpt
          ? 'ChatGPT (6.2 Extra High)'
          : `${TOOL_DOT[newTool].short} 成员 ${members.length + 1}`);
    setMembers((prev) => [
      ...prev,
      {
        id: `new_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        nodeId: newNodeId,
        tool: newTool,
        roleLabel: label,
        tacticalRole: assignedRole,
        ...(isChatGpt ? { model: 'GPT-6.2', reasoningEffort: 'Extra High' } : {}),
      },
    ]);
    setNewRoleLabel('');
    setNewTacticalRole('auto');
  };

  const submit = async () => {
    if (!topic.trim() || members.length < 2) return;
    setBusy(true);
    try {
      await onCreate({
        topic: topic.trim(),
        squadPreset,
        maxRounds,
        allowFallback,
        members: members.map((m) => ({
          nodeId: m.nodeId,
          tool: m.tool,
          sessionId: m.sessionId,
          cwd: m.cwd,
          sessionTitle: m.sessionTitle,
          roleLabel: m.roleLabel,
          tacticalRole: m.tacticalRole,
          roleBrief: m.roleBrief,
          model: m.model,
          reasoningEffort: m.reasoningEffort,
        })),
      });
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4" onClick={onClose}>
      <div
        className="w-full max-w-xl rounded-2xl border p-5 space-y-4 shadow-2xl max-h-[88vh] flex flex-col"
        style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2 font-semibold text-sm">
            <Users className="w-4 h-4" style={{ color: '#8b5cf6' }} />
            <span>{initialDraft?.sourceRoomId ? '在本群添加话题' : '拉群并发起话题'}</span>
          </div>
          <button onClick={onClose} className="p-1 cursor-pointer" style={{ color: 'var(--muted)' }}>
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="space-y-3 text-xs overflow-y-auto pr-0.5 flex-1 min-h-0">
          {/* 讨论议题 */}
          <label className="block space-y-1">
            <span style={{ color: 'var(--muted)' }}>话题与目标</span>
            <textarea
              rows={2}
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
              placeholder="例如：评审这套方案最容易出坑的地方，结合各自项目上下文给出统一落地方案"
              className="w-full rounded-xl border px-3 py-2 outline-none resize-none leading-5"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
            />
          </label>

          {initialDraft?.sourceRoomId ? (
            <div className="rounded-xl border p-3 text-xs space-y-2" style={{ borderColor: 'var(--border)' }}>
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">沿用本群成员与战术角色</span>
                {squadPreset !== 'free_chat' && (
                  <span className="px-2 py-0.5 rounded-full text-[10.5px]" style={{ background: 'var(--panel-2)', color: 'var(--accent)' }}>
                    {SQUAD_PRESETS[squadPreset].label}
                  </span>
                )}
              </div>
              <div className="flex gap-2 flex-wrap">
                {members.map((m, idx) => {
                  const rm = getTacticalRoleMeta(m.tacticalRole);
                  return (
                    <span
                      key={m.id}
                      className="inline-flex items-center gap-1.5 px-2 py-1 rounded-lg border"
                      style={{ background: 'var(--panel-2)', borderColor: 'var(--border)' }}
                    >
                      <span className="text-[10.5px] opacity-70">{idx + 1}.</span>
                      <span>{m.roleLabel}</span>
                      {rm && rm.id !== 'general' && (
                        <span
                          className="px-1.5 py-0.2 rounded text-[10px] font-medium"
                          style={{ background: rm.bgColor, color: rm.color }}
                        >
                          {rm.emoji} {rm.shortLabel}
                        </span>
                      )}
                    </span>
                  );
                })}
              </div>
            </div>
          ) : (
            <>
              {/* 一键战术阵型模板（4 套预设，点击自动按顺位分配成员角色；DSH 主脑常驻场控不占 5 席） */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span style={{ color: 'var(--muted)' }}>
                    一键阵型模板（自动分配战术角色与发言纪律 · DSH 主脑常驻场控不占席）
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-1.5" data-testid="squad-preset-grid">
                  {SQUAD_PRESET_LIST.map((preset) => {
                    const activePreset = squadPreset === preset.id;
                    const previewSlots = preset.id === 'free_chat' ? [] : preset.slots.slice(0, preset.id === 'fast_review' ? 2 : 3);
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        data-testid={`squad-preset-${preset.id}`}
                        onClick={() => applySquadPreset(preset.id)}
                        className="text-left rounded-xl border px-2.5 py-2 transition cursor-pointer hover:opacity-95 space-y-1"
                        style={{
                          background: activePreset ? 'rgba(139,92,246,0.12)' : 'var(--bg)',
                          borderColor: activePreset ? '#8b5cf6' : 'var(--border)',
                          boxShadow: activePreset ? '0 0 0 1px rgba(139,92,246,0.35)' : undefined,
                        }}
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="font-semibold text-[12px]" style={{ color: 'var(--text)' }}>
                            {preset.label}
                          </span>
                          <span
                            className="text-[10px] px-1.5 py-0.2 rounded-full"
                            style={{
                              background: activePreset ? 'rgba(139,92,246,0.22)' : 'var(--panel-2)',
                              color: activePreset ? '#a78bfa' : 'var(--muted)',
                            }}
                          >
                            {preset.recommendedCount}
                          </span>
                        </div>
                        <div className="text-[10.5px] leading-4" style={{ color: 'var(--muted)' }}>
                          {preset.desc}
                        </div>
                        {previewSlots.length > 0 && (
                          <div className="flex items-center gap-1 flex-wrap pt-0.5">
                            {previewSlots.map((slotId, sIdx) => {
                              const rm = TACTICAL_ROLES[slotId];
                              return (
                                <span
                                  key={`${preset.id}-${slotId}`}
                                  className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded text-[10px]"
                                  style={{ background: rm.bgColor, color: rm.color }}
                                >
                                  {sIdx + 1}.{rm.emoji}
                                  {rm.shortLabel}
                                </span>
                              );
                            })}
                          </div>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 已选群成员（2~5 人，支持一键切角色与调整发言顺位） */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span style={{ color: 'var(--muted)' }}>
                    已拉进群的成员（{members.length}/5，至少选 2 位，按顺位发言，可随时改角色或调序）
                  </span>
                  {members.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setMembers([])}
                      className="text-[11px] hover:underline cursor-pointer"
                      style={{ color: 'var(--muted)' }}
                    >
                      清空重选
                    </button>
                  )}
                </div>
                {members.length === 0 ? (
                  <div
                    className="rounded-xl border border-dashed px-3 py-2.5 text-[11.5px]"
                    style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}
                  >
                    请在下方勾选至少 2 个已有会话，或临时新拉 AI 成员（选入后将按上方阵型自动分配战术角色）
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {liveMembers.map((m, idx) => {
                      const roleMeta = getTacticalRoleMeta(m.tacticalRole ?? 'general') ?? TACTICAL_ROLES.general;
                      return (
                        <div
                          key={m.id}
                          data-testid={`group-member-row-${idx}`}
                          className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl border text-[11.5px] flex-wrap"
                          style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--text)' }}
                        >
                          <div className="flex items-center gap-1.5 min-w-0 flex-1">
                            <span className="font-semibold text-[11px] w-4 shrink-0 text-center" style={{ color: 'var(--muted)' }}>
                              {idx + 1}.
                            </span>
                            <ToolBadge tool={m.tool} size="xs" />
                            <span className="font-medium truncate max-w-[165px]" title={m.roleLabel}>
                              {m.roleLabel}
                            </span>
                            {m.model && (
                              <span
                                className="text-[10px] px-1.5 py-0.2 rounded truncate max-w-[110px]"
                                style={{ background: 'var(--bg)', color: 'var(--muted)' }}
                              >
                                {m.model}
                              </span>
                            )}
                            {m.writerLocked ? (
                              <span
                                className="text-[10px] shrink-0"
                                style={{ color: 'var(--appr)' }}
                                title="该对话正在 Codex 桌面端打开占用；如要写回原对话，请先在 Codex 桌面端切到别的对话"
                              >
                                桌面占用
                              </span>
                            ) : m.sessionId && (m.tool === 'codex' || m.tool === 'antigravity') ? (
                              <span className="text-[10px] shrink-0" style={{ color: 'var(--run)' }}>
                                {m.tool === 'antigravity' && m.sourceStore === 'app' ? '桌面直连' : '可直连'}
                              </span>
                            ) : m.tool === 'workbuddy' ? (
                              <span className="text-[10px] shrink-0" style={{ color: 'var(--appr)' }}>
                                待手动取件
                              </span>
                            ) : null}
                          </div>

                          <div className="flex items-center gap-1 shrink-0">
                            <select
                              aria-label={`${m.roleLabel} 战术角色`}
                              data-testid={`group-member-role-${idx}`}
                              value={m.tacticalRole ?? 'general'}
                              onChange={(e) => updateMemberRole(m.id, e.target.value as RoomTacticalRoleId)}
                              title={roleMeta.summary}
                              className="rounded-lg border px-2 py-0.5 text-[11px] font-medium outline-none cursor-pointer"
                              style={{
                                background: roleMeta.bgColor,
                                borderColor: roleMeta.id === 'general' ? 'var(--border)' : roleMeta.color,
                                color: roleMeta.id === 'general' ? 'var(--text)' : roleMeta.color,
                              }}
                            >
                              {TACTICAL_ROLE_LIST.map((r) => (
                                <option
                                  key={r.id}
                                  value={r.id}
                                  style={{ background: 'var(--panel)', color: 'var(--text)' }}
                                >
                                  {r.emoji} {r.label}
                                </option>
                              ))}
                            </select>
                            <button
                              type="button"
                              disabled={idx === 0}
                              onClick={() => moveMember(idx, -1)}
                              className="p-1 rounded hover:opacity-80 disabled:opacity-25 cursor-pointer"
                              style={{ color: 'var(--muted)' }}
                              title="上移发言顺位"
                            >
                              <ArrowUp className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              disabled={idx === liveMembers.length - 1}
                              onClick={() => moveMember(idx, 1)}
                              className="p-1 rounded hover:opacity-80 disabled:opacity-25 cursor-pointer"
                              style={{ color: 'var(--muted)' }}
                              title="下移发言顺位"
                            >
                              <ArrowDown className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setMembers((prev) => prev.filter((x) => x.id !== m.id))}
                              className="p-1 rounded hover:opacity-75 cursor-pointer"
                              style={{ color: 'var(--muted)' }}
                              title="移出群聊"
                            >
                              <X className="w-3 h-3" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

            {/* Codex 桌面端占用实时预警 + 一键重检 */}
            {lockedCodexMembers.length > 0 && (
              <div
                className="rounded-xl border px-3 py-2 flex items-start justify-between gap-2 text-[11px] leading-4"
                style={{ background: 'rgba(240,160,32,0.1)', borderColor: 'rgba(240,160,32,0.38)', color: 'var(--appr)' }}
              >
                <div className="flex items-start gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  <span>
                    <strong>{lockedCodexMembers.map((m) => m.roleLabel).join('、')}</strong> 正开在 Codex 桌面端窗口中被锁定。
                    想<strong>直接写回原对话</strong>，只需现在去 Codex 桌面端随手切到任意别的对话，再点右侧重新检测即可变绿直连；若不切离，将通过官方 <code>thread/fork</code> 在同项目下无损分支出同模型正式会话。
                  </span>
                </div>
                {onRefreshSessions && (
                  <button
                    type="button"
                    disabled={refreshingLocks}
                    onClick={async () => {
                      setRefreshingLocks(true);
                      try {
                        await onRefreshSessions();
                      } finally {
                        setRefreshingLocks(false);
                      }
                    }}
                    className="shrink-0 inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] font-medium cursor-pointer hover:opacity-90 disabled:opacity-50"
                    style={{ background: 'var(--panel)', borderColor: 'rgba(240,160,32,0.5)', color: 'var(--text)' }}
                  >
                    <RefreshCw className={`w-3 h-3 ${refreshingLocks ? 'animate-spin' : ''}`} />
                    重新检测
                  </button>
                )}
              </div>
            )}

            {/* Antigravity 桌面原对话桥接说明 */}
            {isolatedAgyMembers.length > 0 && (
              <div
                className="rounded-xl border px-3 py-2 text-[11px] leading-4"
                style={{ background: 'rgba(63,185,80,0.08)', borderColor: 'rgba(63,185,80,0.28)', color: 'var(--muted)' }}
              >
                <strong style={{ color: 'var(--run)' }}>Anti 桌面原对话直连已就绪：</strong>
                将通过 Antigravity 2.0 官方 <code>Sidecar + agentapi + Stop Hook</code> 串行投递到桌面原会话窗口并自动回传最终回复（桌面窗口与 DSH 实时同步）。
              </div>
            )}

            {/* WorkBuddy 诚实边界与首位排席提示 */}
            {members.some((m) => m.tool === 'workbuddy') && (
              <div
                data-testid="create-room-wb-notice"
                className="rounded-xl border px-3 py-2 text-[11px] leading-4"
                style={{ background: 'rgba(240,160,32,0.09)', borderColor: 'rgba(240,160,32,0.38)', color: 'var(--appr)' }}
              >
                <strong>
                  {members[0]?.tool === 'workbuddy'
                    ? '提示：WorkBuddy 当前排在第 1 席（不会自动唤醒）：'
                    : 'WorkBuddy 成员当前采用「待手动取件 + 原日志核验」模式：'}
                </strong>
                <span style={{ color: 'var(--text)' }}>
                  {members[0]?.tool === 'workbuddy'
                    ? '建群后会直接停在「待 WB 手动取件」等待你把唤醒词贴给 WB 桌面原会话；建议先排 Codex / Anti 首位开场，或建群后点「复制手动唤醒词」。'
                    : '轮到 WB 时界面会显示「待 WB 手动取件」并附一键复制唤醒词，WB 回帖后自动刷新为「待核对」。'}
                </span>
              </div>
            )}

            {/* ChatGPT 聊天模式（GPT-6.2 · Extra High · 不扣 Codex 额度）说明 */}
            {members.some((m) => m.tool === 'chatgpt') && (
              <div
                data-testid="create-room-chatgpt-notice"
                className="rounded-xl border px-3 py-2 text-[11px] leading-4"
                style={{ background: 'rgba(16,163,127,0.09)', borderColor: 'rgba(16,163,127,0.38)', color: '#10a37f' }}
              >
                <strong>
                  {members[0]?.tool === 'chatgpt'
                    ? 'ChatGPT 聊天（GPT-6.2 · Extra High · 零 Codex 额度）当前排在第 1 席：'
                    : 'ChatGPT 聊天模式（GPT-6.2 · Extra High · 不计 Codex/Work 共享额度）：'}
                </strong>
                <span style={{ color: 'var(--text)' }}>
                  轮到它时会在群内弹出「复制本轮提示词 / 回填回复并继续」操作栏；请确认 ChatGPT 聊天窗口选择{' '}
                  <strong>GPT-6.2 · Extra High</strong>，回填回复后会自动唤醒下一位 AI 继续接力。
                </span>
              </div>
            )}
          </div>

          {/* 双标签选人区 */}
          <div className="rounded-xl border overflow-hidden" style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}>
            <div className="flex border-b text-[12px]" style={{ borderColor: 'var(--border)', background: 'var(--panel-2)' }}>
              <button
                type="button"
                onClick={() => setTab('existing')}
                className="flex-1 py-2 font-medium cursor-pointer transition"
                style={{
                  background: tab === 'existing' ? 'var(--panel)' : 'transparent',
                  color: tab === 'existing' ? 'var(--text)' : 'var(--muted)',
                }}
              >
                从已有会话拉进群（带原记忆）
              </button>
              <button
                type="button"
                onClick={() => setTab('new')}
                className="flex-1 py-2 font-medium cursor-pointer transition"
                style={{
                  background: tab === 'new' ? 'var(--panel)' : 'transparent',
                  color: tab === 'new' ? 'var(--text)' : 'var(--muted)',
                }}
              >
                + 临时新拉一位 AI 成员
              </button>
            </div>

            {tab === 'existing' ? (
              <div className="p-2.5 space-y-2">
                <div
                  className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border"
                  style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
                >
                  <Search className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--dim)' }} />
                  <input
                    value={q}
                    onChange={(e) => setQ(e.target.value)}
                    placeholder="搜索项目或会话标题…"
                    className="flex-1 bg-transparent text-xs outline-none"
                    style={{ color: 'var(--text)' }}
                  />
                </div>
                {(() => {
                  const pickedChatGpt = members.some((m) => m.tool === 'chatgpt' && !m.sessionId);
                  return (
                    <button
                      type="button"
                      data-testid="quick-add-chatgpt-chat"
                      onClick={toggleQuickChatGpt}
                      disabled={!pickedChatGpt && members.length >= 5}
                      className="w-full text-left px-2.5 py-2 rounded-lg border flex items-center justify-between gap-2 cursor-pointer transition disabled:opacity-45"
                      style={{
                        background: pickedChatGpt ? 'rgba(16,163,127,0.14)' : 'rgba(16,163,127,0.06)',
                        borderColor: pickedChatGpt ? 'rgba(16,163,127,0.6)' : 'rgba(16,163,127,0.28)',
                        color: 'var(--text)',
                      }}
                    >
                      <div className="flex items-center gap-2 min-w-0 flex-1">
                        <ToolBadge tool="chatgpt" size="xs" />
                        <span className="font-medium truncate">ChatGPT 聊天模式（不计 Codex 额度）</span>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <span
                          className="text-[10px] px-1.5 py-0.5 rounded font-medium"
                          style={{ background: 'rgba(16,163,127,0.16)', color: '#10a37f' }}
                        >
                          GPT-6.2 · Extra High
                        </span>
                        {pickedChatGpt ? (
                          <Check className="w-3.5 h-3.5" style={{ color: '#10a37f' }} />
                        ) : (
                          <span className="text-[10.5px] font-medium" style={{ color: '#10a37f' }}>
                            + 拉入
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })()}
                <div className="max-h-48 overflow-y-auto space-y-1">
                  {selectableSessions.length === 0 ? (
                    <div className="py-4 text-center text-[11.5px]" style={{ color: 'var(--muted)' }}>
                      没有匹配的已有会话，可切到右侧标签临时新拉 AI 成员
                    </div>
                  ) : (
                    selectableSessions.map((s) => {
                      const picked = members.some((m) => m.sessionId === s.sessionId && m.tool === s.tool);
                      return (
                        <button
                          key={s.key}
                          type="button"
                          onClick={() => toggleExistingSession(s)}
                          className="w-full text-left px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 cursor-pointer transition"
                          style={{
                            background: picked ? 'var(--active-item)' : 'transparent',
                            color: 'var(--text)',
                          }}
                        >
                          <div className="flex items-center gap-2 min-w-0 flex-1">
                            <ToolBadge tool={s.tool} size="xs" />
                            {s.projectName && (
                              <span
                                className="px-1.5 py-0.5 rounded text-[10px] shrink-0"
                                style={{ background: 'var(--panel-2)', color: 'var(--muted)' }}
                              >
                                {s.projectName}
                              </span>
                            )}
                            <span className="truncate">{s.title}</span>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            {s.model && (
                              <span
                                className="text-[10px] px-1.5 py-0.5 rounded max-w-[140px] truncate"
                                style={{ background: 'var(--panel-2)', color: 'var(--muted)' }}
                                title={`模型：${s.model}${s.reasoningEffort ? ` (${s.reasoningEffort})` : ''}`}
                              >
                                {s.model}
                                {s.reasoningEffort ? ` · ${s.reasoningEffort}` : ''}
                              </span>
                            )}
                            {s.tool === 'codex' && s.writerLocked && (
                              <span
                                className="text-[10px] px-1.5 py-0.5 rounded-full"
                                style={{ background: 'rgba(240,160,32,0.16)', color: 'var(--appr)' }}
                                title="该对话正在 Codex Desktop 窗口打开占用，需在桌面端切离它才能直接写回原对话"
                              >
                                桌面端占用中
                              </span>
                            )}
                            {s.tool === 'antigravity' && s.sourceStore === 'cli' && (
                              <span
                                className="text-[10px] px-1.5 py-0.5 rounded-full"
                                style={{ background: 'rgba(63,185,80,0.15)', color: 'var(--run)' }}
                                title="工作台/CLI 原生会话，支持 100% 原对话直连"
                              >
                                可直连
                              </span>
                            )}
                            {s.tool === 'antigravity' && s.sourceStore === 'app' && (
                              <span
                                className="text-[10px] px-1.5 py-0.5 rounded-full"
                                style={{ background: 'rgba(63,185,80,0.15)', color: 'var(--run)' }}
                                title="已接入 Antigravity 2.0 官方 Sidecar + Stop Hook 桥接，支持直连桌面原会话"
                              >
                                桌面直连
                              </span>
                            )}
                            {s.status === 'running' && (
                              <span className="text-[10px] px-1.5 py-0.5 rounded-full" style={{ background: 'var(--panel-2)', color: 'var(--appr)' }}>
                                运行中
                              </span>
                            )}
                            {picked && <Check className="w-3.5 h-3.5" style={{ color: 'var(--run)' }} />}
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            ) : (
              <div className="p-3 space-y-2.5">
                <div className="grid grid-cols-2 gap-2">
                  <label className="space-y-1">
                    <span style={{ color: 'var(--muted)' }}>所在电脑</span>
                    <select
                      value={newNodeId}
                      onChange={(e) => setNewNodeId(e.target.value)}
                      className="w-full rounded-lg border px-2 py-1.5"
                      style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                    >
                      {(online.length > 0 ? online : nodes).map((n) => (
                        <option key={n.nodeId} value={n.nodeId}>
                          {n.label}
                        </option>
                      ))}
                      {nodes.length === 0 && <option value="local-win11">本机主力 Win11</option>}
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span style={{ color: 'var(--muted)' }}>AI 工具</span>
                    <select
                      value={newTool}
                      onChange={(e) => setNewTool(e.target.value as ExternalToolKind)}
                      className="w-full rounded-lg border px-2 py-1.5"
                      style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                    >
                      <option value="codex">Codex</option>
                      <option value="chatgpt">ChatGPT 聊天 (GPT-6.2 · Extra High · 零额度)</option>
                      <option value="antigravity">Antigravity (Anti)</option>
                      <option value="workbuddy">WorkBuddy (WB)</option>
                      <option value="grok">Grok Build (ACP · 推荐破局红队)</option>
                      <option value="dsh">DeepSeek Harness (DeepSeek Flash)</option>
                      <option value="claude">Claude Code</option>
                      <option value="opencode">OpenCode</option>
                    </select>
                  </label>
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  <select
                    value={newTacticalRole}
                    onChange={(e) => setNewTacticalRole(e.target.value as RoomTacticalRoleId | 'auto')}
                    className="rounded-lg border px-2 py-1.5 text-xs"
                    style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                    title="为新成员指定战术角色"
                  >
                    <option value="auto">自动按阵型分配角色</option>
                    {TACTICAL_ROLE_LIST.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.emoji} {r.label}
                      </option>
                    ))}
                  </select>
                  <input
                    value={newRoleLabel}
                    onChange={(e) => setNewRoleLabel(e.target.value)}
                    placeholder="可选：自定义昵称（不填则自动用工具+角色名）"
                    className="flex-1 min-w-[160px] rounded-lg border px-2.5 py-1.5 outline-none"
                    style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                  />
                  <button
                    type="button"
                    disabled={members.length >= 5}
                    onClick={addNewRoleMember}
                    className="px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer disabled:opacity-40 shrink-0"
                    style={{ background: '#8b5cf6', color: '#fff' }}
                  >
                    + 加入群聊
                  </button>
                </div>
              </div>
            )}
          </div>

          </>)}
          <details className="space-y-2"><summary className="cursor-pointer" style={{ color: 'var(--muted)' }}>高级连接与讨论设置</summary>
          {/* 原对话直连策略与诚实说明 */}
          <div
            className="rounded-xl border px-3 py-2.5 space-y-1.5"
            style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
          >
            <label className="flex items-start gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={allowFallback}
                onChange={(e) => setAllowFallback(e.target.checked)}
                className="mt-0.5 accent-violet-500 cursor-pointer"
              />
              <span className="leading-4" style={{ color: 'var(--text)' }}>
                原对话被桌面端锁定或存储隔离时，自动用<strong>完全相同的模型与档位</strong>启动工作台热交接（关闭则严格仅写原对话）
              </span>
            </label>
            <p className="text-[11px] leading-4 pl-5" style={{ color: 'var(--muted)' }}>
              空闲的 Codex 对话与 Antigravity 桌面/工作台会话均将优先原对话直连（Anti 桌面会话通过官方 Sidecar + Stop Hook 写回桌面窗口）；仅当桌面端未运行或被占锁时才按此开关降级热交接。
            </p>
          </div>

          {/* 轮次上限 */}
          <label className="flex items-center justify-between pt-0.5">
            <span style={{ color: 'var(--muted)' }}>自动讨论轮次上限（达成一致自动停机省 Token，结束后随时可再加轮继续）</span>
            <select
              value={maxRounds}
              onChange={(e) => setMaxRounds(Number(e.target.value))}
              className="rounded-lg border px-2.5 py-1"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
            >
              <option value={2}>2 轮（最省）</option>
              <option value={3}>3 轮</option>
              <option value={4}>4 轮</option>
              <option value={6}>6 轮</option>
              <option value={8}>8 轮</option>
              <option value={10}>10 轮（推荐）</option>
              <option value={12}>12 轮</option>
              <option value={16}>16 轮</option>
              <option value={20}>20 轮（长讨论）</option>
            </select>
          </label>
          </details>
        </div>

        <div className="flex justify-end gap-2 shrink-0 pt-1">
          <button
            onClick={onClose}
            className="px-3 py-1.5 rounded-lg border text-xs cursor-pointer"
            style={{ background: 'var(--panel-2)', borderColor: 'var(--border)' }}
          >
            取消
          </button>
          <button
            disabled={busy || !topic.trim() || members.length < 2}
            onClick={() => void submit()}
            className="px-4 py-1.5 rounded-lg text-xs font-medium cursor-pointer disabled:opacity-40"
            style={{ background: '#8b5cf6', color: '#fff' }}
          >
            {busy ? '正在创建…' : initialDraft?.sourceRoomId ? '发起话题' : `拉群并讨论（${members.length} 位成员）`}
          </button>
        </div>
      </div>
    </div>
  );
}

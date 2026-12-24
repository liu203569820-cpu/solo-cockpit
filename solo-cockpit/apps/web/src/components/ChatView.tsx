import { useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Command,
  Copy,
  FileCode2,
  FileText,
  FolderPlus,
  Forward,
  Layers,
  ListTodo,
  Loader2,
  Paperclip,
  Plus,
  Shield,
  Sparkles,
  Terminal,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import type { ExternalChatMessage, ExternalChatToolItem, SessionDiffStats, SessionPlanState } from '@cockpit/contracts';
import { MarkdownBody, type MarkdownMediaContext } from './MarkdownBody.js';
import {
  createPathAttachment,
  formatAttachmentsBlock,
  formatBytes,
  readLocalFilesToAttachments,
  type MessageFileAttachment,
} from '../core/attachments.js';

export interface ChatSessionMeta {
  model?: string;
  reasoningEffort?: string;
  accessMode?: string;
  gitBranch?: string;
  status?: 'idle' | 'running' | 'needs_attention';
  diffStats?: SessionDiffStats;
  artifactCount?: number;
}

interface ChatViewProps {
  messages: ExternalChatMessage[];
  loading?: boolean;
  sending?: boolean;
  sendingHint?: string;
  placeholder: string;
  disabled?: boolean;
  quickPrompts?: string[];
  emptyTitle?: string;
  emptyDesc?: string;
  sessionMeta?: ChatSessionMeta;
  mediaContext?: MarkdownMediaContext;
  plan?: SessionPlanState;
  onOpenArtifacts?: () => void;
  onSend: (text: string) => Promise<void>;
  onForwardMessage?: (msg: ExternalChatMessage) => void;
}

function formatClock(ts: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function formatNumber(n: number): string {
  return n.toLocaleString('en-US');
}

function ActivityRow({
  item,
  expanded,
  onToggle,
}: {
  item: ExternalChatToolItem;
  expanded: boolean;
  onToggle: () => void;
}) {
  const kind = item.kind ?? 'tool';
  const hasDetail = Boolean(item.detail && item.detail.trim() && item.detail !== item.summary);

  const renderIcon = () => {
    if (item.running) {
      return <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" style={{ color: 'var(--accent)' }} />;
    }
    if (kind === 'command') {
      return <Terminal className="w-3.5 h-3.5 shrink-0 opacity-70" />;
    }
    if (kind === 'subagent') {
      return (
        <span className="inline-flex items-center gap-0.5 shrink-0" aria-hidden="true">
          <span className="w-2 h-2 rounded-full" style={{ background: '#60a5fa' }} />
          <span className="w-2 h-2 rounded-full" style={{ background: '#facc15' }} />
          <span className="w-2 h-2 rounded-full" style={{ background: '#34d399' }} />
        </span>
      );
    }
    if (kind === 'mcp') {
      return <Command className="w-3.5 h-3.5 shrink-0 opacity-70" />;
    }
    if (kind === 'file_change') {
      return <FileCode2 className="w-3.5 h-3.5 shrink-0 opacity-70" />;
    }
    if (kind === 'sleep') {
      return <Sparkles className="w-3.5 h-3.5 shrink-0 opacity-70" />;
    }
    return <Wrench className="w-3.5 h-3.5 shrink-0 opacity-70" />;
  };

  return (
    <div className="group/act">
      <button
        type="button"
        onClick={() => hasDetail && onToggle()}
        className={`w-full text-left flex items-center gap-2 py-0.5 text-[12.5px] leading-5 transition ${
          hasDetail ? 'cursor-pointer hover:opacity-100' : 'cursor-default'
        }`}
        style={{ color: item.running ? 'var(--text)' : 'var(--muted)' }}
        title={hasDetail ? '点击展开或收起详情' : undefined}
      >
        {renderIcon()}
        <span className="truncate flex-1 min-w-0">
          {kind === 'subagent' ? (
            <span>{item.summary}</span>
          ) : kind === 'mcp' || kind === 'file_change' ? (
            <span>{item.summary}</span>
          ) : (
            <>
              <span className={item.running ? 'font-medium' : ''}>{item.name}</span>{' '}
              <span className={kind === 'command' ? 'font-mono-cn text-[12px] opacity-85' : 'opacity-90'}>
                {item.summary}
              </span>
            </>
          )}
        </span>
        {hasDetail && (
          <span className="opacity-0 group-hover/act:opacity-70 shrink-0 transition">
            {expanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
          </span>
        )}
      </button>
      {expanded && item.detail && (
        <pre
          className="mt-1.5 mb-2 ml-5 p-2.5 rounded-lg border text-[11.5px] font-mono-cn whitespace-pre-wrap break-all overflow-x-auto max-h-60 overflow-y-auto"
          style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--muted)' }}
        >
          {item.detail}
        </pre>
      )}
    </div>
  );
}

export function ChatView({
  messages,
  loading,
  sending,
  sendingHint,
  placeholder,
  disabled,
  quickPrompts,
  emptyTitle,
  emptyDesc,
  sessionMeta,
  mediaContext,
  plan,
  onOpenArtifacts,
  onSend,
  onForwardMessage,
}: ChatViewProps) {
  const [input, setInput] = useState('');
  const [attachments, setAttachments] = useState<MessageFileAttachment[]>([]);
  const [showPathBar, setShowPathBar] = useState(false);
  const [pathDraft, setPathDraft] = useState('');
  const [attachTip, setAttachTip] = useState<string | null>(null);
  const [expandedMeta, setExpandedMeta] = useState<Set<string>>(new Set());
  const [planOpen, setPlanOpen] = useState(true);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const composingRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, sending]);

  const toggleMeta = (key: string) => {
    setExpandedMeta((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const copyMessage = (id: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedId(id);
      setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1500);
    });
  };

  const handlePickFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const res = await readLocalFilesToAttachments(files, attachments.length);
    if (res.attachments.length > 0) {
      setAttachments((prev) => [...prev, ...res.attachments]);
    }
    setAttachTip(res.warnings.length > 0 ? res.warnings.join('；') : null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleAddPath = () => {
    const item = createPathAttachment(pathDraft);
    if (!item) return;
    if (attachments.some((a) => a.path === item.path)) {
      setPathDraft('');
      return;
    }
    if (attachments.length >= 5) {
      setAttachTip('单次最多附带 5 个文件');
      return;
    }
    setAttachments((prev) => [...prev, item]);
    setPathDraft('');
    setShowPathBar(false);
    setAttachTip(null);
  };

  const doSend = async (overrideText?: string) => {
    const baseText = (overrideText ?? input).trim();
    const attBlock = !overrideText && attachments.length > 0 ? formatAttachmentsBlock(attachments) : '';
    const finalText = baseText && attBlock ? `${baseText}\n\n${attBlock}` : baseText || (attBlock ? `请查看以下附带文件：\n\n${attBlock}` : '');
    if (!finalText || sending || disabled) return;
    if (!overrideText) {
      setInput('');
      setAttachments([]);
      setAttachTip(null);
    }
    await onSend(finalText);
  };

  const diffStats = sessionMeta?.diffStats;
  const showDiffPill = Boolean(onOpenArtifacts && ((diffStats && diffStats.files > 0) || (sessionMeta?.artifactCount ?? 0) > 0));
  const hasPlan = Boolean(plan && (plan.steps.length > 0 || (plan.planArtifacts && plan.planArtifacts.length > 0) || plan.currentFocus));
  const doneStepsCount = plan ? plan.steps.filter((s) => s.status === 'done').length : 0;

  return (
    <div className="flex-1 flex flex-col min-h-0" style={{ background: 'var(--bg)' }}>
      {/* ==================== 置顶执行计划进度卡（实时还原 Anti 设定的计划步骤与文档） ==================== */}
      {hasPlan && plan && (
        <div
          data-testid="session-plan-card"
          className="px-4 sm:px-6 py-2 border-b shrink-0"
          style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
        >
          <div className="max-w-[820px] w-full mx-auto space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => setPlanOpen((v) => !v)}
                className="inline-flex items-center gap-1.5 text-[12px] font-semibold cursor-pointer hover:opacity-85 min-w-0"
                style={{ color: 'var(--text)' }}
              >
                {planOpen ? <ChevronDown className="w-3.5 h-3.5 shrink-0" /> : <ChevronRight className="w-3.5 h-3.5 shrink-0" />}
                <ListTodo className="w-3.5 h-3.5 shrink-0" style={{ color: '#06b6d4' }} />
                <span>
                  执行计划{plan.steps.length > 0 ? `（已完成 ${doneStepsCount}/${plan.steps.length}）` : ''}
                </span>
                {plan.currentFocus && (
                  <span className="font-normal text-[11.5px] truncate max-w-[320px]" style={{ color: 'var(--muted)' }}>
                    · 当前：{plan.currentFocus}
                  </span>
                )}
              </button>
              {plan.planArtifacts && plan.planArtifacts.length > 0 && onOpenArtifacts && (
                <button
                  type="button"
                  onClick={onOpenArtifacts}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] cursor-pointer hover:opacity-85 shrink-0"
                  style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--accent)' }}
                >
                  <FileText className="w-3 h-3" />
                  查看计划文档（{plan.planArtifacts.length}）
                </button>
              )}
            </div>
            {planOpen && plan.steps.length > 0 && (
              <div className="grid grid-cols-1 gap-1 pl-5 pb-0.5">
                {plan.steps.map((st, idx) => (
                  <div
                    key={`${idx}:${st.title}`}
                    className="flex items-center gap-2 text-[12px] leading-5"
                    style={{
                      color:
                        st.status === 'done'
                          ? 'var(--muted)'
                          : st.status === 'in_progress'
                            ? 'var(--text)'
                            : st.status === 'failed'
                              ? 'var(--fail)'
                              : 'var(--muted)',
                    }}
                  >
                    {st.status === 'done' ? (
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--run)' }} />
                    ) : st.status === 'in_progress' ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" style={{ color: 'var(--accent)' }} />
                    ) : st.status === 'failed' ? (
                      <XCircle className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--fail)' }} />
                    ) : (
                      <Circle className="w-3.5 h-3.5 shrink-0 opacity-50" />
                    )}
                    <span className={st.status === 'in_progress' ? 'font-medium' : st.status === 'done' ? 'line-through opacity-80' : ''}>
                      {st.title}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ==================== 聊天消息流（Codex 极简通透排版） ==================== */}
      <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-5">
        <div className="max-w-[820px] w-full mx-auto space-y-5">
          {loading && messages.length === 0 ? (
            <div className="py-24 flex items-center justify-center gap-2 text-xs" style={{ color: 'var(--muted)' }}>
              <Loader2 className="w-4 h-4 animate-spin" />
              正在读取最新对话记录…
            </div>
          ) : messages.length === 0 ? (
            <div className="py-24 flex flex-col items-center justify-center text-center max-w-md mx-auto gap-2">
              <div className="text-[15px] font-semibold">{emptyTitle ?? '开始对话'}</div>
              <div className="text-xs leading-6" style={{ color: 'var(--muted)' }}>
                {emptyDesc ?? '在下方输入消息，即可直接与该 AI 对话。'}
              </div>
            </div>
          ) : (
            messages.map((m) => {
              // 1. 上下文自动压缩单行
              if (m.kind === 'compaction') {
                return (
                  <div
                    key={m.id}
                    className="flex items-center gap-2 py-1 text-[12.5px]"
                    style={{ color: 'var(--muted)' }}
                  >
                    <Layers className="w-3.5 h-3.5 opacity-70 shrink-0" />
                    <span>{m.text || '上下文已自动压缩'}</span>
                  </div>
                );
              }

              // 2. 结构化单行活动流（命令 / 子代理 / MCP / 文件编辑 / 运行中）
              if (m.kind === 'activity' && m.tools && m.tools.length > 0) {
                return (
                  <div key={m.id} className="space-y-1.5 py-0.5">
                    {m.tools.map((tl, idx) => {
                      const k = `${m.id}:act:${idx}`;
                      return (
                        <ActivityRow
                          key={k}
                          item={tl}
                          expanded={expandedMeta.has(k)}
                          onToggle={() => toggleMeta(k)}
                        />
                      );
                    })}
                  </div>
                );
              }

              const isUser = m.role === 'user';

              // 3. 用户消息：居右浅蓝柔和气泡 + 清晰来源与时间标签（长群聊/派单 Prompt 默认清爽折叠防刷屏）
              if (isUser) {
                const isStructuredPrompt =
                  Boolean(m.sourceLabel && /讨论组|派单|主持|转发/.test(m.sourceLabel)) || m.text.length > 360;
                const userExpandKey = `${m.id}:user_full`;
                const isExpanded = !isStructuredPrompt || expandedMeta.has(userExpandKey);
                const displayBody = isExpanded ? m.text : `${m.text.slice(0, 220).trimEnd()}…`;
                const badgeText = m.sourceLabel || '你发送';
                const clock = formatClock(m.ts);
                return (
                  <div key={m.id} className="group flex flex-col items-end">
                    <div className="mb-1 px-1 flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--muted)' }}>
                      <span
                        className="px-1.5 py-0.2 rounded-full text-[10.5px] font-medium"
                        style={{
                          background:
                            badgeText.includes('派单') || badgeText.includes('控制台')
                              ? 'rgba(88,166,255,0.16)'
                              : badgeText.includes('讨论组')
                                ? 'rgba(139,92,246,0.16)'
                                : 'var(--panel-2)',
                          color:
                            badgeText.includes('派单') || badgeText.includes('控制台')
                              ? 'var(--accent)'
                              : badgeText.includes('讨论组')
                                ? '#8b5cf6'
                                : 'var(--muted)',
                        }}
                      >
                        {badgeText}
                      </span>
                      {clock && <span className="opacity-75">{clock}</span>}
                    </div>
                    <div
                      className="max-w-[80%] rounded-2xl px-4 py-3 text-[13.5px] leading-[1.68] whitespace-pre-wrap break-words"
                      style={{
                        background: 'var(--user-bubble)',
                        color: 'var(--user-bubble-text)',
                      }}
                    >
                      {displayBody}
                      {isStructuredPrompt && (
                        <div className="mt-1.5 pt-1 border-t" style={{ borderColor: 'rgba(128,128,128,0.22)' }}>
                          <button
                            type="button"
                            onClick={() => toggleMeta(userExpandKey)}
                            className="text-[11.5px] font-medium hover:underline cursor-pointer"
                            style={{ color: 'var(--accent)' }}
                          >
                            {isExpanded ? '收起完整消息' : `展开完整消息（共 ${m.text.length} 字）`}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              }

              // 4. AI 助手回复：干净无边框纯正文排版 + 可选极简思考/工具行
              const thoughtKey = `${m.id}:th`;
              return (
                <div key={m.id} className="group space-y-2">
                  {/* 可选折叠思考过程（极简轻灰单行） */}
                  {m.thoughts && (
                    <div>
                      <button
                        type="button"
                        onClick={() => toggleMeta(thoughtKey)}
                        className="inline-flex items-center gap-1.5 text-[12px] cursor-pointer hover:opacity-100 opacity-80"
                        style={{ color: 'var(--muted)' }}
                      >
                        {expandedMeta.has(thoughtKey) ? (
                          <ChevronDown className="w-3.5 h-3.5" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5" />
                        )}
                        <span>已思考</span>
                      </button>
                      {expandedMeta.has(thoughtKey) && (
                        <div
                          className="mt-1.5 ml-4 pl-3 border-l-2 text-[12px] leading-6 whitespace-pre-wrap break-words"
                          style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}
                        >
                          {m.thoughts}
                        </div>
                      )}
                    </div>
                  )}

                  {/* 内联工具调用（DSH / Claude / OpenCode 同样以极简单行呈现） */}
                  {m.tools && m.tools.length > 0 && (
                    <div className="space-y-1">
                      {m.tools.map((tl, idx) => {
                        const k = `${m.id}:inline:${idx}`;
                        return (
                          <ActivityRow
                            key={k}
                            item={tl}
                            expanded={expandedMeta.has(k)}
                            onToggle={() => toggleMeta(k)}
                          />
                        );
                      })}
                    </div>
                  )}

                  {/* 干净正文（无厚重卡片外框） */}
                  <div className="text-[14px] leading-[1.75] break-words" style={{ color: 'var(--text)' }}>
                    <MarkdownBody text={m.text} mediaContext={mediaContext} extraImages={m.images} />
                  </div>

                  {/* 悬停轻显微操作：时间 / 复制 / 转发 */}
                  <div
                    className="flex items-center gap-3 text-[11px] opacity-0 group-hover:opacity-100 transition pt-0.5"
                    style={{ color: 'var(--dim)' }}
                  >
                    <span>{formatClock(m.ts)}</span>
                    <button
                      type="button"
                      onClick={() => copyMessage(m.id, m.text)}
                      className="inline-flex items-center gap-1 hover:underline cursor-pointer"
                      style={{ color: 'var(--muted)' }}
                    >
                      {copiedId === m.id ? <Check className="w-3 h-3" style={{ color: 'var(--run)' }} /> : <Copy className="w-3 h-3" />}
                      {copiedId === m.id ? '已复制' : '复制'}
                    </button>
                    {onForwardMessage && (
                      <button
                        type="button"
                        onClick={() => onForwardMessage(m)}
                        className="inline-flex items-center gap-1 hover:underline cursor-pointer"
                        style={{ color: 'var(--accent)' }}
                        title="把这条回复转发给另一个 AI 会话或主脑"
                      >
                        <Forward className="w-3 h-3" />
                        转发
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}

          {sending && (
            <div className="flex items-center gap-2 py-1 text-[12.5px]" style={{ color: 'var(--muted)' }}>
              <Loader2 className="w-3.5 h-3.5 animate-spin" style={{ color: 'var(--accent)' }} />
              <span>{sendingHint ?? 'AI 正在思考并回复…'}</span>
            </div>
          )}
          <div ref={bottomRef} />
        </div>
      </div>

      {/* ==================== 底部区：改动文件胶囊 + Codex 风悬浮大圆角输入卡 ==================== */}
      <div className="px-4 sm:px-6 pb-4 pt-1 shrink-0" style={{ background: 'var(--bg)' }}>
        <div className="max-w-[820px] w-full mx-auto space-y-2.5">
          {/* 文件改动统计胶囊（如 "19 个文件已更改 +1,492 -72"） */}
          {showDiffPill && (
            <div className="flex justify-center">
              <button
                type="button"
                onClick={onOpenArtifacts}
                className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full border text-[12px] font-medium cursor-pointer transition hover:opacity-90 shadow-xs"
                style={{
                  background: 'var(--panel)',
                  borderColor: 'var(--border)',
                  color: 'var(--text)',
                }}
                title="点击查看本会话改动的全部文件与代码差异"
              >
                {diffStats && diffStats.files > 0 ? (
                  <>
                    <span>{diffStats.files} 个文件已更改</span>
                    {diffStats.added > 0 && (
                      <span className="font-mono-cn" style={{ color: 'var(--run)' }}>
                        +{formatNumber(diffStats.added)}
                      </span>
                    )}
                    {diffStats.removed > 0 && (
                      <span className="font-mono-cn" style={{ color: 'var(--fail)' }}>
                        -{formatNumber(diffStats.removed)}
                      </span>
                    )}
                  </>
                ) : (
                  <span>已产出 {sessionMeta?.artifactCount ?? 0} 个文件 · 点击预览</span>
                )}
              </button>
            </div>
          )}

          {/* 快捷提示胶囊（主脑常用） */}
          {quickPrompts && quickPrompts.length > 0 && (
            <div className="flex items-center gap-1.5 flex-wrap">
              {quickPrompts.map((q) => (
                <button
                  key={q}
                  type="button"
                  disabled={sending || disabled}
                  onClick={() => void doSend(q)}
                  className="px-3 py-1 rounded-full border text-[11.5px] cursor-pointer hover:opacity-85 disabled:opacity-40 transition"
                  style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--text)' }}
                >
                  {q}
                </button>
              ))}
            </div>
          )}

          {/* 大圆角悬浮输入卡（含附带文件芯片 + 左下权限与传文件按钮 + 右下模型/推理档位设定） */}
          <div
            className="rounded-2xl border shadow-xs transition"
            style={{
              background: 'var(--composer-bg)',
              borderColor: 'var(--border)',
            }}
          >
            {(attachments.length > 0 || showPathBar || attachTip) && (
              <div className="px-3.5 pt-2.5 pb-1 space-y-1.5 border-b" style={{ borderColor: 'var(--border)' }}>
                {attachments.length > 0 && (
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {attachments.map((att) => (
                      <span
                        key={att.id}
                        className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-md border text-[11px]"
                        style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--text)' }}
                        title={att.path || att.note || att.name}
                      >
                        <span
                          className="text-[9.5px] px-1 rounded font-medium"
                          style={{
                            background: att.content ? 'rgba(45,164,78,0.16)' : att.path ? 'rgba(88,166,255,0.16)' : 'rgba(240,160,32,0.16)',
                            color: att.content ? '#2da44e' : att.path ? 'var(--accent)' : 'var(--appr)',
                          }}
                        >
                          {att.content ? '内联' : att.path ? '路径' : '提示'}
                        </span>
                        <span className="truncate max-w-[180px]">{att.name}</span>
                        {att.sizeBytes ? <span className="text-[10px] opacity-65">{formatBytes(att.sizeBytes)}</span> : null}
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
                {showPathBar && (
                  <div className="flex items-center gap-1.5">
                    <input
                      value={pathDraft}
                      onChange={(e) => setPathDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleAddPath();
                        } else if (e.key === 'Escape') {
                          setShowPathBar(false);
                        }
                      }}
                      placeholder="粘贴本机文件绝对路径（如 C:\project\doc.md），回车添加"
                      className="flex-1 rounded-lg border px-2.5 py-1 text-[11.5px] outline-none"
                      style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                      autoFocus
                    />
                    <button
                      type="button"
                      disabled={!pathDraft.trim()}
                      onClick={handleAddPath}
                      className="px-2.5 py-1 rounded-lg text-[11px] font-medium cursor-pointer disabled:opacity-40"
                      style={{ background: 'var(--accent)', color: '#fff' }}
                    >
                      添加
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowPathBar(false)}
                      className="p-1 cursor-pointer"
                      style={{ color: 'var(--muted)' }}
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
                {attachTip && (
                  <div className="text-[11px]" style={{ color: 'var(--appr)' }}>
                    {attachTip}
                  </div>
                )}
              </div>
            )}

            <textarea
              rows={2}
              value={input}
              disabled={disabled || sending}
              onChange={(e) => setInput(e.target.value)}
              onCompositionStart={() => (composingRef.current = true)}
              onCompositionEnd={() => (composingRef.current = false)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
                  e.preventDefault();
                  void doSend();
                }
              }}
              placeholder={placeholder}
              className="w-full bg-transparent px-4 pt-3 pb-1.5 text-[13.5px] resize-none outline-none leading-6 disabled:opacity-50"
              style={{ color: 'var(--text)' }}
            />

            {/* 底部设定栏：左=权限模式 + 传文件 / 右=模型 + 推理档位 + 发送钮 */}
            <div className="px-3.5 pb-2.5 pt-1 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0 text-[12px]" style={{ color: 'var(--muted)' }}>
                {sessionMeta?.accessMode ? (
                  <span
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full font-medium"
                    style={{ background: 'var(--panel-2)', color: 'var(--text)' }}
                    title="从原软件拉取的当前会话权限设定"
                  >
                    <Plus className="w-3 h-3 opacity-70" />
                    {sessionMeta.accessMode}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 opacity-75">
                    <Shield className="w-3 h-3" />
                    默认权限
                  </span>
                )}
                <button
                  type="button"
                  disabled={disabled || sending}
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[11px] cursor-pointer hover:opacity-90 disabled:opacity-40"
                  style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--text)' }}
                  title="选择本地小文本/代码/MD/JSON文件随消息发送（支持跨电脑直读）"
                >
                  <Paperclip className="w-3 h-3" />
                  传文件
                </button>
                <button
                  type="button"
                  disabled={disabled || sending}
                  onClick={() => setShowPathBar((v) => !v)}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[11px] cursor-pointer hover:opacity-90 disabled:opacity-40"
                  style={{
                    background: showPathBar ? 'rgba(88,166,255,0.16)' : 'var(--panel-2)',
                    borderColor: showPathBar ? 'var(--accent)' : 'var(--border)',
                    color: showPathBar ? 'var(--accent)' : 'var(--muted)',
                  }}
                  title="粘贴本机文件绝对路径（同机不限文件大小与格式，省 Token）"
                >
                  <FolderPlus className="w-3 h-3" />
                  贴路径
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => void handlePickFiles(e.target.files)}
                />
                {sessionMeta?.gitBranch && (
                  <span className="truncate font-mono-cn text-[11px] opacity-75 hidden sm:inline" title={`Git 分支：${sessionMeta.gitBranch}`}>
                    {sessionMeta.gitBranch}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2.5 shrink-0">
                {(sessionMeta?.model || sessionMeta?.reasoningEffort) && (
                  <div
                    className="inline-flex items-center gap-1.5 text-[12px] select-none"
                    title="从原软件拉取的当前会话模型与推理档位设定"
                  >
                    {sessionMeta.model && (
                      <span className="font-medium" style={{ color: 'var(--text)' }}>
                        {sessionMeta.model}
                      </span>
                    )}
                    {sessionMeta.reasoningEffort && (
                      <span style={{ color: 'var(--dim)' }}>{sessionMeta.reasoningEffort}</span>
                    )}
                  </div>
                )}

                <button
                  type="button"
                  disabled={disabled || sending || (!input.trim() && attachments.length === 0)}
                  onClick={() => void doSend()}
                  className="w-8 h-8 rounded-full inline-flex items-center justify-center cursor-pointer disabled:opacity-35 transition"
                  style={{
                    background: sending || sessionMeta?.status === 'running' ? '#1d4ed8' : 'var(--text)',
                    color: 'var(--bg)',
                  }}
                  title="发送消息（Enter）"
                >
                  {sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <ArrowUp className="w-4 h-4" />}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

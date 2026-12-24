import { useCallback, useEffect, useRef, useState } from 'react';
import { Copy, ExternalLink, RefreshCw, X } from 'lucide-react';
import type { ExternalChatMessage, ExternalSessionDetail, ExternalSessionSummary, ExternalToolKind } from '@cockpit/contracts';
import { IS_DSH_EMBEDDED, fetchDshLiveSession, fetchSessionDetail, sendDshChat, sendToSession } from '../core/api.js';
import { ChatView } from './ChatView.js';
import { ToolBadge } from './ToolBadge.js';

const SPLIT_TOOL_SHORT: Record<ExternalToolKind, string> = {
  codex: 'Codex',
  chatgpt: 'ChatGPT',
  antigravity: 'Anti',
  workbuddy: 'WB',
  grok: 'Grok',
  dsh: 'DSH',
  claude: 'Claude',
  opencode: 'OpenCode',
};

export interface SplitSessionPaneProps {
  target: { nodeId: string; tool: ExternalToolKind; sessionId: string };
  sessions: ExternalSessionSummary[];
  drawerMode?: boolean;
  onChangeTarget: (next: { nodeId: string; tool: ExternalToolKind; sessionId: string }) => void;
  onClose: () => void;
  onForwardMessage: (sourceLabel: string, target: { nodeId: string; tool: ExternalToolKind; sessionId: string }, msg: ExternalChatMessage) => void;
  onRefreshSessions: () => void;
  onToast: (kind: 'ok' | 'err' | 'info' | 'warn', text: string) => void;
}

export function SplitSessionPane({
  target,
  sessions,
  drawerMode = false,
  onChangeTarget,
  onClose,
  onForwardMessage,
  onRefreshSessions,
  onToast,
}: SplitSessionPaneProps) {
  const [detail, setDetail] = useState<ExternalSessionDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const reqSeqRef = useRef(0);
  const silentInFlightRef = useRef(false);

  const load = useCallback(
    async (silent = false) => {
      if (silent && silentInFlightRef.current) return;
      if (silent) silentInFlightRef.current = true;
      const seq = ++reqSeqRef.current;
      if (!silent) setLoading(true);
      try {
        const d = await fetchSessionDetail(target.nodeId, target.tool, target.sessionId, 60);
        if (target.tool === 'dsh' && IS_DSH_EMBEDDED) {
          const live = await fetchDshLiveSession(target.sessionId);
          if (live.messages.length >= d.messages.length) d.messages = live.messages;
        }
        if (seq === reqSeqRef.current) setDetail(d);
      } catch (err) {
        if (!silent && seq === reqSeqRef.current) onToast('err', err instanceof Error ? err.message : '加载分屏会话失败');
      } finally {
        if (silent) silentInFlightRef.current = false;
        if (seq === reqSeqRef.current) setLoading(false);
      }
    },
    [target.nodeId, target.tool, target.sessionId, onToast]
  );

  useEffect(() => {
    setDetail(null);
    void load(false);
  }, [load]);

  // 右屏对照打开时，每 3 秒静默刷新一次，便于左侧群聊推进时右屏实时看到实际落盘的对话过程与工具步骤
  useEffect(() => {
    const t = setInterval(() => {
      if (document.visibilityState === 'visible' && !sending) {
        void load(true);
      }
    }, 3000);
    return () => clearInterval(t);
  }, [load, sending]);

  const handleSend = async (text: string) => {
    const optimistic: ExternalChatMessage = {
      id: `sp_u_${Date.now()}`,
      role: 'user',
      sourceLabel: '控制台发送',
      text,
      ts: Date.now(),
    };
    setDetail((prev) => (prev ? { ...prev, messages: [...prev.messages, optimistic] } : prev));
    setSending(true);
    try {
      if (target.tool === 'dsh') {
        await sendDshChat({ sessionId: target.sessionId, cwd: detail?.session.cwd, message: text });
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 1200));
          const live = await fetchDshLiveSession(target.sessionId);
          if (live.messages.length > 0) setDetail((prev) => (prev ? { ...prev, messages: live.messages } : prev));
          if (!live.isRunning && i >= 1) break;
        }
        await load(true);
      } else {
        const res = await sendToSession({
          nodeId: target.nodeId,
          tool: target.tool,
          sessionId: target.sessionId,
          cwd: detail?.session.cwd,
          message: text,
        });
        const replyMsg: ExternalChatMessage = {
          id: `sp_a_${Date.now()}`,
          role: 'assistant',
          text: res.reply,
          thoughts: res.thoughts,
          tools: res.tools,
          ts: Date.now(),
        };
        setDetail((prev) => (prev ? { ...prev, messages: [...prev.messages, replyMsg] } : prev));
        if (res.sessionId && res.sessionId !== target.sessionId) {
          onToast('warn', res.fallbackReason || '原对话暂不可直连，已切至同模型热交接会话');
          onChangeTarget({ nodeId: target.nodeId, tool: target.tool, sessionId: res.sessionId });
        } else {
          setTimeout(() => void load(true), 600);
        }
      }
      onRefreshSessions();
    } catch (err) {
      onToast('err', err instanceof Error ? err.message : '分屏发送失败');
    } finally {
      setSending(false);
    }
  };

  const currentKey = `${target.nodeId}:${target.tool}:${target.sessionId}`;
  const hasCurrentInList = sessions.some((s) => s.key === currentKey);

  return (
    <section
      data-testid="split-session-pane"
      data-drawer-mode={drawerMode ? 'overlay' : 'docked'}
      className={
        drawerMode
          ? 'w-full h-full min-w-0 min-h-0 flex flex-col border-l shadow-2xl'
          : 'w-[42%] max-w-[540px] min-w-[320px] shrink-0 min-h-0 flex flex-col border-l'
      }
      style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
    >
      <header
        className="h-12 px-3 border-b flex items-center justify-between gap-2 shrink-0"
        style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
      >
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <span className="text-[11px] px-1.5 py-0.5 rounded shrink-0" style={{ background: 'var(--panel-2)', color: 'var(--accent)' }}>
            右屏对照
          </span>
          <ToolBadge tool={target.tool} size="sm" />
          <select
            value={currentKey}
            onChange={(e) => {
              const hit = sessions.find((s) => s.key === e.target.value);
              if (hit) onChangeTarget({ nodeId: hit.nodeId, tool: hit.tool, sessionId: hit.sessionId });
            }}
            className="flex-1 min-w-0 rounded-lg border px-2 py-1 text-xs outline-none truncate"
            style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
          >
            {!hasCurrentInList && (
              <option value={currentKey}>
                [{SPLIT_TOOL_SHORT[target.tool]}] {detail?.session.title || target.sessionId.slice(0, 12)}
              </option>
            )}
            {sessions.map((s) => (
              <option key={s.key} value={s.key}>
                [{SPLIT_TOOL_SHORT[s.tool]}] {s.title} ({s.nodeLabel})
              </option>
            ))}
          </select>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {target.tool === 'antigravity' && (
            <a
              href="https://antigravity.google.com"
              target="_blank"
              rel="noreferrer"
              className="px-1.5 py-1 rounded border text-[10.5px] inline-flex items-center gap-1 hover:opacity-85 cursor-pointer"
              style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: '#06b6d4' }}
              title="在 Google Antigravity 官方图形网页 (win11-anti-cli) 中打开查看并继续 CLI 会话"
            >
              <ExternalLink className="w-3 h-3" />
              <span>官方网页</span>
            </a>
          )}
          {(target.tool === 'codex' || target.tool === 'antigravity') && (
            <button
              onClick={async () => {
                const cmd =
                  target.tool === 'antigravity'
                    ? `agy --conversation ${target.sessionId}`
                    : `codex resume ${target.sessionId}`;
                try {
                  await navigator.clipboard.writeText(cmd);
                  onToast('ok', `已复制官方接管命令：${cmd}`);
                } catch {
                  onToast('info', `官方接管命令：${cmd}`);
                }
              }}
              className="px-1.5 py-1 rounded border text-[10.5px] inline-flex items-center gap-1 hover:opacity-85 cursor-pointer"
              style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--muted)' }}
              title={
                target.tool === 'antigravity'
                  ? `复制终端接管命令：agy --conversation ${target.sessionId}`
                  : `复制终端接管命令：codex resume ${target.sessionId}`
              }
            >
              <Copy className="w-3 h-3" />
              <span>命令</span>
            </button>
          )}
          <button
            onClick={() => void load(false)}
            className="p-1.5 rounded hover:opacity-80 cursor-pointer"
            style={{ color: 'var(--muted)' }}
            title="刷新右侧分屏对话"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
          <button
            onClick={onClose}
            className="p-1.5 rounded hover:opacity-80 cursor-pointer"
            style={{ color: 'var(--muted)' }}
            title="关闭并排分屏"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </header>

      <ChatView
        messages={detail?.messages ?? []}
        mediaContext={{ nodeId: target.nodeId, cwd: detail?.session.cwd }}
        plan={detail?.plan}
        loading={loading}
        sending={sending}
        disabled={target.tool === 'dsh' && !IS_DSH_EMBEDDED}
        sessionMeta={
          detail
            ? {
                model: detail.session.model,
                reasoningEffort: detail.session.reasoningEffort,
                accessMode: detail.session.accessMode,
                gitBranch: detail.session.gitBranch,
                status: detail.session.status,
                diffStats: detail.session.diffStats,
                artifactCount: detail.artifacts.length,
              }
            : undefined
        }
        placeholder={`直接发消息给右侧对照会话 (${SPLIT_TOOL_SHORT[target.tool]})…`}
        onSend={handleSend}
        onForwardMessage={(m) =>
          onForwardMessage(`${SPLIT_TOOL_SHORT[target.tool]} · ${detail?.session.title ?? target.sessionId}`, target, m)
        }
      />
    </section>
  );
}

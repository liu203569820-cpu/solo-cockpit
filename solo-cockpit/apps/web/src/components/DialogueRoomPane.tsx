import { useRef, useState } from 'react';
import { CheckCircle2, Copy, Eye, Gavel, MessageSquare, Pause, Play, PlusCircle, Send, Zap } from 'lucide-react';
import { useCockpitStore } from '../state/store.js';
import { postRoomTurn, submitCommand } from '../core/api.js';

export function DialogueRoomPane({ roomId, onRefreshSnapshot }: { roomId: string; onRefreshSnapshot: () => Promise<void> }) {
  const { rooms, roomTurns, pushToast } = useCockpitStore();
  const room = rooms.find((r) => r.roomId === roomId);
  const turns = roomTurns.filter((t) => t.roomId === roomId).sort((a, b) => a.ts - b.ts);

  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [showRawIds, setShowRawIds] = useState<Set<string>>(new Set());
  const composingRef = useRef(false);

  if (!room) {
    return (
      <div className="h-full flex items-center justify-center text-xs" style={{ color: 'var(--muted)' }}>
        联调对话房已归档 ({roomId})
      </div>
    );
  }

  const ended = room.status === 'consensus' || room.status === 'closed' || room.status === 'escalated' || room.status === 'capped';

  const sendRoomAction = async (action: 'pause' | 'resume' | 'intervene' | 'converge' | 'extend', text?: string) => {
    setBusy(true);
    try {
      await submitCommand({
        kind: 'room.action',
        targetId: room.roomId,
        expectedRevision: room.revision,
        payload: {
          action,
          text,
          addRounds: action === 'extend' ? 2 : undefined,
        },
      });
      if (action === 'intervene') setInput('');
      pushToast('ok', `联调房动作已执行：${action}`);
      await onRefreshSnapshot();
    } catch (err) {
      pushToast('err', err instanceof Error ? err.message : '操作失败');
    } finally {
      setBusy(false);
    }
  };

  /** 推进一次结构化受控发言（零 Token 联调演示 / 协议收敛验证） */
  const stepSimulatedPeerTurn = async (signal: 'ASK_PEER' | 'AGREE' | 'ESCALATE') => {
    setBusy(true);
    try {
      const speaker =
        room.participants.find((p) => p.runId === room.activeSpeakerRunId) ?? room.participants[turns.length % room.participants.length]!;
      const rev = signal === 'ASK_PEER' && turns.length === 1 ? 'v2' : room.artifactRevision;
      const sampleText =
        signal === 'AGREE'
          ? `已核对版本 ${rev} 的契约与边界样例，avatarUrl 显式返回 null 且 finally 释放刷新锁，无遗留问题。`
          : signal === 'ESCALATE'
            ? `在版本 ${rev} 上对错误码兼容性存在原则分歧，建议由旗舰主脑或人工拍板。`
            : `请对方确认版本 ${rev} 中 refreshToken 并发失败时是否返回 401 并清理锁，已附样例 diff 片段。`;
      await postRoomTurn(room.roomId, {
        speakerRunId: speaker.runId,
        speakerLabel: speaker.roleLabel,
        nodeId: speaker.nodeId,
        artifactRevision: rev,
        content: sampleText,
        signal,
        openQuestion: signal === 'ASK_PEER' ? '并发失败是否统一返回 401？' : undefined,
      });
      await onRefreshSnapshot();
    } catch (err) {
      pushToast('err', err instanceof Error ? err.message : '推进发言失败');
    } finally {
      setBusy(false);
    }
  };

  const signalBadge = (sig: string) => {
    if (sig === 'AGREE') return { text: '✓ 已达成一致', bg: 'rgba(63,185,80,0.18)', color: 'var(--run)' };
    if (sig === 'ESCALATE') return { text: '⚡ 有分歧等你拍板', bg: 'rgba(240,160,32,0.2)', color: 'var(--appr)' };
    return { text: '↻ 请对方回应', bg: 'rgba(88,166,255,0.16)', color: 'var(--accent)' };
  };

  const statusText: Record<typeof room.status, string> = {
    active: '联调进行中',
    pause_pending: '暂停待生效',
    paused: '已暂停',
    consensus: '已达成共识',
    executing: '执行中（群内 @直通）',
    escalated: '待主脑/人工裁决',
    capped: '已达轮次上限',
    closed: '已结案',
  };

  const copySummaryToCommander = async () => {
    const lastTurn = turns[turns.length - 1];
    const snippet = lastTurn ? lastTurn.content.replace(/\s+/g, ' ').slice(0, 120) : '';
    const prompt = `用 solo_cockpit 查一下房间 ${room.roomId}（议题：${room.topic}，状态：${statusText[room.status]}）的完整记录与结论${snippet ? `，末轮要点：${snippet}` : ''}，并基于结论帮我推进下一步。`;
    try {
      await navigator.clipboard.writeText(prompt);
      pushToast('ok', '已复制指令，切回 DeepSeek Harness 聊天框粘贴即可继续指挥');
    } catch {
      pushToast('info', prompt);
    }
  };

  return (
    <div className="cockpit-pane-container">
      {/* 房头 */}
      <div className="px-3 py-2 border-b shrink-0 space-y-1.5" style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <MessageSquare className="w-4 h-4 shrink-0" style={{ color: 'var(--ask)' }} />
            <span className="font-semibold text-xs truncate">{room.topic}</span>
            <span className="px-1.5 rounded text-[11px] font-mono-cn" style={{ background: 'var(--panel-2)', color: 'var(--ask)' }}>
              {room.playbook} · {room.artifactRevision}
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={() => void copySummaryToCommander()}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[11px] cursor-pointer hover:opacity-90"
              style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--accent)' }}
              title="复制带房间号的指令，切回 DeepSeek Harness 聊天框粘贴即可让总司令接手推进"
            >
              <Copy className="w-3 h-3" />
              带回总司令
            </button>
            <span className="text-xs font-medium shrink-0" style={{ color: room.status === 'consensus' ? 'var(--run)' : 'var(--appr)' }}>
              {statusText[room.status]}
            </span>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 text-[11px]" style={{ color: 'var(--muted)' }}>
          <div className="flex items-center gap-1.5 flex-wrap">
            {room.participants.map((p) => (
              <span
                key={p.runId}
                className="px-1.5 py-0.5 rounded border"
                style={{
                  background: room.activeSpeakerRunId === p.runId ? 'rgba(163,113,247,0.18)' : 'var(--panel-2)',
                  borderColor: room.activeSpeakerRunId === p.runId ? 'var(--ask)' : 'var(--border)',
                  color: 'var(--text)',
                }}
              >
                {p.roleLabel} · {p.nodeId}
              </span>
            ))}
          </div>
          <div className="font-mono-cn shrink-0">
            第 {room.currentRound}/{room.maxRounds} 轮
            {room.budgetLimitUsd !== undefined && ` · $${room.spentUsd.toFixed(2)}/$${room.budgetLimitUsd.toFixed(2)}`}
          </div>
        </div>

        <div className="text-[11px]" style={{ color: 'var(--muted)' }}>
          议题问题：{room.question}
        </div>
      </div>

      {/* 发言时间线 */}
      <div className="flex-1 overflow-y-auto p-3 space-y-2.5">
        {turns.length === 0 ? (
          <div className="rounded-lg border p-4 text-center space-y-2" style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}>
            <div className="text-xs" style={{ color: 'var(--muted)' }}>
              受控联调房已开启，等待第 1 轮结构化发言（单发球权、产物版本绑定）。
            </div>
            <div className="flex items-center justify-center gap-2">
              <button
                disabled={busy}
                onClick={() => void stepSimulatedPeerTurn('ASK_PEER')}
                className="px-2.5 py-1 rounded text-xs cursor-pointer"
                style={{ background: '#1f6feb', color: '#fff' }}
              >
                演练首轮质疑 (ASK_PEER)
              </button>
              <button
                disabled={busy}
                onClick={() => void stepSimulatedPeerTurn('AGREE')}
                className="px-2.5 py-1 rounded text-xs cursor-pointer border"
                style={{ background: 'var(--panel-2)', borderColor: 'var(--run)', color: 'var(--run)' }}
              >
                演练同意此版 (AGREE)
              </button>
            </div>
          </div>
        ) : (
          turns.map((t) => {
            const sig = signalBadge(t.signal);
            const expandedRaw = showRawIds.has(t.turnId);
            return (
              <div
                key={t.turnId}
                className="rounded-lg border-l-3 border p-2.5 space-y-1.5"
                style={{
                  background: 'var(--panel)',
                  borderColor: 'var(--border)',
                  borderLeftColor: t.nodeId === 'hub' ? 'var(--appr)' : 'var(--ask)',
                }}
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <div className="flex items-center gap-1.5">
                    <span className="font-semibold">{t.speakerLabel}</span>
                    <span className="text-[11px] font-mono-cn" style={{ color: 'var(--muted)' }}>
                      ({t.nodeId} · 第{t.round}轮 · {t.artifactRevision})
                    </span>
                  </div>
                  <span className="px-1.5 py-0.5 rounded text-[11px] font-medium" style={{ background: sig.bg, color: sig.color }}>
                    {sig.text}
                  </span>
                </div>

                <div className="text-xs whitespace-pre-wrap leading-relaxed">
                  {t.compressedContent && !expandedRaw ? t.compressedContent : t.content}
                </div>

                {t.openQuestion && (
                  <div className="text-[11px] px-2 py-1 rounded" style={{ background: 'var(--panel-2)', color: 'var(--accent)' }}>
                    待答问题：{t.openQuestion}
                  </div>
                )}

                {t.compressedContent && (
                  <button
                    onClick={() =>
                      setShowRawIds((prev) => {
                        const next = new Set(prev);
                        if (next.has(t.turnId)) next.delete(t.turnId);
                        else next.add(t.turnId);
                        return next;
                      })
                    }
                    className="text-[11px] inline-flex items-center gap-1 cursor-pointer"
                    style={{ color: 'var(--muted)' }}
                  >
                    <Eye className="w-3 h-3" />
                    {expandedRaw ? '切回规则压缩转发内容' : `查看脱敏原文（压缩来源：${t.compressionSource}）`}
                  </button>
                )}
              </div>
            );
          })
        )}

        {room.conclusion && (
          <div
            className="rounded-lg border p-3 text-xs space-y-1"
            style={{
              background: room.status === 'consensus' ? 'rgba(63,185,80,0.1)' : 'rgba(240,160,32,0.12)',
              borderColor: room.status === 'consensus' ? 'var(--run)' : 'var(--appr)',
            }}
          >
            <div className="font-semibold flex items-center gap-1.5">
              {room.status === 'consensus' ? <CheckCircle2 className="w-4 h-4" /> : <Gavel className="w-4 h-4" />}
              结案 / 裁决纪要
            </div>
            <div>{room.conclusion}</div>
            {room.dissentNotes.length > 0 && (
              <ul className="list-disc pl-4 text-[11px]" style={{ color: 'var(--muted)' }}>
                {room.dissentNotes.map((d, idx) => (
                  <li key={idx}>{d}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      {/* 底部控制条与人类插话 */}
      <div className="p-2 border-t space-y-1.5 shrink-0" style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}>
        <div className="flex items-center gap-1.5 flex-wrap">
          {room.status === 'active' ? (
            <>
              <button
                disabled={busy}
                onClick={() => void sendRoomAction('pause')}
                className="px-2 py-1 rounded border text-xs inline-flex items-center gap-1 cursor-pointer"
                style={{ background: 'var(--panel-2)', borderColor: 'var(--border)' }}
              >
                <Pause className="w-3 h-3" />
                暂停下一轮
              </button>
              <button
                disabled={busy}
                onClick={() => void stepSimulatedPeerTurn('ASK_PEER')}
                className="px-2 py-1 rounded border text-xs cursor-pointer"
                style={{ background: 'var(--panel-2)', borderColor: 'var(--accent)', color: 'var(--accent)' }}
              >
                下一发言(质疑)
              </button>
              <button
                disabled={busy}
                onClick={() => void stepSimulatedPeerTurn('AGREE')}
                className="px-2 py-1 rounded border text-xs cursor-pointer"
                style={{ background: 'var(--panel-2)', borderColor: 'var(--run)', color: 'var(--run)' }}
              >
                下一发言(同意)
              </button>
              <button
                disabled={busy}
                onClick={() => void stepSimulatedPeerTurn('ESCALATE')}
                className="px-2 py-1 rounded border text-xs cursor-pointer"
                style={{ background: 'var(--panel-2)', borderColor: 'var(--appr)', color: 'var(--appr)' }}
              >
                <Zap className="w-3 h-3 inline mr-0.5" />
                升级分歧
              </button>
            </>
          ) : room.status === 'paused' ? (
            <button
              disabled={busy}
              onClick={() => void sendRoomAction('resume')}
              className="px-2 py-1 rounded border text-xs inline-flex items-center gap-1 cursor-pointer"
              style={{ background: 'var(--panel-2)', borderColor: 'var(--run)', color: 'var(--run)' }}
            >
              <Play className="w-3 h-3" />
              恢复联调
            </button>
          ) : null}

          {!ended && (
            <button
              disabled={busy}
              onClick={() => void sendRoomAction('converge')}
              className="px-2 py-1 rounded border text-xs cursor-pointer"
              style={{ background: 'var(--panel-2)', borderColor: 'var(--appr)', color: 'var(--appr)' }}
            >
              提请收敛结案
            </button>
          )}
          {(room.status === 'capped' || room.status === 'paused') && (
            <button
              disabled={busy}
              onClick={() => void sendRoomAction('extend')}
              className="px-2 py-1 rounded border text-xs inline-flex items-center gap-1 cursor-pointer"
              style={{ background: 'var(--panel-2)', borderColor: 'var(--accent)', color: 'var(--accent)' }}
            >
              <PlusCircle className="w-3 h-3" />
              +2 轮延期
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          <input
            value={input}
            disabled={ended || busy}
            onChange={(e) => setInput(e.target.value)}
            onCompositionStart={() => (composingRef.current = true)}
            onCompositionEnd={() => (composingRef.current = false)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
                e.preventDefault();
                if (input.trim()) void sendRoomAction('intervene', input.trim());
              }
            }}
            placeholder={ended ? '房间已结束，记录只读保留' : '我来说一句（最高裁决权，回车注入本轮）…'}
            className="flex-1 rounded-lg border px-2.5 py-1.5 text-xs outline-none disabled:opacity-50"
            style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
          />
          <button
            disabled={ended || busy || !input.trim()}
            onClick={() => void sendRoomAction('intervene', input.trim())}
            className="px-2.5 py-1.5 rounded-lg text-xs inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
            style={{ background: '#1f6feb', color: '#fff' }}
          >
            <Send className="w-3 h-3" />
            介入
          </button>
        </div>
      </div>
    </div>
  );
}

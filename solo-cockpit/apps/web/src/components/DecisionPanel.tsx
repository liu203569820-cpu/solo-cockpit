import { useState } from 'react';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, Loader2, Scale, Sparkles, X } from 'lucide-react';
import type { RoomDecisionAction, RoomDecisionCard, RoomDecisionDoorType, RoomRecord } from '@cockpit/contracts';
import { decideRoomDecision, summarizeRoomDecisions } from '../core/api.js';

const SOURCE_LABEL: Record<RoomDecisionCard['source'], string> = {
  dsh_brain: 'DSH 主脑提炼',
  stop_loss: '止损升级待拍板',
  discussion_escalate: '讨论分歧升级',
};

const DOOR_META: Record<
  RoomDecisionDoorType,
  { badge: string; color: string; bg: string; border: string; title: string }
> = {
  one_way: {
    badge: '🔴 单向门·不可逆（慎选）',
    color: '#ef4444',
    bg: 'rgba(239, 68, 68, 0.14)',
    border: 'rgba(239, 68, 68, 0.48)',
    title: '单向门决策：高后果或难以回滚，请确认后再拍板',
  },
  two_way: {
    badge: '🟢 双向门·可回滚（快选）',
    color: '#10b981',
    bg: 'rgba(16, 185, 129, 0.13)',
    border: 'rgba(16, 185, 129, 0.4)',
    title: '双向门决策：低摩擦可随时回退调整，可快速拍板',
  },
};

const cardKey = (card: RoomDecisionCard) => [card.roomId, card.decisionId, card.version].join(':');

export function DecisionPanel({
  room,
  onRefresh,
  onToast,
  forceShowEmpty = false,
}: {
  room: RoomRecord;
  onRefresh: () => Promise<void>;
  onToast: (kind: 'ok' | 'warn' | 'err' | 'info', text: string) => void;
  forceShowEmpty?: boolean;
}) {
  const allDecisions = room.decisions ?? [];
  const openDecisions = allDecisions.filter((d) => d.status === 'open');
  const openOneWayCount = openDecisions.filter((d) => d.doorType === 'one_way').length;
  const closedDecisions = allDecisions.filter((d) => d.status !== 'open').sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 8);

  const [selectedById, setSelectedById] = useState<Record<string, string>>({});
  const [customById, setCustomById] = useState<Record<string, string>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);

  const hasRoomFriction =
    room.status === 'escalated' ||
    room.status === 'capped' ||
    (room.dissentNotes?.length ?? 0) > 0;

  if (openDecisions.length === 0 && closedDecisions.length === 0 && !hasRoomFriction && !forceShowEmpty) {
    return null;
  }

  const handleSummarize = async () => {
    setBusyKey('summarize');
    try {
      await summarizeRoomDecisions(room.roomId);
      onToast('ok', '已请 DSH 主脑梳理当前分歧，几秒后将在此板块生成可点选的取舍卡片');
      await onRefresh();
    } catch (e) {
      onToast('err', e instanceof Error ? e.message : '召唤 DSH 总结取舍项失败');
    } finally {
      setBusyKey(null);
    }
  };

  const submit = async (card: RoomDecisionCard, action: RoomDecisionAction, optionId?: string) => {
    const key = cardKey(card);
    const choice = card.options.find(o => o.id === optionId);
    const customDecisionText = (action === 'opinion' || action === 'execute') ? customById[key]?.trim() || undefined : undefined;
    if (action === 'execute' && (!choice || !window.confirm([
      '确认执行「' + card.title + '」V' + card.version + '？',
      choice.id + '. ' + choice.label, choice.summary, choice.cons, choice.reversibility,
      card.irreversibleNote, customDecisionText, '将交给主脑在原授权范围内处理。',
    ].filter(Boolean).join('\n')))) return;
    setBusyKey(key);
    try {
      const result = await decideRoomDecision(room.roomId, card.decisionId, {
        expectedVersion: card.version, action, optionId, customDecisionText,
        confirmed: action === 'execute' ? true : undefined,
      });
      onToast('ok', action === 'execute'
        ? '已拍板「' + result.decision.chosenLabel + '」，主脑请求已登记，执行结果待回读'
        : action === 'opinion' ? '已记录意见，仍待拍板，未执行'
        : action === 'discuss' ? '已请双方继续讨论，未派单' : '已关闭此项');
    } catch (e) {
      onToast('err', e instanceof Error ? e.message : '未收到提交回执，请刷新核对');
    } finally {
      await onRefresh().catch(() => onToast('warn', '状态刷新失败，请核对后再操作'));
      setBusyKey(null);
    }
  };

  return (
    <section
      id={`room-decision-panel-${room.roomId}`}
      data-testid="room-decision-panel"
      aria-label="待你取舍与拍板板块"
      className="rounded-2xl border p-3.5 space-y-3"
      style={{
        background: openDecisions.length > 0 ? 'rgba(240,160,32,0.06)' : 'var(--panel)',
        borderColor: openDecisions.length > 0 ? 'rgba(240,160,32,0.55)' : 'var(--border)',
      }}
    >
      {/* 板块顶栏 */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          <Scale className="w-4 h-4 shrink-0" style={{ color: openDecisions.length > 0 ? 'var(--appr)' : 'var(--accent)' }} />
          <h2 className="text-[13px] font-semibold" style={{ color: 'var(--text)' }}>
            待你取舍 / 拍板
          </h2>
          {openDecisions.length > 0 ? (
            <>
              <span
                data-testid="decision-open-count"
                className="px-2 py-0.5 rounded-full text-[11px] font-semibold"
                style={{ background: 'rgba(240,160,32,0.2)', color: 'var(--appr)' }}
              >
                {openDecisions.length} 项待选择
              </span>
              {openOneWayCount > 0 && (
                <span
                  data-testid="decision-one-way-count"
                  className="px-2 py-0.5 rounded-full text-[11px] font-semibold border"
                  style={{
                    background: DOOR_META.one_way.bg,
                    color: DOOR_META.one_way.color,
                    borderColor: DOOR_META.one_way.border,
                  }}
                >
                  含 {openOneWayCount} 项单向门
                </span>
              )}
            </>
          ) : (
            <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
              当前暂无未决项
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 flex-wrap shrink-0">
          <button
            type="button"
            data-testid="decision-summarize-btn"
            disabled={busyKey === 'summarize'}
            onClick={() => void handleSummarize()}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-[11.5px] font-medium cursor-pointer hover:opacity-90 disabled:opacity-50"
            style={{ background: 'var(--panel)', borderColor: 'rgba(240,160,32,0.55)', color: 'var(--appr)' }}
          >
            {busyKey === 'summarize' ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <Sparkles className="w-3 h-3" />
            )}
            {busyKey === 'summarize' ? '正在请 DSH 提炼…' : '让 DSH 总结取舍项'}
          </button>
          {closedDecisions.length > 0 && (
            <button
              type="button"
              onClick={() => setHistoryOpen((v) => !v)}
              className="inline-flex items-center gap-0.5 px-2 py-1 rounded-lg border text-[11px] cursor-pointer hover:opacity-85"
              style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--muted)' }}
            >
              {historyOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
              已处理 ({closedDecisions.length})
            </button>
          )}
        </div>
      </div>

      {/* 无结构化卡片但检测到分歧/主动打开时的引导 */}
      {openDecisions.length === 0 && (hasRoomFriction || forceShowEmpty) && (
        <div
          className="rounded-xl border px-3 py-2.5 text-[12px] flex items-center justify-between gap-2 flex-wrap"
          style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--muted)' }}
        >
          <span>
            {hasRoomFriction
              ? '检测到讨论存在分歧或待裁决点，点击右上角「让 DSH 总结取舍项」，主脑会自动为你整理出清晰的选择题与利弊对比。'
              : '遇到方案路线二选一或需要做取舍时，点右上角「让 DSH 总结取舍项」，主脑会把散在聊天里的分歧提炼成可点击选项放在这里。'}
          </span>
        </div>
      )}

      {/* 待拍板卡片列表 */}
      {openDecisions.length > 0 && (
        <div className="space-y-3">
          {openDecisions.map((card) => {
            const key = cardKey(card);
            const activeOptId = selectedById[key];
            const customVal = customById[key] ?? '';
            const lastOpinion = card.opinions?.at(-1);
            const inactive = Boolean(busyKey || room.topicWithdrawn || room.topicStage === 'delivered' ||
              (card.proposalVersion !== undefined && card.proposalVersion !== room.proposalVersion));
            const held = inactive || room.topicPaused || ['closed', 'paused', 'pause_pending'].includes(room.status);
            const door = card.doorType ? DOOR_META[card.doorType] : undefined;
            const isOneWay = card.doorType === 'one_way';
            return (
              <div
                key={key}
                data-testid={`decision-card-${card.decisionId}`}
                data-door-type={card.doorType ?? 'unspecified'}
                className="rounded-xl border p-3 space-y-2.5 text-[12px]"
                style={{
                  background: 'var(--panel)',
                  borderColor: isOneWay ? DOOR_META.one_way.border : 'rgba(240,160,32,0.45)',
                }}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {door && (
                        <span
                          data-testid={`decision-door-${card.decisionId}`}
                          title={door.title}
                          className="px-2 py-0.5 rounded-full border text-[10.5px] font-semibold shrink-0"
                          style={{ background: door.bg, color: door.color, borderColor: door.border }}
                        >
                          {door.badge}
                        </span>
                      )}
                      <span className="font-semibold text-[13px]" style={{ color: 'var(--text)' }}>
                        {card.title}
                      </span>
                      <span
                        className="px-1.5 py-0.5 rounded text-[10.5px]"
                        style={{ background: 'var(--panel-2)', color: 'var(--muted)' }}
                      >
                        {SOURCE_LABEL[card.source]} · V{card.version}
                      </span>
                      {card.taskId && (
                        <span
                          className="px-1.5 py-0.5 rounded font-mono text-[10.5px]"
                          style={{ background: 'var(--panel-2)', color: 'var(--accent)' }}
                        >
                          {card.taskId}
                        </span>
                      )}
                    </div>
                    <p className="font-semibold leading-5 whitespace-pre-wrap break-words">
                      {card.netOutcome || card.recommendationReason || card.summary}
                    </p>
                    {(card.netOutcome || card.recommendationReason) && <p className="leading-5 whitespace-pre-wrap break-words" style={{ color: 'var(--muted)' }}>
                      {card.summary}
                    </p>}
                    {card.irreversibleNote && (
                      <div
                        className="flex items-start gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11.5px]"
                        style={{
                          background: DOOR_META.one_way.bg,
                          borderColor: DOOR_META.one_way.border,
                          color: DOOR_META.one_way.color,
                        }}
                      >
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        <span>不可逆提醒：{card.irreversibleNote}</span>
                      </div>
                    )}
                    {card.recommendationReason && card.netOutcome && (
                      <p style={{ color: 'var(--ok)' }}>推荐理由 · {card.recommendationReason}</p>
                    )}
                    {lastOpinion && (
                      <p style={{ color: 'var(--muted)' }}>
                        V{lastOpinion.version} 已记意见，未执行 · {[lastOpinion.label, lastOpinion.text].filter(Boolean).join(' / ') || '暂缓拍板'}
                      </p>
                    )}
                    {card.lastAction === 'discuss' && <p>双方继续讨论中，暂不执行</p>}
                  </div>
                  <button
                    type="button"
                    title="暂不处理，关闭此卡片"
                    disabled={Boolean(busyKey)}
                    onClick={() => void submit(card, 'dismiss')}
                    className="p-1 rounded hover:opacity-80 cursor-pointer shrink-0 disabled:opacity-45"
                    style={{ color: 'var(--muted)' }}
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>

                {/* 可点选方案列表 */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {card.options.map((opt) => {
                    const selected = activeOptId === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        data-testid={`decision-option-${card.decisionId}-${opt.id}`}
                        aria-pressed={selected}
                        disabled={inactive}
                        onClick={() => setSelectedById((prev) => ({ ...prev, [key]: selected ? '' : opt.id }))}
                        className="text-left rounded-xl border p-2.5 space-y-1 transition cursor-pointer hover:opacity-95"
                        style={{
                          background: selected ? 'rgba(88,166,255,0.1)' : 'var(--bg)',
                          borderColor: selected ? 'var(--accent)' : 'var(--border)',
                          boxShadow: selected ? '0 0 0 1px var(--accent)' : undefined,
                        }}
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span
                              className="inline-flex items-center justify-center w-5 h-5 rounded-full text-[11px] font-bold shrink-0"
                              style={{
                                background: selected ? 'var(--accent)' : 'var(--panel-2)',
                                color: selected ? '#fff' : 'var(--text)',
                              }}
                            >
                              {opt.id}
                            </span>
                            <span className="font-semibold break-words" style={{ color: 'var(--text)' }}>
                              {opt.label}
                            </span>
                          </div>
                          {opt.recommended && (
                            <span
                              className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold shrink-0"
                              style={{ background: 'rgba(45,164,78,0.16)', color: '#2da44e' }}
                            >
                              推荐
                            </span>
                          )}
                        </div>
                        {opt.summary && (
                          <p className="text-[11.5px] leading-5 pl-6 break-words" style={{ color: 'var(--muted)' }}>
                            {opt.summary}
                          </p>
                        )}
                        <p className="text-[11.5px] pl-6 break-words" style={{ color: 'var(--muted)' }}>
                          成本 · {opt.effort || '待评估'}　回滚 · {opt.reversibility || (card.doorType === 'two_way' ? '整项可回滚' : '待核对')}
                        </p>
                        {(opt.completeness || opt.supporters) && (
                          <div className="pl-6 flex items-center gap-1.5 flex-wrap text-[10.5px]">
                            {opt.supporters && (
                              <span
                                className="px-1.5 py-0.5 rounded"
                                style={{ background: 'var(--panel-2)', color: 'var(--text)' }}
                              >
                                支持：{opt.supporters}
                              </span>
                            )}
                            {opt.completeness && (
                              <span
                                className="px-1.5 py-0.5 rounded"
                                style={{ background: 'var(--panel-2)', color: 'var(--accent)' }}
                              >
                                完整度：{opt.completeness}
                              </span>
                            )}
                          </div>
                        )}
                        {(opt.pros || opt.cons) && (
                          <div className="pl-6 pt-0.5 space-y-0.5 text-[11px]">
                            {opt.pros && (
                              <div style={{ color: '#2da44e' }}>✓ 收益：{opt.pros}</div>
                            )}
                            {opt.cons && (
                              <div style={{ color: 'var(--appr)' }}>△ 代价：{opt.cons}</div>
                            )}
                          </div>
                        )}
                      </button>
                    );
                  })}
                </div>

                <input
                  type="text"
                  maxLength={2000}
                  value={customVal}
                  disabled={inactive}
                  onChange={e => setCustomById(prev => ({ ...prev, [key]: e.target.value }))}
                  placeholder="可选填意见，点选方案可标记倾向。执行按钮会单独确认方案。"
                  className="w-full rounded-lg border px-2.5 py-2 text-[12px] outline-none"
                  style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
                />
                <div className="flex items-center gap-2 flex-wrap">
                  {card.options.map(opt => (
                    <button key={opt.id} type="button"
                      data-testid={'decision-execute-' + card.decisionId + '-' + opt.id}
                      disabled={held}
                      onClick={() => void submit(card, 'execute', opt.id)}
                      className="inline-flex items-center gap-1 px-3 py-2 rounded-lg text-[12px] font-semibold cursor-pointer hover:opacity-90 disabled:opacity-45"
                      style={{ background: isOneWay ? DOOR_META.one_way.color : 'var(--accent)', color: '#fff' }}
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />选 {opt.id} 执行
                    </button>
                  ))}
                  <button type="button" disabled={inactive} data-testid={'decision-opinion-' + card.decisionId}
                    onClick={() => void submit(card, 'opinion', activeOptId || undefined)}
                    className="rounded-lg border px-3 py-2 cursor-pointer disabled:opacity-45" style={{ borderColor: 'var(--border)' }}>
                    只记意见，先别动
                  </button>
                  <button type="button" disabled={held || room.status === 'executing'}
                    data-testid={'decision-discuss-' + card.decisionId}
                    onClick={() => void submit(card, 'discuss')}
                    className="rounded-lg border px-3 py-2 cursor-pointer disabled:opacity-45" style={{ borderColor: 'var(--border)' }}>
                    双方继续辩论
                  </button>
                  {busyKey === key && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* 已拍板历史折叠区 */}
      {closedDecisions.length > 0 && (
        <div className="space-y-1.5 pt-1 border-t" style={{ borderColor: 'var(--border)' }}>
          {closedDecisions.slice(0, historyOpen ? 8 : 1).map((d) => (
            <div
              key={cardKey(d)}
              aria-disabled="true" data-testid={'decision-closed-' + d.decisionId}
              className="rounded-lg border px-2.5 py-1.5 text-[11.5px] flex items-center justify-between gap-2 flex-wrap"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--muted)' }}
            >
              <div className="min-w-0">
                <span className="font-medium" style={{ color: 'var(--text)' }}>
                  {d.title} · V{d.version}
                </span>
                <span className="ml-2">
                  {d.status === 'dismissed'
                    ? '已关闭'
                    : `已拍板：${d.chosenLabel ?? ''}${d.customDecisionText ? `（${d.customDecisionText}）` : ''}`}
                </span>
              </div>
              <span className="text-[10.5px] shrink-0">
                {d.decidedAt ? new Date(d.decidedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : ''}
              </span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

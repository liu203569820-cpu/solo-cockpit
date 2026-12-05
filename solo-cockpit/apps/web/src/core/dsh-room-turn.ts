import type { DshLiveTurnError } from './api.js';

type NativeMessage = {
  role: string;
  text: string;
  turnState?: 'pending' | 'failed' | 'finished';
  turnError?: DshLiveTurnError;
};

export function fetchDshChatResponse(url: string, request: RequestInit, singleSubmission: boolean): Promise<Response> {
  const signal = singleSubmission ? AbortSignal.timeout(125_000) : undefined;
  return fetch(url, { ...request, signal });
}

export function dshRoomReceiptAction(
  receipt: { reply?: unknown; error?: DshLiveTurnError },
  mayHandoff: boolean,
  allowFallback?: boolean,
): 'post' | 'pending' | 'handoff' {
  if (receipt.reply) return 'post';
  if (!receipt.error) return 'pending';
  if (receipt.error.code !== 'CAPABILITY_SNAPSHOT_MISMATCH' || allowFallback === false) return 'post';
  return mayHandoff ? 'handoff' : 'pending';
}

function isSyntheticDshContextUserMessage(message: NativeMessage): boolean {
  if (message.role !== 'user') return false;
  const trimmed = message.text.trim();
  return /^(?:<system-reminder>|Time sampled while preparing turn\b)/i.test(trimmed);
}

export function inspectDshRoomTurn<T extends NativeMessage>(
  sessionId: string,
  anchor: string,
  live: { sessionId?: string; messages: T[] }
): { expectedMinSeq?: number; reply?: T; seq?: number; error?: DshLiveTurnError } {
  if (live.sessionId !== sessionId) return {};
  const anchorIndex = live.messages.findLastIndex(message =>
    message.role === 'user' && message.text.split(/\r?\n/, 1)[0] === anchor);
  if (anchorIndex < 0) return {};
  const expectedMinSeq = anchorIndex + 2;
  const user = live.messages[anchorIndex]!;
  let effectiveTurnState = user.turnState;
  let effectiveTurnError = user.turnError;

  let receipt: { expectedMinSeq: number; reply?: T; seq?: number } = { expectedMinSeq };
  for (let i = anchorIndex + 1; i < live.messages.length; i++) {
    const message = live.messages[i]!;
    if (message.role === 'user') {
      // 兼容旧版未重启的 DSH 插件：首轮会把 runtime-context / skill-catalog（<system-reminder>）挂成相邻 user 消息并承接 turn/end 状态
      if (isSyntheticDshContextUserMessage(message)) {
        if (message.turnState === 'failed' || message.turnState === 'finished') {
          effectiveTurnState = message.turnState;
          if (message.turnError) effectiveTurnError = message.turnError;
        }
        continue;
      }
      break;
    }
    const text = message.text.trim();
    if (message.role === 'assistant' && text && text !== '（已执行工具调用）') {
      receipt = { expectedMinSeq, reply: message, seq: i + 1 };
    }
  }
  if (effectiveTurnState === 'failed') return { expectedMinSeq, error: effectiveTurnError };
  if (effectiveTurnState !== 'finished') return { expectedMinSeq };
  return receipt;
}

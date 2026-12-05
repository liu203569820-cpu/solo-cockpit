/**
 * Antigravity 2.0 官方 Stop Hook 回程采集器（dsh-bridge）
 * ---------------------------------------------------------
 * 严格约束：
 * 1. stdout 永远只输出一行 {"decision":"stop"}，任何日志仅写 logs/stop-hook.log 或 stderr；
 * 2. 核对 conversationId、lastUserInput 中的 [DSH_REQ:<requestId>]、terminationReason 与 fullyIdle === true；
 * 3. 按 transcriptPath 精准提取本轮用户可见的最终回复并脱敏写回 state/responses/<requestId>.json；
 * 4. 若遇人工插话、报错、取消或原因不匹配，标记 status="needs_review" 防止串轮或误判成功。
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  INFLIGHT_DIR,
  REQ_TAG_RE,
  RESPONSES_DIR,
  appendLog,
  ensureBridgeDirs,
  extractTurnReplyFromTranscript,
  readJsonSafe,
  redactSecretText,
  removeFileSafe,
  writeJsonAtomic,
} from './bridge-common.mjs';

const NORMAL_STOP_REASONS = new Set(['NO_TOOL_CALL', 'model_stop', 'MODEL_STOP', 'INJECTED_RESPONSE']);

async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function handleStopHook() {
  ensureBridgeDirs();
  const raw = await readStdinText();
  if (!raw) return;

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch (err) {
    appendLog('stop-hook.log', 'warn', '无法解析 Stop Hook stdin JSON', {
      error: err instanceof Error ? err.message : String(err),
      sample: raw.slice(0, 120),
    });
    return;
  }

  const conversationId = String(payload.conversationId ?? '').trim();
  if (!conversationId) return;

  const inflightPath = join(INFLIGHT_DIR, `${conversationId}.json`);
  if (!existsSync(inflightPath)) {
    // 非 DSH 派发的日常对话：毫秒级静默放行，零干扰
    return;
  }

  const inflight = readJsonSafe(inflightPath);
  if (!inflight || !inflight.requestId) {
    removeFileSafe(inflightPath);
    return;
  }

  const requestId = String(inflight.requestId);
  const respPath = join(RESPONSES_DIR, `${requestId}.json`);
  if (existsSync(respPath)) {
    // 防重复回执（幂等去重）
    removeFileSafe(inflightPath);
    return;
  }

  const terminationReason = String(payload.terminationReason ?? '');
  const hookError = typeof payload.error === 'string' ? payload.error.trim() : '';
  const fullyIdle = payload.fullyIdle === true;
  const lastUserInput = typeof payload.lastUserInput === 'string' ? payload.lastUserInput : '';
  const transcriptPath = typeof payload.transcriptPath === 'string' ? payload.transcriptPath : '';
  const modelName = typeof payload.modelName === 'string' ? payload.modelName : '';

  appendLog('stop-hook.log', 'info', '捕获到 DSH 在途桌面会话 Stop 事件', {
    conversationId,
    requestId,
    terminationReason,
    fullyIdle,
    hasError: Boolean(hookError),
    hasTranscript: Boolean(transcriptPath),
    modelName,
  });

  // 1. 核对 lastUserInput 中的 requestId（兼容同时回查 transcriptPath 防止某些情况下 lastUserInput 被系统包装）
  const tagMatch = lastUserInput.match(REQ_TAG_RE);
  const matchedInLastUserInput = tagMatch?.[1] === requestId;

  // 若尚有后台子代理/命令未完全空闲（fullyIdle !== true），且并非终止性错误/取消，暂不结案，等真正 fullyIdle === true 那次 Stop 再回执！
  if (!fullyIdle && !hookError && terminationReason !== 'ERROR' && terminationReason !== 'USER_CANCELED') {
    appendLog('stop-hook.log', 'info', 'fullyIdle=false，等待后台任务完全空闲后的最终 Stop 事件', {
      conversationId,
      requestId,
      terminationReason,
    });
    return;
  }

  let extracted = extractTurnReplyFromTranscript(transcriptPath, requestId);
  // 若 transcript 刚落盘可能尚在异步刷新尾部，短暂重试最多 3 次（总计 <= 600ms）
  if (!extracted.foundAnchor || !extracted.reply) {
    for (let attempt = 0; attempt < 3; attempt++) {
      await new Promise((r) => setTimeout(r, 200));
      const retry = extractTurnReplyFromTranscript(transcriptPath, requestId);
      if (retry.foundAnchor && retry.reply) {
        extracted = retry;
        break;
      }
      if (retry.foundAnchor && !extracted.foundAnchor) {
        extracted = retry;
      }
    }
  }

  // 2. 判定是否发生人工插话 / 请求不匹配 / 异常终止
  const now = Date.now();
  const baseReceipt = {
    requestId,
    conversationId,
    terminationReason,
    fullyIdle,
    modelName: extracted.rawModel || modelName || undefined,
    transcriptPath: extracted.sourceLogPath || transcriptPath || undefined,
    dispatchedAt: inflight.dispatchedAt,
    completedAt: now,
    durationMs: inflight.dispatchedAt ? Math.max(0, now - Number(inflight.dispatchedAt)) : undefined,
  };

  if (!matchedInLastUserInput && !extracted.foundAnchor) {
    // 桌面端此刻结束的是另一轮对话（很可能是用户插话或旧轮次尾声）：
    // 若派发刚发生 < 3 秒，可能恰逢上一轮刚结束的竞态，先不提前释放锁！
    if (now - Number(inflight.dispatchedAt || 0) < 4000) {
      appendLog('stop-hook.log', 'warn', '派发 4 秒内收到非匹配旧轮次 Stop，保持 inflight 等待新轮次', {
        conversationId,
        requestId,
        gotTag: tagMatch?.[1] ?? null,
      });
      return;
    }
    writeJsonAtomic(respPath, {
      ...baseReceipt,
      status: 'needs_review',
      reason: `检测到 lastUserInput 与 requestId (${requestId}) 不匹配，疑似桌面窗口发生人工插话或串轮，已标记待核对`,
      reply: '',
    });
    removeFileSafe(inflightPath);
    return;
  }

  if (extracted.interruptedByLaterUser || (tagMatch && tagMatch[1] !== requestId)) {
    writeJsonAtomic(respPath, {
      ...baseReceipt,
      status: 'needs_review',
      reason: '检测到该轮期间桌面窗口出现人工插话，为防止串轮已标记待核对',
      reply: extracted.reply || '',
      thoughts: extracted.thoughts,
      tools: extracted.tools,
    });
    removeFileSafe(inflightPath);
    return;
  }

  const isNormalStop = NORMAL_STOP_REASONS.has(terminationReason) && !hookError && fullyIdle;
  if (!isNormalStop) {
    writeJsonAtomic(respPath, {
      ...baseReceipt,
      status: 'needs_review',
      reason: `回合未以正常空闲态结束 (terminationReason=${terminationReason || 'unknown'}, fullyIdle=${fullyIdle}${hookError ? `, error=${redactSecretText(hookError)}` : ''})，已标记待核对`,
      reply: extracted.reply || '',
      thoughts: extracted.thoughts,
      tools: extracted.tools,
    });
    removeFileSafe(inflightPath);
    return;
  }

  writeJsonAtomic(respPath, {
    ...baseReceipt,
    status: 'ok',
    reply: extracted.reply || '（Antigravity 桌面原会话已完成回合）',
    thoughts: extracted.thoughts,
    tools: extracted.tools,
  });
  removeFileSafe(inflightPath);
  appendLog('stop-hook.log', 'info', '已成功提取桌面原会话回复并写回 DSH 回执', {
    conversationId,
    requestId,
    replyLen: (extracted.reply || '').length,
    thoughtsLen: (extracted.thoughts || '').length,
    toolsCount: (extracted.tools || []).length,
  });
}

try {
  await handleStopHook();
} catch (err) {
  appendLog('stop-hook.log', 'error', 'Stop Hook 执行异常', {
    error: err instanceof Error ? err.message : String(err),
  });
} finally {
  // 铁律：stdout 必须且只能输出 {"decision":"stop"}
  process.stdout.write('{"decision":"stop"}\n');
}

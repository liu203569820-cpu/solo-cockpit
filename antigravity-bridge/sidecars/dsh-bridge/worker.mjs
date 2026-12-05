/**
 * Antigravity 2.0 官方 Sidecar 常驻桥接进程（dsh-bridge）
 * --------------------------------------------------------
 * 职责（严格遵守单会话串行派发约束）：
 * 1. 轮询 state/queue/*.json 接收 DSH 投递请求；
 * 2. 以 conversationId 维度检查 state/inflight/<conversationId>.json：
 *    - 同一桌面原会话一次只派一条，绝不并发抢跑；
 *    - 若上一条超过 timeoutMs 仍未收到 Stop Hook 回执，自动标记 timeout_needs_review 并释放锁防死锁；
 * 3. 调用官方 language_server.exe agentapi send-message 将附带唯一 [DSH_REQ:<requestId>] 的消息
 *    直接投递到 Antigravity 桌面原会话窗口中，由 Stop Hook 负责提取最终回复回传 DSH。
 */
import { existsSync, readdirSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import {
  ACCEPTED_DIR,
  HEARTBEAT_FILE,
  INFLIGHT_DIR,
  QUEUE_DIR,
  REQ_TAG_PREFIX,
  RESPONSES_DIR,
  STATE_DIR,
  appendLog,
  ensureBridgeDirs,
  invokeOfficialAgentApiSend,
  normalizeLoopbackAddress,
  readJsonSafe,
  removeFileSafe,
  resolveOfficialAgentApiExecutable,
  writeJsonAtomic,
} from './bridge-common.mjs';

const POLL_INTERVAL_MS = 350;
const HEARTBEAT_INTERVAL_MS = 5000;
const HEALTH_CHECK_INTERVAL_MS = 15_000;
const DEFAULT_TIMEOUT_MS = 600_000;
const LEADER_FILE = join(STATE_DIR, 'leader.json');

ensureBridgeDirs();

const startedAt = Date.now();
const parentPid = process.ppid;
const normalizedLsAddress = normalizeLoopbackAddress(process.env.ANTIGRAVITY_LS_ADDRESS || '');
const lsPortMatch = normalizedLsAddress.match(/:(\d+)(?:\/|$)/);
const lsPort = lsPortMatch ? Number(lsPortMatch[1]) : 0;
const agentApiBin = resolveOfficialAgentApiExecutable();

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function probeLocalTcpPort(port, timeoutMs = 1500) {
  if (!port || port <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const sock = createConnection({ host: '127.0.0.1', port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try {
        sock.destroy();
      } catch {
        // ignore
      }
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
}

function claimLeadership() {
  try {
    writeJsonAtomic(LEADER_FILE, {
      pid: process.pid,
      ppid: parentPid,
      startedAt,
      lsAddress: normalizedLsAddress || null,
      updatedAt: Date.now(),
    });
  } catch {
    // ignore
  }
}

/** 单主代次保护：若更新一代的 Sidecar 已启动接管，旧实例立刻主动退位，杜绝双进程抢占 queue 队列 */
function checkStillLeaderOrExit() {
  const cur = readJsonSafe(LEADER_FILE);
  if (!cur || !cur.pid) {
    claimLeadership();
    return true;
  }
  if (Number(cur.pid) === process.pid) return true;
  const curStarted = Number(cur.startedAt || 0);
  if (curStarted >= startedAt && isPidAlive(Number(cur.pid))) {
    appendLog('sidecar.log', 'warn', '检测到更新一代 Sidecar 已接管，本旧实例主动退出以防双进程抢单', {
      myPid: process.pid,
      myStartedAt: startedAt,
      myLsAddress: normalizedLsAddress || null,
      newLeaderPid: cur.pid,
      newLeaderStartedAt: curStarted,
      newLeaderLsAddress: cur.lsAddress ?? null,
    });
    process.exit(0);
  }
  // 原 leader 已死或更旧，重新接管
  claimLeadership();
  return true;
}

claimLeadership();
appendLog('sidecar.log', 'info', 'dsh-bridge Sidecar 已启动', {
  pid: process.pid,
  ppid: parentPid,
  lsAddress: normalizedLsAddress || null,
  agentApi: agentApiBin?.executable ?? 'missing',
});

function writeHeartbeat() {
  if (!checkStillLeaderOrExit()) return;
  try {
    writeJsonAtomic(HEARTBEAT_FILE, {
      pid: process.pid,
      ppid: parentPid,
      startedAt,
      updatedAt: Date.now(),
      lsAddress: normalizedLsAddress || null,
      agentApiPath: agentApiBin?.executable ?? null,
    });
  } catch {
    // ignore
  }
}

let consecutiveLsMisses = 0;
async function checkOrphanHealth() {
  if (!checkStillLeaderOrExit()) return;
  if (parentPid > 0 && !isPidAlive(parentPid)) {
    appendLog('sidecar.log', 'warn', '检测到父进程已退出，Sidecar 主动退出避免残留僵尸进程', {
      pid: process.pid,
      ppid: parentPid,
      lsAddress: normalizedLsAddress || null,
    });
    process.exit(0);
  }
  if (lsPort > 0) {
    const alive = await probeLocalTcpPort(lsPort);
    if (alive) {
      consecutiveLsMisses = 0;
    } else {
      consecutiveLsMisses += 1;
      if (consecutiveLsMisses >= 3) {
        appendLog('sidecar.log', 'warn', '绑定的 language_server 本地端口连续不可达，旧 Sidecar 主动退出避免抢单失败', {
          pid: process.pid,
          lsAddress: normalizedLsAddress,
          consecutiveLsMisses,
        });
        process.exit(0);
      }
    }
  }
}

/** 清理超时的 inflight 锁，防止单次异常卡死整个会话后续派发 */
function sweepExpiredInflight() {
  const now = Date.now();
  let files = [];
  try {
    files = readdirSync(INFLIGHT_DIR).filter((f) => f.endsWith('.json'));
  } catch {
    return;
  }
  for (const fn of files) {
    const p = join(INFLIGHT_DIR, fn);
    const rec = readJsonSafe(p);
    if (!rec) {
      removeFileSafe(p);
      continue;
    }
    const timeoutMs = Number(rec.timeoutMs) || DEFAULT_TIMEOUT_MS;
    const ageMs = now - Number(rec.dispatchedAt || rec.createdAt || 0);
    if (ageMs > timeoutMs + 15_000) {
      const reqId = String(rec.requestId || '');
      const respPath = reqId ? join(RESPONSES_DIR, `${reqId}.json`) : '';
      if (respPath && !existsSync(respPath)) {
        writeJsonAtomic(respPath, {
          requestId: reqId,
          conversationId: rec.conversationId,
          status: 'needs_review',
          reason: `等待桌面原会话 Stop Hook 超时 (${Math.round(timeoutMs / 1000)}s)，已释放串行锁，请人工核对桌面窗口状态`,
          completedAt: now,
        });
      }
      removeFileSafe(p);
      appendLog('sidecar.log', 'warn', '清理超时 inflight 锁', {
        conversationId: rec.conversationId,
        requestId: reqId,
        ageMs,
      });
    }
  }
  try {
    for (const fn of readdirSync(ACCEPTED_DIR).filter((f) => f.endsWith('.json'))) {
      const ap = join(ACCEPTED_DIR, fn);
      const rec = readJsonSafe(ap);
      const ageMs = now - Number(rec?.acceptedAt || 0);
      if (!rec || ageMs > 3_600_000) removeFileSafe(ap);
    }
  } catch {
    // ignore
  }
}

let processing = false;

async function tickQueue() {
  if (processing) return;
  if (!checkStillLeaderOrExit()) return;
  processing = true;
  try {
    sweepExpiredInflight();

    let queueFiles = [];
    try {
      queueFiles = readdirSync(QUEUE_DIR)
        .filter((f) => f.endsWith('.json'))
        .sort(); // 按前缀时间戳先后顺序严格串行
    } catch {
      return;
    }
    if (queueFiles.length === 0) return;

    for (const fn of queueFiles) {
      const qPath = join(QUEUE_DIR, fn);
      const item = readJsonSafe(qPath);
      if (!item || !item.requestId || !item.conversationId || !item.prompt) {
        removeFileSafe(qPath);
        continue;
      }

      const convId = String(item.conversationId).trim();
      const reqId = String(item.requestId).trim();
      const inflightPath = join(INFLIGHT_DIR, `${convId}.json`);

      // 单桌面原会话严格串行：若该会话已有进行中的请求，跳过等下一轮再检
      if (existsSync(inflightPath)) {
        continue;
      }

      // 原子占位 inflight 锁并移除队列文件
      const dispatchedAt = Date.now();
      const inflightRecord = {
        requestId: reqId,
        conversationId: convId,
        title: item.title || '来自 DSH 多机工作台',
        createdAt: item.createdAt || dispatchedAt,
        dispatchedAt,
        timeoutMs: Number(item.timeoutMs) || DEFAULT_TIMEOUT_MS,
        dispatchedBy: 'sidecar',
      };
      writeJsonAtomic(inflightPath, inflightRecord);
      removeFileSafe(qPath);

      const taggedPrompt = item.prompt.includes(`${REQ_TAG_PREFIX}${reqId}]`)
        ? item.prompt
        : `${item.prompt}\n\n${REQ_TAG_PREFIX}${reqId}]`;

      appendLog('sidecar.log', 'info', '开始投递消息到 Antigravity 桌面原会话', {
        conversationId: convId,
        requestId: reqId,
        promptLen: taggedPrompt.length,
      });

      const sendRes = await invokeOfficialAgentApiSend({
        conversationId: convId,
        content: taggedPrompt,
        title: item.title || 'DSH 联调消息',
        timeoutMs: 30_000,
      });

      if (!sendRes.ok) {
        appendLog('sidecar.log', 'error', 'agentapi send-message 投递失败', {
          conversationId: convId,
          requestId: reqId,
          error: sendRes.error,
        });
        removeFileSafe(inflightPath);
        writeJsonAtomic(join(RESPONSES_DIR, `${reqId}.json`), {
          requestId: reqId,
          conversationId: convId,
          status: 'error',
          reason: `官方 agentapi 投递桌面原会话失败: ${sendRes.error}`,
          completedAt: Date.now(),
        });
      } else {
        const acceptedAt = Date.now();
        // 仅在官方 agentapi send-message 返回成功后才落盘真实接单回执（防侧车领单后发送失败误报 accepted）
        writeJsonAtomic(join(ACCEPTED_DIR, `${reqId}.json`), {
          requestId: reqId,
          conversationId: convId,
          acceptedAt,
          deliveredByAgentApi: true,
          pid: process.pid,
        });
        const curInflight = readJsonSafe(inflightPath);
        if (curInflight && curInflight.requestId === reqId) {
          writeJsonAtomic(inflightPath, {
            ...curInflight,
            acceptedAt,
            deliveredByAgentApi: true,
          });
        }
        appendLog('sidecar.log', 'info', 'agentapi send-message 投递成功并写入真实接单回执，等待 Stop Hook 回执', {
          conversationId: convId,
          requestId: reqId,
          acceptedAt,
        });
      }
    }
  } catch (err) {
    appendLog('sidecar.log', 'error', 'Sidecar 队列轮询异常', {
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    processing = false;
  }
}

writeHeartbeat();
setInterval(writeHeartbeat, HEARTBEAT_INTERVAL_MS);
setInterval(() => {
  void checkOrphanHealth();
}, HEALTH_CHECK_INTERVAL_MS);
setInterval(() => {
  void tickQueue();
}, POLL_INTERVAL_MS);

process.on('SIGINT', () => {
  appendLog('sidecar.log', 'info', 'dsh-bridge Sidecar 收到 SIGINT 退出');
  process.exit(0);
});
process.on('SIGTERM', () => {
  appendLog('sidecar.log', 'info', 'dsh-bridge Sidecar 收到 SIGTERM 退出');
  process.exit(0);
});

import { spawn } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BRIDGE_DIR = dirname(fileURLToPath(import.meta.url));
export const STATE_DIR = join(BRIDGE_DIR, 'state');
export const QUEUE_DIR = join(STATE_DIR, 'queue');
export const INFLIGHT_DIR = join(STATE_DIR, 'inflight');
export const ACCEPTED_DIR = join(STATE_DIR, 'accepted');
export const RESPONSES_DIR = join(STATE_DIR, 'responses');
export const LOGS_DIR = join(STATE_DIR, 'logs');
export const HEARTBEAT_FILE = join(STATE_DIR, 'heartbeat.json');

export const REQ_TAG_PREFIX = '[DSH_REQ:';
export const REQ_TAG_RE = /\[DSH_REQ:([a-zA-Z0-9_-]{6,80})\]/;

export function ensureBridgeDirs() {
  for (const d of [STATE_DIR, QUEUE_DIR, INFLIGHT_DIR, ACCEPTED_DIR, RESPONSES_DIR, LOGS_DIR]) {
    mkdirSync(d, { recursive: true });
  }
}

export function appendLog(filename, level, message, extra) {
  try {
    ensureBridgeDirs();
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      level,
      message,
      ...(extra ? { extra } : {}),
    });
    appendFileSync(join(LOGS_DIR, filename), line + '\n', 'utf8');
  } catch {
    // 日志失败绝不中断主流程
  }
}

export function writeJsonAtomic(targetPath, data) {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  renameSync(tmpPath, targetPath);
}

export function readJsonSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function removeFileSafe(filePath) {
  try {
    if (existsSync(filePath)) unlinkSync(filePath);
  } catch {
    // ignore
  }
}

/** 基础凭据脱敏：避免回传给 DSH 时意外泄露常见 API Key / Bearer Token */
export function redactSecretText(text) {
  if (!text) return '';
  return String(text)
    .replace(/\b(sk-[a-zA-Z0-9_-]{16,})\b/g, '[已脱敏密钥]')
    .replace(/\b(ghp_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,})\b/g, '[已脱敏GitHub令牌]')
    .replace(/\b(AIza[0-9A-Za-z_-]{28,})\b/g, '[已脱敏Google密钥]')
    .replace(/\b(cockpit_(?:pair|node|mcp|sess)_[a-zA-Z0-9_-]{8,})\b/g, '[已脱敏工作台令牌]')
    .replace(/(Bearer\s+)[a-zA-Z0-9._-]{20,}/gi, '$1[已脱敏令牌]');
}

/** 定位 Antigravity 2.0 官方原生 language_server.exe（直接运行避开 Windows 中文路径 agentapi.bat 编码乱码坑） */
export function resolveOfficialAgentApiExecutable() {
  const officialEnvExe = process.env.ANTIGRAVITY_AGENTAPI_EXE?.trim();
  if (officialEnvExe && existsSync(officialEnvExe)) {
    return { executable: officialEnvExe, baseArgs: ['agentapi'] };
  }
  const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  const directExe = join(localAppData, 'Programs', 'antigravity', 'resources', 'bin', 'language_server.exe');
  if (existsSync(directExe)) {
    return { executable: directExe, baseArgs: ['agentapi'] };
  }
  const envExe = process.env.ANTIGRAVITY_LANGUAGE_SERVER?.trim();
  if (envExe && existsSync(envExe)) {
    return { executable: envExe, baseArgs: ['agentapi'] };
  }
  return null;
}

/** 将本机 localhost:<port> 强制规范化为 IPv4 127.0.0.1:<port>，彻底规避 Windows 上 Go gRPC 拨号 IPv6 [::1] 报 WSAEACCES 的偶发缺陷 */
export function normalizeLoopbackAddress(raw) {
  const s = String(raw || '').trim();
  if (!s) return s;
  return s.replace(/^((?:https?:\/\/)?)localhost(?=[:/]|$)/i, '$1127.0.0.1');
}

function buildOfficialAgentApiEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  if (env.ANTIGRAVITY_LS_ADDRESS) {
    env.ANTIGRAVITY_LS_ADDRESS = normalizeLoopbackAddress(env.ANTIGRAVITY_LS_ADDRESS);
  }
  const existingNoProxy = String(env.NO_PROXY || env.no_proxy || '').trim();
  const mergedNoProxy = existingNoProxy
    ? `${existingNoProxy},127.0.0.1,localhost,::1`
    : '127.0.0.1,localhost,::1';
  env.NO_PROXY = mergedNoProxy;
  env.no_proxy = mergedNoProxy;
  delete env.HTTP_PROXY;
  delete env.HTTPS_PROXY;
  delete env.ALL_PROXY;
  delete env.http_proxy;
  delete env.https_proxy;
  delete env.all_proxy;
  return env;
}

function isPreDeliveryDialError(errText) {
  return /Error while dialing|connectex:|code = Unavailable|connection refused|forbidden by its access permissions/i.test(
    String(errText || '')
  );
}

function invokeOfficialAgentApiSendOnce(bin, args, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(bin.executable, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: buildOfficialAgentApiEnv(process.env),
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        resolve({ ok: false, code: -1, stdout, stderr, error: `agentapi send-message 超时 (${Math.round(timeoutMs / 1000)}s)` });
      }
    }, timeoutMs);

    child.stdout?.on('data', (d) => {
      stdout += d.toString('utf8');
    });
    child.stderr?.on('data', (d) => {
      stderr += d.toString('utf8');
    });
    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, code: -1, stdout, stderr, error: `启动 agentapi 失败: ${err.message}` });
      }
    });
    child.on('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let parsedError = '';
      try {
        const j = JSON.parse(stdout.trim());
        if (j && typeof j.error === 'string' && j.error.trim()) parsedError = j.error.trim();
      } catch {
        // non-json stdout
      }
      const ok = code === 0 && !parsedError;
      resolve({
        ok,
        code,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        error: ok ? undefined : parsedError || stderr.trim() || stdout.trim() || `agentapi 退出码 ${code}`,
      });
    });
  });
}

/** 调用官方 agentapi send-message 向指定 Antigravity 桌面原会话投递消息（强制 IPv4 回环 + 未送达拨号错误自动短重试） */
export async function invokeOfficialAgentApiSend({ conversationId, content, title, timeoutMs = 30_000 }) {
  const bin = resolveOfficialAgentApiExecutable();
  if (!bin) {
    return {
      ok: false,
      code: -1,
      error: '未找到 Antigravity 官方 language_server.exe，无法调用 agentapi',
    };
  }

  const args = [...bin.baseArgs, 'send-message'];
  if (title && title.trim()) {
    args.push(`--title=${title.trim().slice(0, 80)}`);
  }
  args.push(conversationId, content);

  const retryDelays = [300, 700];
  let lastRes = await invokeOfficialAgentApiSendOnce(bin, args, timeoutMs);
  for (let i = 0; i < retryDelays.length && !lastRes.ok && isPreDeliveryDialError(lastRes.error); i++) {
    appendLog('sidecar.log', 'warn', '检测到本地回环未送达拨号瞬态错误，自动退避重试', {
      conversationId,
      attempt: i + 2,
      error: lastRes.error,
    });
    await new Promise((r) => setTimeout(r, retryDelays[i]));
    lastRes = await invokeOfficialAgentApiSendOnce(bin, args, timeoutMs);
  }
  return lastRes;
}

/** 读取 transcript.jsonl 尾部窗口（最大 512KB） */
function readTailLines(filePath, maxBytes = 512 * 1024) {
  const st = statSync(filePath);
  if (st.size <= 0) return [];
  if (st.size <= maxBytes) {
    return readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
  }
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, Math.max(0, st.size - maxBytes));
    const lines = buf.subarray(0, n).toString('utf8').split(/\r?\n/);
    lines.shift();
    return lines.filter(Boolean);
  } finally {
    closeSync(fd);
  }
}

/**
 * 从官方 Stop Hook 提供的 transcriptPath（必要时补充读取 transcript_full.jsonl）
 * 精准定位包含 requestId 的 USER_INPUT，提取该轮最终用户可见回复、思考摘要、工具调用与真实模型 ID。
 */
export function extractTurnReplyFromTranscript(transcriptPath, requestId) {
  const candidates = [];
  if (transcriptPath && existsSync(transcriptPath)) {
    // 若存在同目录未截断的 transcript_full.jsonl 且更新时间接近，优先读取 transcript_full.jsonl 避免截断
    const fullPath = join(dirname(transcriptPath), 'transcript_full.jsonl');
    if (existsSync(fullPath)) {
      try {
        const stCompact = statSync(transcriptPath);
        const stFull = statSync(fullPath);
        if (stFull.mtimeMs >= stCompact.mtimeMs - 5000) {
          candidates.push(fullPath, transcriptPath);
        } else {
          candidates.push(transcriptPath, fullPath);
        }
      } catch {
        candidates.push(transcriptPath);
      }
    } else {
      candidates.push(transcriptPath);
    }
  }

  for (const logPath of candidates) {
    let lines;
    try {
      lines = readTailLines(logPath, 1024 * 1024);
    } catch {
      continue;
    }
    const records = [];
    for (const line of lines) {
      if (!line.startsWith('{')) continue;
      try {
        records.push(JSON.parse(line));
      } catch {
        // ignore malformed line
      }
    }
    if (records.length === 0) continue;

    // 从后往前寻找包含该 requestId 的输入锚点（优先 USER_INPUT，兼容 agentapi 投递可能使用的其他非 PLANNER_RESPONSE 输入类型）
    const needle = `${REQ_TAG_PREFIX}${requestId}]`;
    let anchorIdx = -1;
    for (let i = records.length - 1; i >= 0; i--) {
      const r = records[i];
      if (r.type === 'USER_INPUT' && typeof r.content === 'string' && r.content.includes(needle)) {
        anchorIdx = i;
        break;
      }
    }
    if (anchorIdx < 0) {
      for (let i = records.length - 1; i >= 0; i--) {
        const r = records[i];
        if (r.type !== 'PLANNER_RESPONSE' && typeof r.content === 'string' && r.content.includes(needle)) {
          anchorIdx = i;
          break;
        }
      }
    }
    if (anchorIdx < 0) continue;

    // 确认该锚点之后没有再次出现新的其他 USER_INPUT（若出现则说明中途被人工插话）
    let interruptedByLaterUser = false;
    const finalReplyParts = [];
    const fallbackReplyParts = [];
    const thoughtParts = [];
    const tools = [];
    let rawModel;

    for (let i = anchorIdx + 1; i < records.length; i++) {
      const r = records[i];
      if (r.type === 'USER_INPUT') {
        if (typeof r.content === 'string' && !r.content.includes(needle)) {
          interruptedByLaterUser = true;
          break;
        }
        continue;
      }
      if (r.type === 'SYSTEM_MESSAGE' && typeof r.content === 'string') {
        const laterTag = r.content.match(REQ_TAG_RE);
        if (laterTag && laterTag[1] !== requestId) {
          interruptedByLaterUser = true;
          break;
        }
      }
      if (r.type === 'PLANNER_RESPONSE') {
        if (typeof r.model === 'string' && r.model.trim()) rawModel = r.model.trim();
        if (typeof r.thinking === 'string' && r.thinking.trim()) {
          thoughtParts.push(r.thinking.trim());
        }
        const hasToolCalls = Array.isArray(r.tool_calls) && r.tool_calls.length > 0;
        if (hasToolCalls) {
          for (const tc of r.tool_calls) {
            if (!tc || typeof tc !== 'object') continue;
            const name = String(tc.name || 'tool');
            const argsStr = redactSecretText(JSON.stringify(tc.arguments ?? {})).slice(0, 140);
            tools.push({ name, kind: 'tool', summary: argsStr && argsStr !== '{}' ? argsStr : name, ok: true });
          }
        }
        if (typeof r.content === 'string' && r.content.trim()) {
          fallbackReplyParts.push(r.content.trim());
          if (!hasToolCalls) {
            finalReplyParts.push(r.content.trim());
          }
        }
      }
    }

    const finalReply =
      finalReplyParts.length > 0
        ? finalReplyParts[finalReplyParts.length - 1]
        : fallbackReplyParts.length > 0
          ? fallbackReplyParts[fallbackReplyParts.length - 1]
          : '';
    return {
      foundAnchor: true,
      interruptedByLaterUser,
      reply: redactSecretText(finalReply),
      thoughts: thoughtParts.length > 0 ? redactSecretText(thoughtParts.join('\n\n')) : undefined,
      tools: tools.length > 0 ? tools : undefined,
      rawModel,
      sourceLogPath: logPath,
    };
  }

  return { foundAnchor: false, interruptedByLaterUser: false, reply: '' };
}

/**
 * @solo-cockpit/dsh-workbench Host 插件（运行在 DeepSeek Harness Cordis 后端进程内）
 *
 * 设计铁律：
 * 1. 极薄壳架构：大屏本体留在 solo-cockpit/apps/web/dist，改动一次、独立版与内置版同步生效；
 * 2. 所有路由均强制检查 DSH 宿主认证（旧版 requestRejection 或新版已认证的 owner Peer），
 *    写操作额外校验自定义头 x-solo-cockpit-workbench: 1 防止跨站 CSRF；
 * 3. 权限物理隔离：桌面桥接令牌 desktopBridgeToken 仅由本插件服务端经 127.0.0.1 附加，
 *    绝不泄露给前端 JS，也绝不暴露给大模型 MCP 通道；
 * 4. 全功能同源透传：支持常规 JSON API 与长连接 HTTP SSE (/api/events/stream)，免去配对码和跨源墙。
 */
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import zlib from 'node:zlib';

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function readDshSessionEventsFromDisk(sessionId) {
  if (!sessionId || typeof zlib.zstdDecompressSync !== 'function') return [];
  const sessionsRoot = join(homedir(), '.dsh', 'sessions');
  if (!existsSync(sessionsRoot)) return [];
  let targetFile = '';
  const direct = join(sessionsRoot, sessionId, 'session.v4.jsonl.zstd');
  if (existsSync(direct)) {
    targetFile = direct;
  } else {
    try {
      for (const dir of readdirSync(sessionsRoot)) {
        const cand = join(sessionsRoot, dir, sessionId, 'session.v4.jsonl.zstd');
        if (existsSync(cand)) {
          targetFile = cand;
          break;
        }
      }
    } catch {
      return [];
    }
  }
  if (!targetFile) return [];
  try {
    const raw = readFileSync(targetFile);
    const offsets = [];
    let idx = 0;
    while ((idx = raw.indexOf(ZSTD_MAGIC, idx)) !== -1) {
      offsets.push(idx);
      idx += 4;
    }
    const events = [];
    for (let i = 0; i < offsets.length; i++) {
      try {
        const chunk = zlib.zstdDecompressSync(raw.subarray(offsets[i], offsets[i + 1] ?? raw.length)).toString('utf8');
        for (const line of chunk.split(/\r?\n/)) {
          const t = line.trim();
          if (t) events.push(JSON.parse(t));
        }
      } catch {
        // 忽略尾部正在刷盘的半帧
      }
    }
    return events;
  } catch {
    return [];
  }
}

export const name = 'solo-cockpit-workbench';
export const inject = ['webServer', 'agents', 'agentPresets', 'agentDefaultModel'];

const BASE_PATH = '/api/solo-cockpit';
const DSH_DEFAULT_WORKSPACE_DIR = join(homedir(), 'Documents', 'deepseek-harness', 'default-workspace');
export const COCKPIT_DSH_WORKSPACE_TITLE = '联调工作台会话';
export const COCKPIT_DSH_WORKSPACE_DIR = join(homedir(), 'Documents', 'deepseek-harness', COCKPIT_DSH_WORKSPACE_TITLE);

function normalizeFsPathKey(p) {
  return resolve(String(p || '')).replace(/[\\/]+$/, '').toLowerCase();
}

/**
 * 统一解析联调工作台创建 DSH 会话时的目标工作区目录：
 * - 未传 cwd 或传入 DSH 系统默认工作区（default-workspace）时，一律隔离到专属项目目录「联调工作台会话」；
 * - 若显式指定了用户自己的具体项目目录，保持原项目目录不变。
 */
export function resolveCockpitDshWorkspaceTarget(rawCwd) {
  const trimmed = String(rawCwd || '').trim();
  const isSystemDefault = !trimmed || normalizeFsPathKey(trimmed) === normalizeFsPathKey(DSH_DEFAULT_WORKSPACE_DIR);
  const targetDir = isSystemDefault ? COCKPIT_DSH_WORKSPACE_DIR : resolve(trimmed);
  const isDedicatedCockpit = normalizeFsPathKey(targetDir) === normalizeFsPathKey(COCKPIT_DSH_WORKSPACE_DIR);
  return {
    path: targetDir,
    title: isDedicatedCockpit ? COCKPIT_DSH_WORKSPACE_TITLE : undefined,
    isDedicatedCockpit,
  };
}

/**
 * 通过 DSH 官方 workspaceRegistry.create(path, title?) 幂等创建或复用目标工作区：
 * - 绝不回退 workspaces[0]（防止把联调会话误塞进「默认工作区」）。
 */
export async function ensureDshWorkspaceForCwd(workspaceRegistry, rawCwd, onLog) {
  const target = resolveCockpitDshWorkspaceTarget(rawCwd);
  mkdirSync(target.path, { recursive: true });
  let canonicalPath = target.path;
  try {
    canonicalPath = realpathSync(target.path);
  } catch {
    canonicalPath = resolve(target.path);
  }
  const canonicalKey = normalizeFsPathKey(canonicalPath);
  if (!workspaceRegistry) {
    return { workspace: undefined, cwd: canonicalPath, title: target.title };
  }
  let ws;
  try {
    if (typeof workspaceRegistry.resolveByPath === 'function') {
      ws = workspaceRegistry.resolveByPath(canonicalPath);
    }
    if (!ws && typeof workspaceRegistry.list === 'function') {
      const list = workspaceRegistry.list() || [];
      ws = list.find((w) => w?.path && normalizeFsPathKey(w.path) === canonicalKey);
    }
    if (!ws && typeof workspaceRegistry.create === 'function') {
      ws = await workspaceRegistry.create(canonicalPath, target.title);
      onLog?.(`已通过 workspaceRegistry 注册联调专属工作区: ${ws?.title || target.title || canonicalPath} (${ws?.path || canonicalPath})`);
    }
  } catch (err) {
    onLog?.(`workspaceRegistry 匹配/创建工作区失败 (${canonicalPath}): ${err instanceof Error ? err.message : String(err)}`);
  }
  return { workspace: ws, cwd: ws?.path || canonicalPath, title: ws?.title || target.title };
}
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

function resolveCockpitRoot(config) {
  let pinnedRoot = '';
  try {
    const pinPath = join(import.meta.dirname, '..', 'cockpit-root.json');
    if (existsSync(pinPath)) {
      const pin = JSON.parse(readFileSync(pinPath, 'utf8').replace(/^\uFEFF/, ''));
      if (typeof pin?.cockpitRoot === 'string' && pin.cockpitRoot.trim()) {
        pinnedRoot = pin.cockpitRoot.trim();
      }
    }
  } catch {
    // 忽略损坏的定位文件
  }

  // 从 DSH 桌面配置 package.json 中的 file:/link: 依赖反推真实 solo-cockpit 仓库路径，
  // 防止 pnpm 重装/刷新 node_modules 清掉 cockpit-root.json 后回退到失效旧路径。
  let dshProfileRepoRoot = '';
  try {
    const profilePkgPath = join(homedir(), '.dsh', 'profiles', 'desktop', 'package.json');
    if (existsSync(profilePkgPath)) {
      const profilePkg = JSON.parse(readFileSync(profilePkgPath, 'utf8').replace(/^\uFEFF/, ''));
      const rawSpec = profilePkg?.dependencies?.['@solo-cockpit/dsh-workbench'];
      if (typeof rawSpec === 'string' && /^(file|link):/i.test(rawSpec.trim())) {
        const cleaned = rawSpec.trim().replace(/^(file|link):(\/\/)?/i, '');
        const pkgDir = process.platform === 'win32' && /^\/[A-Za-z]:/.test(cleaned) ? cleaned.slice(1) : cleaned;
        dshProfileRepoRoot = resolve(pkgDir, '..', '..');
      }
    }
  } catch {
    // 忽略读取失败
  }

  const desktopCandidates = [join(homedir(), 'Desktop', 'solo-cockpit')];
  try {
    const desktopDir = join(homedir(), 'Desktop');
    if (existsSync(desktopDir)) {
      for (const entry of readdirSync(desktopDir)) {
        const cand = join(desktopDir, entry, 'solo-cockpit');
        if (!desktopCandidates.includes(cand)) desktopCandidates.push(cand);
      }
    }
  } catch {
    // 忽略桌面扫描权限问题
  }

  const candidates = [
    config && typeof config.cockpitRoot === 'string' ? config.cockpitRoot.trim() : '',
    (process.env.SOLO_COCKPIT_ROOT ?? '').trim(),
    pinnedRoot,
    dshProfileRepoRoot,
    resolve(import.meta.dirname, '..', '..', '..'),
    ...desktopCandidates,
    join(homedir(), '.gemini', 'antigravity', 'scratch', 'solo-cockpit'),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (existsSync(join(dir, 'apps', 'web', 'dist', 'index.html'))) {
      return resolve(dir);
    }
  }
  return resolve(candidates[0] || join(homedir(), 'Desktop', 'solo-cockpit'));
}

function loadLocalCredentials(cockpitRoot, config) {
  const dataDir = resolve(
    (config && typeof config.dataDir === 'string' && config.dataDir.trim()) ||
      process.env.COCKPIT_DATA_DIR ||
      join(cockpitRoot, '.cockpit-data', 'hub')
  );
  const credPath = join(dataDir, 'bootstrap', 'local-credentials.json');
  let hubUrl = (config && typeof config.hubUrl === 'string' && config.hubUrl.trim()) || process.env.COCKPIT_HUB_URL || 'http://127.0.0.1:3721';
  let desktopBridgeToken = '';
  let mcpToken = '';
  if (existsSync(credPath)) {
    try {
      const creds = JSON.parse(readFileSync(credPath, 'utf8').replace(/^\uFEFF/, ''));
      if (creds.hubUrl && !(config && config.hubUrl)) hubUrl = creds.hubUrl;
      if (typeof creds.desktopBridgeToken === 'string') desktopBridgeToken = creds.desktopBridgeToken;
      if (typeof creds.mcpToken === 'string') mcpToken = creds.mcpToken;
    } catch {
      // ignore corrupted bootstrap file
    }
  }
  return {
    dataDir,
    hubUrl: hubUrl.replace(/\/$/, ''),
    desktopBridgeToken,
    mcpToken,
  };
}

function sendJson(res, status, body) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function checkHubHealth(hubUrl, timeoutMs = 1000) {
  try {
    const res = await fetch(`${hubUrl}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { alive: false, buildMtime: 0 };
    const data = await res.json().catch(() => ({}));
    return { alive: true, buildMtime: Number(data?.buildMtime || 0) };
  } catch {
    return { alive: false, buildMtime: 0 };
  }
}

async function isHubAlive(hubUrl, timeoutMs = 1000) {
  const h = await checkHubHealth(hubUrl, timeoutMs);
  return h.alive;
}

async function fetchHubSummary(cockpitRoot, config) {
  const cfg = loadLocalCredentials(cockpitRoot, config);
  const alive = await isHubAlive(cfg.hubUrl, 900);
  if (!alive) {
    return {
      ok: true,
      hubAlive: false,
      hubUrl: cfg.hubUrl,
      onlineNodes: 0,
      pendingApprovals: 0,
      failedTasks: 0,
      activeRooms: 0,
      consensusRooms: 0,
      runningTasks: 0,
      badgeCount: 0,
    };
  }
  try {
    const headers = cfg.desktopBridgeToken
      ? { 'x-cockpit-desktop-bridge': cfg.desktopBridgeToken }
      : cfg.mcpToken
        ? { authorization: `Bearer ${cfg.mcpToken}` }
        : {};
    const res = await fetch(`${cfg.hubUrl}/api/snapshot`, {
      headers,
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) {
      return {
        ok: true,
        hubAlive: true,
        hubUrl: cfg.hubUrl,
        needsBridgeRefresh: !cfg.desktopBridgeToken,
        onlineNodes: 0,
        pendingApprovals: 0,
        failedTasks: 0,
        activeRooms: 0,
        consensusRooms: 0,
        runningTasks: 0,
        badgeCount: 0,
      };
    }
    const snap = await res.json();
    const nodes = Array.isArray(snap.nodes) ? snap.nodes : [];
    const approvals = Array.isArray(snap.approvals) ? snap.approvals : [];
    const tasks = Array.isArray(snap.tasks) ? snap.tasks : [];
    const rooms = Array.isArray(snap.rooms) ? snap.rooms : [];

    const onlineNodes = nodes.filter((n) => n.status === 'online').length;
    const pendingApprovals = approvals.filter((a) => a.status === 'pending').length;
    const failedTasks = tasks.filter((t) => t.status === 'failed').length;
    const runningTasks = tasks.filter((t) => t.status === 'running' || t.status === 'verifying').length;
    const activeRooms = rooms.filter((r) => r.status === 'active').length;
    const consensusRooms = rooms.filter((r) => r.status === 'consensus').length;

    return {
      ok: true,
      hubAlive: true,
      hubUrl: cfg.hubUrl,
      onlineNodes,
      pendingApprovals,
      failedTasks,
      runningTasks,
      activeRooms,
      consensusRooms,
      badgeCount: pendingApprovals + failedTasks,
    };
  } catch {
    return {
      ok: true,
      hubAlive: true,
      hubUrl: cfg.hubUrl,
      onlineNodes: 0,
      pendingApprovals: 0,
      failedTasks: 0,
      runningTasks: 0,
      activeRooms: 0,
      consensusRooms: 0,
      badgeCount: 0,
    };
  }
}

let wakingPromise = null;

async function ensureLocalHubReady(cockpitRoot, config) {
  let cfg = loadLocalCredentials(cockpitRoot, config);
  const diskMtime = [
    join(cockpitRoot, 'apps', 'hub', 'dist', 'server.js'),
    join(cockpitRoot, 'apps', 'node-runner', 'dist', 'session-scanner.js'),
    join(cockpitRoot, 'apps', 'node-runner', 'dist', 'index.js'),
  ].reduce((acc, p) => {
    try {
      return existsSync(p) ? Math.max(acc, Math.floor(statSync(p).mtimeMs)) : acc;
    } catch {
      return acc;
    }
  }, 0);
  const health = await checkHubHealth(cfg.hubUrl, 1200);
  const isLocal = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(cfg.hubUrl);

  // 若本地旧版 Hub 仍在运行（buildMtime 落后于磁盘新编译产物），自动请求优雅退出以拉起新版
  if (health.alive) {
    if (isLocal && diskMtime > 0 && (!health.buildMtime || health.buildMtime + 1000 < diskMtime) && cfg.desktopBridgeToken) {
      try {
        await fetch(`${cfg.hubUrl}/api/admin/shutdown`, {
          method: 'POST',
          headers: { 'x-cockpit-desktop-bridge': cfg.desktopBridgeToken, 'content-type': 'application/json' },
          body: '{}',
          signal: AbortSignal.timeout(1500),
        });
        await new Promise((r) => setTimeout(r, 600));
      } catch {
        // ignore
      }
    } else {
      return { ok: true, hubAlive: true, hubUrl: cfg.hubUrl, hasBridgeToken: Boolean(cfg.desktopBridgeToken) };
    }
  }
  if (!isLocal) {
    throw new Error(`远端中转 Hub (${cfg.hubUrl}) 当前不可达，请检查云服务器与私网连通性`);
  }

  if (!wakingPromise) {
    wakingPromise = (async () => {
      const startScript = join(cockpitRoot, 'scripts', 'start-local.mjs');
      if (!existsSync(startScript)) {
        throw new Error(`未找到本机启动脚本: ${startScript}`);
      }
      const child = spawn(process.execPath, [startScript, '--no-open'], {
        cwd: cockpitRoot,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: { ...process.env, COCKPIT_DATA_DIR: cfg.dataDir },
      });
      child.unref();

      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 250));
        cfg = loadLocalCredentials(cockpitRoot, config);
        if (await isHubAlive(cfg.hubUrl, 1000)) {
          return { ok: true, hubAlive: true, hubUrl: cfg.hubUrl, hasBridgeToken: Boolean(cfg.desktopBridgeToken) };
        }
      }
      throw new Error('自动唤醒本机 solo-cockpit Hub 超时，请检查端口 3721 是否被占用');
    })().finally(() => {
      wakingPromise = null;
    });
  }
  return wakingPromise;
}

function serveStaticWebApp(cockpitRoot, subPath, res) {
  let effectiveRoot = cockpitRoot;
  let webDistDir = resolve(effectiveRoot, 'apps', 'web', 'dist');
  if (!existsSync(join(webDistDir, 'index.html'))) {
    const refreshed = resolveCockpitRoot({});
    const refreshedDist = resolve(refreshed, 'apps', 'web', 'dist');
    if (existsSync(join(refreshedDist, 'index.html'))) {
      effectiveRoot = refreshed;
      webDistDir = refreshedDist;
    }
  }
  if (!existsSync(join(webDistDir, 'index.html'))) {
    sendJson(res, 503, {
      ok: false,
      error: `未找到大屏构建产物 (${webDistDir})，请先在 solo-cockpit 目录运行 pnpm --filter @cockpit/web build`,
    });
    return;
  }

  const cleanRel = subPath.replace(/^\/+/, '').split('?')[0] || 'index.html';
  const target = resolve(webDistDir, cleanRel);
  if (!target.startsWith(webDistDir)) {
    sendJson(res, 403, { ok: false, error: '非法路径访问' });
    return;
  }

  let filePath = target;
  if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
    filePath = join(webDistDir, 'index.html');
  }

  const ext = extname(filePath).toLowerCase();
  const isHtml = ext === '.html';
  const content = readFileSync(filePath);
  res.writeHead(200, {
    'content-type': MIME_TYPES[ext] ?? 'application/octet-stream',
    'cache-control': isHtml ? 'no-store' : 'public, max-age=300',
    'x-frame-options': 'SAMEORIGIN',
  });
  res.end(content);
}

function proxyToHub(cockpitRoot, config, targetPathAndQuery, req, res) {
  const cfg = loadLocalCredentials(cockpitRoot, config);
  let targetUrl;
  try {
    targetUrl = new URL(`${cfg.hubUrl}${targetPathAndQuery}`);
  } catch {
    sendJson(res, 400, { ok: false, error: '无效的 Hub 代理路径' });
    return;
  }

  const isHttps = targetUrl.protocol === 'https:';
  const transport = isHttps ? https : http;
  const forwardHeaders = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    const lower = k.toLowerCase();
    // 严格剥离浏览器 Cookie/Origin/Referer 与 Host，防止跨站头透传，由服务端注入受信任环回桥接令牌
    if (['host', 'origin', 'referer', 'cookie', 'connection', 'x-cockpit-desktop-bridge', 'x-solo-cockpit-workbench'].includes(lower)) {
      continue;
    }
    forwardHeaders[lower] = v;
  }
  forwardHeaders['host'] = targetUrl.host;
  if (cfg.desktopBridgeToken) {
    forwardHeaders['x-cockpit-desktop-bridge'] = cfg.desktopBridgeToken;
  }

  const upstreamReq = transport.request(
    {
      protocol: targetUrl.protocol,
      hostname: targetUrl.hostname,
      port: targetUrl.port || (isHttps ? 443 : 80),
      method: req.method || 'GET',
      path: `${targetUrl.pathname}${targetUrl.search}`,
      headers: forwardHeaders,
    },
    (upstreamRes) => {
      const outHeaders = {};
      for (const [k, v] of Object.entries(upstreamRes.headers)) {
        if (v === undefined) continue;
        const lower = k.toLowerCase();
        // 避免向 DSH 同源域写入 Hub 的独立 Cookie 或冲突连接头
        if (['set-cookie', 'transfer-encoding', 'connection'].includes(lower)) continue;
        outHeaders[lower] = v;
      }
      outHeaders['cache-control'] = outHeaders['cache-control'] || 'no-store';
      res.writeHead(upstreamRes.statusCode || 502, outHeaders);
      res.flushHeaders?.();
      upstreamRes.pipe(res);
    }
  );

  upstreamReq.on('error', (err) => {
    if (!res.headersSent) {
      sendJson(res, 502, {
        ok: false,
        error: `无法连接 solo-cockpit Hub (${cfg.hubUrl})：${err.message}`,
      });
    } else if (!res.writableEnded) {
      res.end();
    }
  });

  res.on('close', () => {
    if (!res.writableEnded && !upstreamReq.destroyed) upstreamReq.destroy();
  });

  if (req.method && !['GET', 'HEAD'].includes(req.method.toUpperCase())) {
    req.pipe(upstreamReq);
  } else {
    upstreamReq.end();
  }
}

export function extractMessagesFromDshEvents(events) {
  const messages = [];
  let pendingTools = [];
  let pendingThoughts = [];
  let pendingModels = [];
  let pendingRequestUsages = [];
  let pendingModelSource = 'unknown';
  let currentSelectedModel;
  let isRunning = false;
  let lastTurnError = null;
  let currentUserMessage;
  let addedTools = [];

  const recordStepTelemetry = (data, msgObj, ev, ts) => {
    const realModelRaw =
      msgObj?.model ||
      data?.model ||
      data?.response?.model ||
      data?.meta?.model ||
      ev?.model;
    const realModel = typeof realModelRaw === 'string' && realModelRaw.trim() ? realModelRaw.trim() : undefined;
    if (realModel && !pendingModels.includes(realModel)) {
      pendingModels.push(realModel);
    }
    if (realModel) {
      pendingModelSource = data?.response?.model || msgObj?.model ? 'response_receipt' : 'event_stream';
    }
    const usage = msgObj?.usage || data?.usage || data?.response?.usage || {};
    const inputTokens = Number(usage.inputTokens ?? usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
    const outputTokens = Number(usage.outputTokens ?? usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
    const totalTokens = Number(usage.totalTokens ?? usage.total_tokens ?? inputTokens + outputTokens) || 0;
    const reqIdRaw =
      msgObj?.requestId ||
      data?.requestId ||
      data?.response?.id ||
      msgObj?.id ||
      data?.id;
    const reqId = reqIdRaw
      ? String(reqIdRaw)
      : realModel || totalTokens > 0
        ? `dsh_ev_${ev?.seq ?? messages.length}_${pendingRequestUsages.length}`
        : '';
    if (reqId && (realModel || totalTokens > 0) && !pendingRequestUsages.some((u) => u.requestId === reqId)) {
      pendingRequestUsages.push({
        requestId: reqId,
        model: realModel || 'unknown',
        tokens: totalTokens,
        ts: ts || Date.now(),
      });
    }
  };

  for (const ev of events || []) {
    const type = String(ev?.type || '');
    const ts = Number(ev?.time || ev?.createdAt || 0);
    const data = ev?.data || {};
    if (type === 'model/selection' || type === 'session/model') {
      const sel = data.model || data.selectedModel;
      if (typeof sel === 'string' && sel.trim()) currentSelectedModel = sel.trim();
    } else if (type === 'turn/start' || type === 'step/start') {
      isRunning = true;
    } else if (type === 'developer/message') {
      const msgObj = data.message || data;
      const parts = Array.isArray(msgObj?.content) ? msgObj.content : [];
      for (const p of parts) {
        if (p && p.type === 'tool-addition' && typeof p.toolName === 'string' && !addedTools.includes(p.toolName)) {
          addedTools.push(p.toolName);
        }
      }
    } else if (type === 'assistant/attempt') {
      const stream = Array.isArray(data.stream) ? data.stream : [];
      for (const item of stream) {
        const failure = item?.chunk?.reason?.kind === 'error' ? item.chunk.reason.failure : null;
        if (failure) {
          lastTurnError = {
            code: String(failure.code || 'RUN_ERROR'),
            message: String(failure.message || 'DSH 本轮运行失败'),
            turn: typeof data.turn === 'number' ? data.turn : undefined,
            ts: Number(item?.time || ts || Date.now()),
            addedTools: addedTools.length > 0 ? [...addedTools] : undefined,
          };
        }
      }
    } else if (type === 'turn/end' || type === 'session/end-seed') {
      isRunning = false;
      const endReason = data?.reason?.kind;
      if (type === 'turn/end' && /^(?:error|abort(?:ed)?|cancel(?:led|ed)?|interrupted)$/i.test(endReason || '')) {
        const errObj = data.reason.error || data.reason.failure || {};
        lastTurnError = {
          code: String(errObj.code || lastTurnError?.code || (endReason === 'error' ? 'RUN_ERROR' : 'ABORTED')),
          message: String(errObj.message || lastTurnError?.message || 'DSH 本轮运行失败'),
          turn: typeof data.turn === 'number' ? data.turn : lastTurnError?.turn,
          ts: ts || lastTurnError?.ts || Date.now(),
          addedTools: addedTools.length > 0 ? [...addedTools] : lastTurnError?.addedTools,
        };
        if (currentUserMessage) {
          currentUserMessage.turnState = 'failed';
          currentUserMessage.turnError = lastTurnError;
        }
      } else if (type === 'turn/end' && currentUserMessage?.turnState === 'pending') {
        currentUserMessage.turnState = 'finished';
      }
    } else if (type === 'response/receipt' || type === 'model/response' || type === 'step/end') {
      recordStepTelemetry(data, data.message || data, ev, ts);
    } else if (type === 'user/message') {
      // DSH injects runtime-context / skill-catalog / time-context as user/message events inside the user's turn.
      // Only genuine user inputs (source.kind === 'user' or omitted source.kind) start a new user turn.
      if (data.source?.kind && data.source.kind !== 'user') continue;
      isRunning = true;
      lastTurnError = null;
      addedTools = [];
      pendingTools = [];
      pendingThoughts = [];
      pendingModels = [];
      pendingRequestUsages = [];
      pendingModelSource = 'unknown';
      const parts = Array.isArray(data.content) ? data.content : [];
      const text = parts
        .filter((p) => p && (p.type === 'text' || p.type === 'input_text') && typeof p.text === 'string')
        .map((p) => p.text)
        .join('\n');
      currentUserMessage = { id: String(data.id || `u_${ev?.seq ?? messages.length}`), role: 'user', text, ts, turnState: 'pending' };
      messages.push(currentUserMessage);
    } else if (type === 'tool/call') {
      pendingTools.push({
        name: String(data.name || data.tool || 'tool'),
        summary: JSON.stringify(data.arguments || data.input || {}).slice(0, 140),
      });
    } else if (type === 'assistant/message') {
      const msgObj = data.message || data;
      recordStepTelemetry(data, msgObj, ev, ts);
      const parts = Array.isArray(msgObj.content) ? msgObj.content : Array.isArray(data.content) ? data.content : [];
      const texts = [];
      const thoughts = [];
      for (const p of parts) {
        if (!p || typeof p !== 'object') continue;
        if (p.type === 'text' && typeof p.text === 'string') texts.push(p.text);
        else if ((p.type === 'thinking' || p.type === 'reasoning') && typeof (p.thinking || p.text) === 'string') {
          thoughts.push(p.thinking || p.text);
        }
        else if ((p.type === 'tool-call' || p.type === 'tool_use') && (p.toolName || p.name)) {
          pendingTools.push({
            name: String(p.toolName || p.name),
            summary: JSON.stringify(p.args || p.input || {}).slice(0, 140),
          });
        }
      }
      const text = texts.join('\n').trim();
      const th = thoughts.join('\n').trim();
      if (th) pendingThoughts.push(th);
      // 仅当产出真正的可见文本回复时才推入最终 assistant 消息（避免多步工具调用中间帧被前端提前截走！）
      if (text) {
        const mergedTh = pendingThoughts.join('\n\n').trim();
        // 真实执行模型严禁回填静态预设名；缺失时诚实标 unknown
        const models = pendingModels.length > 0 ? [...pendingModels] : ['unknown'];
        const model = models[0] || 'unknown';
        const mixed = models.length > 1;
        const modelSource = pendingModels.length > 0 ? pendingModelSource : 'unknown';
        messages.push({
          id: String(msgObj.id || data.id || `a_${ev?.seq ?? messages.length}`),
          role: 'assistant',
          text,
          selectedModel: currentSelectedModel,
          model,
          models,
          mixed,
          modelSource,
          requestUsages: pendingRequestUsages.length > 0 ? [...pendingRequestUsages] : undefined,
          thoughts: mergedTh || undefined,
          tools: pendingTools.length > 0 ? pendingTools : undefined,
          ts,
        });
        pendingTools = [];
        pendingThoughts = [];
        pendingModels = [];
        pendingRequestUsages = [];
        pendingModelSource = 'unknown';
      }
    }
  }
  return { messages, isRunning, selectedModel: currentSelectedModel, lastTurnError };
}

function readDshAnchor(live, anchor) {
  const anchorIndex = live.messages.findLastIndex((msg) =>
    msg.role === 'user' && String(msg.text || '').split(/\r?\n/, 1)[0] === anchor);
  if (anchorIndex < 0) return { anchorIndex };
  const anchoredUser = live.messages[anchorIndex];
  if (anchoredUser.turnState === 'failed') return { anchorIndex, error: anchoredUser.turnError };
  if (anchoredUser.turnState !== 'finished') return { anchorIndex };
  const nextUser = live.messages.findIndex((msg, idx) => idx > anchorIndex && msg.role === 'user');
  const anchoredMessages = live.messages.slice(anchorIndex + 1, nextUser === -1 ? undefined : nextUser);
  return { anchorIndex, reply: anchoredMessages.findLast((msg) => {
    const text = String(msg.text || '').trim();
    return msg.role === 'assistant' && text && text !== '（已执行工具调用）';
  }) };
}

export function readDshRoomReceipt(live, anchor) {
  const anchored = readDshAnchor(live, anchor);
  return anchored.reply || anchored.error ? anchored : null;
}

export function dshRoomReceiptAction(receipt, mayHandoff, allowFallback) {
  if (receipt?.reply) return 'post';
  if (!receipt?.error) return 'pending';
  if (receipt.error.code !== 'CAPABILITY_SNAPSHOT_MISMATCH' || allowFallback === false) return 'post';
  return mayHandoff ? 'handoff' : 'pending';
}

async function bindDshRoomTurnTarget(roomUrl, headers, claimKey, targetSessionId, previousTargetSessionId) {
  const response = await fetch(`${roomUrl}/claim-dsh-turn/target`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ claimKey, targetSessionId, previousTargetSessionId }),
    signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error(`DSH 目标会话绑定未确认 (${response.status})`);
}

export async function loadClaimedDshDialoguePrompt({ roomUrl, headers, speakerRunId, revision, fetchImpl = fetch }) {
  const query = new URLSearchParams({ speakerRunId, revision: String(revision) });
  const promptRes = await fetchImpl(`${roomUrl}/dialogue-prompt?${query}`, {
    headers,
    signal: AbortSignal.timeout(3000),
  });
  if (!promptRes.ok) return null;
  const prompt = (await promptRes.json().catch(() => null))?.prompt;
  if (typeof prompt !== 'string' || !prompt.trim()) return null;
  const claimRes = await fetchImpl(`${roomUrl}/claim-dsh-turn`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ revision, speakerRunId }),
    signal: AbortSignal.timeout(3000),
  });
  if (!claimRes.ok) return null;
  const claim = await claimRes.json().catch(() => null);
  const resumeOnly = claim?.claimed === false && claim.resumeOnly === true;
  if ((!resumeOnly && claim?.claimed !== true) || typeof claim?.claimKey !== 'string' || !claim.claimKey) return null;
  return {
    prompt,
    claimKey: claim.claimKey,
    resumeOnly,
    targetSessionId: typeof claim.targetSessionId === 'string' && claim.targetSessionId ? claim.targetSessionId : undefined,
  };
}

export async function prepareClaimedDshDialogue({ claim, preferredSessionId, anchor, inspect, send, recordTarget }) {
  let targetSessionId = claim.resumeOnly ? claim.targetSessionId : (claim.targetSessionId || preferredSessionId);
  if (claim.resumeOnly && !targetSessionId) return null;
  const live = targetSessionId ? await inspect(targetSessionId) : { messages: [], isRunning: false };
  const anchored = readDshAnchor(live, anchor);
  if (claim.resumeOnly) {
    return anchored.anchorIndex < 0 ? null : { targetSessionId, anchored, selectedModel: live.selectedModel };
  }
  if (anchored.anchorIndex < 0) {
    let boundSessionId;
    try {
      await send(targetSessionId, async (sid) => {
        await recordTarget(sid);
        boundSessionId = sid;
      });
    } catch (err) {
      if (!boundSessionId) throw err;
    }
    if (!boundSessionId) return null;
    targetSessionId = boundSessionId;
  } else if (!claim.targetSessionId) {
    await recordTarget(targetSessionId);
  }
  return { targetSessionId, anchored, selectedModel: live.selectedModel };
}

export async function driveDshHostSummary({ roomUrl, headers, hostRunId, sessionId, requests, inspect, send, fetchImpl = fetch }) {
  const endpoint = `${roomUrl}/host-summary`;
  const response = await fetchImpl(endpoint, { headers, signal: AbortSignal.timeout(3000) });
  if (!response.ok) return;
  const pending = await response.json().catch(() => null);
  if (pending?.pending === false) {
    requests.delete(roomUrl);
    return 'inactive';
  }
  if (pending?.pending !== true) return;
  const { requestId, prompt, targetSessionId } = pending;
  if (pending.hostRunId !== hostRunId || !sessionId || typeof requestId !== 'string' || !/^[\w-]+$/.test(requestId)
    || typeof prompt !== 'string' || !prompt.trim()) return;
  let request = requests.get(roomUrl);
  if (request?.requestId !== requestId) request = undefined;
  if (request?.completed || (request && request.sessionId !== sessionId)) return;

  const anchor = `[ROOM_SUMMARY:${requestId}]`;
  const target = targetSessionId || sessionId;
  const live = await inspect(target);
  const anchored = readDshAnchor(live, anchor);
  const bindTarget = async (sid) => {
    const bound = await fetchImpl(`${endpoint}/target`, {
      method: 'POST', headers,
      body: JSON.stringify({ requestId, targetSessionId: sid }),
      signal: AbortSignal.timeout(3000),
    });
    if (!bound.ok) throw new Error(`DSH 主持总结目标会话绑定未确认 (${bound.status})`);
  };
  if (!request) {
    if (live.isRunning && !targetSessionId && anchored.anchorIndex < 0) return;
    const claimRes = await fetchImpl(`${endpoint}/claim`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ requestId }),
      signal: AbortSignal.timeout(3000),
    });
    if (!claimRes.ok) return;
    const claim = await claimRes.json().catch(() => null);
    if (claim?.requestId !== requestId || (claim.claimed !== true && claim.resumeOnly !== true)
      || (claim.targetSessionId && claim.targetSessionId !== target)) return;
    request = { requestId, sessionId, completed: false };
    requests.set(roomUrl, request);
    if (claim.claimed === true && pending.claimed !== true && anchored.anchorIndex < 0) {
      // Record ownership before the call. An ambiguous acknowledgement only permits anchor reconciliation.
      await send({ sessionId: target, message: `${anchor}\n${prompt}`, beforeSubmit: bindTarget });
      return;
    }
  }

  if (!anchored.reply) return;
  // An older bridge may have submitted before the ledger stored its target.
  if (!targetSessionId) await bindTarget(target);
  const result = await fetchImpl(`${endpoint}/complete`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ requestId, rawSummary: anchored.reply.text.trim() }),
    signal: AbortSignal.timeout(8000),
  });
  if (result.ok || result.status === 400 || result.status === 409 || result.status === 422) request.completed = true;
}

// DSH 0.2 checks the request here. DSH 0.3 admits a live owner via the required webServer route.
function workbenchRejection(ctx, req, peer) {
  const connection = typeof ctx.get === 'function' ? ctx.get('connection') : ctx.connection;
  if (typeof connection?.requestRejection === 'function') {
    const rejection = connection.requestRejection(req);
    if (rejection !== undefined || peer === undefined) return rejection;
  }
  if (peer === undefined) return 503;
  if (peer?.signal?.aborted !== false) return 401;
  if (peer.principal?.kind !== 'owner') return 403;
}

export function apply(ctx, config = {}) {
  const webServer = ctx.webServer;
  if (!webServer || typeof webServer.register !== 'function') {
    ctx.logger?.(name)?.warn?.('未检测到 webServer 服务，跳过 solo-cockpit 工作台路由注册');
    return;
  }
  const cockpitRoot = resolveCockpitRoot(config);
  const liveDshHandles = new Map();

  const logFilePath = () => join(loadLocalCredentials(cockpitRoot, config).dataDir, 'dsh-workbench.log');
  const writePluginLog = (msg) => {
    try {
      const p = logFilePath();
      mkdirSync(resolve(p, '..'), { recursive: true });
      appendFileSync(p, `${new Date().toISOString()} [pid=${process.pid}] ${msg}\n`, 'utf8');
    } catch {
      // ignore
    }
  };

  // 写入启动回执，方便零猜测核验 DSH 桌面宿主实际加载状态
  try {
    const cfg0 = loadLocalCredentials(cockpitRoot, config);
    mkdirSync(cfg0.dataDir, { recursive: true });
    writeFileSync(
      join(cfg0.dataDir, 'dsh-workbench-boot.json'),
      JSON.stringify(
        {
          hostPid: process.pid,
          mountedAt: new Date().toISOString(),
          cockpitRoot,
          hasWebServer: Boolean(ctx.webServer),
          hasAgents: Boolean(ctx.agents || ctx.get?.('agents')),
          hasAgentPresets: Boolean(ctx.agentPresets || ctx.get?.('agentPresets')),
          hasDefaultModel: Boolean(ctx.agentDefaultModel || ctx.get?.('agentDefaultModel')),
          hasSessionController: Boolean(ctx.get?.('sessionController')),
          defaultModel: (ctx.agentDefaultModel || ctx.get?.('agentDefaultModel'))?.currentSelection?.() || null,
        },
        null,
        2
      ),
      'utf8'
    );
    writePluginLog('dsh-workbench booted cleanly');
  } catch {
    // ignore
  }

  const readJsonBody = (req) =>
    new Promise((resolveBody, rejectBody) => {
      const chunks = [];
      let total = 0;
      req.on('data', (c) => {
        total += c.length;
        if (total > 1024 * 1024) {
          rejectBody(new Error('请求体过大'));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8').trim();
          resolveBody(text ? JSON.parse(text) : {});
        } catch {
          rejectBody(new Error('非法 JSON 请求体'));
        }
      });
      req.on('error', rejectBody);
    });

  const getMasterBrainMetaPath = () => {
    const cfg = loadLocalCredentials(cockpitRoot, config);
    return join(cfg.dataDir, 'master-brain-dsh.json');
  };

  const loadMasterBrainMeta = () => {
    const p = getMasterBrainMetaPath();
    if (existsSync(p)) {
      try {
        const parsed = JSON.parse(readFileSync(p, 'utf8'));
        const resolved = resolveCockpitDshWorkspaceTarget(parsed?.cwd);
        return {
          ...parsed,
          sessionId: parsed?.sessionId || 'session-solo-cockpit-master-brain',
          cwd: resolved.path,
          model: parsed?.model || 'deepseek-flash',
        };
      } catch {
        // ignore
      }
    }
    return {
      sessionId: 'session-solo-cockpit-master-brain',
      cwd: COCKPIT_DSH_WORKSPACE_DIR,
      model: 'deepseek-flash',
    };
  };

  const saveMasterBrainMeta = (meta) => {
    const p = getMasterBrainMetaPath();
    mkdirSync(resolve(p, '..'), { recursive: true });
    writeFileSync(p, JSON.stringify(meta, null, 2), 'utf8');
  };

  const inspectDshLiveSession = async (sessionId) => {
    const controller = typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined;
    if (controller && typeof controller.inspect === 'function') {
      try {
        const res = await controller.inspect(sessionId);
        if (Array.isArray(res?.events) && res.events.length > 0) {
          return extractMessagesFromDshEvents(res.events);
        }
      } catch {
        // fallback below
      }
    }
    const agents = ctx.agents || (typeof ctx.get === 'function' ? ctx.get('agents') : undefined);
    const live = liveDshHandles.get(sessionId)?.agent || agents?.get?.(sessionId);
    const snap = typeof live?.session?.snapshotEvents === 'function' ? live.session.snapshotEvents() : live?.session?.events;
    if (Array.isArray(snap) && snap.length > 0) {
      return extractMessagesFromDshEvents(snap);
    }
    // 磁盘 Zstd 事件流兜底：无论 DSH 刚重启尚未挂载会话，还是用户在原生窗口直接回复，均 100% 实时可读！
    const diskEvents = readDshSessionEventsFromDisk(sessionId);
    if (diskEvents.length > 0) {
      return extractMessagesFromDshEvents(diskEvents);
    }
    return { messages: [], isRunning: false };
  };

  const ensureAndPromptDshSession = async ({
    isMasterBrain, sessionId, cwd, message, preserveSessionSelection = false, singleSubmission = false, submissionSignal, beforeSubmit,
  }) => {
    const agents = ctx.agents || (typeof ctx.get === 'function' ? ctx.get('agents') : undefined);
    const controller = typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined;
    const agentPresets = ctx.agentPresets || (typeof ctx.get === 'function' ? ctx.get('agentPresets') : undefined);
    const defaultModelSvc = ctx.agentDefaultModel || (typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : undefined);
    const workspaceRegistry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined;
    const selection = defaultModelSvc?.currentSelection?.() || {};
    const provider = selection.provider || 'deepseek-account';
    const model = selection.model || 'deepseek-flash';

    writePluginLog(`dsh-chat request: isMasterBrain=${Boolean(isMasterBrain)} sessionId=${sessionId || 'new'} model=${provider}/${model}`);
    if (!agents?.create && !controller?.prompt) {
      throw new Error('当前 DeepSeek Harness Host 未暴露 agents/sessionController 服务');
    }

    let targetSessionId = sessionId;
    let targetCwd = resolveCockpitDshWorkspaceTarget(cwd).path;
    if (isMasterBrain) {
      const meta = loadMasterBrainMeta();
      targetSessionId = meta.sessionId;
      targetCwd = resolveCockpitDshWorkspaceTarget(meta.cwd || targetCwd).path;
      saveMasterBrainMeta({ sessionId: targetSessionId, cwd: targetCwd, model });
    }
    if (!targetSessionId) {
      targetSessionId = `session-${crypto.randomUUID()}`;
    }
    let resolvedWorkspace;
    if (!preserveSessionSelection) {
      const ensured = await ensureDshWorkspaceForCwd(workspaceRegistry, targetCwd, writePluginLog);
      resolvedWorkspace = ensured.workspace;
      targetCwd = ensured.cwd;
    }

    // 选择可用的预设（优先 hermes-governed，若不可用退回 standard）
    let chosenPreset = 'hermes-governed';
    if (agentPresets && typeof agentPresets.list === 'function') {
      try {
        const list = await agentPresets.list();
        const governed = list?.find?.((p) => p.id === 'hermes-governed' && !p.broken);
        if (!governed) chosenPreset = 'standard';
      } catch {
        // keep default
      }
    }

    const setup = async (agentCtx) => {
      if (agentPresets && typeof agentPresets.mount === 'function') {
        try {
          await agentPresets.mount(agentCtx, chosenPreset);
        } catch (err) {
          writePluginLog(`preset mount(${chosenPreset}) fallback: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    };

    let liveAgent = liveDshHandles.get(targetSessionId)?.agent || agents?.get?.(targetSessionId);
    if (!liveAgent && agents) {
      const runWithoutInitiator = (fn) => (typeof agents.withoutInitiator === 'function' ? agents.withoutInitiator(fn) : fn());
      if (typeof agents.resume === 'function') {
        try {
          const resumed = await runWithoutInitiator(() =>
            agents.resume(preserveSessionSelection
              ? { sessionId: targetSessionId }
              : { sessionId: targetSessionId, agentOptions: { provider, model }, setup })
          );
          if (resumed?.agent) {
            liveDshHandles.set(targetSessionId, resumed);
            liveAgent = resumed.agent;
          }
        } catch {
          // 首次创建尚未落盘，走 create
        }
      }
      if (!liveAgent && !preserveSessionSelection && typeof agents.create === 'function') {
        try {
          const created = await runWithoutInitiator(() =>
            agents.create({
              sessionId: targetSessionId,
              meta: { cwd: targetCwd, agentPreset: chosenPreset },
              agentOptions: { provider, model },
              setup,
            })
          );
          if (created?.agent) {
            liveDshHandles.set(targetSessionId, created);
            liveAgent = created.agent;
            try {
              liveAgent.session?.append?.('model/selection', { provider, model });
              if (isMasterBrain) {
                liveAgent.session?.append?.('session/title', {
                  title: '🧠 主脑总指挥 (DeepSeek Flash)',
                  source: { kind: 'user' },
                });
              } else if (targetSessionId.startsWith('session-cockpit-brain-')) {
                const roomTag = targetSessionId.replace(/^session-cockpit-brain-/, '').replace(/-r[a-z0-9]+$/, '');
                liveAgent.session?.append?.('session/title', {
                  title: `🧠 群主脑 · ${roomTag}`,
                  source: { kind: 'user' },
                });
              }
            } catch {
              // ignore optional metadata append
            }
            try {
              const ws =
                resolvedWorkspace ||
                (await ensureDshWorkspaceForCwd(workspaceRegistry, targetCwd, writePluginLog)).workspace;
              if (ws && typeof ws.attachSession === 'function') {
                await ws.attachSession(targetSessionId);
              }
            } catch (attachErr) {
              writePluginLog(`workspace attachSession skipped (${targetSessionId}): ${attachErr instanceof Error ? attachErr.message : String(attachErr)}`);
            }
          }
        } catch (createErr) {
          const msg = createErr instanceof Error ? createErr.message : String(createErr);
          if (/already exists/i.test(msg)) {
            writePluginLog(`create 命中已存在会话 (${targetSessionId})，回退无选项 resume / get`);
            liveAgent = agents?.get?.(targetSessionId);
            if (!liveAgent && typeof agents.resume === 'function') {
              try {
                const retryResumed = await runWithoutInitiator(() => agents.resume({ sessionId: targetSessionId }));
                if (retryResumed?.agent) {
                  liveDshHandles.set(targetSessionId, retryResumed);
                  liveAgent = retryResumed.agent;
                }
              } catch {
                // 交由下方 controller.prompt 兜底
              }
            }
          } else {
            throw createErr;
          }
        }
      }
    }

    const requestId = crypto.randomUUID();
    const content = [{ type: 'text', text: message }];
    const signal = submissionSignal ?? new AbortController().signal;
    signal.throwIfAborted();
    if (beforeSubmit) await beforeSubmit(targetSessionId);
    signal.throwIfAborted();
    if (controller && typeof controller.prompt === 'function') {
      try {
        await controller.prompt({ requestId, sessionId: targetSessionId, mode: 'queue', content }, signal);
      } catch (err) {
        if (singleSubmission) throw err;
        writePluginLog(`controller.prompt failed, trying agent.followup: ${err instanceof Error ? err.message : String(err)}`);
        if (liveAgent && typeof liveAgent.followup === 'function') {
          liveAgent.followup({
            id: requestId,
            role: 'user',
            content,
            source: { kind: 'user', rpcId: requestId },
          });
        } else {
          throw err;
        }
      }
    } else if (liveAgent && typeof liveAgent.followup === 'function') {
      const submitted = liveAgent.followup({
        id: requestId,
        role: 'user',
        content,
        source: { kind: 'user', rpcId: requestId },
      });
      if (singleSubmission) await submitted;
    } else {
      throw new Error(`无法向 DSH 会话 ${targetSessionId} 投递消息`);
    }

    writePluginLog(`dsh-chat accepted: sessionId=${targetSessionId}`);
    return { ok: true, sessionId: targetSessionId, model, provider, preset: chosenPreset, accepted: true };
  };

  const submitRoomDshSession = async (input, timeoutMs = 120_000) => {
    const signal = AbortSignal.timeout(timeoutMs);
    signal.throwIfAborted();
    let onAbort;
    const deadline = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([
        deadline,
        ensureAndPromptDshSession({ ...input, singleSubmission: true, submissionSignal: signal }),
      ]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  };

  /**
   * 同会话热切模（session.selectModel / model/selection 事件）：
   * - 下一次请求生效（不打断正在生成的回复）
   * - 严格保留原会话权限/沙箱/Preset，绝不自动切 danger-full-access
   */
  const selectDshSessionModel = async ({ sessionId, model, provider }) => {
    const sid = String(sessionId || '').trim();
    const targetModel = String(model || '').trim();
    if (!sid || !targetModel) {
      throw new Error('同会话切模必须提供 sessionId 与目标 model');
    }
    const agents = ctx.agents || (typeof ctx.get === 'function' ? ctx.get('agents') : undefined);
    const controller = typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined;
    const defaultModelSvc = ctx.agentDefaultModel || (typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : undefined);
    const curSel = defaultModelSvc?.currentSelection?.() || {};
    const resolvedProvider = String(provider || curSel.provider || 'deepseek-account').trim();

    let method = 'none';
    let liveAgent = liveDshHandles.get(sid)?.agent || agents?.get?.(sid);
    if (!liveAgent && typeof agents?.resume === 'function') {
      try {
        const runWithoutInitiator = (fn) => (typeof agents.withoutInitiator === 'function' ? agents.withoutInitiator(fn) : fn());
        const resumed = await runWithoutInitiator(() => agents.resume({ sessionId: sid }));
        if (resumed?.agent) {
          liveDshHandles.set(sid, resumed);
          liveAgent = resumed.agent;
        }
      } catch {
        // 继续尝试 controller.selectModel
      }
    }

    if (controller && typeof controller.selectModel === 'function') {
      await controller.selectModel({ sessionId: sid, provider: resolvedProvider, model: targetModel });
      method = 'controller.selectModel';
    } else if (liveAgent && typeof liveAgent.session?.selectModel === 'function') {
      await liveAgent.session.selectModel({ provider: resolvedProvider, model: targetModel });
      method = 'session.selectModel';
    } else if (liveAgent && typeof liveAgent.selectModel === 'function') {
      await liveAgent.selectModel({ provider: resolvedProvider, model: targetModel });
      method = 'agent.selectModel';
    } else if (liveAgent && typeof liveAgent.session?.append === 'function') {
      liveAgent.session.append('model/selection', { provider: resolvedProvider, model: targetModel });
      method = 'session.append(model/selection)';
    } else {
      throw new Error(`当前 DSH 会话 ${sid} 未暴露 selectModel 或 model/selection 写入通道`);
    }

    try {
      const mb = loadMasterBrainMeta();
      if (mb.sessionId === sid) {
        saveMasterBrainMeta({ ...mb, model: targetModel });
      }
    } catch {
      // ignore
    }

    writePluginLog(`dsh-select-model ok: sessionId=${sid} model=${resolvedProvider}/${targetModel} via=${method}`);
    return {
      ok: true,
      sessionId: sid,
      selectedModel: targetModel,
      provider: resolvedProvider,
      method,
      effectiveFrom: 'next_request',
      preservedPermissions: true,
    };
  };

  // ==================== 宿主后端常驻 DSH 群成员自动接力引擎 ====================
  // 无论用户当前停留在「联调工作台」还是切去原对话窗口围观，均由宿主后端稳定驱动并回写群聊！
  const busyDshRoomSessions = new Set();
  const busyBrainRequests = new Set();
  const attemptedDshRoomRevisions = new Map();
  const dshSummaryRequests = new Map();
  const inactiveSummaryRevisions = new Map();
  const CIRCLE_BADGES = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'];
  const formatBadge = (p, hostRunId, idx) => {
    const circle = CIRCLE_BADGES[Math.max(0, (p.seatNumber ?? idx + 1) - 1)] || `(${idx + 1})`;
    const appMap = { codex: 'Codex', antigravity: 'Anti', workbuddy: 'WB', dsh: 'DSH', claude: 'Claude', opencode: 'OpenCode' };
    const app = appMap[p.tool] || p.roleLabel || 'AI';
    const isHost = hostRunId ? p.runId === hostRunId : idx === 0;
    return `${circle} ${app}${isHost ? '｜主持' : ''}`;
  };
  const parseTrailingSignal = (raw) => {
    const lines = String(raw || '').replace(/\r\n/g, '\n').split('\n');
    let idx = lines.length - 1;
    while (idx >= 0 && !lines[idx].trim()) idx -= 1;
    if (idx >= 0) {
      const m = lines[idx].trim().match(/^\[SIGNAL\s*:\s*(AGREE|ASK_PEER|ESCALATE)\]$/i);
      if (m) {
        return {
          signal: m[1].toUpperCase(),
          cleanText: lines.slice(0, idx).join('\n').trim() || String(raw).trim(),
        };
      }
    }
    return { signal: 'ASK_PEER', cleanText: String(raw || '').trim() };
  };

  const pollAndDriveDshRooms = async () => {
    const cfg = loadLocalCredentials(cockpitRoot, config);
    if (!cfg.desktopBridgeToken) return;
    const bridgeHeaders = {
      'x-cockpit-desktop-bridge': cfg.desktopBridgeToken,
      'content-type': 'application/json',
    };
    let rooms = [];
    try {
      const res = await fetch(`${cfg.hubUrl}/api/rooms`, {
        headers: bridgeHeaders,
        signal: AbortSignal.timeout(2000),
      });
      if (!res.ok) return;
      const data = await res.json();
      rooms = Array.isArray(data?.rooms) ? data.rooms : [];
    } catch {
      return;
    }

    for (const rm of rooms) {
      if (!rm) continue;
      const roomUrl = `${cfg.hubUrl}/api/rooms/${encodeURIComponent(rm.roomId)}`;
      const participants = Array.isArray(rm.participants) ? rm.participants : [];
      const pin = rm.pinnedSummary;
      const host = participants.find((p) => p.runId === rm.hostRunId);
      const currentSummaryPending = host?.tool === 'dsh' && pin?.status === 'host_timeout_fallback' && pin.triggerReason === 'host_timeout'
        && pin.stage === rm.stage && pin.proposalVersion === rm.proposalVersion
        && pin.hostTerm === rm.hostTerm && pin.memberVer === rm.memberVer;
      if (currentSummaryPending && inactiveSummaryRevisions.get(rm.roomId) !== rm.revision) {
        const originalSessionId = host.sourceSessionId || host.sessionId;
        const lastRoundSessionId = host.actualSessionId || originalSessionId;
        if (host.online !== false && originalSessionId
          && !busyDshRoomSessions.has(originalSessionId) && !busyDshRoomSessions.has(lastRoundSessionId)) {
          busyDshRoomSessions.add(originalSessionId);
          void driveDshHostSummary({
            roomUrl, headers: bridgeHeaders, hostRunId: host.runId, sessionId: originalSessionId,
            requests: dshSummaryRequests,
            inspect: inspectDshLiveSession,
            send: (input) => submitRoomDshSession({
              ...input, isMasterBrain: false, cwd: host.cwd, preserveSessionSelection: true,
            }, 600_000),
          }).then((result) => {
            if (result === 'inactive') inactiveSummaryRevisions.set(rm.roomId, rm.revision);
          }).catch(() => {
            writePluginLog(`dsh-host-summary: 等待原会话回执或 Hub 确认 (${rm.roomId})`);
          }).finally(() => busyDshRoomSessions.delete(originalSessionId));
        }
        // 限轮或达成共识后暂时仍是 active，主持的下一条普通轮次不可与总结并发。
        continue;
      } else {
        dshSummaryRequests.delete(roomUrl);
        if (!currentSummaryPending) inactiveSummaryRevisions.delete(rm.roomId);
      }
      if (rm.status !== 'active' || !rm.activeSpeakerRunId) continue;
      const sIdx = participants.findIndex((p) => p.runId === rm.activeSpeakerRunId);
      if (sIdx < 0) continue;
      const speaker = participants[sIdx];
      if (!speaker || speaker.tool !== 'dsh' || speaker.online === false) continue;

      const preferredSessionId = speaker.actualSessionId || speaker.sessionId || '';
      const lockKey = preferredSessionId || `${rm.roomId}:${speaker.runId}`;
      if (busyDshRoomSessions.has(lockKey)) continue;
      busyDshRoomSessions.add(lockKey);

      void (async () => {
        const turnStartTs = Date.now();
        let targetLockKey;
        try {
          const claim = await loadClaimedDshDialoguePrompt({
            roomUrl, headers: bridgeHeaders, revision: rm.revision, speakerRunId: speaker.runId,
          });
          if (!claim || (!claim.resumeOnly && attemptedDshRoomRevisions.get(rm.roomId) === rm.revision)) return;
          if (!claim.resumeOnly) attemptedDshRoomRevisions.set(rm.roomId, rm.revision);
          if (claim.targetSessionId && claim.targetSessionId !== lockKey) {
            if (busyDshRoomSessions.has(claim.targetSessionId)) return;
            targetLockKey = claim.targetSessionId;
            busyDshRoomSessions.add(targetLockKey);
          }
          const deadline = turnStartTs + 600_000;
          const sentProposalVersion = rm.proposalVersion ?? 1;
          const selfBadge = formatBadge(speaker, rm.hostRunId, sIdx);
          const roomTurnAnchor = `[ROOM_TURN:${rm.roomId}:r${rm.currentRound}:rev${rm.revision}]`;
          const message = `${roomTurnAnchor}\n${claim.prompt}`;
          const prepared = await prepareClaimedDshDialogue({
            claim,
            preferredSessionId,
            anchor: roomTurnAnchor,
            inspect: inspectDshLiveSession,
            recordTarget: (sid) => bindDshRoomTurnTarget(roomUrl, bridgeHeaders, claim.claimKey, sid),
            send: (sessionId, beforeSubmit) => submitRoomDshSession({
              sessionId: sessionId || undefined, cwd: speaker.cwd, message, beforeSubmit,
            }, Math.max(1, deadline - Date.now())),
          });
          if (!prepared) return;
          let { targetSessionId, anchored } = prepared;
          const selectedModelAtSend = prepared.selectedModel || currentDefaultSelectedModel();
          let fallbackReason;
          const pollForReceipt = async (sessionId, initial) => {
            let result = initial?.reply || initial?.error ? initial : null;
            while (!result && Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, Math.min(1200, Math.max(1, deadline - Date.now()))));
              result = readDshRoomReceipt(await inspectDshLiveSession(sessionId), roomTurnAnchor);
            }
            return result;
          };

          anchored = await pollForReceipt(targetSessionId, anchored);
          const action = dshRoomReceiptAction(anchored, !claim.resumeOnly && Date.now() < deadline, speaker.allowFallback);
          if (action === 'pending') return;

          // 若旧 hermes-governed 会话因 MCP 工具列表更新触发 CAPABILITY_SNAPSHOT_MISMATCH，
          // 严格尊重快照不可篡改原则，不篡改策略库，而是合法热交接至带最新工具集的新 DSH 会话继续讨论！
          if (action === 'handoff') {
            const caughtTurnError = anchored.error;
            const addedList = Array.isArray(caughtTurnError.addedTools) && caughtTurnError.addedTools.length > 0
              ? `（新增工具：${caughtTurnError.addedTools.join('、')}）`
              : '';
            writePluginLog(
              `dsh-room-relay: 会话 ${targetSessionId} 命中 CAPABILITY_SNAPSHOT_MISMATCH${addedList}，合法热交接至全新 DSH 会话`
            );
            const handoffNote = `【系统说明】你原本所在的 DSH 会话（${targetSessionId}）因全局 MCP 工具已更新${addedList} 触发 hermes-governed 快照保护，工作台已为你新建带最新工具集的合法会话无缝续接本轮讨论。\n\n`;
            let handoffSessionId;
            try {
              await submitRoomDshSession({
                cwd: speaker.cwd,
                message: `${roomTurnAnchor}\n${handoffNote}${claim.prompt}`,
                beforeSubmit: async (sid) => {
                  await bindDshRoomTurnTarget(roomUrl, bridgeHeaders, claim.claimKey, sid, targetSessionId);
                  handoffSessionId = sid;
                },
              }, Math.max(1, deadline - Date.now()));
            } catch (err) {
              if (!handoffSessionId) throw err;
            }
            targetSessionId = handoffSessionId;
            anchored = await pollForReceipt(targetSessionId);
            if (dshRoomReceiptAction(anchored, false, speaker.allowFallback) !== 'post') return;
            fallbackReason = `原 DSH 会话因 MCP 工具更新${addedList} 触发 CAPABILITY_SNAPSHOT_MISMATCH（hermes-governed 锁定旧会话工具快照），已自动热交接至带最新工具集的新会话继续`;
          }

          const { reply: verifiedReply, error: caughtTurnError } = anchored;
          const originSid = speaker.sourceSessionId || speaker.sessionId;
          const isVerifiedWriteback = Boolean(verifiedReply && (!originSid || targetSessionId === originSid));
          const rawText = verifiedReply?.text?.trim()
            ? verifiedReply.text.trim()
            : `（DSH 本轮运行失败 [${caughtTurnError.code}]：${caughtTurnError.message}${
                  caughtTurnError.code === 'CAPABILITY_SNAPSHOT_MISMATCH'
                    ? '；原因：全局 MCP 工具列表已更新，旧 hermes-governed 会话能力快照已锁定，请新建 DSH 会话或允许群聊自动热交接'
                    : ''
                }）\n[SIGNAL: ESCALATE]`;
          const { signal, cleanText } = parseTrailingSignal(rawText);
          // 真实执行模型绝不回填预设名：只采用逐请求/事件流真模型，缺失诚实写 unknown
          const replyModels =
            Array.isArray(verifiedReply?.models) && verifiedReply.models.length > 0
              ? verifiedReply.models
              : verifiedReply?.model && verifiedReply.model !== 'unknown'
                ? [verifiedReply.model]
                : ['unknown'];
          const replyModel = replyModels[0] || 'unknown';
          const replyMixed = replyModels.length > 1;
          const replyModelSource =
            verifiedReply?.modelSource || (replyModel !== 'unknown' ? 'event_stream' : 'unknown');
          const replySelectedModel = verifiedReply?.selectedModel || selectedModelAtSend;

          const writeback = await fetch(`${roomUrl}/turns`, {
            method: 'POST',
            headers: bridgeHeaders,
            body: JSON.stringify({
              claimKey: claim.claimKey,
              speakerRunId: speaker.runId,
              speakerLabel: selfBadge,
              nodeId: speaker.nodeId || 'local-win11',
              sessionId: targetSessionId,
              artifactRevision: rm.artifactRevision || 'v1',
              proposalVersion: sentProposalVersion,
              content: cleanText,
              signal,
              meta: {
                tool: 'dsh',
                sessionId: targetSessionId,
                sourceSessionId: originSid || targetSessionId,
                resumedOriginal: isVerifiedWriteback,
                ...(fallbackReason ? { fallbackReason } : {}),
                selectedModel: replySelectedModel,
                model: replyModel,
                models: replyModels,
                mixed: replyMixed,
                modelSource: replyModelSource,
                requestUsages: verifiedReply?.requestUsages,
                thoughts: verifiedReply?.thoughts,
                tools: verifiedReply?.tools,
                durationMs: Date.now() - turnStartTs,
                proposalVersion: sentProposalVersion,
                dshWriteback: {
                  sessionId: targetSessionId,
                  expectedMinSeq: Math.max(1, anchored.anchorIndex + 2),
                  matchedMessageId: verifiedReply?.id,
                  matchedTs: verifiedReply?.ts,
                  verified: isVerifiedWriteback,
                },
                ...(verifiedReply
                  ? {}
                  : {
                      errorCode:
                        caughtTurnError?.code === 'CAPABILITY_SNAPSHOT_MISMATCH'
                          ? 'PERMISSION_DENIED'
                          : 'NEEDS_REVIEW',
                    }),
              },
            }),
            signal: AbortSignal.timeout(8000),
          });
          if (!writeback.ok) throw new Error(`群聊写回未确认 (${writeback.status})`);
          writePluginLog(`dsh-room-relay: 第 ${rm.currentRound} 轮发言已写回群聊 (${rm.roomId})`);
        } catch (err) {
          writePluginLog(`dsh-room-relay error (${rm.roomId}): ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          busyDshRoomSessions.delete(lockKey);
          if (targetLockKey) busyDshRoomSessions.delete(targetLockKey);
        }
      })();
    }
  };
  // ==================== 宿主后端常驻 DSH Flash 群主脑总管消费器 ====================
  // 24/7 后台消费 Hub 的 room_brain_requests（人类不 @ 直达主脑 / 90s 停滞看门狗 / 2次退回止损调解），
  // 即使不打开浏览器标签页也能秒级由 DSH DeepSeek Flash 响应并执行受控协调动作！
  const pollAndDriveBrainRequests = async () => {
    const cfg = loadLocalCredentials(cockpitRoot, config);
    if (!cfg.desktopBridgeToken) return;
    const bridgeHeaders = {
      'x-cockpit-desktop-bridge': cfg.desktopBridgeToken,
      'content-type': 'application/json',
    };
    let pending = [];
    try {
      const res = await fetch(`${cfg.hubUrl}/api/brain-requests/pending`, {
        headers: bridgeHeaders,
        signal: AbortSignal.timeout(2500),
      });
      if (!res.ok) return;
      const data = await res.json();
      pending = Array.isArray(data?.requests) ? data.requests : [];
    } catch {
      return;
    }

    for (const req of pending) {
      if (!req?.requestId || !req?.roomId) continue;
      if (busyBrainRequests.has(req.requestId)) continue;
      busyBrainRequests.add(req.requestId);
      void (async () => {
        const roomUrl = `${cfg.hubUrl}/api/rooms/${encodeURIComponent(req.roomId)}`;
        const claimUrl = `${roomUrl}/brain-requests/${encodeURIComponent(req.requestId)}/claim`;
        const completeUrl = `${roomUrl}/brain-requests/${encodeURIComponent(req.requestId)}/complete`;
        const failUrl = `${roomUrl}/brain-requests/${encodeURIComponent(req.requestId)}/fail`;
        try {
          const claimRes = await fetch(claimUrl, {
            method: 'POST',
            headers: bridgeHeaders,
            body: JSON.stringify({ claimedBy: `dsh-host:${process.pid}` }),
            signal: AbortSignal.timeout(4000),
          });
          if (!claimRes.ok) return;
          const claim = await claimRes.json().catch(() => null);
          if (!claim?.ok || (!claim.claimed && !claim.resumeOnly)) return;

          const activeReq = claim.request || req;
          let targetSid = activeReq.targetSessionId || `session-cockpit-brain-${activeReq.roomId}`;
          const anchor = activeReq.anchor || `[ROOM_BRAIN:${activeReq.requestId}]`;
          const deadline = Date.now() + 180_000;

          const pollBrainReceipt = async (sid) => {
            while (Date.now() < deadline) {
              const live = await inspectDshLiveSession(sid);
              const receipt = readDshRoomReceipt(live, anchor);
              if (receipt) return receipt;
              await new Promise((r) => setTimeout(r, 900));
            }
            return null;
          };

          const preLive = await inspectDshLiveSession(targetSid);
          const preAnchored = readDshAnchor(preLive, anchor);
          if (preAnchored.anchorIndex < 0) {
            if (!claim.claimed) return;
            await ensureAndPromptDshSession({
              isMasterBrain: false,
              sessionId: targetSid,
              cwd: COCKPIT_DSH_WORKSPACE_DIR,
              message: activeReq.prompt,
            });
          }

          let receipt = await pollBrainReceipt(targetSid);
          if (receipt?.error?.code === 'CAPABILITY_SNAPSHOT_MISMATCH') {
            targetSid = `${targetSid}-r${Date.now().toString(36)}`;
            writePluginLog(`dsh-master-brain: 会话快照更新，合法切换至新主脑会话 ${targetSid}`);
            await ensureAndPromptDshSession({
              isMasterBrain: false,
              sessionId: targetSid,
              cwd: COCKPIT_DSH_WORKSPACE_DIR,
              message: activeReq.prompt,
            });
            receipt = await pollBrainReceipt(targetSid);
          }

          if (receipt?.reply?.text?.trim()) {
            const replyModel =
              (Array.isArray(receipt.reply.models) && receipt.reply.models[0]) ||
              receipt.reply.model ||
              currentDefaultSelectedModel() ||
              'deepseek-flash';
            await fetch(completeUrl, {
              method: 'POST',
              headers: bridgeHeaders,
              body: JSON.stringify({
                rawReply: receipt.reply.text.trim(),
                model: replyModel,
                sessionId: targetSid,
              }),
              signal: AbortSignal.timeout(10_000),
            });
            writePluginLog(`dsh-master-brain: 已完成主脑响应 ${activeReq.requestId} (${activeReq.roomId}, ${activeReq.triggerKind})`);
          } else {
            const errMsg = receipt?.error?.message || 'DSH Flash 主脑在 180 秒内未返回有效回复';
            await fetch(failUrl, {
              method: 'POST',
              headers: bridgeHeaders,
              body: JSON.stringify({ errorReason: errMsg, claimedBy: `dsh-host:${process.pid}` }),
              signal: AbortSignal.timeout(6000),
            });
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          writePluginLog(`dsh-master-brain error (${req.requestId}): ${msg}`);
          try {
            await fetch(failUrl, {
              method: 'POST',
              headers: bridgeHeaders,
              body: JSON.stringify({ errorReason: msg, claimedBy: `dsh-host:${process.pid}` }),
              signal: AbortSignal.timeout(5000),
            });
          } catch {
            // ignore
          }
        } finally {
          busyBrainRequests.delete(req.requestId);
        }
      })();
    }
  };

  function currentDefaultSelectedModel() {
    const sel = (ctx.agentDefaultModel || ctx.get?.('agentDefaultModel'))?.currentSelection?.() || {};
    return sel.model || undefined;
  }

  ctx.effect(() => {
    const dispose = webServer.register({
      kind: 'prefix',
      path: BASE_PATH,
      auth: 'required',
      handler: async (req, res, peer) => {
        try {
          // 1. 强制复用 DeepSeek Harness 宿主认证（未登录或非法 Host/Origin 一律拒绝）
          const rejection = workbenchRejection(ctx, req, peer);
          if (rejection !== undefined) {
            sendJson(res, rejection, {
              ok: false,
              error: rejection === 401 ? '请先登录 DeepSeek Harness'
                : rejection === 503 ? '宿主认证不可用' : '宿主拒绝当前身份、Host 或跨站请求',
            });
            return;
          }

          const method = String(req.method || 'GET').toUpperCase();
          // 2. 所有写请求额外校验自定义头与 Sec-Fetch-Site，杜绝跨站表单 CSRF
          if (method !== 'GET' && method !== 'HEAD') {
            const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
            if (fetchSite === 'cross-site' || req.headers['x-solo-cockpit-workbench'] !== '1') {
              sendJson(res, 403, { ok: false, error: '拒绝缺少工作台安全头或跨站的写请求' });
              return;
            }
          }

          const url = new URL(req.url || '/', 'http://localhost');
          if (url.pathname !== BASE_PATH && !url.pathname.startsWith(`${BASE_PATH}/`)) {
            sendJson(res, 404, { ok: false, error: 'not found' });
            return;
          }
          const sub = url.pathname.slice(BASE_PATH.length) || '/';

          if (method === 'GET' && sub === '/status') {
            const summary = await fetchHubSummary(cockpitRoot, config);
            sendJson(res, 200, summary);
            return;
          }

          if (method === 'GET' && sub === '/dsh-master-brain') {
            const meta = loadMasterBrainMeta();
            const live = await inspectDshLiveSession(meta.sessionId);
            const hasAgents = Boolean(ctx.agents || (typeof ctx.get === 'function' && (ctx.get('agents') || ctx.get('sessionController'))));
            sendJson(res, 200, {
              ok: true,
              sessionId: meta.sessionId,
              cwd: meta.cwd,
              model: meta.model || 'deepseek-flash',
              dshLiveAvailable: hasAgents,
              isRunning: live.isRunning,
              lastTurnError: live.lastTurnError ?? null,
              messages: live.messages.slice(-60),
            });
            return;
          }

          if (method === 'GET' && sub.startsWith('/dsh-live/')) {
            const sid = decodeURIComponent(sub.slice('/dsh-live/'.length));
            const live = await inspectDshLiveSession(sid);
            sendJson(res, 200, { ok: true, sessionId: sid, ...live });
            return;
          }

          if (method === 'POST' && sub === '/dsh-chat') {
            const body = await readJsonBody(req);
            const message = String(body.message || '');
            if (!message.trim()) {
              sendJson(res, 400, { ok: false, error: '消息不能为空' });
              return;
            }
            const roomDelivery = body.roomId !== undefined || body.claimKey !== undefined || body.singleSubmission === true;
            let beforeSubmit;
            if (roomDelivery) {
              if (body.singleSubmission !== true || body.isMasterBrain || typeof body.roomId !== 'string' || !body.roomId
                || typeof body.claimKey !== 'string' || !body.claimKey
                || !message.startsWith(`[ROOM_TURN:${body.roomId}:`)) {
                sendJson(res, 400, { ok: false, error: '讨论投递缺少领单或原生锚点' });
                return;
              }
              const cfg = loadLocalCredentials(cockpitRoot, config);
              if (!cfg.desktopBridgeToken) {
                sendJson(res, 503, { ok: false, error: '本地桌面桥接尚未鉴权' });
                return;
              }
              const hubRoomUrl = `${cfg.hubUrl}/api/rooms/${encodeURIComponent(body.roomId)}`;
              const headers = { 'x-cockpit-desktop-bridge': cfg.desktopBridgeToken, 'content-type': 'application/json' };
              beforeSubmit = (sid) => bindDshRoomTurnTarget(hubRoomUrl, headers, body.claimKey, sid, body.previousTargetSessionId);
            }
            const send = roomDelivery ? submitRoomDshSession : ensureAndPromptDshSession;
            const result = await send({
              isMasterBrain: Boolean(body.isMasterBrain),
              sessionId: body.sessionId ? String(body.sessionId) : undefined,
              cwd: body.cwd ? String(body.cwd) : undefined,
              message: roomDelivery ? message : message.trim(),
              beforeSubmit,
            });
            sendJson(res, 200, result);
            return;
          }

          if (method === 'POST' && sub === '/dsh-select-model') {
            const body = await readJsonBody(req);
            const sid = String(body.sessionId || '').trim();
            const targetModel = String(body.model || '').trim();
            if (!sid || !targetModel) {
              sendJson(res, 400, { ok: false, error: '同会话切模必须提供 sessionId 和 model' });
              return;
            }
            const result = await selectDshSessionModel({
              sessionId: sid,
              model: targetModel,
              provider: body.provider ? String(body.provider).trim() : undefined,
            });
            sendJson(res, 200, result);
            return;
          }

          if (method === 'POST' && sub === '/ensure-hub') {
            const ready = await ensureLocalHubReady(cockpitRoot, config);
            sendJson(res, 200, ready);
            return;
          }

          if (method === 'POST' && sub === '/open-standalone') {
            const cfg = loadLocalCredentials(cockpitRoot, config);
            const startScript = join(cockpitRoot, 'scripts', 'start-local.mjs');
            if (existsSync(startScript)) {
              const child = spawn(process.execPath, [startScript, '--app'], {
                cwd: cockpitRoot,
                detached: true,
                stdio: 'ignore',
                windowsHide: true,
                env: { ...process.env, COCKPIT_DATA_DIR: cfg.dataDir },
              });
              child.unref();
            }
            sendJson(res, 200, { ok: true, hubUrl: cfg.hubUrl });
            return;
          }

          if (method === 'GET' && sub === '/app') {
            res.writeHead(302, { location: 'app/' });
            res.end();
            return;
          }

          if ((method === 'GET' || method === 'HEAD') && sub.startsWith('/app/')) {
            serveStaticWebApp(cockpitRoot, sub.slice('/app/'.length), res);
            return;
          }

          if (sub.startsWith('/hub/')) {
            const upstreamPath = sub.slice('/hub'.length) + url.search;
            proxyToHub(cockpitRoot, config, upstreamPath, req, res);
            return;
          }

          sendJson(res, 404, { ok: false, error: `未知工作台端点: ${sub}` });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          writePluginLog(`HTTP error on ${req.method} ${req.url}: ${msg}`);
          ctx.logger?.(name)?.warn?.(`[solo-cockpit-workbench] 请求处理失败: ${msg}`);
          sendJson(res, 500, { ok: false, error: msg || '内部错误' });
        }
      },
    });
    const relayTimer = setInterval(() => {
      void pollAndDriveDshRooms();
      void pollAndDriveBrainRequests();
    }, 2500);
    const startupTimer = setTimeout(() => {
      const wsReg = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined;
      void ensureDshWorkspaceForCwd(wsReg, COCKPIT_DSH_WORKSPACE_DIR, writePluginLog);
      void pollAndDriveDshRooms();
      void pollAndDriveBrainRequests();
    }, 800);
    ctx.logger?.(name)?.info?.(`solo-cockpit 内置工作台已挂载 (${BASE_PATH}, root=${cockpitRoot})`);
    return () => {
      clearTimeout(startupTimer);
      clearInterval(relayTimer);
      if (typeof dispose === 'function') dispose();
    };
  }, 'solo-cockpit-workbench.serve');
}

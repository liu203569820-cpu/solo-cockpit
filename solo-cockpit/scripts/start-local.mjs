#!/usr/bin/env node
/**
 * 单机一键启动脚本（同时拉起 Hub + 本机 Node Runner）
 * - 支持 --open（默认开启，传 --no-open 关闭）：就绪后自动弹出 http://127.0.0.1:3721
 * - 若 3721 已在运行，直接打开网页避免端口冲突
 * - 首次启动自动把一次性配对码复制到剪贴板（绝不放进 URL，严格遵守安全规范）
 */
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const port = Number(process.env.COCKPIT_PORT ?? 3721);
const hubUrl = `http://127.0.0.1:${port}`;
const dataDir = resolve(process.env.COCKPIT_DATA_DIR ?? join(root, '.cockpit-data', 'hub'));
const credFile = join(dataDir, 'bootstrap', 'local-credentials.json');
const shouldOpen = !process.argv.includes('--no-open');
const appWindowMode = process.argv.includes('--app');
const localOnly = process.argv.includes('--local-only');

function openBrowser(url) {
  if (!shouldOpen) return;
  if (process.platform === 'win32') {
    if (appWindowMode) {
      // 尝试用 Edge 独立应用窗口打开（无地址栏），失败则回退默认浏览器
      const edge = spawn('cmd.exe', ['/c', 'start', '', 'msedge', `--app=${url}`], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      edge.unref();
      return;
    }
    const child = spawn('cmd.exe', ['/c', 'start', '', url], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  }
}

function copyToClipboard(text) {
  if (!text || process.platform !== 'win32') return false;
  try {
    const res = spawnSync('clip.exe', [], { input: text, encoding: 'utf8', windowsHide: true });
    return res.status === 0;
  } catch {
    return false;
  }
}

async function isHubAlive() {
  try {
    const res = await fetch(`${hubUrl}/api/health`, { signal: AbortSignal.timeout(1200) });
    return res.ok;
  } catch {
    return false;
  }
}

// 1. 若已在运行，直接弹出 3721 网址
if (await isHubAlive()) {
  console.log(`[solo-cockpit] 检测到服务已在 ${hubUrl} 运行，正在为你打开浏览器…`);
  if (!localOnly && existsSync(credFile)) {
    try {
      const creds = JSON.parse(readFileSync(credFile, 'utf8'));
      if (creds.humanPairingCode) {
        copyToClipboard(creds.humanPairingCode);
        console.log(`[solo-cockpit] 如需配对，一次性配对码已复制到剪贴板: ${creds.humanPairingCode}`);
      }
    } catch {
      // ignore
    }
  }
  openBrowser(hubUrl);
  process.exit(0);
}

// 2. 启动 Hub + 本机 Node Runner
const hub = spawn(process.execPath, [join(root, 'apps', 'hub', 'dist', 'index.js')], {
  cwd: root,
  windowsHide: localOnly && !shouldOpen,
  stdio: 'inherit',
  env: { ...process.env, COCKPIT_PORT: String(port), COCKPIT_DATA_DIR: dataDir },
});

let ready = false;
for (let i = 0; i < 40; i++) {
  if (existsSync(credFile) && (await isHubAlive())) {
    ready = true;
    break;
  }
  await new Promise((r) => setTimeout(r, 250));
}

if (!ready) {
  console.error('[start-local] 等待 Hub 就绪超时，请检查端口 3721 是否被占用。');
  hub.kill();
  process.exit(1);
}

const creds = JSON.parse(readFileSync(credFile, 'utf8'));
let shuttingDown = false;
let runner = null;
let runnerRestartCount = 0;

function appendSupervisorLog(msg) {
  try {
    mkdirSync(dataDir, { recursive: true });
    appendFileSync(join(dataDir, 'supervisor.log'), `${new Date().toISOString()} ${msg}\n`, 'utf8');
  } catch {
    // ignore
  }
}

function spawnRunner() {
  if (shuttingDown) return;
  const child = spawn(process.execPath, [join(root, 'apps', 'node-runner', 'dist', 'index.js')], {
    cwd: root,
    windowsHide: localOnly && !shouldOpen,
    stdio: 'inherit',
    env: {
      ...process.env,
      COCKPIT_DATA_DIR: dataDir,
      COCKPIT_HUB_URL: creds.hubUrl,
      COCKPIT_NODE_ID: creds.localNodeId,
      COCKPIT_NODE_TOKEN: creds.localNodeToken,
    },
  });
  runner = child;
  const startedAt = Date.now();
  child.on('exit', (code, signal) => {
    if (shuttingDown) return;
    const aliveMs = Date.now() - startedAt;
    if (aliveMs > 30_000) runnerRestartCount = 0;
    runnerRestartCount += 1;
    const delayMs = Math.min(15_000, 1500 * runnerRestartCount);
    appendSupervisorLog(`[runner] 意外退出 (code=${code}, signal=${signal}, aliveMs=${aliveMs})，${delayMs}ms 后自动拉起 (#${runnerRestartCount})`);
    console.warn(`[start-local] node-runner 意外退出 (code=${code})，${delayMs}ms 后自动拉起…`);
    setTimeout(() => {
      if (!shuttingDown) spawnRunner();
    }, delayMs);
  });
}

spawnRunner();

// 若本机已安装官方 Antigravity CLI (agy.exe) 且尚未启动 remote-control 守护进程，自动静默随附拉起，方便随时在 https://antigravity.google.com 查看 CLI 对话
let agyRemote = null;
if (!localOnly && process.platform === 'win32') {
  const localAppData = process.env.LOCALAPPDATA ?? join(process.env.USERPROFILE ?? '', 'AppData', 'Local');
  const agyExe = join(localAppData, 'agy', 'bin', 'agy.exe');
  if (existsSync(agyExe)) {
    try {
      const check = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "Name='agy.exe'" | Where-Object { $_.CommandLine -like '*remote-control serve*' }).Count`],
        { encoding: 'utf8', timeout: 3000, windowsHide: true }
      );
      const runningCount = Number((check.stdout || '').trim() || '0');
      if (!Number.isFinite(runningCount) || runningCount === 0) {
        agyRemote = spawn(agyExe, ['remote-control', 'serve'], {
          cwd: root,
          stdio: 'ignore',
          windowsHide: true,
        });
        console.log('[start-local] 已同步拉起 Antigravity 官方 Remote Control (win11-anti-cli)，可在 https://antigravity.google.com 实时查看 CLI 对话');
      }
    } catch {
      // 静默忽略，不影响主工作台启动
    }
  }
}

if (!localOnly) {
  const copied = copyToClipboard(creds.humanPairingCode);
  console.log('\n=======================================================');
  console.log(` 正在自动打开浏览器: ${creds.hubUrl}`);
  console.log(` 首次配对码:         ${creds.humanPairingCode}${copied ? '  (已自动复制到剪贴板，Ctrl+V 粘贴即可)' : ''}`);
  console.log(' 提示: 保持此黑框运行即可；关闭此窗口会停止后台服务。');
  console.log('=======================================================\n');
}

// 稍等 400ms 让本地 Runner 完成上线，再自动弹出浏览器
setTimeout(() => openBrowser(creds.hubUrl), 400);

const stopAll = () => {
  shuttingDown = true;
  try {
    runner?.kill('SIGINT');
  } catch {
    // ignore
  }
  hub.kill('SIGINT');
  try {
    agyRemote?.kill();
  } catch {
    // ignore
  }
};
process.on('SIGINT', stopAll);
process.on('SIGTERM', stopAll);
hub.on('exit', () => {
  shuttingDown = true;
  try {
    runner?.kill('SIGINT');
  } catch {
    // ignore
  }
  try {
    agyRemote?.kill();
  } catch {
    // ignore
  }
  process.exit(0);
});

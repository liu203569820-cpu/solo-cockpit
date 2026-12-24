import { spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { EventRecord, HarnessProfile } from '@cockpit/contracts';

export interface RunStartContext {
  runId: string;
  taskId: string;
  mode: 'code' | 'chat';
  profile: HarnessProfile;
  objective: string;
  cwd: string;
  portBase?: number;
  scenario?: string;
  emit: (kind: EventRecord['kind'], body: Record<string, unknown>, causedBy?: string) => void;
  onSpawnedProcess?: (proc: ChildProcess, executable: string) => void;
}

export interface ActiveAdapterSession {
  runId: string;
  steer: (instruction: string) => Promise<{ mode: 'native' | 'queued' | 'interrupt_resend' | 'unsupported' }>;
  decideApproval: (nativeRequestId: string, decision: 'allow_once' | 'allow_task' | 'deny', reason?: string) => Promise<void>;
  cancel: () => Promise<void>;
}

export interface HarnessAdapter {
  readonly architecture: HarnessProfile['architecture'];
  start(ctx: RunStartContext): Promise<ActiveAdapterSession>;
}

let cachedCodexDesktopExe: string | null | undefined;
let cachedCodexNullAt = 0;

/** 手动失效 Codex 可执行路径缓存（用于遭遇 ENOENT 或软件热升级后强制重探） */
export function invalidateCodexExeCache(): void {
  cachedCodexDesktopExe = undefined;
  cachedCodexNullAt = 0;
}

/**
 * 查找 Windows Codex Desktop 官方随附的最新版 codex.exe（支持 paginated_threads 原生 thread/resume）：
 * - 每次返回缓存前先校验 existsSync，Microsoft Store 后台自动更新目录版本号后毫秒级无感自愈！
 */
function findWindowsCodexDesktopExe(forceRefresh = false): string | null {
  const override = process.env.COCKPIT_CODEX_BIN?.trim();
  if (override && existsSync(override)) {
    cachedCodexDesktopExe = override;
    return cachedCodexDesktopExe;
  }
  if (!forceRefresh) {
    if (typeof cachedCodexDesktopExe === 'string') {
      if (existsSync(cachedCodexDesktopExe)) return cachedCodexDesktopExe;
      // 缓存路径已不存在（Codex Desktop 刚在后台升级换了版本号目录），立刻清缓存重查！
      cachedCodexDesktopExe = undefined;
    } else if (cachedCodexDesktopExe === null && Date.now() - cachedCodexNullAt < 60_000) {
      return null;
    }
  }
  try {
    const ps = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', '(Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation'],
      { encoding: 'utf8', timeout: 4000, windowsHide: true }
    );
    if (ps.status === 0) {
      const loc = (ps.stdout || '').trim().split(/\r?\n/)[0]?.trim();
      if (loc) {
        const candidate = join(loc, 'app', 'resources', 'codex.exe');
        if (existsSync(candidate)) {
          cachedCodexDesktopExe = candidate;
          return cachedCodexDesktopExe;
        }
      }
    }
  } catch {
    // 未安装 Codex Desktop 时静默回退 npm/PATH 版 codex
  }
  cachedCodexDesktopExe = null;
  cachedCodexNullAt = Date.now();
  return null;
}

/** 解析 WorkBuddy 配置根目录（默认 ~/.workbuddy，支持 WORKBUDDY_CONFIG_DIR 覆盖） */
export function getWorkBuddyConfigDir(): string {
  const override = process.env.WORKBUDDY_CONFIG_DIR?.trim();
  return override || join(homedir(), '.workbuddy');
}

/**
 * 查找本机 WorkBuddy 桌面端内置的官方 CLI（codebuddy-lite-wb.mjs）及其运行 Node：
 * 1. 支持环境变量 COCKPIT_WORKBUDDY_BIN 显式指定（.exe 或 .mjs/.js）；
 * 2. 自动扫描标准安装目录（Program Files / LocalAppData\Programs）中的 WorkBuddy 内置 CLI；
 * 3. Node 运行时优先复用 WorkBuddy 自带 node.exe，缺失时自动回退至当前 process.execPath。
 */
export function resolveWorkBuddyCli(args: string[]): { executable: string; args: string[] } | null {
  const wbConfigDir = getWorkBuddyConfigDir();
  const findBundledNode = (): string => {
    const versionsDir = join(wbConfigDir, 'binaries', 'node', 'versions');
    if (existsSync(versionsDir)) {
      try {
        const dirs = readdirSync(versionsDir, { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => e.name)
          .sort()
          .reverse();
        for (const v of dirs) {
          const cand = join(versionsDir, v, process.platform === 'win32' ? 'node.exe' : 'node');
          if (existsSync(cand)) return cand;
        }
      } catch {
        // ignore
      }
    }
    return process.execPath;
  };

  const override = process.env.COCKPIT_WORKBUDDY_BIN?.trim();
  if (override && existsSync(override)) {
    if (/\.(?:mjs|cjs|js)$/i.test(override)) {
      return { executable: findBundledNode(), args: [override, ...args] };
    }
    return { executable: override, args };
  }

  const programFiles = process.env.PROGRAMFILES ?? 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
  const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
  const mjsCandidates = [
    join(programFiles, 'WorkBuddy', 'resources', 'app.asar.unpacked', 'cli', 'dist', 'codebuddy-lite-wb.mjs'),
    join(localAppData, 'Programs', 'WorkBuddy', 'resources', 'app.asar.unpacked', 'cli', 'dist', 'codebuddy-lite-wb.mjs'),
    join(programFilesX86, 'WorkBuddy', 'resources', 'app.asar.unpacked', 'cli', 'dist', 'codebuddy-lite-wb.mjs'),
  ];
  for (const mjs of mjsCandidates) {
    if (existsSync(mjs)) {
      return { executable: findBundledNode(), args: [mjs, ...args] };
    }
  }
  return null;
}

let cachedWinProxyEnv: { ts: number; env: Record<string, string> } | null = null;

/**
 * 读取 Windows 系统代理设置（HKCU\...\Internet Settings）并转为子进程标准 HTTP_PROXY/HTTPS_PROXY。
 * 仅在当前进程未显式设置代理环境变量时启用，并始终附加 NO_PROXY=127.0.0.1,localhost，
 * 避免本机探活受系统代理干扰，同时让 cursor-agent 等不自动读取 WinINet 的 CLI 能稳定走系统代理。
 */
export function readWindowsSystemProxyEnv(): Record<string, string> {
  if (process.platform !== 'win32') return {};
  if (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy) {
    return {};
  }
  const now = Date.now();
  if (cachedWinProxyEnv && now - cachedWinProxyEnv.ts < 30_000) {
    return { ...cachedWinProxyEnv.env };
  }
  const out: Record<string, string> = {};
  try {
    const regKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    const enableRes = spawnSync('reg.exe', ['query', regKey, '/v', 'ProxyEnable'], {
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
    });
    if (enableRes.status === 0 && /0x1\b/i.test(enableRes.stdout || '')) {
      const serverRes = spawnSync('reg.exe', ['query', regKey, '/v', 'ProxyServer'], {
        encoding: 'utf8',
        timeout: 2000,
        windowsHide: true,
      });
      const m = (serverRes.stdout || '').match(/ProxyServer\s+REG_SZ\s+(.+)/i);
      const rawServer = m?.[1]?.trim() ?? '';
      if (rawServer) {
        let httpProxy = '';
        let httpsProxy = '';
        if (rawServer.includes('=')) {
          for (const part of rawServer.split(';')) {
            const idx = part.indexOf('=');
            if (idx <= 0) continue;
            const scheme = part.slice(0, idx).trim().toLowerCase();
            const val = part.slice(idx + 1).trim();
            if (!val) continue;
            const url = /^[a-z]+:\/\//i.test(val) ? val : `http://${val}`;
            if (scheme === 'http') httpProxy = url;
            else if (scheme === 'https') httpsProxy = url;
          }
          if (!httpsProxy && httpProxy) httpsProxy = httpProxy;
          if (!httpProxy && httpsProxy) httpProxy = httpsProxy;
        } else {
          const url = /^[a-z]+:\/\//i.test(rawServer) ? rawServer : `http://${rawServer}`;
          httpProxy = url;
          httpsProxy = url;
        }
        if (httpProxy) out.HTTP_PROXY = httpProxy;
        if (httpsProxy) out.HTTPS_PROXY = httpsProxy;
        if (httpProxy || httpsProxy) {
          out.NO_PROXY = process.env.NO_PROXY || '127.0.0.1,localhost';
        }
      }
    }
  } catch {
    // 只读查询失败时静默降级为空
  }
  cachedWinProxyEnv = { ts: now, env: out };
  return { ...out };
}

/**
 * 解析官方 Cursor / Grok Build Agent CLI（cursor-agent）：
 * - Windows 优先直连 %LOCALAPPDATA%\cursor-agent\versions\<latest>\node.exe + index.js，
 *   绕开 cursor-agent.cmd -> powershell.exe 包装层，彻底消除子进程孤儿泄漏与启动延迟；
 * - 支持 COCKPIT_CURSOR_AGENT_BIN 显式覆盖；
 * - 非 Windows 平台自动回退 PATH 中的 cursor-agent / agent。
 */
export function resolveCursorAgentCli(args: string[]): { executable: string; args: string[] } | null {
  const override = process.env.COCKPIT_CURSOR_AGENT_BIN?.trim();
  if (override && existsSync(override)) {
    if (/\.(?:mjs|cjs|js)$/i.test(override)) {
      return { executable: process.execPath, args: [override, ...args] };
    }
    return { executable: override, args };
  }

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
    const baseDir = join(localAppData, 'cursor-agent');
    const directNode = join(baseDir, 'node.exe');
    const directIndex = join(baseDir, 'index.js');
    if (existsSync(directNode) && existsSync(directIndex)) {
      return { executable: directNode, args: [directIndex, ...args] };
    }
    const versionsDir = join(baseDir, 'versions');
    if (existsSync(versionsDir)) {
      try {
        const parseDateScore = (name: string): number => {
          const parts = name.split('-')[0]?.split('.') ?? [];
          if (parts.length !== 3) return 0;
          return Number(`${parts[0]}${parts[1]!.padStart(2, '0')}${parts[2]!.padStart(2, '0')}`) || 0;
        };
        const dirs = readdirSync(versionsDir, { withFileTypes: true })
          .filter((e) => e.isDirectory() && /^\d{4}\.\d{1,2}\.\d{1,2}(?:-\d{2}-\d{2}-\d{2})?-[a-f0-9]+$/i.test(e.name))
          .map((e) => e.name)
          .sort((a, b) => parseDateScore(b) - parseDateScore(a) || b.localeCompare(a));
        for (const ver of dirs) {
          const nodeExe = join(versionsDir, ver, 'node.exe');
          const indexJs = join(versionsDir, ver, 'index.js');
          if (existsSync(nodeExe) && existsSync(indexJs)) {
            return { executable: nodeExe, args: [indexJs, ...args] };
          }
        }
      } catch {
        // ignore
      }
    }
    return null;
  }

  for (const bin of ['cursor-agent', 'agent']) {
    const res = spawnSync('which', [bin], { encoding: 'utf8' });
    if (res.status === 0) {
      const found = res.stdout.trim().split(/\r?\n/)[0];
      if (found) return { executable: found, args };
    }
  }
  return null;
}

/**
 * Windows 安全启动解析器（彻底避开 Node 22/24 直接 spawn .cmd 报 EINVAL 及 .ps1 报 ENOENT 的坑）：
 * 1. 对 codex 优先选用 Windows Codex Desktop 官方随附的最新版 codex.exe；
 * 2. 对 workbuddy 优先选用 WorkBuddy Desktop 内置的官方 codebuddy-lite-wb.mjs；
 * 3. 先查纯 UTF-8 环境变量目录与 where.exe 查找真实可执行文件；
 * 4. 若找到 npm 全局生成的 .cmd 包装器，直接解析其中的 .exe / node 脚本路径，零 shell 注入风险！
 */
export function resolveSafeSpawn(command: string, args: string[]): { executable: string; args: string[] } | null {
  const lowCmd = command.toLowerCase();
  if (lowCmd === 'cursor-agent' || lowCmd === 'grok-build') return resolveCursorAgentCli(args);
  if (lowCmd === 'codebuddy') return resolveFullWorkBuddyCli(args);
  if (lowCmd === 'workbuddy') {
    const bundled = resolveWorkBuddyCli(args);
    if (bundled) return bundled;
    // 若未装桌面端但全局装了 codebuddy CLI，自动平滑回退
    return resolveSafeSpawn('codebuddy', args);
  }

  if (process.platform !== 'win32') {
    const res = spawnSync('which', [command], { encoding: 'utf8' });
    if (res.status !== 0) return null;
    const found = res.stdout.trim().split(/\r?\n/)[0];
    return found ? { executable: found, args } : null;
  }

  if (command.toLowerCase() === 'codex') {
    const desktopExe = findWindowsCodexDesktopExe();
    if (desktopExe) return { executable: desktopExe, args };
  }

  const candidates: string[] = [];

  // 1. 优先查纯 UTF-8 环境变量推导的用户安装目录（彻底免疫 where.exe 在中文用户名下输出 GBK 乱码的坑！）
  const appData = process.env.APPDATA ?? join(process.env.USERPROFILE ?? '', 'AppData', 'Roaming');
  const localAppData = process.env.LOCALAPPDATA ?? join(process.env.USERPROFILE ?? '', 'AppData', 'Local');
  for (const extra of [
    join(localAppData, command, 'bin', `${command}.exe`),
    join(appData, 'npm', `${command}.cmd`),
  ]) {
    if (existsSync(extra) && !candidates.includes(extra)) candidates.push(extra);
  }

  // 2. 补充 where.exe 结果，且严格用 existsSync 过滤掉任何乱码/无效路径
  const res = spawnSync('where.exe', [command], { encoding: 'utf8', windowsHide: true });
  if (res.status === 0) {
    for (const raw of res.stdout.split(/\r?\n/)) {
      const p = raw.trim();
      if (p && existsSync(p) && !candidates.includes(p)) candidates.push(p);
    }
  }
  if (candidates.length === 0) return null;

  // 优先原生 .exe
  const exe = candidates.find((p) => p.toLowerCase().endsWith('.exe') && existsSync(p));
  if (exe) return { executable: exe, args };

  // 次选解析 npm 生成的 .cmd 包装脚本：
  // 1) 若直接包装原生 .exe（如 opencode.exe / claude.exe），直接以原生可执行文件启动；
  // 2) 若包装 .js/.cjs/.mjs（如 codex.js），直接用当前 node.exe 运行真实脚本（均不经 cmd.exe，零命令注入！）
  const cmdFile = candidates.find((p) => p.toLowerCase().endsWith('.cmd') && existsSync(p));
  if (cmdFile && existsSync(cmdFile)) {
    const content = readFileSync(cmdFile, 'utf8');
    const exeMatch = content.match(/"%dp0%\\([^"]+\.exe)"/i) ?? content.match(/%dp0%\\([^\s"]+\.exe)/i);
    if (exeMatch?.[1]) {
      const binPath = resolve(dirname(cmdFile), exeMatch[1]);
      if (existsSync(binPath)) {
        return { executable: binPath, args };
      }
    }
    const jsMatch = content.match(/"%dp0%\\([^"]+\.(?:js|cjs|mjs))"/i) ?? content.match(/%dp0%\\([^\s"]+\.(?:js|cjs|mjs))/i);
    if (jsMatch?.[1]) {
      const scriptPath = resolve(dirname(cmdFile), jsMatch[1]);
      if (existsSync(scriptPath)) {
        return { executable: process.execPath, args: [scriptPath, ...args] };
      }
    }
  }
  return null;
}

/** Resolve the full CLI separately from the desktop bundle and never execute an npm shell shim. */
export function resolveFullWorkBuddyCli(args: string[]): { executable: string; args: string[] } | null {
  const launchScript = (script: string) => {
    const node = process.versions.electron ? resolveSafeSpawn('node', [])?.executable : process.execPath;
    return node ? { executable: node, args: [script, ...args] } : null;
  };
  function lookup(path: string) {
    if (!isAbsolute(path) || !statSync(path, { throwIfNoEntry: false })?.isFile()) return null;
    const name = basename(path).toLowerCase();
    if (/^(codebuddy|codebuddy-code|cbc)\.(cmd|ps1)$/.test(name)) {
      // npm's official launcher is an extensionless Node script. Discover its
      // package entry instead of interpreting arbitrary .cmd/.ps1 arguments.
      const pkgDir = join(dirname(path), 'node_modules', '@tencent-ai', 'codebuddy-code');
      try {
        const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
        if (pkg.name !== '@tencent-ai/codebuddy-code' || typeof pkg.bin?.codebuddy !== 'string') return null;
        const script = resolve(pkgDir, pkg.bin.codebuddy);
        if (!script.startsWith(pkgDir + sep) || !statSync(script, { throwIfNoEntry: false })?.isFile()) return null;
        return launchScript(script);
      } catch {
        return null;
      }
    }
    if (name === 'codebuddy-lite-wb.mjs') return null;
    if (/\.(?:js|cjs|mjs)$/.test(name)) return launchScript(path);
    if (process.platform === 'win32' && /^(codebuddy|codebuddy-code|cbc)$/.test(name)
      && basename(dirname(path)).toLowerCase() === 'bin') return launchScript(path);
    if (/^(codebuddy|codebuddy-code|cbc)(?:\.exe)?$/.test(name)) return { executable: path, args };
    return null;
  }

  const explicit = process.env.COCKPIT_WORKBUDDY_FULL_CLI_BIN?.trim();
  if (explicit) return lookup(explicit);
  const dirs = (process.env.PATH ?? '').split(delimiter);
  if (process.platform === 'win32' && process.env.APPDATA) dirs.push(join(process.env.APPDATA, 'npm'));
  const names = process.platform === 'win32' ? ['codebuddy.exe', 'codebuddy.cmd', 'codebuddy.ps1'] : ['codebuddy'];
  for (const raw of dirs) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    if (!isAbsolute(dir)) continue;
    for (const name of names) {
      const entry = lookup(join(dir, name));
      if (entry) return entry;
    }
  }
  return null;
}

/** 检测本机是否安装某 CLI 并尝试读版本号（不触发模型调用、0 Token） */
export function probeLocalCli(command: string): { installed: boolean; executable?: string; version?: string } {
  const resolved = resolveSafeSpawn(command, ['--version']);
  if (!resolved) return { installed: false };
  try {
    const lowCmd = command.toLowerCase();
    const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
    const extraEnv: Record<string, string> =
      lowCmd === 'workbuddy'
        ? { CODEBUDDY_CONFIG_DIR: getWorkBuddyConfigDir(), WORKBUDDY_CONFIG_DIR: getWorkBuddyConfigDir() }
        : lowCmd === 'cursor-agent' || lowCmd === 'grok-build'
          ? {
              CURSOR_INVOKED_AS: 'cursor-agent',
              NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE || join(localAppData, 'cursor-compile-cache'),
            }
          : {};
    const out = spawnSync(resolved.executable, resolved.args, {
      encoding: 'utf8',
      timeout: 6000,
      windowsHide: true,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', ...extraEnv },
    });
    const text = `${out.stdout ?? ''}\n${out.stderr ?? ''}`.trim().split(/\r?\n/)[0] ?? '';
    return { installed: true, executable: resolved.executable, version: text.slice(0, 60) || '已安装(版本未知)' };
  } catch {
    return { installed: true, executable: resolved.executable, version: '已安装(探测超时)' };
  }
}

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { haveCodexLocksFinished, listAllLocalSessions } from './session-scanner.js';

const execFileAsync = promisify(execFile);

export interface CodexLockSnapshot {
  totalLockFiles: number;
  lockedSessionIds: string[];
}

export interface CodexRestartResult {
  ok: boolean;
  error?: string;
  activeThreads?: Array<{ sessionId: string; title: string }>;
  lockedBefore: number;
  lockedAfter: number;
  releasedLockCount: number;
  targetUnlocked: boolean;
  stoppedPids: number[];
  relaunched: boolean;
  relaunchScheduled: boolean;
  appId?: string;
}

export interface CodexRestartDeps {
  lockDir?: string;
  platform?: NodeJS.Platform;
  confirmLockedThreadsFinished?: (ids: string[]) => boolean;
  findActiveThreads?: () => Array<{ sessionId: string; title: string }>;
  inspectLocks?: (lockDir?: string) => CodexLockSnapshot;
  stopCodexDesktopProcesses?: () => Promise<number[]>;
  resolveAppId?: () => Promise<string>;
  launchCodexDesktop?: (appId: string) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_CODEX_APP_ID = 'OpenAI.Codex_2p2nqsd0c76g0!App';

/** 探测 ~/.codex/thread-writer-locks 下当前被 Windows 系统排他锁定的会话列表 */
export function inspectCodexWriterLocks(lockDir = join(homedir(), '.codex', 'thread-writer-locks')): CodexLockSnapshot {
  if (!existsSync(lockDir)) {
    return { totalLockFiles: 0, lockedSessionIds: [] };
  }
  const lockedSessionIds: string[] = [];
  let totalLockFiles = 0;
  for (const name of readdirSync(lockDir)) {
    if (!name.endsWith('.lock') || name === '.coordination.lock') continue;
    totalLockFiles += 1;
    const full = join(lockDir, name);
    try {
      readFileSync(full);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EBUSY' || code === 'EACCES' || code === 'EPERM' || code === 'EAGAIN') {
        lockedSessionIds.push(name.slice(0, -'.lock'.length));
      }
    }
  }
  return { totalLockFiles, lockedSessionIds };
}

/** 扫描本机所有 Codex 原会话，返回真正在运行中（非静态缓存锁）的会话清单 */
export function findActiveCodexThreads(): Array<{ sessionId: string; title: string }> {
  const sessions = listAllLocalSessions('local', 'local', {
    tool: 'codex',
    forceRefresh: true,
    maxPerTool: 60,
  });
  return sessions
    .filter((s) => s.status === 'running')
    .map((s) => ({ sessionId: s.sessionId, title: s.title || s.sessionId.slice(0, 8) }));
}

let cachedCodexAppId: string | null = null;

/** 通过 Get-StartApps 动态解析 OpenAI.Codex 的 MSIX AppUserModelId（抗版本目录升级） */
export async function resolveCodexDesktopAppId(): Promise<string> {
  if (cachedCodexAppId) return cachedCodexAppId;
  if (process.platform !== 'win32') return DEFAULT_CODEX_APP_ID;
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "(Get-StartApps | Where-Object { $_.AppID -like 'OpenAI.Codex_*!*' } | Select-Object -First 1 -ExpandProperty AppID)",
      ],
      { timeout: 6000, windowsHide: true }
    );
    const id = stdout.trim();
    if (id && /^OpenAI\.Codex_[^!\s]+![^\s]+$/i.test(id)) {
      cachedCodexAppId = id;
      return id;
    }
  } catch {
    // fallback below
  }
  return DEFAULT_CODEX_APP_ID;
}

/**
 * 精准停止 Codex 桌面端（ChatGPT.exe）及其直系子进程 codex.exe（绝不误杀 solo-cockpit 自己拉起的独立 codex 子进程）：
 * 1. 先发 CloseMainWindow() 优雅关闭主窗；
 * 2. 等待最多 1.2s，仍未退出则仅强停属于 ChatGPT.exe 进程树的 PID。
 */
async function stopCodexDesktopProcessesWin32(): Promise<number[]> {
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
$all = Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'ChatGPT.exe' -or $_.Name -eq 'codex.exe' }
$roots = @($all | Where-Object { $_.Name -eq 'ChatGPT.exe' -and ($_.ExecutablePath -like '*OpenAI.Codex*' -or $_.CommandLine -like '*OpenAI.Codex*' -or $_.CommandLine -like '*Codex*') })
if ($roots.Count -eq 0) {
  $roots = @($all | Where-Object { $_.Name -eq 'ChatGPT.exe' })
}
$targetSet = New-Object 'System.Collections.Generic.HashSet[int]'
foreach ($r in $roots) { [void]$targetSet.Add([int]$r.ProcessId) }
# 向下扩展两层（ChatGPT.exe -> NodeService ChatGPT.exe -> codex.exe app-server / exec-server）
for ($pass = 0; $pass -lt 3; $pass++) {
  foreach ($p in $all) {
    if ($targetSet.Contains([int]$p.ParentProcessId)) {
      [void]$targetSet.Add([int]$p.ProcessId)
    }
  }
}
$pids = @($targetSet)
if ($pids.Count -eq 0) {
  Write-Output '[]'
  exit 0
}
foreach ($id in $pids) {
  $proc = Get-Process -Id $id -ErrorAction SilentlyContinue
  if ($proc -and $proc.MainWindowHandle -ne 0) {
    [void]$proc.CloseMainWindow()
  }
}
for ($w = 0; $w -lt 12; $w++) {
  Start-Sleep -Milliseconds 100
  $alive = @($pids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
  if ($alive.Count -eq 0) { break }
}
foreach ($id in $pids) {
  if (Get-Process -Id $id -ErrorAction SilentlyContinue) {
    Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
  }
}
ConvertTo-Json -InputObject $pids -Compress
`;
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { timeout: 12_000, windowsHide: true }
  );
  try {
    const parsed = JSON.parse(stdout.trim() || '[]') as unknown;
    return Array.isArray(parsed) ? parsed.map((n) => Number(n)).filter((n) => Number.isFinite(n)) : [];
  } catch {
    return [];
  }
}

/** 通过 Windows 官方 MSIX ShellExecute 拉起 Codex 桌面端（走系统 RuntimeBroker 正常可见窗口，绝不继承 SW_HIDE） */
async function launchCodexDesktopWin32(appId: string): Promise<boolean> {
  if (!/^OpenAI\.Codex_[^!\s]+![^\s]+$/i.test(appId)) {
    throw new Error(`非法 Codex MSIX AppID: ${appId}`);
  }
  await execFileAsync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Start-Process "shell:AppsFolder\\${appId}" -WindowStyle Normal`,
    ],
    { timeout: 8000, windowsHide: true }
  );
  return true;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * 方案 B：全空闲守卫 + 毫秒级释放 Codex 桌面端静态缓存锁 + 防抢锁延迟重开桌面端
 * - 发现任何真正运行中的 Codex 对话立即 fail-closed 拒绝重启（绝不打断正在干活的会话）；
 * - 若传入 relaunchDelayMs > 0，先立即返回让 Hub 在零锁窗口抢先重试被卡的接力单，再自动把 Codex 桌面端拉起回来。
 */
export async function restartCodexDesktopToReleaseLocks(
  opts: {
    targetSessionId?: string;
    relaunch?: boolean;
    relaunchDelayMs?: number;
    forceEvenIfRunning?: boolean;
  } = {},
  deps: CodexRestartDeps = {}
): Promise<CodexRestartResult> {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32') {
    return {
      ok: false,
      error: '当前安全重启 Codex 桌面端释放写锁仅支持 Windows 平台',
      lockedBefore: 0,
      lockedAfter: 0,
      releasedLockCount: 0,
      targetUnlocked: false,
      stoppedPids: [],
      relaunched: false,
      relaunchScheduled: false,
    };
  }

  const inspectLocks = deps.inspectLocks ?? inspectCodexWriterLocks;
  const findActive = deps.findActiveThreads ?? findActiveCodexThreads;
  const stopDesktop = deps.stopCodexDesktopProcesses ?? stopCodexDesktopProcessesWin32;
  const resolveApp = deps.resolveAppId ?? resolveCodexDesktopAppId;
  const launchDesktop = deps.launchCodexDesktop ?? launchCodexDesktopWin32;
  const sleep = deps.sleep ?? defaultSleep;

  const before = inspectLocks(deps.lockDir);
  if (!opts.forceEvenIfRunning) {
    const activeThreads = findActive();
    if (activeThreads.length > 0) {
      const names = activeThreads
        .slice(0, 3)
        .map((t) => `「${t.title}」`)
        .join('、');
      return {
        ok: false,
        activeThreads,
        error: `检测到仍有 ${activeThreads.length} 个 Codex 对话正在运行中（${names}），已拒绝重启以免打断任务`,
        lockedBefore: before.lockedSessionIds.length,
        lockedAfter: before.lockedSessionIds.length,
        releasedLockCount: 0,
        targetUnlocked: opts.targetSessionId ? !before.lockedSessionIds.includes(opts.targetSessionId) : before.lockedSessionIds.length === 0,
        stoppedPids: [],
        relaunched: false,
        relaunchScheduled: false,
      };
    }
  }

  const appId = await resolveApp();
  const stoppedPids = await stopDesktop();

  // 轮询验证写锁已真正释放（最多等待 4 秒，正常 < 500ms 即释放）
  let after = inspectLocks(deps.lockDir);
  const targetId = opts.targetSessionId?.trim();
  const isUnlocked = (snap: CodexLockSnapshot) =>
    targetId ? !snap.lockedSessionIds.includes(targetId) : snap.lockedSessionIds.length === 0;

  for (let i = 0; i < 40 && !isUnlocked(after); i++) {
    await sleep(100);
    after = inspectLocks(deps.lockDir);
  }

  const targetUnlocked = isUnlocked(after);
  const shouldRelaunch = opts.relaunch !== false;
  const delayMs = Math.max(0, Math.min(10_000, Number(opts.relaunchDelayMs ?? 0) || 0));

  let relaunched = false;
  let relaunchScheduled = false;

  if (shouldRelaunch) {
    if (delayMs > 0) {
      relaunchScheduled = true;
      const timer = setTimeout(() => {
        void launchDesktop(appId).catch(() => {
          // 忽略后台延迟拉起异常
        });
      }, delayMs);
      timer.unref?.();
    } else {
      relaunched = await launchDesktop(appId);
    }
  }

  return {
    ok: targetUnlocked,
    error: targetUnlocked
      ? undefined
      : `已重启 Codex 桌面端进程，但仍有 ${after.lockedSessionIds.length} 把写锁未释放（可能被其他终端 CLI 持有）`,
    lockedBefore: before.lockedSessionIds.length,
    lockedAfter: after.lockedSessionIds.length,
    releasedLockCount: Math.max(0, before.lockedSessionIds.length - after.lockedSessionIds.length),
    targetUnlocked,
    stoppedPids,
    relaunched,
    relaunchScheduled,
    appId,
  };
}

let inFlightAutoRelease: Promise<CodexRestartResult> | null = null;

/**
 * 方案 B 自动自愈单飞锁入口：
 * - 多条 Codex 派单并发撞上静态缓存写锁时共享同一次重启释放锁动作，绝不重复强停/重开；
 * - 仍严格遵守全空闲 fail-closed 护栏（有任意真正在跑的 Codex 对话立即拒绝重启）。
 */
export async function autoReleaseCodexStaticLocks(
  opts: {
    targetSessionId?: string;
    relaunch?: boolean;
    relaunchDelayMs?: number;
  } = {},
  deps?: CodexRestartDeps
): Promise<CodexRestartResult> {
  const locked = (deps?.inspectLocks ?? inspectCodexWriterLocks)(deps?.lockDir).lockedSessionIds;
  const target = opts.targetSessionId?.trim();
  if (!target || !locked.includes(target) || !(deps?.confirmLockedThreadsFinished ?? haveCodexLocksFinished)(locked)) {
    return {
      ok: false, error: '未能确认目标及所有持有写锁的会话均已结束，保留当前桌面进程。',
      lockedBefore: locked.length, lockedAfter: locked.length, releasedLockCount: 0, targetUnlocked: false,
      stoppedPids: [], relaunched: false, relaunchScheduled: false,
    };
  }
  if (deps) {
    return await restartCodexDesktopToReleaseLocks(opts, deps);
  }
  if (!inFlightAutoRelease) {
    inFlightAutoRelease = restartCodexDesktopToReleaseLocks({
      targetSessionId: opts.targetSessionId,
      relaunch: opts.relaunch !== false,
      relaunchDelayMs: opts.relaunchDelayMs ?? 2500,
    }).finally(() => {
      inFlightAutoRelease = null;
    });
  }
  const res = await inFlightAutoRelease;
  const targetId = opts.targetSessionId?.trim();
  if (res.ok && targetId) {
    const snap = inspectCodexWriterLocks();
    if (snap.lockedSessionIds.includes(targetId)) {
      return {
        ...res,
        ok: false,
        targetUnlocked: false,
        error: '已重启 Codex 桌面端，但目标会话写锁仍未释放（可能被其他终端 CLI 持有）',
      };
    }
  }
  return res;
}

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer, type Server } from 'node:net';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  type PrimaryRepoBaseline,
  type PrimaryRepoVerifyResult,
  type WorktreeInspectResult,
  sha256Hex,
} from '@cockpit/contracts';

const execFileAsync = promisify(execFile);

/** 扩展后的密钥/凭据敏感路径正则（覆盖 .npmrc / *.p12 / *.pfx / credentials.json 等） */
export const SECRET_FILE_PATTERN =
  /(^|\/)(\.env(\..+)?|\.npmrc|\.pypirc|\.netrc|.*\.pem|.*\.key|.*\.p12|.*\.pfx|.*\.jks|.*\.keystore|id_rsa(\.pub)?|id_ed25519(\.pub)?|local-credentials\.json|credentials\.json|.*credentials.*\.json|service-account.*\.json)$/i;

export function isSuspiciousSecretPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').trim();
  return Boolean(normalized && SECRET_FILE_PATTERN.test(normalized));
}

let cachedGitExe: string | null = null;

export function invalidateGitExeCache(): void {
  cachedGitExe = null;
}

/** 自动解析本机可用的 Git 可执行文件路径（兼容 Windows 非标准 PATH 与便携版 Git） */
export function resolveGitExecutable(): string {
  if (cachedGitExe && (cachedGitExe === 'git' || existsSync(cachedGitExe))) {
    return cachedGitExe;
  }
  const envExe = process.env.COCKPIT_GIT_EXE?.trim();
  if (envExe && existsSync(envExe)) {
    cachedGitExe = envExe;
    return cachedGitExe;
  }

  const exeName = process.platform === 'win32' ? 'git.exe' : 'git';
  const pathDirs = (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':').filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = join(dir.trim().replace(/^"|"$/g, ''), exeName);
    if (existsSync(candidate)) {
      cachedGitExe = candidate;
      return cachedGitExe;
    }
  }

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? '';
    const userProfile = process.env.USERPROFILE ?? '';
    const winCandidates = [
      'C:\\Program Files\\Git\\cmd\\git.exe',
      'C:\\Program Files\\Git\\bin\\git.exe',
      'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
      localAppData ? join(localAppData, 'Programs', 'Git', 'cmd', 'git.exe') : '',
      localAppData ? join(localAppData, 'Programs', 'Git', 'bin', 'git.exe') : '',
      'C:\\Program Files\\WorkBuddy\\resources\\vendor\\PortableGit\\cmd\\git.exe',
      userProfile ? join(userProfile, 'scoop', 'shims', 'git.exe') : '',
    ].filter(Boolean);
    for (const candidate of winCandidates) {
      if (existsSync(candidate)) {
        cachedGitExe = candidate;
        return cachedGitExe;
      }
    }
  }

  cachedGitExe = 'git';
  return cachedGitExe;
}

export async function runGit(cwd: string, args: string[], extraEnv?: Record<string, string>): Promise<{ stdout: string; stderr: string }> {
  const gitExe = resolveGitExecutable();
  const { stdout, stderr } = await execFileAsync(gitExe, ['-c', 'core.quotepath=false', ...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    maxBuffer: 16 * 1024 * 1024,
  });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

/** 保留 stdout 前导空格（用于 git status --porcelain 等首列空格有语义的输出） */
async function runGitRaw(cwd: string, args: string[], extraEnv?: Record<string, string>): Promise<{ stdout: string; stderr: string }> {
  const gitExe = resolveGitExecutable();
  const { stdout, stderr } = await execFileAsync(gitExe, ['-c', 'core.quotepath=false', ...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    maxBuffer: 16 * 1024 * 1024,
  });
  return { stdout: stdout.replace(/[\r\n]+$/, ''), stderr: stderr.trim() };
}

/** 探测单个临时空闲端口（保留向后兼容；并发任务请通过 PortLeaseAllocator 分配防 TOCTOU 抢占） */
export async function probeFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 4100;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * 租约级空闲端口分配器（修复原 probeFreePort 先释放再使用导致的并发 TOCTOU 端口抢占）：
 * - 按 leaseKey 幂等复用同一端口；
 * - 分配过程串行互斥且持有探测句柄直至命中未在已分配集合中的端口，杜绝两并发任务撞到同一端口。
 */
export class PortLeaseAllocator {
  private readonly byLease = new Map<string, number>();
  private readonly usedPorts = new Set<number>();
  private mutex: Promise<void> = Promise.resolve();

  public getReserved(leaseKey: string): number | undefined {
    return this.byLease.get(leaseKey);
  }

  public release(leaseKey: string): void {
    const existing = this.byLease.get(leaseKey);
    if (existing !== undefined) {
      this.byLease.delete(leaseKey);
      this.usedPorts.delete(existing);
    }
  }

  public async allocate(leaseKey: string, maxAttempts = 24): Promise<number> {
    const key = leaseKey.trim();
    if (!key) throw new Error('端口分配缺少有效的 leaseKey');
    const existing = this.byLease.get(key);
    if (existing !== undefined) return existing;

    const run = async (): Promise<number> => {
      const cached = this.byLease.get(key);
      if (cached !== undefined) return cached;

      const heldServers: Server[] = [];
      try {
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          const { server, port } = await new Promise<{ server: Server; port: number }>((resolve, reject) => {
            const srv = createServer();
            srv.unref();
            srv.on('error', reject);
            srv.listen(0, '127.0.0.1', () => {
              const addr = srv.address();
              if (!addr || typeof addr !== 'object' || addr.port <= 0) {
                srv.close(() => reject(new Error('无法获取有效本地空闲端口')));
                return;
              }
              resolve({ server: srv, port: addr.port });
            });
          });
          heldServers.push(server);
          if (!this.usedPorts.has(port)) {
            this.usedPorts.add(port);
            this.byLease.set(key, port);
            return port;
          }
        }
        throw new Error(`尝试 ${maxAttempts} 次仍无法分配不冲突的本地空闲端口`);
      } finally {
        await Promise.all(
          heldServers.map(
            (srv) =>
              new Promise<void>((resolve) => {
                try {
                  srv.close(() => resolve());
                } catch {
                  resolve();
                }
              })
          )
        );
      }
    };

    const next = this.mutex.then(run, run);
    this.mutex = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }
}

export const defaultPortAllocator = new PortLeaseAllocator();

function parsePorcelainPaths(statusOut: string): string[] {
  if (!statusOut) return [];
  const results = new Set<string>();
  for (const rawLine of statusOut.split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    let pathPart = rawLine.slice(3).trim();
    if (!pathPart) continue;
    if (pathPart.includes(' -> ')) {
      const parts = pathPart.split(' -> ');
      pathPart = parts[parts.length - 1]!.trim();
    }
    if (pathPart.startsWith('"') && pathPart.endsWith('"')) {
      pathPart = pathPart.slice(1, -1);
    }
    const norm = pathPart.replace(/\\/g, '/');
    // 跳过任务自身位于主仓下的隔离 worktree 挂载目录，避免误报主仓串写
    if (norm === '.worktrees' || norm.startsWith('.worktrees/')) continue;
    results.add(norm);
  }
  return [...results].sort();
}

/** 检测主仓是否有未提交改动（保护人工工作树） */
export async function checkPrimaryRepoState(repoPath: string): Promise<{ headSha: string; branch: string; dirtyFiles: string[] }> {
  const { stdout: headSha } = await runGit(repoPath, ['rev-parse', 'HEAD']);
  const { stdout: branch } = await runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  // 注意必须使用 runGitRaw，防止首行 " M file" 的前导空格被 trim 掉导致 slice(3) 错位
  const { stdout: statusOut } = await runGitRaw(repoPath, ['status', '--porcelain=v1', '-uall']);
  const dirtyFiles = parsePorcelainPaths(statusOut);
  return { headSha, branch, dirtyFiles };
}

/**
 * 采集主仓既有脏文件逐项 SHA-256 基线（M5/M7/M11 补强）：
 * 既防在主仓新增未授权改动，也防“原本就在脏名单中的文件 B 被二次误改”导致仅比对名单漏检。
 */
export async function capturePrimaryRepoBaseline(repoPath: string): Promise<PrimaryRepoBaseline> {
  const state = await checkPrimaryRepoState(repoPath);
  const fileHashes: Record<string, string> = {};
  for (const rel of state.dirtyFiles) {
    const abs = join(repoPath, rel);
    if (!existsSync(abs)) {
      fileHashes[rel] = 'DELETED';
      continue;
    }
    try {
      const st = lstatSync(abs);
      if (st.isDirectory()) {
        fileHashes[rel] = 'DIR';
      } else {
        fileHashes[rel] = sha256Hex(readFileSync(abs));
      }
    } catch {
      fileHashes[rel] = 'UNREADABLE';
    }
  }
  return {
    repoPath,
    headSha: state.headSha,
    branch: state.branch,
    dirtyFiles: state.dirtyFiles,
    fileHashes,
    capturedAt: Date.now(),
  };
}

/** 交付时复核主仓相对开工基线是否被串写（fail-closed，绝不自动回滚主仓） */
export async function verifyPrimaryRepoUntouched(
  repoPath: string,
  baseline: PrimaryRepoBaseline
): Promise<PrimaryRepoVerifyResult> {
  const current = await capturePrimaryRepoBaseline(repoPath);
  const headChanged = current.headSha !== baseline.headSha;
  const branchChanged = current.branch !== baseline.branch;
  const addedDirtyFiles: string[] = [];
  const modifiedBaselineFiles: string[] = [];
  const removedBaselineFiles: string[] = [];

  for (const [rel, curHash] of Object.entries(current.fileHashes)) {
    if (!(rel in baseline.fileHashes)) {
      addedDirtyFiles.push(rel);
    } else if (baseline.fileHashes[rel] !== curHash) {
      modifiedBaselineFiles.push(rel);
    }
  }
  for (const rel of Object.keys(baseline.fileHashes)) {
    if (!(rel in current.fileHashes)) {
      removedBaselineFiles.push(rel);
    }
  }

  const reasons: string[] = [];
  if (branchChanged) reasons.push(`主仓分支变更（${baseline.branch} → ${current.branch}）`);
  if (headChanged) reasons.push(`主仓 HEAD 漂移（${baseline.headSha.slice(0, 8)} → ${current.headSha.slice(0, 8)}）`);
  if (addedDirtyFiles.length > 0) reasons.push(`主仓新增未授权改动：${addedDirtyFiles.slice(0, 5).join(', ')}`);
  if (modifiedBaselineFiles.length > 0) reasons.push(`主仓既有脏文件 SHA-256 发生变化（疑似串写）：${modifiedBaselineFiles.slice(0, 5).join(', ')}`);
  if (removedBaselineFiles.length > 0) reasons.push(`主仓既有基线脏文件发生回滚/提交变动：${removedBaselineFiles.slice(0, 5).join(', ')}`);

  return {
    ok: reasons.length === 0,
    headSha: current.headSha,
    branch: current.branch,
    headChanged,
    branchChanged,
    addedDirtyFiles,
    modifiedBaselineFiles,
    removedBaselineFiles,
    reason: reasons.length > 0 ? reasons.join('；') : undefined,
  };
}

/**
 * 新建任务独立 Git Worktree（修复 L60 -B 分支静默覆写风险）：
 * - 强制采用 `worktree add -b`（fail-closed）：分支已存在或目录非空直接拒绝，绝不冲掉既有提交；
 * - 返工/重试请显式调用 `reuseBoundWorktree` 复用原 worktree 与分支，完整保留现场。
 */
export async function createIsolatedWorktree(opts: {
  repoPath: string;
  worktreePath: string;
  branch: string;
  baseRef: string;
  leaseKey?: string;
  allocator?: PortLeaseAllocator;
}): Promise<{ baseSha: string; worktreePath: string; branch: string; portBase: number }> {
  const { stdout: baseSha } = await runGit(opts.repoPath, ['rev-parse', opts.baseRef]);

  // 显式前置校验：同名本地分支若已存在，fail-closed 拒绝覆写
  let branchExists = false;
  try {
    await runGit(opts.repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${opts.branch}`]);
    branchExists = true;
  } catch {
    branchExists = false;
  }
  if (branchExists) {
    throw new Error(`分支 ${opts.branch} 已存在，禁止使用 -B 强制覆写提交历史；如属返工/重试请复用原绑定 worktree`);
  }

  if (existsSync(opts.worktreePath)) {
    const entries = readdirSync(opts.worktreePath);
    if (entries.length > 0) {
      throw new Error(`目标 worktree 目录非空，拒绝覆盖现场：${opts.worktreePath}`);
    }
  }
  mkdirSync(dirname(opts.worktreePath), { recursive: true });

  // 开启 worktreeConfig 以支持按 worktree 单独设置提醒配置
  try {
    await runGit(opts.repoPath, ['config', 'extensions.worktreeConfig', 'true']);
  } catch {
    // 忽略旧版不支持时
  }

  // 新建任务严格使用 -b 拒覆写（绝不用 -B）
  await runGit(opts.repoPath, ['worktree', 'add', '-b', opts.branch, opts.worktreePath, baseSha]);
  try {
    await runGit(opts.worktreePath, ['config', '--worktree', 'remote.origin.pushurl', 'DISABLED-BY-SOLO-COCKPIT']);
  } catch {
    // 若无 origin 忽略
  }

  const allocator = opts.allocator ?? defaultPortAllocator;
  const portBase = await allocator.allocate(opts.leaseKey ?? opts.branch);
  return { baseSha, worktreePath: opts.worktreePath, branch: opts.branch, portBase };
}

/**
 * 返工/重试复用已绑定的原 Worktree 与分支（M5/M6）：
 * - 绝不重跑 `-B` 重置分支，完整保留历史提交与未提交现场；
 * - 校验目录存在、当前分支一致、且基线提交仍为当前 HEAD 祖先。
 */
export async function reuseBoundWorktree(opts: {
  repoPath: string;
  worktreePath: string;
  branch: string;
  expectedBaseSha?: string;
  leaseKey?: string;
  allocator?: PortLeaseAllocator;
}): Promise<{ baseSha: string; headSha: string; worktreePath: string; branch: string; portBase: number; reused: true }> {
  if (!existsSync(opts.worktreePath) || !existsSync(join(opts.worktreePath, '.git'))) {
    throw new Error(`已绑定的 worktree 现场不存在，无法返工复用：${opts.worktreePath}`);
  }
  const { stdout: currentBranch } = await runGit(opts.worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (currentBranch !== opts.branch) {
    throw new Error(`绑定 worktree 分支不匹配（期望 ${opts.branch}，实际 ${currentBranch}），拒绝误操作`);
  }
  const { stdout: headSha } = await runGit(opts.worktreePath, ['rev-parse', 'HEAD']);
  const baseSha = opts.expectedBaseSha?.trim() || headSha;
  if (opts.expectedBaseSha) {
    try {
      await runGit(opts.worktreePath, ['merge-base', '--is-ancestor', opts.expectedBaseSha, headSha]);
    } catch {
      throw new Error(`绑定 worktree 基线谱系异常（${opts.expectedBaseSha.slice(0, 8)} 不是当前 HEAD 祖先），保留现场待人工核查`);
    }
  }
  const allocator = opts.allocator ?? defaultPortAllocator;
  const portBase = await allocator.allocate(opts.leaseKey ?? opts.branch);
  return { baseSha, headSha, worktreePath: opts.worktreePath, branch: opts.branch, portBase, reused: true };
}

/**
 * 跨机交接第 2–3 步：
 * 在私有临时 GIT_INDEX_FILE 中把本工作区批准改动打包为单一 WIP 提交，
 * 排除密钥与忽略文件，并生成增量 Git bundle 及 SHA-256 校验值。
 */
export async function createCheckpointAndBundle(opts: {
  worktreePath: string;
  baseSha: string;
  handoffId: string;
  tempDir: string;
}): Promise<{
  headSha: string;
  metadataOnly: boolean;
  changedPaths: string[];
  excludedSuspicious: string[];
  bundlePath?: string;
  bundleSha256?: string;
  bundleSizeBytes?: number;
}> {
  mkdirSync(opts.tempDir, { recursive: true });
  const tempIndex = join(opts.tempDir, `idx_${opts.handoffId}`);
  const env = { GIT_INDEX_FILE: tempIndex };

  try {
    // 1. 先以当前 HEAD / baseSha 初始化临时索引，再把工作区未忽略改动加入临时索引（绝不污染工作区原索引）
    await runGit(opts.worktreePath, ['read-tree', 'HEAD'], env);
    await runGit(opts.worktreePath, ['add', '-A'], env);

    // 2. 扫描并剔除疑似密钥/本地环境文件（使用升级后的 SECRET_FILE_PATTERN）
    const { stdout: stagedList } = await runGit(opts.worktreePath, ['diff', '--cached', '--name-only', opts.baseSha], env);
    const allChanged = stagedList ? stagedList.split(/\r?\n/).filter(Boolean) : [];
    const excludedSuspicious: string[] = [];
    const changedPaths: string[] = [];

    for (const p of allChanged) {
      if (isSuspiciousSecretPath(p)) {
        excludedSuspicious.push(p);
        try {
          await runGit(opts.worktreePath, ['rm', '--cached', '--ignore-unmatch', '--', p], env);
        } catch {
          // ignore
        }
      } else {
        changedPaths.push(p);
      }
    }

    const { stdout: treeSha } = await runGit(opts.worktreePath, ['write-tree'], env);
    const { stdout: baseTreeSha } = await runGit(opts.worktreePath, ['rev-parse', `${opts.baseSha}^{tree}`]);

    // 树与基线完全一致：仅元数据交接，不传空 bundle
    if (treeSha === baseTreeSha) {
      return { headSha: opts.baseSha, metadataOnly: true, changedPaths: [], excludedSuspicious };
    }

    const { stdout: headSha } = await runGit(
      opts.worktreePath,
      ['commit-tree', treeSha, '-p', opts.baseSha, '-m', `wip(handoff): ${opts.handoffId}`],
      {
        ...env,
        GIT_AUTHOR_NAME: 'solo-cockpit',
        GIT_AUTHOR_EMAIL: 'cockpit@local',
        GIT_COMMITTER_NAME: 'solo-cockpit',
        GIT_COMMITTER_EMAIL: 'cockpit@local',
      }
    );

    const exportRef = `refs/cockpit/handoff/${opts.handoffId}`;
    await runGit(opts.worktreePath, ['update-ref', exportRef, headSha]);
    const bundlePath = join(opts.tempDir, `${opts.handoffId}.bundle`);
    await runGit(opts.worktreePath, ['bundle', 'create', bundlePath, `${opts.baseSha}..${exportRef}`]);
    const buf = readFileSync(bundlePath);
    return {
      headSha,
      metadataOnly: false,
      changedPaths,
      excludedSuspicious,
      bundlePath,
      bundleSha256: sha256Hex(buf),
      bundleSizeBytes: buf.length,
    };
  } finally {
    if (existsSync(tempIndex)) {
      try {
        unlinkSync(tempIndex);
      } catch {
        // ignore
      }
    }
  }
}

/** 跨机交接第 4 步：校验 SHA-256、验证 bundle 完整性、核对父提交与 headSha 后导入 */
export async function verifyAndImportBundle(opts: {
  repoPath: string;
  bundlePath: string;
  expectedSha256: string;
  expectedBaseSha: string;
  expectedHeadSha: string;
  handoffId: string;
}): Promise<{ ok: true; importedRef: string } | { ok: false; error: string }> {
  const buf = readFileSync(opts.bundlePath);
  const actualSha = sha256Hex(buf);
  if (actualSha !== opts.expectedSha256) {
    return { ok: false, error: `Bundle SHA-256 校验不匹配（期望 ${opts.expectedSha256}，实际 ${actualSha}）` };
  }
  try {
    await runGit(opts.repoPath, ['cat-file', '-e', `${opts.expectedBaseSha}^{commit}`]);
  } catch {
    return { ok: false, error: `目标仓库缺少共同基线提交 ${opts.expectedBaseSha}，保留源现场请先同步基线` };
  }
  try {
    await runGit(opts.repoPath, ['bundle', 'verify', opts.bundlePath]);
  } catch (err) {
    return { ok: false, error: `git bundle verify 失败: ${err instanceof Error ? err.message : String(err)}` };
  }

  const exportRef = `refs/cockpit/handoff/${opts.handoffId}`;
  const importedRef = `refs/cockpit/imported/${opts.handoffId}`;
  await runGit(opts.repoPath, ['fetch', opts.bundlePath, `${exportRef}:${importedRef}`]);
  const { stdout: importedSha } = await runGit(opts.repoPath, ['rev-parse', importedRef]);
  const { stdout: parentSha } = await runGit(opts.repoPath, ['rev-parse', `${importedRef}^1`]);

  if (importedSha !== opts.expectedHeadSha || parentSha !== opts.expectedBaseSha) {
    return {
      ok: false,
      error: `导入提交不符预期（got ${importedSha} parent ${parentSha}，expected ${opts.expectedHeadSha} parent ${opts.expectedBaseSha}）`,
    };
  }
  return { ok: true, importedRef };
}

/** 检查候选变更中是否修改了测试文件或受保护路径（门禁防作弊检测） */
export async function inspectChangedRiskFiles(
  worktreePath: string,
  baseSha: string,
  protectedPaths: string[]
): Promise<{ changedFiles: string[]; testFilesChanged: string[]; protectedChanges: string[] }> {
  const { stdout } = await runGit(worktreePath, ['diff', '--name-only', baseSha]);
  const changedFiles = stdout ? stdout.split(/\r?\n/).filter(Boolean) : [];
  const testRe = /(\.test\.|\.spec\.|__tests__|\/tests?\/)/i;
  const testFilesChanged = changedFiles.filter((f) => testRe.test(f));
  const protectedChanges = changedFiles.filter((f) =>
    protectedPaths.some((p) => f === p || f.startsWith(p.endsWith('/') ? p : `${p}/`))
  );
  return { changedFiles, testFilesChanged, protectedChanges };
}

/**
 * 统一 Worktree 审查视图与交付前改动归属检查（对接群内任务卡 Diff + Conflict Guard + 敏感凭据拦截）：
 * 同时包含相对 baseSha 的已跟踪变更与工作区未跟踪新文件。
 */
export async function inspectWorktreeChanges(opts: {
  worktreePath: string;
  baseSha: string;
  protectedPaths?: string[];
  maxDiffChars?: number;
}): Promise<WorktreeInspectResult> {
  const { stdout: branch } = await runGit(opts.worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const { stdout: headSha } = await runGit(opts.worktreePath, ['rev-parse', 'HEAD']);
  let ancestorOk = true;
  try {
    await runGit(opts.worktreePath, ['merge-base', '--is-ancestor', opts.baseSha, headSha]);
  } catch {
    ancestorOk = false;
  }

  const risk = await inspectChangedRiskFiles(opts.worktreePath, opts.baseSha, opts.protectedPaths ?? []);
  const { stdout: untrackedOut } = await runGit(opts.worktreePath, ['ls-files', '--others', '--exclude-standard']);
  const untrackedFiles = untrackedOut
    ? untrackedOut
        .split(/\r?\n/)
        .map((s) => s.trim().replace(/\\/g, '/'))
        .filter(Boolean)
    : [];

  const allFiles = [...new Set([...risk.changedFiles.map((s) => s.replace(/\\/g, '/')), ...untrackedFiles])].sort();
  const testRe = /(\.test\.|\.spec\.|__tests__|\/tests?\/)/i;
  const testFilesChanged = allFiles.filter((f) => testRe.test(f));
  const protectedPaths = opts.protectedPaths ?? [];
  const protectedChanges = allFiles.filter((f) =>
    protectedPaths.some((p) => f === p || f.startsWith(p.endsWith('/') ? p : `${p}/`))
  );
  const suspiciousSecrets = allFiles.filter((f) => isSuspiciousSecretPath(f));

  const { stdout: rawDiffStat } = await runGit(opts.worktreePath, ['diff', '--stat', opts.baseSha]);
  const { stdout: rawTrackedDiff } = await runGit(opts.worktreePath, ['diff', opts.baseSha]);

  const untrackedSnippets: string[] = [];
  for (const rel of untrackedFiles) {
    if (isSuspiciousSecretPath(rel)) {
      untrackedSnippets.push(`+++ [新增疑似敏感文件，已隐藏内容] ${rel}`);
      continue;
    }
    const abs = join(opts.worktreePath, rel);
    try {
      const st = lstatSync(abs);
      if (st.isFile() && st.size <= 32 * 1024) {
        const content = readFileSync(abs, 'utf8');
        const lines = content.split(/\r?\n/).slice(0, 40).map((l) => `+${l}`).join('\n');
        untrackedSnippets.push(`diff --git a/${rel} b/${rel}\nnew file (untracked)\n+++ b/${rel}\n${lines}`);
      } else {
        untrackedSnippets.push(`+++ [新增未跟踪文件] ${rel} (${st.size} bytes)`);
      }
    } catch {
      untrackedSnippets.push(`+++ [新增未跟踪文件] ${rel}`);
    }
  }

  const diffStatParts: string[] = [];
  if (rawDiffStat) diffStatParts.push(rawDiffStat);
  if (untrackedFiles.length > 0) {
    diffStatParts.push(`未跟踪新文件 (${untrackedFiles.length}): ${untrackedFiles.slice(0, 5).join(', ')}${untrackedFiles.length > 5 ? ' 等' : ''}`);
  }
  const diffStat = diffStatParts.join('\n');

  const combinedDiff = [rawTrackedDiff, ...untrackedSnippets].filter(Boolean).join('\n\n');
  const maxChars = Math.max(1024, opts.maxDiffChars ?? 24_000);
  const truncated = combinedDiff.length > maxChars;
  const diffPreview = truncated ? `${combinedDiff.slice(0, maxChars)}\n... (Diff 已截断，共 ${combinedDiff.length} 字符)` : combinedDiff;

  return {
    worktreePath: opts.worktreePath,
    branch,
    baseSha: opts.baseSha,
    headSha,
    ancestorOk,
    changedFiles: allFiles,
    untrackedFiles,
    testFilesChanged,
    protectedChanges,
    suspiciousSecrets,
    diffStat,
    diffPreview,
    truncated,
  };
}

/**
 * 可信串行合并出口（04 §3）：
 * 1. 检查目标分支是否已被用户工作树检出；若已检出则绝不在后台改写引用，交付候选提交号供人工合入；
 * 2. 在临时集成 Worktree 中验证合并并校验 targetOldSha 未发生漂移；
 * 3. 通过 `git update-ref refs/heads/<branch> <mergedSha> <targetOldSha>` 原子条件前移！
 */
export async function conditionalMergeCandidate(opts: {
  repoPath: string;
  targetBranch: string;
  targetOldSha: string;
  candidateSha: string;
  tempIntegrationDir: string;
}): Promise<{ ok: true; mergedSha: string; deliveryMode: 'updated_ref' | 'checked_out_handoff' } | { ok: false; error: string }> {
  const targetRef = `refs/heads/${opts.targetBranch}`;
  const { stdout: currentTargetSha } = await runGit(opts.repoPath, ['rev-parse', targetRef]);
  if (currentTargetSha !== opts.targetOldSha) {
    return { ok: false, error: `目标分支 ${opts.targetBranch} 已前移（旧 ${opts.targetOldSha.slice(0, 8)} → 现 ${currentTargetSha.slice(0, 8)}），旧门禁与审批已失效，请重建候选重验` };
  }

  // 检查 targetBranch 是否当前检出在主工作树或任一活动工作树
  const { stdout: wtList } = await runGit(opts.repoPath, ['worktree', 'list', '--porcelain']);
  const isCheckedOut = wtList.includes(`branch ${targetRef}`);

  // 在临时分离 HEAD Worktree 执行真实试合并
  const intDir = join(opts.tempIntegrationDir, `merge_${Date.now()}`);
  try {
    await runGit(opts.repoPath, ['worktree', 'add', '--detach', intDir, opts.targetOldSha]);
    await runGit(intDir, ['merge', '--no-ff', '--no-edit', opts.candidateSha], {
      GIT_AUTHOR_NAME: 'solo-cockpit',
      GIT_AUTHOR_EMAIL: 'cockpit@local',
      GIT_COMMITTER_NAME: 'solo-cockpit',
      GIT_COMMITTER_EMAIL: 'cockpit@local',
    });
    const { stdout: mergedSha } = await runGit(intDir, ['rev-parse', 'HEAD']);

    if (isCheckedOut) {
      // 目标分支已在用户工作树检出：绝不破坏人工现场，记录候选合并引用交付人工
      await runGit(opts.repoPath, ['update-ref', `refs/cockpit/ready/${opts.targetBranch}`, mergedSha]);
      return { ok: true, mergedSha, deliveryMode: 'checked_out_handoff' };
    }

    // 条件原子更新非检出目标分支（若并发期间漂移，git update-ref 自动失败保护）
    await runGit(opts.repoPath, ['update-ref', targetRef, mergedSha, opts.targetOldSha]);
    return { ok: true, mergedSha, deliveryMode: 'updated_ref' };
  } catch (err) {
    return { ok: false, error: `合并存在冲突或失败：${err instanceof Error ? err.message : String(err)}` };
  } finally {
    try {
      await runGit(opts.repoPath, ['worktree', 'remove', '--force', intDir]);
    } catch {
      if (existsSync(intDir)) rmSync(intDir, { recursive: true, force: true });
    }
  }
}

export async function removeWorktreeSafe(repoPath: string, worktreePath: string): Promise<void> {
  try {
    await runGit(repoPath, ['worktree', 'remove', '--force', worktreePath]);
  } catch {
    if (existsSync(worktreePath)) rmSync(worktreePath, { recursive: true, force: true });
    try {
      await runGit(repoPath, ['worktree', 'prune']);
    } catch {
      // ignore
    }
  }
}

import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, parse, relative, resolve, sep } from 'node:path';

export interface CodexTaskSandbox {
  cwd: string;
  sandboxPolicy: {
    type: 'workspaceWrite';
    writableRoots: string[];
    networkAccess: false;
    excludeTmpdirEnvVar: true;
    excludeSlashTmp: true;
  };
}

function pathKey(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

function within(root: string, path: string): boolean {
  const tail = relative(pathKey(root), pathKey(path));
  return !isAbsolute(tail) && tail !== '..' && !tail.startsWith(`..${sep}`);
}

function canonicalDirectory(path: unknown): string | undefined {
  if (typeof path !== 'string' || !isAbsolute(path) || /(?:^|[\\/])\.\.?(?:[\\/]|$)/.test(path)) return;
  if (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(path) || path.slice(2).includes(':'))) return;
  const absolute = resolve(path);
  try {
    const canonical = realpathSync(absolute);
    if (pathKey(absolute) === pathKey(canonical) && statSync(canonical).isDirectory()) return canonical;
  } catch {
    // A granted root must be an existing local directory.
  }
}

export function resolveCodexTaskPaths(writableRootPaths: readonly string[], preferredCwd: string, worktreePath?: string): CodexTaskSandbox {
  const worktree = canonicalDirectory(worktreePath);
  if (worktreePath !== undefined && !worktree) {
    throw new Error('[PERMISSION_DENIED] 已批准的工作树必须是现存的本机绝对目录');
  }
  const writableRoots = new Map<string, string>();
  for (const path of writableRootPaths) {
    const root = canonicalDirectory(path);
    if (!root || root === parse(root).root || within(root, homedir())) {
      throw new Error('[PERMISSION_DENIED] 已批准写入范围必须是现存的本机绝对目录，且不得是文件系统根、用户目录或其上级');
    }
    const intersection = worktree ? (within(root, worktree) ? worktree : within(worktree, root) ? root : undefined) : root;
    if (intersection) writableRoots.set(pathKey(intersection), intersection);
  }
  const roots = [...writableRoots.values()];
  if (!roots.length) throw new Error('[PERMISSION_DENIED] 已批准工作树与写入根目录不相交');
  const cwd = worktree ?? canonicalDirectory(preferredCwd);
  return {
    cwd: cwd && roots.some(root => within(root, cwd)) ? cwd : roots[0]!,
    sandboxPolicy: {
      type: 'workspaceWrite', writableRoots: roots, networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true,
    },
  };
}

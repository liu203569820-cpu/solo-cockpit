import { posix, win32 } from 'node:path';
import { resolveCodexTaskPaths, type CodexTaskSandbox, type ApprovedCodexTaskScope, type ExternalToolKind } from '@cockpit/contracts';
export type { CodexTaskSandbox } from '@cockpit/contracts';

export function resolveCodexTaskSandbox(
  value: unknown,
  tool: ExternalToolKind,
  relayId: string | undefined,
  preferredCwd: string,
): CodexTaskSandbox | undefined {
  if (value === undefined) return;
  const scope = value as Partial<ApprovedCodexTaskScope> | null;
  if (tool !== 'codex' || !relayId?.trim() || typeof scope?.taskId !== 'string' || !scope.taskId.trim()
    || scope.allowSandboxedCommands !== true || !Array.isArray(scope.writableRoots) || !scope.writableRoots.length) {
    throw new Error('[PERMISSION_DENIED] 缺少有效的已批准 Codex 任务范围');
  }
  return resolveCodexTaskPaths(scope.writableRoots, preferredCwd, scope.worktreePath);
}

export interface CodexSessionSandboxBaseline {
  cwd?: string;
  sandbox?: unknown;
  activePermissionProfile?: { id?: string } | null;
  approvalPolicy?: unknown;
  thread?: { id?: string; status?: { type?: string }; environments?: unknown };
}

function isNativeAbsolutePath(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\0') && (posix.isAbsolute(value) || win32.isAbsolute(value));
}

function isNativeRootList(value: unknown): boolean {
  return Array.isArray(value) && value.every(isNativeAbsolutePath);
}

function isNativeEnvironment(value: unknown): boolean {
  const env = value as { environmentId?: string; cwd?: string; runtimeWorkspaceRoots?: unknown } | null;
  return typeof env?.environmentId === 'string' && env.environmentId.trim().length > 0
    && isNativeAbsolutePath(env.cwd) && isNativeRootList(env.runtimeWorkspaceRoots);
}

function isNativeApprovalPolicy(value: unknown): boolean {
  if (value === 'never' || value === 'on-request' || value === 'untrusted') return true;
  const granular = (value as { granular?: Record<string, unknown> } | null)?.granular;
  return granular != null && ['sandbox_approval', 'rules', 'skill_approval', 'request_permissions', 'mcp_elicitations']
    .every(key => typeof granular[key] === 'boolean');
}

function isNativeSandboxPolicy(value: unknown): boolean {
  const sandbox = value as Record<string, unknown> | null;
  switch (sandbox?.type) {
    case 'dangerFullAccess': return true;
    case 'readOnly': return typeof sandbox.networkAccess === 'boolean';
    case 'externalSandbox': return sandbox.networkAccess === 'restricted' || sandbox.networkAccess === 'enabled';
    case 'workspaceWrite':
      return isNativeRootList(sandbox.writableRoots) && typeof sandbox.networkAccess === 'boolean'
        && typeof sandbox.excludeTmpdirEnvVar === 'boolean' && typeof sandbox.excludeSlashTmp === 'boolean';
    default: return false;
  }
}

export function captureCodexSandboxRestore(threadId: string, baseline?: CodexSessionSandboxBaseline): Record<string, unknown> {
  if (baseline?.thread?.status?.type === 'active') throw new Error('[SESSION_LOCKED] 原生任务会话已有进行中的回合');
  const permissionId = baseline?.activePermissionProfile?.id;
  const environments = baseline?.thread?.environments;
  if (baseline?.thread?.id !== threadId || baseline.thread.status?.type !== 'idle' || !isNativeAbsolutePath(baseline.cwd)
    || !isNativeApprovalPolicy(baseline.approvalPolicy) || !isNativeSandboxPolicy(baseline.sandbox)
    || !Array.isArray(environments) || !environments.every(isNativeEnvironment)
    || (baseline.activePermissionProfile != null && (typeof permissionId !== 'string' || !permissionId.trim()))) {
    throw new Error('[PERMISSION_DENIED] 无法确认原生会话权限基线，未开始带写入范围的回合');
  }
  return {
    threadId, cwd: baseline.cwd, environments, approvalPolicy: baseline.approvalPolicy,
    ...(permissionId ? { permissions: permissionId } : { sandboxPolicy: baseline.sandbox }),
  };
}

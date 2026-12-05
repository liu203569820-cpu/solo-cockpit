import type { StudioAuthScope } from './types.js';

/** Compatibility of an approved plan with the existing native Codex turn adapter.
 * Ordinary messages do not use this check. A filesystem sandbox
 * does not enforce a shell deny/allowlist, and approvalPolicy=never cannot do so.
 */
export function codexTaskScopeBlockReason(
  scope: Pick<StudioAuthScope, 'allowWriteDefault' | 'allowWrite' | 'allowCmdDefault' | 'allowCmd'>,
  originalSessionId?: string,
): string | undefined {
  if (!originalSessionId?.trim()) return '启用任务写权限前必须绑定 Codex 原会话';
  if (scope.allowWriteDefault === false || !scope.allowWrite.length) {
    return 'Codex 原生计划通道尚不能落实本任务的只读或无写目录范围；未投递，不能继承原会话写权限';
  }
  if (scope.allowCmdDefault !== true || !Array.isArray(scope.allowCmd) || scope.allowCmd.length) {
    return 'Codex 原生通道不支持本任务的命令禁用或白名单；未投递、未启用写权限。请核对本任务命令授权，原权限不变时重派仍会被拦截';
  }
}

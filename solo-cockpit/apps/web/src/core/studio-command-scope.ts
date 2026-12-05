import { codexTaskScopeBlockReason } from '@cockpit/contracts/codex-task-policy';
import {
  type RoomParticipant,
  type RoomRelayCardMeta,
  type StudioDraftTaskSpec,
  type StudioPlanDispatchRecord,
  type StudioTaskRecord,
} from '@cockpit/contracts';
import type { StudioTaskCommandApproval } from './api.js';

type Owner = Pick<RoomParticipant, 'tool' | 'sourceSessionId' | 'actualSessionId' | 'sessionId' | 'cwd' | 'memberDefaults'>;

function originalSessionId(owner: Owner): string | undefined {
  return owner.sourceSessionId || owner.actualSessionId || owner.sessionId;
}

export const draftCommandConsentLabel = '允许当前分工任务使用本地命令。Codex 按已批准目录执行，工作树存在时取目录交集，且禁止访问外网。其他通道按各自能力核验。';

export function draftCodexTaskScopeBlockReason(
  task: Pick<StudioDraftTaskSpec, 'authScope'>,
  owner: Owner | undefined,
  allowLocalCommands: boolean
): string | undefined {
  if (owner?.tool !== 'codex') return;
  return codexTaskScopeBlockReason({
    allowWriteDefault: task.authScope?.allowWriteDefault ?? owner.memberDefaults?.allowWriteDefault ?? true,
    allowWrite: task.authScope?.allowWrite ?? (owner.cwd ? [owner.cwd] : []),
    allowCmdDefault: allowLocalCommands,
    allowCmd: [],
  }, originalSessionId(owner));
}

export function studioDraftScopeRows(
  tasks: readonly StudioDraftTaskSpec[],
  owners: readonly RoomParticipant[],
  overrides: ReadonlyArray<{ draftTaskKey: string; ownerRunId: string }>,
  allowLocalCommands: boolean,
) {
  return tasks.map((task) => {
    const override = overrides.find(({ draftTaskKey }) => draftTaskKey === task.draftTaskKey);
    const ownerRunId = override?.ownerRunId ?? task.ownerRunId;
    const owner = owners.find(({ runId }) => runId === ownerRunId);
    return { task, override, ownerRunId, owner, blockReason: draftCodexTaskScopeBlockReason(task, owner, allowLocalCommands) };
  });
}

type RetryTask = Pick<StudioTaskRecord, 'authScope' | 'revision' | 'activePlanDispatchKey'> & {
  planDispatches?: Array<Pick<StudioPlanDispatchRecord, 'idempotencyKey' | 'relayId'> & Partial<Pick<StudioPlanDispatchRecord, 'status'>>>;
};

export interface StudioCommandApproval {
  currentCommands: string;
  writableRoots: string[];
  worktreePath?: string;
  confirmation: StudioTaskCommandApproval;
}

interface StudioRelayRetryPolicy {
  blockReason?: string;
  commandApproval?: StudioCommandApproval;
}

function commandApprovalDetails(task: RetryTask, activeKey: string, sessionId?: string): StudioCommandApproval | undefined {
  if (!sessionId?.trim() || task.authScope.allowWriteDefault === false || !task.authScope.allowWrite.length
    || !codexTaskScopeBlockReason(task.authScope, sessionId)) return;
  const rules = Array.isArray(task.authScope.allowCmd) ? task.authScope.allowCmd : [];
  const commands = rules.map(({ executable, subcommands }) => [executable, ...(subcommands ?? [])].join(' '));
  return {
    currentCommands: commands.length ? `本地命令仅限白名单（${commands.join('；')}）` : '禁止本地命令',
    writableRoots: task.authScope.allowWrite,
    ...(task.authScope.worktreePath ? { worktreePath: task.authScope.worktreePath } : {}),
    confirmation: {
      allowSandboxedCommands: true,
      expectedTaskRevision: task.revision,
      expectedActivePlanDispatchKey: activeKey,
    },
  };
}

export function studioUnsentCommandApproval(task: RetryTask, owner: Owner | undefined): StudioCommandApproval | undefined {
  const activeKey = task.activePlanDispatchKey;
  if (owner?.tool !== 'codex' || !activeKey) return;
  const active = task.planDispatches?.find(({ idempotencyKey }) => idempotencyKey === activeKey);
  if (active?.relayId || (active?.status !== 'blocked' && active?.status !== 'waiting_dependency')) return;
  return commandApprovalDetails(task, activeKey, originalSessionId(owner));
}

export function studioRelayRetryPolicy(
  relay: Pick<RoomRelayCardMeta, 'kind' | 'status' | 'relayId' | 'errorReason'>,
  task: RetryTask | undefined,
  owner: Owner | undefined
): StudioRelayRetryPolicy {
  if (relay.kind !== 'plan_task' || (relay.status !== 'failed' && relay.status !== 'cancelled')) return {};
  const activeKey = task?.activePlanDispatchKey;
  const activeRelayId = task?.planDispatches?.find(({ idempotencyKey }) => idempotencyKey === activeKey)?.relayId;
  if (activeRelayId && activeRelayId !== relay.relayId) return { blockReason: '请从任务当前批次发起重派。' };

  if (relay.status !== 'failed' || !relay.errorReason?.startsWith('[CODEX_SCOPE_NOT_STARTED]')) return {};
  if (!task || !activeKey || activeRelayId !== relay.relayId || !owner) return { blockReason: '请先刷新并核对任务授权及当前批次。' };
  if (owner.tool !== 'codex') return {};
  const sessionId = originalSessionId(owner);
  const blockReason = codexTaskScopeBlockReason(task.authScope, sessionId);
  if (!blockReason) return {};
  return { blockReason, commandApproval: commandApprovalDetails(task, activeKey, sessionId) };
}

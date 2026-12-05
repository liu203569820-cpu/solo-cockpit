import {
  digestObject,
  redactText,
  type RoomParticipant,
  type StudioPlanDispatchRecord,
  type StudioTaskRecord,
} from '@cockpit/contracts';

export interface StudioPlanDispatchItem extends StudioPlanDispatchRecord {
  roomId: string;
  groupId: string;
  taskId: string;
  title: string;
  ownerRunId: string;
  ownerLabel: string;
  mode: 'direct_exec' | 'manual_pickup' | 'dsh_relay' | 'blocked';
}

/** Excludes labels, plan title, task revision, timestamps and the produced output revision. */
export function studioTaskDefinitionDigest(task: StudioTaskRecord, owner?: RoomParticipant): string {
  return digestObject({
    executionInstruction: task.executionInstruction ?? '',
    cwd: task.authScope.worktreePath || owner?.cwd || task.authScope.allowWrite[0] || '',
    inputVersion: task.inputVersion ?? '',
    owner: {
      runId: task.ownerRunId,
      nodeId: owner?.nodeId ?? task.ownerNodeId,
      tool: owner?.tool ?? task.ownerTool,
      sessionId: owner?.sourceSessionId || owner?.actualSessionId || owner?.sessionId || '',
    },
    ...(task.ownerOverrideSuperseded === true ? { ownerOverrideSuperseded: true } : {}),
    deliverable: task.deliverable,
    taskKind: task.taskKind,
    reviewerRunId: task.reviewerRunId ?? '',
    acceptanceCriteria: task.acceptanceCriteria ?? '提交相对路径、内容哈希与改动摘要，并通过任务卡验收',
    authScope: task.authScope,
    dependsOn: task.dependsOn.map(dep => ({
      taskId: dep.taskId,
      handoffRev: dep.handoffRev,
      requestId: dep.requestId ?? '',
      contentHash: dep.contentHash ?? '',
      relPath: dep.relPath ?? '',
    })).sort((a, b) => a.taskId.localeCompare(b.taskId) || a.handoffRev - b.handoffRev),
  });
}

export function formatStudioTaskOwnerOverride(task: StudioTaskRecord): string | undefined {
  const provenance = task.provenance;
  const override = provenance?.ownerOverride;
  if (!provenance || !override || override.toRunId !== task.ownerRunId
    || !override.fromRunId || override.fromRunId === override.toRunId || !override.approvedBy?.trim()) return;
  // Legacy creation entries can obscure the reassignment history, so only the display is conservative.
  if (task.ownerOverrideSuperseded ?? task.timeline.slice(1).some(entry => entry.kind === 'created')) return;

  const describeSeat = (runId: string, label?: string) => label && label !== runId ? `${label}（${runId}）` : runId;
  const originalOwner = describeSeat(override.fromRunId,
    override.fromRunId === provenance.proposerRunId ? provenance.proposerLabel : undefined);
  const currentOwner = describeSeat(task.ownerRunId, task.ownerLabel);
  const reviewer = task.reviewerRunId && task.reviewerRunId !== task.ownerRunId
    ? describeSeat(task.reviewerRunId, task.reviewerLabel) : undefined;
  return redactText([
    '【人审改派】',
    `原负责人：${originalOwner} → 当前负责人：${currentOwner}`,
    reviewer ? `独立验收人：${reviewer}（严禁自审）` : '',
    `批准来源：人审分工草案（${override.approvedBy}）`,
    override.rationale ? `批准理由：${override.rationale}` : '',
    `原提议：V${provenance.proposalVersion} ${provenance.source.shortId ?? provenance.source.turnId}（${describeSeat(provenance.proposerRunId, provenance.proposerLabel)}）`,
    `采纳依据：${provenance.adoption.shortId ?? provenance.adoption.turnId}`,
    '执行与验收职责以本次已批准任务卡为准。',
  ].filter(Boolean).join('\n'));
}

export function buildStudioTaskInstruction(task: StudioTaskRecord): string {
  const assignment = formatStudioTaskOwnerOverride(task);
  const commandRules = task.authScope.allowCmd ?? [];
  let commandScope = task.authScope.allowCmdDefault === true
    ? '本地命令：允许，写入仍限任务批准目录。'
    : '本地命令：禁止。';
  if (commandRules.length) {
    const allowed = commandRules.map(rule => [rule.executable, ...(rule.subcommands ?? [])].join(' ')).join('；');
    commandScope = redactText(`本地命令：仅允许列出的命令：${allowed}`);
  }
  return [
    `【一键派发计划 · 任务卡 ${task.taskId}】`,
    `所属讨论组：${task.roomId}`,
    assignment ?? (task.reviewerLabel || task.reviewerRunId ? `独立验收人：${task.reviewerLabel || task.reviewerRunId}（严禁自审）` : ''),
    task.executionInstruction || '',
    `交付物：${task.deliverable}`,
    task.inputVersion ? `输入版本：${task.inputVersion}` : '',
    task.acceptanceCriteria ? `验收条件：${task.acceptanceCriteria}` : '',
    task.authScope.worktreePath ? `独立 Worktree：${task.authScope.worktreePath} (分支 ${task.authScope.branch ?? 'studio'})` : '',
    task.authScope.allowWrite.length ? `授权写目录：${task.authScope.allowWrite.join(', ')}` : '',
    commandScope,
    task.dependsOn.length
      ? `依赖闭包：${task.dependsOn.map(dep => `${dep.taskId}(V${dep.handoffRev})`).join('；')}`
      : '',
    '完成后请回复相对路径、内容哈希与改动摘要（若已挂载 agent-room MCP 的 studio_deliver_task，可直接提交交件自动流转独立验收；如需同事协助请使用 room_mention_peer 或在群里 @同事）。',
  ].filter(Boolean).join('\n');
}

export function studioTaskAccepted(task: StudioTaskRecord): boolean {
  if (task.currentStep !== 'done' || !task.latestHandoff || task.blocked) return false;
  const review = [...task.reviews].reverse().find(record => !record.staleArchived && record.handoffRev === task.handoffRev);
  return review?.verdict === 'approved';
}

/** Read the exact upstream task revision that the approved dependency references. */
export function studioDependencyWaitReason(
  task: StudioTaskRecord,
  tasks: Map<string, StudioTaskRecord>
): string | undefined {
  for (const dep of task.dependsOn) {
    const upstream = tasks.get(dep.taskId);
    if (!upstream) return `等待 ${dep.label || dep.taskId}（依赖任务不存在）`;
    if (!studioTaskAccepted(upstream)) return `等待 ${upstream.title}（验收未通过）`;
    if (upstream.handoffRev !== Math.max(1, dep.handoffRev)) {
      return `等待 ${upstream.title}（输入版本不一致）`;
    }
    if (dep.contentHash && dep.contentHash !== upstream.latestHandoff?.contentHash) {
      return `等待 ${upstream.title}（输入哈希不一致）`;
    }
  }
  return undefined;
}

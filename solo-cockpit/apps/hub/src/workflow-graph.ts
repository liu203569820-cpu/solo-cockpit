import {
  type RoomRecord,
  type RoomRelayRecord,
  type RoomWorkflowGraph,
  type StudioGroupRecord,
  type StudioTaskRecord,
  type WorkflowCustomerDigest,
  type WorkflowFiveStage,
  type WorkflowGraphEdge,
  type WorkflowGraphNode,
  type WorkflowIntegrationGate,
  type WorkflowNodeState,
  type WorkflowSwimlane,
  digestObject,
} from '@cockpit/contracts';
import { type StudioClosureCheckResult, computeTaskFileConflictMap } from './studio.js';

const FIVE_STAGES: WorkflowFiveStage[] = [
  'goal',
  'confirm_plan',
  'executing',
  'independent_review',
  'integration_delivery',
];

function computeFallbackComboDigest(tasks: StudioTaskRecord[]): string {
  return digestObject(
    [...tasks]
      .sort((a, b) => a.taskId.localeCompare(b.taskId))
      .map((t) => ({
        taskId: t.taskId,
        handoffRev: t.handoffRev,
        contentHash: t.latestHandoff?.contentHash ?? '',
        acceptedDefinitionDigest: t.acceptedDefinitionDigest ?? '',
      }))
  );
}

/**
 * 统一工作流投影器（DAG 管先后 + 状态机管执行/验收/返工）：
 * - 单任务即单节点图，多人任务自动带依赖边，同一模型零割裂；
 * - 返工达上限先进入内部止损（不进客户待拍板列表），仅触及目标/预算/权限/验收条件变更升级客户；
 * - 上游改版仅标红受影响下游子树为 needsIncrementalReverify，独立分支保持 verified；
 * - 最终集成验收必须核验当前全节点组合摘要（currentComboDigest），绝不用单节点历史通过替代。
 */
export function buildRoomWorkflowGraph(params: {
  room: RoomRecord;
  groups: StudioGroupRecord[];
  tasks: StudioTaskRecord[];
  relays: RoomRelayRecord[];
  closure?: StudioClosureCheckResult;
  hasPendingDraft?: boolean;
}): RoomWorkflowGraph {
  const { room, groups, relays, closure, hasPendingDraft } = params;
  const activeGroup =
    (room.activeGroupId ? groups.find((g) => g.groupId === room.activeGroupId) : undefined) ??
    groups.find((g) => g.status === 'active') ??
    groups[0];
  const groupTasks = activeGroup
    ? params.tasks.filter((t) => t.groupId === activeGroup.groupId)
    : params.tasks;
  const taskById = new Map(groupTasks.map((t) => [t.taskId, t]));

  // 1. 追踪上游改版直接受影响节点，再沿 DAG 向下游传播（仅标红受影响子树，绝不牵连独立分支）
  const directReverify = new Set<string>((closure?.mismatches ?? []).map((m) => m.taskId));
  for (const t of groupTasks) {
    for (const dep of t.dependsOn) {
      const up = taskById.get(dep.taskId);
      if (up && up.handoffRev > dep.handoffRev && t.handoffRev > 0) {
        directReverify.add(t.taskId);
      }
    }
  }
  const dependentsMap = new Map<string, string[]>();
  for (const t of groupTasks) {
    for (const dep of t.dependsOn) {
      const list = dependentsMap.get(dep.taskId) ?? [];
      list.push(t.taskId);
      dependentsMap.set(dep.taskId, list);
    }
  }
  const needsReverifySet = new Set<string>(directReverify);
  const queue = [...directReverify];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const childId of dependentsMap.get(cur) ?? []) {
      if (!needsReverifySet.has(childId)) {
        needsReverifySet.add(childId);
        queue.push(childId);
      }
    }
  }

  // 1b. 计算组内未结案任务的同文件修改冲突预警（Conflict Guard）
  const conflictMap = computeTaskFileConflictMap(groupTasks);

  // 2. 映射每个节点的状态与五段位置
  const nodes: WorkflowGraphNode[] = groupTasks.map((t) => {
    const latestReview = [...t.reviews].reverse().find((r) => !r.staleArchived);
    const hasUnfinishedDep = t.dependsOn.some((dep) => {
      const up = taskById.get(dep.taskId);
      return Boolean(up && (up.currentStep !== 'done' || up.handoffRev < dep.handoffRev));
    });
    const internalStopLoss = t.stopLoss?.status === 'internal_paused';
    const escalatedToHuman = t.stopLoss?.status === 'escalated_human';
    const needsIncrementalReverify = needsReverifySet.has(t.taskId);
    const rejectedAtCurrentRev =
      latestReview?.verdict === 'rejected' && latestReview.handoffRev >= t.handoffRev && t.currentStep !== 'done';

    // 查找关联到本任务卡（或未结案负责人席位）的待核对原单，用于 M12/M14 统一展示“最后有证据的动作”与保留原请求
    const taskRelays = relays.filter((r) => r.taskId === t.taskId);
    const needsReviewRelay =
      [...taskRelays].reverse().find((r) => r.status === 'timeout_needs_review') ??
      (t.currentStep !== 'done'
        ? [...relays].reverse().find((r) => !r.taskId && r.toRunId === t.ownerRunId && r.status === 'timeout_needs_review')
        : undefined);
    const primaryTampered = t.worktree?.state === 'primary_tampered';

    let state: WorkflowNodeState;
    let stage: WorkflowFiveStage;
    if (escalatedToHuman) {
      state = 'escalated_human';
      stage = 'executing';
    } else if (internalStopLoss) {
      state = 'internal_stop_loss';
      stage = 'executing';
    } else if (needsIncrementalReverify) {
      state = 'rework';
      stage = 'independent_review';
    } else if (t.currentStep === 'done' && !t.blocked && !primaryTampered) {
      state = 'verified';
      stage = 'integration_delivery';
    } else if (t.blocked || primaryTampered) {
      state = 'blocked';
      stage = t.currentStep === 'integration_review' ? 'independent_review' : 'executing';
    } else if (t.currentStep === 'integration_review') {
      state = 'in_review';
      stage = 'independent_review';
    } else if (rejectedAtCurrentRev) {
      state = 'rework';
      stage = 'executing';
    } else if (hasUnfinishedDep) {
      state = 'waiting_dep';
      stage = 'executing';
    } else if (t.currentStep === 'developing') {
      state = 'running';
      stage = 'executing';
    } else {
      state = 'todo';
      stage = 'confirm_plan';
    }

    const evidenceRefs: string[] = [];
    if (t.latestHandoff?.relPath) {
      evidenceRefs.push(
        t.latestHandoff.contentHash
          ? `${t.latestHandoff.relPath} (${t.latestHandoff.contentHash.slice(0, 16)})`
          : t.latestHandoff.relPath
      );
    }
    if (t.worktree?.branch) {
      evidenceRefs.push(`worktree:${t.worktree.branch}${t.worktree.headSha ? `@${t.worktree.headSha.slice(0, 8)}` : ''}`);
    }

    const latestTimeline = t.timeline[t.timeline.length - 1];
    let lastEvidencedAction: string | undefined;
    if (needsReviewRelay) {
      const detail =
        needsReviewRelay.reconciliation?.reason ||
        needsReviewRelay.errorReason ||
        '派发后回执超时未确认，已保留原请求并锁该席位防盲目重发';
      lastEvidencedAction = `待核对（保留原请求 ${needsReviewRelay.relayId}）：${detail}`;
    } else if (primaryTampered) {
      lastEvidencedAction = `主仓防串写告警：${t.worktree?.lastPrimaryCheck?.reason ?? '主仓相对开工基线存在未授权变动'}`;
    } else if (latestTimeline) {
      lastEvidencedAction = `${latestTimeline.actorLabel}：${latestTimeline.summary}`;
    }

    const fileConflictPeers = conflictMap.get(t.taskId);
    const verifierLabel = t.reviewerLabel || (needsReviewRelay ? '人类核验原请求' : undefined);

    return {
      taskId: t.taskId,
      title: t.title,
      deliverable: t.deliverable,
      ownerRunId: t.ownerRunId,
      ownerLabel: t.ownerLabel,
      ownerTool: t.ownerTool,
      reviewerRunId: t.reviewerRunId,
      reviewerLabel: t.reviewerLabel,
      verifierLabel,
      acceptanceCriteria: t.acceptanceCriteria?.trim() || `交付「${t.deliverable}」并经独立验收人核验通过`,
      stage,
      state,
      handoffRev: t.handoffRev,
      rejectCount: t.rejectCount,
      maxRejects: t.maxRejects,
      internalStopLoss,
      escalatedToHuman,
      needsIncrementalReverify,
      blockReason: primaryTampered
        ? t.worktree?.lastPrimaryCheck?.reason || '主仓防串写基线异常（已保留现场待核查）'
        : needsIncrementalReverify && !t.blockedReason
          ? '上游版本已更新，仅本受影响下游需增量复验'
          : t.blockedReason,
      stopLoss: t.stopLoss,
      dependsOnTaskIds: t.dependsOn.map((d) => d.taskId),
      evidenceRefs,
      latestReviewVerdict: latestReview?.verdict,
      latestReviewNote: latestReview?.reproSteps || latestReview?.comment,
      lastEvidencedAction,
      needsReviewRelayId: needsReviewRelay?.relayId,
      worktreeBranch: t.worktree?.branch ?? t.authScope.branch,
      worktreePath: t.worktree?.worktreePath ?? t.authScope.worktreePath,
      worktreeState: t.worktree?.state,
      worktreeMode:
        t.worktree?.mode ??
        (t.ownerTool === 'workbuddy' ? (t.authScope.workbuddyStage ?? 'readonly_review') : undefined),
      changedFiles: t.worktree?.changedFiles,
      diffStat: t.worktree?.diffStat,
      fileConflictPeers,
    };
  });

  // 3. 构建有向边（默认折叠防满屏蛛网，按需展开）
  const edges: WorkflowGraphEdge[] = [];
  for (const t of groupTasks) {
    for (const dep of t.dependsOn) {
      const up = taskById.get(dep.taskId);
      const changed = Boolean(up && up.handoffRev > dep.handoffRev);
      edges.push({
        edgeId: `dep:${dep.taskId}->${t.taskId}`,
        fromTaskId: dep.taskId,
        toTaskId: t.taskId,
        kind: 'depends_on',
        label: changed ? `上游升级 V${dep.handoffRev}→V${up!.handoffRev}（增量复验）` : `依赖 V${dep.handoffRev}`,
        active: !up || up.currentStep !== 'done' || changed,
        affectedByUpstreamChange: changed,
        defaultCollapsed: true,
      });
    }
    const latestReject = [...t.reviews].reverse().find((r) => !r.staleArchived && r.verdict === 'rejected');
    if (latestReject && t.currentStep !== 'done') {
      edges.push({
        edgeId: `rework:${t.taskId}:v${latestReject.handoffRev}`,
        fromTaskId: t.taskId,
        toTaskId: t.taskId,
        kind: 'rework_return',
        label: `退回 V${latestReject.handoffRev}（${t.rejectCount}/${t.maxRejects}）：${(latestReject.reproSteps || '附证据返工').slice(0, 36)}`,
        active: true,
        defaultCollapsed: true,
      });
    }
  }

  // 4. 泳道按成员席位聚合并统计
  const nodeById = new Map(nodes.map((n) => [n.taskId, n]));
  const lanes: WorkflowSwimlane[] = room.participants.map((p, idx) => {
    const laneNodes = nodes.filter((n) => n.ownerRunId === p.runId);
    return {
      runId: p.runId,
      label: p.roleLabel,
      tool: p.tool,
      seatNumber: p.seatNumber ?? idx + 1,
      nodeIds: laneNodes.map((n) => n.taskId),
      activeCount: laneNodes.filter((n) => n.state === 'running' || n.state === 'in_review' || n.state === 'rework').length,
      blockedCount: laneNodes.filter(
        (n) => n.state === 'blocked' || n.state === 'internal_stop_loss' || n.state === 'escalated_human'
      ).length,
      verifiedCount: laneNodes.filter((n) => n.state === 'verified').length,
    };
  });

  // 5. 当前组合集成验收门禁（绝不以历史单节点通过替代当前组合验收）
  const currentComboDigest = closure?.comboDigest ?? computeFallbackComboDigest(groupTasks);
  const blockingTaskIds = nodes
    .filter((n) => n.state !== 'verified')
    .map((n) => n.taskId);
  const reverifyTaskIds = nodes.filter((n) => n.needsIncrementalReverify).map((n) => n.taskId);
  const currentComboVerified = Boolean(
    activeGroup &&
      activeGroup.status === 'integrated' &&
      activeGroup.lastIntegrationPassed === true &&
      activeGroup.lastComboDigest === currentComboDigest &&
      blockingTaskIds.length === 0 &&
      (closure ? closure.ready : true)
  );
  let integrationReason: string | undefined;
  if (!activeGroup || groupTasks.length === 0) {
    integrationReason = '尚未确认分工进入执行';
  } else if (reverifyTaskIds.length > 0) {
    integrationReason = `上游改动导致 ${reverifyTaskIds.length} 项下游待增量复验，复验后须对当前组合重跑集成验收`;
  } else if (blockingTaskIds.length > 0) {
    integrationReason = `尚有 ${blockingTaskIds.length} 项未完成独立验收`;
  } else if (!currentComboVerified) {
    integrationReason =
      activeGroup.lastComboDigest && activeGroup.lastComboDigest !== currentComboDigest
        ? '局部返工改变了组合版本，必须对当前组合重新通过原定集成验收（不能沿用历史通过记录）'
        : '全部节点已通过独立验收，等待对当前组合执行集成验收';
  }

  const integrationGate: WorkflowIntegrationGate = {
    required: groupTasks.length > 0,
    currentComboDigest,
    lastVerifiedComboDigest: activeGroup?.lastIntegrationPassed ? activeGroup.lastComboDigest : undefined,
    currentComboVerified,
    blockingTaskIds,
    reverifyTaskIds,
    reason: integrationReason,
  };

  // 6. 顶层五段当前位置
  let currentStage: WorkflowFiveStage;
  if (currentComboVerified) {
    currentStage = 'integration_delivery';
  } else if (groupTasks.length > 0) {
    const anyInReview = nodes.some((n) => n.state === 'in_review' || n.needsIncrementalReverify);
    const allVerified = nodes.every((n) => n.state === 'verified');
    if (allVerified) currentStage = 'integration_delivery';
    else if (anyInReview && !nodes.some((n) => n.state === 'running' || n.state === 'rework')) {
      currentStage = 'independent_review';
    } else {
      currentStage = 'executing';
    }
  } else if (room.status === 'consensus' || hasPendingDraft) {
    currentStage = 'confirm_plan';
  } else {
    currentStage = 'goal';
  }

  // 7. 客户视角简报（仅进展、阻塞与真正需客户取舍事项；内部止损不混入客户审批！）
  const activeBlockers: WorkflowCustomerDigest['activeBlockers'] = [];
  const pendingDecisions: WorkflowCustomerDigest['pendingDecisions'] = [];
  if ((room.status === 'consensus' || hasPendingDraft) && groupTasks.length === 0) {
    pendingDecisions.push({
      kind: 'confirm_plan',
      targetId: room.roomId,
      title: '确认分工与验收条件',
      reason: '讨论已达成一致，确认后即按依赖图自动开工',
    });
  }
  for (const n of nodes) {
    if (n.escalatedToHuman) {
      activeBlockers.push({
        targetId: n.taskId,
        title: n.title,
        scope: 'local',
        reason: n.stopLoss?.escalationReason || n.blockReason || '需客户拍板变更范围或验收条件',
      });
      pendingDecisions.push({
        kind: 'scope_or_criteria_escalation',
        targetId: n.taskId,
        title: n.title,
        reason: n.stopLoss?.escalationReason || n.blockReason || '涉及目标/预算/权限/验收条件变更',
        escalationCategory: n.stopLoss?.escalationCategory,
      });
    } else if (n.internalStopLoss) {
      activeBlockers.push({
        targetId: n.taskId,
        title: n.title,
        scope: 'internal_stop_loss',
        reason: `内部止损归因中（返工 ${n.rejectCount}/${n.maxRejects} 次，不打扰客户，独立任务照常推进）`,
      });
    } else if (n.state === 'blocked') {
      activeBlockers.push({
        targetId: n.taskId,
        title: n.title,
        scope: 'local',
        reason: n.blockReason || '局部阻塞',
      });
      const rawTask = taskById.get(n.taskId);
      if (rawTask?.pendingApprovalId) {
        pendingDecisions.push({
          kind: 'approval',
          targetId: rawTask.pendingApprovalId,
          title: n.title,
          reason: n.blockReason || '越界/扩权操作需客户拍板',
        });
      }
    }
  }
  for (const r of relays) {
    if (r.status === 'timeout_needs_review') {
      activeBlockers.push({
        targetId: r.relayId,
        title: `${r.toLabel} 席位待核对`,
        scope: 'seat_lock',
        reason: r.reconciliation?.reason || r.errorReason || '超时结果不明，已锁该席位防盲目重发',
      });
      pendingDecisions.push({
        kind: 'seat_lock',
        targetId: r.relayId,
        title: `核清 ${r.toLabel} 待核对队列`,
        reason: r.reconciliation?.reason || r.errorReason || '确认原会话终态后放行后续队列',
      });
    } else if (r.status === 'queued' && r.seatBlocker?.status === 'timeout_needs_review') {
      activeBlockers.push({
        targetId: r.seatBlocker.relayId,
        title: `${r.toLabel} 被跨群旧单锁席`,
        scope: 'seat_lock',
        reason: `被「${r.seatBlocker.roomTopic || r.seatBlocker.roomId}」的 ${r.seatBlocker.relayId} 阻塞`,
      });
    }
  }

  const verifiedCount = nodes.filter((n) => n.state === 'verified').length;
  const progressSummary =
    groupTasks.length === 0
      ? room.status === 'consensus'
        ? '目标已对齐，待确认分工与通过条件'
        : '目标对齐讨论中'
      : currentComboVerified
        ? `全部 ${nodes.length} 项已独立验收并通过当前组合集成交付`
        : `已完成独立验收 ${verifiedCount}/${nodes.length} 项${
            activeBlockers.length > 0 ? ` · ${activeBlockers.length} 项局部阻塞/止损` : ''
          }${pendingDecisions.length > 0 ? ` · ${pendingDecisions.length} 项待客户拍板` : ' · Agent 自主推进中'}`;

  return {
    roomId: room.roomId,
    topic: room.topic,
    mode: groupTasks.length <= 1 && edges.length === 0 ? 'single_node' : 'dag',
    stages: FIVE_STAGES,
    currentStage,
    lanes,
    nodes,
    edges,
    integrationGate,
    customerDigest: {
      progressSummary,
      activeBlockers,
      pendingDecisions,
    },
    generatedAt: Date.now(),
  };
}

/**
 * M6 约定的三种标准可视化验证场景（简单任务 / 并行依赖 / 局部返工）：
 * 用于客户直观校验泳道可读性与按需展开体验，不替代双桌面运行时验收。
 */
export function buildThreeScenarioWorkflowShowcase(): Array<{
  id: 'simple_single_node' | 'parallel_dag' | 'partial_rework_stop_loss';
  title: string;
  subtitle: string;
  graph: RoomWorkflowGraph;
}> {
  const now = Date.now();
  const baseParticipants: RoomRecord['participants'] = [
    { runId: 'seat_codex', taskId: 'demo', nodeId: 'local-win11', profileId: 'codex-app-server', roleLabel: '① Codex', tool: 'codex', seatNumber: 1, online: true },
    { runId: 'seat_anti', taskId: 'demo', nodeId: 'local-win11', profileId: 'antigravity-acp', roleLabel: '② Anti', tool: 'antigravity', seatNumber: 2, online: true },
  ];

  // 场景 1：简单任务（单节点，无多余依赖连线）
  const s1Room: RoomRecord = {
    roomId: 'demo_simple',
    topic: '场景 1 · 简单任务（单节点）',
    question: '给导出按钮补齐 CSV UTF-8 BOM 头',
    playbook: 'roundtable',
    artifactRevision: 'v1',
    participants: baseParticipants,
    currentRound: 1,
    maxRounds: 3,
    sealedRoundOne: false,
    status: 'executing',
    activeGroupId: 'sg_demo_1',
    spentUsd: 0,
    reservedUsd: 0,
    deadlineAt: now + 3600_000,
    dissentNotes: [],
    revision: 2,
    createdAt: now - 60_000,
    updatedAt: now,
  };
  const s1Task: StudioTaskRecord = {
    taskId: 'st_s1_bom',
    roomId: s1Room.roomId,
    groupId: 'sg_demo_1',
    title: '导出 CSV 补齐 UTF-8 BOM',
    deliverable: 'export.ts 补 BOM 与单测',
    acceptanceCriteria: 'Excel 打开中文无乱码且单测通过',
    taskKind: 'code',
    ownerRunId: 'seat_anti',
    ownerLabel: '② Anti',
    ownerTool: 'antigravity',
    reviewerRunId: 'seat_codex',
    reviewerLabel: '① Codex',
    currentStep: 'integration_review',
    handoffRev: 1,
    rejectCount: 0,
    maxRejects: 2,
    dependsOn: [],
    authScope: { allowWrite: ['src/export.ts'], allowCmd: [] },
    latestHandoff: {
      taskId: 'st_s1_bom',
      handoffRev: 1,
      cwd: '.',
      relPath: 'src/export.ts',
      contentHash: 'sha256:9f2a10e4c8d1b720',
      summary: '在 CSV 头部写入 \\uFEFF 并补充中文用例',
      deliveredBy: '② Anti',
      deliveredAt: now - 5_000,
    },
    handoffHistory: [],
    reviews: [],
    requests: [],
    timeline: [],
    displayStatus: 'review',
    blocked: false,
    pendingMissingCount: 0,
    revision: 2,
    createdAt: now - 50_000,
    updatedAt: now,
  };
  const s1Graph = buildRoomWorkflowGraph({
    room: s1Room,
    groups: [{ groupId: 'sg_demo_1', roomId: s1Room.roomId, title: '简单单节点', status: 'active', integratorRunId: 'seat_codex', integratorLabel: '① Codex', integrationRunCount: 0, finalReportCount: 0, createdAt: now - 50_000, updatedAt: now }],
    tasks: [s1Task],
    relays: [],
  });

  // 场景 2：并行依赖（A 与 C 并行独立，B 依赖 A；即使 A 还在跑，C 已先过独立验收）
  const s2Room: RoomRecord = {
    ...s1Room,
    roomId: 'demo_parallel',
    topic: '场景 2 · 并行依赖（DAG 泳道）',
    activeGroupId: 'sg_demo_2',
  };
  const s2Tasks: StudioTaskRecord[] = [
    {
      ...s1Task,
      taskId: 'st_s2_api',
      roomId: s2Room.roomId,
      groupId: 'sg_demo_2',
      title: '后端接口契约 (A)',
      deliverable: 'GET /api/workflow-graph',
      acceptanceCriteria: '返回合法 DAG JSON 且 Hub 单测全绿',
      ownerRunId: 'seat_anti',
      ownerLabel: '② Anti',
      ownerTool: 'antigravity',
      reviewerRunId: 'seat_codex',
      reviewerLabel: '① Codex',
      currentStep: 'done',
      displayStatus: 'done',
      handoffRev: 1,
      reviews: [{ reviewId: 'r_a', taskId: 'st_s2_api', handoffRev: 1, reviewerRunId: 'seat_codex', reviewerLabel: '① Codex', verdict: 'approved', comment: '契约与单测通过', ts: now - 20_000 }],
    },
    {
      ...s1Task,
      taskId: 'st_s2_ui',
      roomId: s2Room.roomId,
      groupId: 'sg_demo_2',
      title: '前端泳道组件 (B)',
      deliverable: 'WorkflowSwimlaneView.tsx',
      acceptanceCriteria: '默认泳道清晰、连线按需展开',
      ownerRunId: 'seat_codex',
      ownerLabel: '① Codex',
      ownerTool: 'codex',
      reviewerRunId: 'seat_anti',
      reviewerLabel: '② Anti',
      currentStep: 'developing',
      displayStatus: 'in_progress',
      handoffRev: 0,
      latestHandoff: undefined,
      dependsOn: [{ taskId: 'st_s2_api', handoffRev: 1 }],
    },
    {
      ...s1Task,
      taskId: 'st_s2_docs',
      roomId: s2Room.roomId,
      groupId: 'sg_demo_2',
      title: '独立迁移脚本 (C)',
      deliverable: '历史房间兼容回填脚本',
      acceptanceCriteria: '零破坏旧库且幂等可重跑',
      ownerRunId: 'seat_anti',
      ownerLabel: '② Anti',
      ownerTool: 'antigravity',
      reviewerRunId: 'seat_codex',
      reviewerLabel: '① Codex',
      currentStep: 'done',
      displayStatus: 'done',
      handoffRev: 1,
      dependsOn: [],
      reviews: [{ reviewId: 'r_c', taskId: 'st_s2_docs', handoffRev: 1, reviewerRunId: 'seat_codex', reviewerLabel: '① Codex', verdict: 'approved', comment: '幂等校验通过', ts: now - 15_000 }],
    },
  ];
  const s2Graph = buildRoomWorkflowGraph({
    room: s2Room,
    groups: [{ groupId: 'sg_demo_2', roomId: s2Room.roomId, title: '并行依赖组', status: 'active', integratorRunId: 'seat_codex', integratorLabel: '① Codex', integrationRunCount: 0, finalReportCount: 0, createdAt: now - 50_000, updatedAt: now }],
    tasks: s2Tasks,
    relays: [],
  });

  // 场景 3：局部返工（A 返工 2 次触发内部止损暂停但不打扰客户审批；A 升 V2 后仅下游 B 待增量复验，独立节点 C 保持已通过；交付前必须重过当前组合集成验收）
  const s3Room: RoomRecord = {
    ...s1Room,
    roomId: 'demo_rework',
    topic: '场景 3 · 局部返工、内部止损与增量复验',
    activeGroupId: 'sg_demo_3',
  };
  const s3Tasks: StudioTaskRecord[] = [
    {
      ...s2Tasks[0]!,
      taskId: 'st_s3_api',
      roomId: s3Room.roomId,
      groupId: 'sg_demo_3',
      title: '支付幂等核心 (A)',
      deliverable: 'ledger.ts 幂等状态机',
      acceptanceCriteria: '并发重试不双扣、边界单测 100%',
      currentStep: 'developing',
      displayStatus: 'blocked',
      blocked: true,
      blockedReason: '已触达 2 次返工内部止损：暂停该项，由负责人联合验收人归因调方案（未涉及目标/预算/权限变更，暂不打扰客户）',
      handoffRev: 2,
      rejectCount: 2,
      maxRejects: 2,
      stopLoss: {
        status: 'internal_paused',
        triggeredAt: now - 10_000,
        rejectCountAtTrigger: 2,
        ownerRunId: 'seat_anti',
        reviewerRunId: 'seat_codex',
        summary: 'V2 并发锁边界仍出现竞态，已触发内部止损暂停，负责人与验收人正在联合调整方案',
      },
      reviews: [
        { reviewId: 'r_s3_1', taskId: 'st_s3_api', handoffRev: 1, reviewerRunId: 'seat_codex', reviewerLabel: '① Codex', verdict: 'rejected', reproSteps: '高并发重试下幂等键校验存在窗口竞态', ts: now - 30_000 },
        { reviewId: 'r_s3_2', taskId: 'st_s3_api', handoffRev: 2, reviewerRunId: 'seat_codex', reviewerLabel: '① Codex', verdict: 'rejected', reproSteps: '补锁后异常回滚路径未清理占位符', ts: now - 10_000 },
      ],
    },
    {
      ...s2Tasks[1]!,
      taskId: 'st_s3_ui',
      roomId: s3Room.roomId,
      groupId: 'sg_demo_3',
      title: '订单确认页 (B · 下游)',
      deliverable: 'CheckoutBar.tsx',
      acceptanceCriteria: '对接 ledger V2 返回结构',
      currentStep: 'done',
      displayStatus: 'done',
      handoffRev: 1,
      dependsOn: [{ taskId: 'st_s3_api', handoffRev: 1 }],
      reviews: [{ reviewId: 'r_s3_b', taskId: 'st_s3_ui', handoffRev: 1, reviewerRunId: 'seat_anti', reviewerLabel: '② Anti', verdict: 'approved', comment: '基于 A-V1 验收通过', ts: now - 25_000 }],
    },
    {
      ...s2Tasks[2]!,
      taskId: 'st_s3_indep',
      roomId: s3Room.roomId,
      groupId: 'sg_demo_3',
      title: '审计导出模块 (C · 独立分支)',
      deliverable: 'audit-export.ts',
      acceptanceCriteria: '只读脱敏导出，与支付核心解耦',
      currentStep: 'done',
      displayStatus: 'done',
      handoffRev: 1,
      dependsOn: [],
    },
  ];
  const s3Graph = buildRoomWorkflowGraph({
    room: s3Room,
    groups: [{ groupId: 'sg_demo_3', roomId: s3Room.roomId, title: '局部返工组', status: 'active', integratorRunId: 'seat_codex', integratorLabel: '① Codex', integrationRunCount: 1, lastComboDigest: 'old_v1_combo_digest', lastIntegrationPassed: true, finalReportCount: 0, createdAt: now - 60_000, updatedAt: now }],
    tasks: s3Tasks,
    relays: [],
  });

  return [
    {
      id: 'simple_single_node',
      title: '简单任务',
      subtitle: '单节点轻跑，无需画多余依赖线，独立验收通过后直接交付',
      graph: s1Graph,
    },
    {
      id: 'parallel_dag',
      title: '并行依赖',
      subtitle: '统一 DAG 泳道：A 与 C 并行推进，B 按依赖等 A 完成后接棒，连线按需展开',
      graph: s2Graph,
    },
    {
      id: 'partial_rework_stop_loss',
      title: '局部返工',
      subtitle: 'A 返工 2 次先内部止损（不惊动客户审批），A 升 V2 仅标红下游 B 增量复验、独立分支 C 保持通过，交付前强制重过当前组合集成验收',
      graph: s3Graph,
    },
  ];
}

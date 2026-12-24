/** 8 种 Harness 接入架构形态 */
export type HarnessArchitecture =
  | 'mock'
  | 'acp'
  | 'jsonrpc-service'
  | 'gateway'
  | 'headless-stream'
  | 'sdk-sidecar'
  | 'pty'
  | 'model-api'
  | 'a2a';

export type EngineRole = 'brain' | 'coder' | 'reviewer' | 'summarizer';
export type CheckStatus = 'PASS' | 'FAIL' | 'UNSUPPORTED' | 'NOT_RUN';
export type SteerCapability = 'native' | 'interrupt-resend' | 'queue' | 'none';
export type ApprovalCapability = 'client-proxy' | 'server-request' | 'preset-only' | 'none';
export type UsageCapability = 'cost' | 'tokens' | 'quota' | 'unknown';
export type IsolationLevel = 'L0_GIT_WARN' | 'L1_CLIENT_PROXY' | 'L2_SANDBOX';

export interface HarnessCapabilities {
  streaming: 'structured' | 'raw' | 'none';
  thoughts: boolean;
  toolEvents: boolean;
  plan: boolean;
  steer: SteerCapability;
  cancel: boolean;
  approvals: ApprovalCapability;
  resume: 'native' | 'handoff-only';
  mcpInjection: boolean;
  usage: UsageCapability;
  isolation: IsolationLevel;
}

export interface HarnessCheckEvidence {
  check: string;
  status: CheckStatus;
  detail?: string;
  testedAt?: number;
}

export interface HarnessProfile {
  profileId: string;
  label: string;
  architecture: HarnessArchitecture;
  version: string;
  commandRef?: string;
  accountQuotaGroup: string;
  candidateRoles: EngineRole[];
  estimatedRamMb: number;
  isHeavyCli: boolean;
  capabilities: HarnessCapabilities;
  evidence: HarnessCheckEvidence[];
  verifiedAt?: number;
  executionIdentity: string;
  sourceKind: 'synthetic' | 'real_probe' | 'declared_only';
}

export interface NodeMetrics {
  freeRamMb: number;
  totalRamMb: number;
  commitUsedRatio: number;
  cpuPercent: number;
  activeHeavyRuns: number;
  maxHeavySlots: number;
  activeApiRuns: number;
  maxApiSlots: number;
  admissionState: 'open' | 'paused_memory' | 'paused_cpu' | 'paused_disk' | 'paused_slots';
  admissionReason?: string;
  freeDiskGb?: number;
}

export interface NodeRecord {
  nodeId: string;
  label: string;
  os: 'win11' | 'win2019' | 'linux' | 'macos';
  status: 'online' | 'offline' | 'reconciling' | 'revoked';
  instanceId?: string;
  connectionEpoch: number;
  tags: string[];
  profiles: HarnessProfile[];
  workspaces: WorkspaceRecord[];
  metrics: NodeMetrics;
  lastHeartbeatAt: number;
  createdAt: number;
}

export interface WorkspaceRecord {
  workspaceId: string;
  nodeId: string;
  name: string;
  repoPath: string;
  defaultBranch: string;
  allowedGates: Array<{ gateId: string; label: string; command: string; protectedPaths: string[] }>;
  allowedDestinations: string[];
}

export type TaskMode = 'code' | 'chat';
export type TaskStatus =
  | 'planned'
  | 'queued'
  | 'running'
  | 'awaiting_approval'
  | 'awaiting_input'
  | 'verifying'
  | 'ready_for_review'
  | 'handoff_pending'
  | 'outcome_unknown'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface PlanStep {
  stepId: string;
  title: string;
  objective: string;
  mode: TaskMode;
  nodeId: string;
  profileId: string;
  workspaceId?: string;
  baseRef?: string;
  gateId?: string;
  dependsOn: string[];
  budgetLimitUsd?: number;
  maxRepairs: number;
  writeScope: 'readonly' | 'worktree' | 'chat_only';
  allowedDataScope: string[];
  openDialogueWith?: string[];
  claimedRunId?: string;
}

export interface PlanRecord {
  planId: string;
  planRevision: number;
  title: string;
  digest: string;
  createdBy: string;
  status: 'proposed' | 'confirmed' | 'superseded' | 'cancelled';
  confirmedBy?: string;
  confirmedAt?: number;
  expiresAt?: number;
  steps: PlanStep[];
  createdAt: number;
}

export interface TaskRecord {
  taskId: string;
  planId?: string;
  stepId?: string;
  mode: TaskMode;
  title: string;
  goal: string;
  revision: number;
  status: TaskStatus;
  nodeId: string;
  profileId: string;
  workspaceId?: string;
  gateId?: string;
  dependsOn: string[];
  activeRunId?: string;
  activeLeaseId?: string;
  candidateSha?: string;
  targetBranch?: string;
  targetOldSha?: string;
  budgetLimitUsd?: number;
  spentUsd: number;
  reservedUsd: number;
  usageKnown: boolean;
  repairCount: number;
  maxRepairs: number;
  createdAt: number;
  updatedAt: number;
}

export interface LeaseRecord {
  leaseId: string;
  taskId: string;
  nodeId: string;
  workspaceId: string;
  leaseEpoch: number;
  worktreePath: string;
  branch: string;
  baseSha: string;
  headSha?: string;
  portBase: number;
  holderRunId?: string;
  status: 'active' | 'frozen' | 'handed_off' | 'merged' | 'discarded';
  updatedAt: number;
}

export type RunStatus =
  | 'starting'
  | 'running'
  | 'awaiting_approval'
  | 'awaiting_input'
  | 'cancelling'
  | 'idle_reaped'
  | 'outcome_unknown'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface RunRecord {
  runId: string;
  taskId: string;
  nodeId: string;
  profileId: string;
  profileVersion: string;
  attempt: number;
  leaseId?: string;
  leaseEpoch?: number;
  nativeSessionId?: string;
  executionIdentity: string;
  status: RunStatus;
  stopReason?: string;
  sourceKind: 'synthetic' | 'real';
  lastSourceSeq: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd?: number;
  usageStatus: 'reported' | 'estimated' | 'subscription' | 'unknown';
  startedAt: number;
  endedAt?: number;
}

export type CommandStatus =
  | 'accepted'
  | 'received'
  | 'executing'
  | 'succeeded'
  | 'failed'
  | 'outcome_unknown'
  | 'rejected';

export interface CommandRecord {
  commandId: string;
  actorId: string;
  actorKind: 'human' | 'brain_builtin' | 'brain_mcp' | 'system';
  kind: string;
  targetId: string;
  expectedRevision?: number;
  requestDigest: string;
  status: CommandStatus;
  resultRef?: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

export type UnifiedEventKind =
  | 'run.started'
  | 'thought.delta'
  | 'message.delta'
  | 'message.completed'
  | 'tool.started'
  | 'tool.completed'
  | 'file.edited'
  | 'approval.required'
  | 'approval.decided'
  | 'approval.applied'
  | 'steer.accepted'
  | 'steer.delivered'
  | 'usage.reported'
  | 'gate.completed'
  | 'handoff.updated'
  | 'room.turn'
  | 'room.status'
  | 'plan.proposed'
  | 'plan.confirmed'
  | 'budget.updated'
  | 'node.status'
  | 'output.gap'
  | 'run.status'
  | 'run.completed'
  | 'run.failed'
  | 'system.notice';

export interface EventRecord {
  globalSeq: number;
  eventId: string;
  taskId?: string;
  runId?: string;
  roomId?: string;
  nodeId?: string;
  sourceSeq?: number;
  kind: UnifiedEventKind;
  body: Record<string, unknown>;
  causedBy?: string;
  ts: number;
}

export interface ApprovalRecord {
  approvalId: string;
  taskId: string;
  runId: string;
  nodeId: string;
  nativeRequestId: string;
  leaseEpoch?: number;
  actionCategory: string;
  actionSummary: string;
  actionDetail: string;
  workingDir?: string;
  reason?: string;
  actionDigest: string;
  scope: 'once' | 'task_exact';
  supportsTaskRule: boolean;
  status: 'pending' | 'approved_once' | 'approved_task' | 'denied' | 'expired' | 'applied' | 'failed';
  decidedBy?: string;
  decisionReason?: string;
  appliedAt?: number;
  revision: number;
  expiresAt: number;
  createdAt: number;
}

export interface BudgetSummary {
  accountGroup: string;
  billingDate: string;
  timezone: string;
  currency: 'USD' | 'CNY';
  dailyLimit: number;
  spent: number;
  reserved: number;
  pendingUnknown: number;
  unknownUsageCount: number;
  warningThresholdRatio: number;
}

export type DialogueSignal = 'AGREE' | 'ASK_PEER' | 'ESCALATE';
export type RoomPlaybook = 'api_contract' | 'coder_reviewer' | 'roundtable';

/** 群聊成员战术角色（5 大专业角色 + 自由讨论） */
export type RoomTacticalRoleId =
  | 'red_team'
  | 'builder'
  | 'ux_designer'
  | 'reviewer'
  | 'integrator'
  | 'general';

/** 一键建群阵型模板 */
export type RoomSquadPresetId =
  | 'breakthrough_debate'
  | 'dev_triangle'
  | 'fast_review'
  | 'free_chat';

export type ChannelErrorCode =
  | 'BRIDGE_OFFLINE'
  | 'WB_AUTH_REQUIRED'
  | 'PERMISSION_DENIED'
  | 'SESSION_LOCKED'
  | 'NEEDS_REVIEW'
  | 'UNKNOWN';

export interface RoomPendingQuestion {
  turnId: string;
  shortId: string;
  speakerRunId: string;
  speakerLabel: string;
  text: string;
  proposalVersion: number;
  resolved: boolean;
  ts: number;
}

export interface RoomSummaryWatermark {
  stage: number;
  proposalVersion: number;
  hostTerm: number;
  memberVer: number;
  watermarkTurnSeq: number;
  watermarkShortId: string;
  titleMode: 'auto' | 'manual';
  titleVer: number;
}

export interface RoomPinnedSummary {
  title: string;
  decided: string;
  dissent: string;
  nextStep: string;
  triggerReason: 'consensus' | 'capped' | 'closed' | 'host_timeout';
  stopReasonLabel: string;
  watermarkShortId: string;
  stage: number;
  proposalVersion: number;
  hostTerm: number;
  memberVer: number;
  status: 'final' | 'host_timeout_fallback';
  generatedAt: number;
}

export type ParticipantOfflineReason = 'rate_limited' | 'quota_exhausted' | 'disconnected' | 'manual';

export interface StudioMemberDefaults {
  roleKind: 'full_executor' | 'light_reviewer' | 'dsh_adapter';
  budgetTier: 'normal' | 'low';
  allowWriteDefault: boolean;
  allowCmdDefault: boolean;
  defaultCannot: string[];
  specialties: string[];
}

export interface ParticipantCatchupBrief {
  returnedAt: number;
  conclusionSummary: string;
  pendingQuestions: string[];
}

export interface RoomParticipant {
  runId: string;
  taskId: string;
  nodeId: string;
  profileId: string;
  roleLabel: string;
  /** 战术角色（破局红队 / 硬核主程 / 体验与视觉 / 铁面验收官 / 全局整合手 / 自由讨论） */
  tacticalRole?: RoomTacticalRoleId;
  /** 可选角色自定义补充说明 */
  roleBrief?: string;
  /** 本群固定编号（1, 2, 3...），展示为 ① Codex｜主持 / ② Anti / ③ DSH，本群内永不变更 */
  seatNumber?: number;
  /** 成员是否在线（掉线绝不缩小共识分母，不改 memberVer） */
  online?: boolean;
  /** 暂态离线原因分档：请求受限 / 额度用尽 / 断连 / 手动离线 */
  offlineReason?: ParticipantOfflineReason;
  /** 展示用直白离线说明（如「请求受限」「额度用尽（约 16:00 恢复）」「断连」） */
  offlineLabel?: string;
  /** 已知预计恢复时间戳 */
  retryAfterAt?: number;
  /** 服务商分组（用于跨服务商选副主持，避免同账号双 Anti 同时受限） */
  providerGroup?: string;
  /** 成员级默认能力与默认拒绝约束（任务单只需声明增量 cannot） */
  memberDefaults?: StudioMemberDefaults;
  /** 离线返场后的增量补读包（仅含结论与待答，不重放全部历史） */
  returnedCatchup?: ParticipantCatchupBrief;
  /** 讨论组直连真实会话扩展字段（可选，向后兼容旧对话房） */
  tool?: ExternalToolKind;
  sessionId?: string;
  /** 用户最初勾选的源会话 ID（即使发生热交接也保留原 ID 便于对照） */
  sourceSessionId?: string;
  /** 实际承载本成员发言的会话 ID（原对话直连时与 sourceSessionId 一致） */
  actualSessionId?: string;
  /** 是否真正在原对话内直连发言 */
  resumedOriginal?: boolean;
  /** 若因桌面端锁占用或跨端隔离改走热交接，记录透明原因 */
  fallbackReason?: string;
  /** 原对话被锁定时是否允许同模型热交接（默认 true） */
  allowFallback?: boolean;
  model?: string;
  reasoningEffort?: string;
  cwd?: string;
  sessionTitle?: string;
}

export type RoomTopicStage = 'discussing' | 'confirm_plan' | 'executing' | 'delivered';

export interface RoomTopicWithdrawImpact {
  withdrawnAt: number;
  withdrawnBy: string;
  reason: string;
  cancelledRelayIds: string[];
  inFlightRelayIds: string[];
  completedCount: number;
  impactSummary: string;
}

export interface RoomRecord {
  roomId: string;
  topic: string;
  question: string;
  playbook: RoomPlaybook;
  /** 建群时选择的一键阵型模板（可选） */
  squadPreset?: RoomSquadPresetId;
  artifactRevision: string;
  participants: RoomParticipant[];
  currentRound: number;
  maxRounds: number;
  activeSpeakerRunId?: string;
  sealedRoundOne: boolean;
  status: 'active' | 'pause_pending' | 'paused' | 'consensus' | 'executing' | 'escalated' | 'capped' | 'closed';
  budgetLimitUsd?: number;
  spentUsd: number;
  reservedUsd: number;
  deadlineAt: number;
  conclusion?: string;
  dissentNotes: string[];
  /** 执行态关联的已批准工作室组 ID 与切入时间 */
  activeGroupId?: string;
  executionStartedAt?: number;
  /** V20 群(固定团队) -> 话题(单任务四态) 模型扩展字段（100% 向后兼容既有数据） */
  teamGroupId?: string;
  teamGroupName?: string;
  sourceRoomId?: string;
  /** 严禁将 closed 误映为 delivered；仅 activeGroup.status==='integrated' 或真实交付终报才为 delivered */
  topicStage?: RoomTopicStage;
  topicPaused?: boolean;
  topicWithdrawn?: boolean;
  topicWithdrawImpact?: RoomTopicWithdrawImpact;
  /** 正交标题锁：手改后跨阶段锁定，提供恢复自动命名 */
  titleMode?: 'auto' | 'manual';
  titleVer?: number;
  /** 讨论阶段号 */
  stage?: number;
  /** 确定性提案版本 V（仅人类编辑提案或主持发布新版快照递增；正文不变沿用原 V） */
  proposalVersion?: number;
  proposalText?: string;
  /** 主持成员 ID 与任期号（每次换主持单调递增，防 A→B→A 任期 ABA） */
  hostRunId?: string;
  hostTerm?: number;
  /** 显式增删成员版本（掉线绝不更新 memberVer、不缩分母） */
  memberVer?: number;
  /** 待答队列（普通追问/ASK_PEER 挂载至此，阻止结案但不升 V、保留已有同意票） */
  pendingQuestions?: RoomPendingQuestion[];
  /** 单事务原子置顶的三行汇报（含依据水位线 M 号） */
  pinnedSummary?: RoomPinnedSummary;
  /** 群顶直白状态/停机说明（如「全员同意」「2/3，待回应（离线）」「② 已撤回同意」「2/3，新成员待表态」等） */
  statusBanner?: string;
  /** 最近撤票关联原话引用（便于群顶直接跳转原话） */
  statusLinkTurnId?: string;
  statusLinkShortId?: string;
  /** 独立「待你取舍 / 拍板」板块的结构化决策单列表（由 DSH 主脑提炼或止损升级生成，供人类直接点选裁决） */
  decisions?: RoomDecisionCard[];
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export type RoomDecisionDoorType = 'one_way' | 'two_way';

export interface RoomDecisionOption {
  id: string;
  label: string;
  summary?: string;
  pros?: string;
  cons?: string;
  /** 可选：成本/工作量档位（如「低代价」「中代价·改3文件」） */
  effort?: string;
  reversibility?: string;
  /** 可选：方案完整度或定位（如「9/10」「最小试点」） */
  completeness?: string;
  /** 可选：群内支持该路线的角色/席位（如「🔥破局红队」「⚙️硬核主程」） */
  supporters?: string;
  recommended?: boolean;
}

export type RoomDecisionAction = 'opinion' | 'discuss' | 'decide' | 'execute' | 'dismiss';

export interface RoomDecisionInput {
  action: RoomDecisionAction;
  expectedVersion: number;
  confirmed?: boolean;
  optionId?: string;
  customDecisionText?: string;
}

export interface RoomDecisionCard {
  version: number;
  proposalVersion?: number;
  taskRevision?: number;
  lastAction?: RoomDecisionAction;
  brainRequestId?: string;
  opinions?: Array<{ version: number; actorId: string; ts: number; text?: string; optionId?: string; label?: string }>;
  decisionId: string;
  roomId: string;
  taskId?: string;
  source: 'dsh_brain' | 'stop_loss' | 'discussion_escalate';
  /** 贝索斯门型分级：one_way=不可逆高后果（慎选），two_way=可回滚低摩擦（快选） */
  doorType?: RoomDecisionDoorType;
  /** 若为单向门，一句话点明不可逆后果或最坏代价 */
  irreversibleNote?: string;
  title: string;
  /** 大白话 ELI10 背景：1~2 句说清正在纠结什么、不选会卡住什么 */
  summary: string;
  options: RoomDecisionOption[];
  recommendedOptionId?: string;
  recommendationReason?: string;
  /** 按推荐项执行后的「一句话净结果（Net）」 */
  netOutcome?: string;
  status: 'open' | 'decided' | 'dismissed';
  chosenOptionId?: string;
  chosenLabel?: string;
  customDecisionText?: string;
  decidedBy?: string;
  decidedAt?: number;
  createdBy: string;
  sourceRequestId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface RoomConclusionCard {
  triggerReason: 'consensus' | 'capped' | 'closed';
  decided: string;
  unresolved: string;
  nextStep: string;
  artifactRevision: string;
  round: number;
  maxRounds: number;
  generatedAt: number;
}

export type RoomDispatchStatus = 'queued' | 'dispatched' | 'accepted' | 'completed' | 'failed' | 'timeout_needs_review' | 'cancelled';

export interface RoomDispatchReceipt {
  dispatchId: string;
  relayId?: string;
  targetRunId: string;
  targetRoleLabel: string;
  targetNodeId: string;
  targetTool?: ExternalToolKind;
  targetSessionId?: string;
  channelLabel: string;
  instruction: string;
  conclusionSummary?: string;
  status: RoomDispatchStatus;
  sandboxRestoreStatus?: RoomSandboxRestoreStatus;
  resultSummary?: string;
  errorReason?: string;
  reconciliation?: RoomRelayReconciliationResult;
  resolutionAudit?: RoomRelayResolutionAudit;
  seatBlocker?: RoomRelaySeatBlocker;
  resumedOriginal?: boolean;
  durationMs?: number;
  dispatchedBy: string;
  dispatchedAt: number;
  updatedAt: number;
}

export interface RoomStudioReportCard {
  groupId: string;
  title: string;
  /** 明确区分「设计已定」与「实际跑通」 */
  stageLabel: 'design_locked' | 'verified_live';
  summary: string;
  integratedCount: number;
  totalGroups: number;
  integrationRunCount: number;
  comboDigest: string;
  taskLinks: Array<{
    taskId: string;
    title: string;
    ownerLabel: string;
    ownerTool?: ExternalToolKind;
    handoffRev: number;
    status: string;
    worktreeBranch?: string;
    relPath?: string;
  }>;
  verifiedAt: number;
}

export type StudioStep = 'backlog' | 'developing' | 'integration_review' | 'done';
export type StudioDisplayStatus = 'todo' | 'in_progress' | 'review' | 'blocked' | 'done';
export type StudioGroupStatus = 'active' | 'integrated';

export interface StudioAllowedCmdRule {
  executable: string;
  subcommands: string[];
}

export type WorkBuddyAccessStage = 'readonly_review' | 'semi_auto_manual_cwd' | 'isolated_auto';

export interface PrimaryRepoBaseline {
  repoPath: string;
  headSha: string;
  branch: string;
  dirtyFiles: string[];
  /** 开工前主仓每个既有脏文件的内容 SHA-256（已删除记 DELETED、目录记 DIR），防止改脏原已脏文件漏检 */
  fileHashes: Record<string, string>;
  capturedAt: number;
}

export interface PrimaryRepoVerifyResult {
  ok: boolean;
  headSha: string;
  branch: string;
  headChanged: boolean;
  branchChanged: boolean;
  addedDirtyFiles: string[];
  modifiedBaselineFiles: string[];
  removedBaselineFiles: string[];
  reason?: string;
}

export interface WorktreeInspectResult {
  worktreePath: string;
  branch: string;
  baseSha: string;
  headSha: string;
  ancestorOk: boolean;
  changedFiles: string[];
  untrackedFiles: string[];
  testFilesChanged: string[];
  protectedChanges: string[];
  suspiciousSecrets: string[];
  diffStat: string;
  diffPreview: string;
  truncated: boolean;
}

export interface StudioTaskWorktreeMeta {
  repoPath: string;
  worktreePath: string;
  branch: string;
  baseSha: string;
  headSha?: string;
  portBase?: number;
  state:
    | 'unprepared'
    | 'active'
    | 'rework_reused'
    | 'primary_tampered'
    | 'ready_to_merge'
    | 'checked_out_handoff'
    | 'merged'
    | 'discarded';
  mode: 'standard' | WorkBuddyAccessStage;
  primaryBaseline?: PrimaryRepoBaseline;
  lastPrimaryCheck?: PrimaryRepoVerifyResult & { checkedAt: number };
  changedFiles?: string[];
  diffStat?: string;
  suspiciousSecrets?: string[];
  mergedSha?: string;
  mergeDeliveryMode?: 'updated_ref' | 'checked_out_handoff';
  preparedAt?: number;
  updatedAt: number;
}

export interface StudioAuthScope {
  allowWrite: string[];
  allowCmd: StudioAllowedCmdRule[];
  worktreePath?: string;
  branch?: string;
  sensitiveDataRequireApproval?: boolean;
  /** 成员级默认禁项 + 本任务增量禁项 */
  defaultCannot?: string[];
  extraCannot?: string[];
  /** 环境层默认拒绝开关（如低额度轻评审成员 allowWriteDefault=false / allowCmdDefault=false） */
  allowWriteDefault?: boolean;
  allowCmdDefault?: boolean;
  /** WorkBuddy 三阶段准入档位（默认 readonly_review；阶段 2 人工切目录半自动；阶段 3 须实测写隔离后解锁） */
  workbuddyStage?: WorkBuddyAccessStage;
}

/** Internal Hub-to-Runner grant for a bound, human-approved Codex plan task. */
export interface ApprovedCodexTaskScope {
  taskId: string;
  writableRoots: string[];
  allowSandboxedCommands: true;
  worktreePath?: string;
}

export interface StudioTaskMessage {
  messageId: string;
  taskId: string;
  fromRunId: string;
  fromLabel: string;
  priority: 'normal' | 'urgent';
  content: string;
  /** 紧急插话必写明受影响的文件或接口 */
  affectedScope?: string;
  /** 明确区分已送达 / 已确认 / 已处理 */
  deliveryState: 'delivered' | 'acknowledged' | 'processed';
  /** 紧急插话在下次相关写入前暂停确认 */
  pauseBeforeNextWrite: boolean;
  fromReturnedMember?: boolean;
  remindAfterMs?: number;
  remindedHostAt?: number;
  createdAt: number;
  acknowledgedAt?: number;
  processedAt?: number;
}

export interface StudioTaskEvidenceCitation {
  turnId: string;
  shortId?: string;
  quote: string;
}

export interface StudioTaskProvenance {
  proposalVersion: number;
  proposerRunId: string;
  proposerLabel: string;
  source: StudioTaskEvidenceCitation;
  adoption: StudioTaskEvidenceCitation;
  ownerOverride?: {
    fromRunId: string;
    toRunId: string;
    approvedBy: string;
    rationale: string;
    ts: number;
  };
}

export interface StudioDraftTaskSpec {
  draftTaskKey: string;
  title: string;
  deliverable: string;
  executionInstruction?: string;
  inputVersion?: string;
  acceptanceCriteria?: string;
  provenance?: StudioTaskProvenance;
  ownerRunId: string;
  ownerLabel: string;
  ownerTool?: ExternalToolKind;
  reviewerRunId?: string;
  reviewerLabel?: string;
  taskKind?: 'code' | 'data_audit';
  extraCannot?: string[];
  rationale?: string;
  initialStep?: 'backlog' | 'developing';
  authScope?: Partial<StudioAuthScope>;
}

export interface StudioDivisionDraft {
  draftId: string;
  roomId: string;
  title: string;
  proposedByRunId: string;
  proposedByLabel: string;
  /** 绑定提出时的主持任期号，防止旧主持迟到草案或迟到回执覆盖/重派 */
  hostTerm: number;
  proposalVersion: number;
  /** 拟定时的表态汇总（如「2/4 同意，2 人待回应」） */
  voteSummary: string;
  integratorRunId: string;
  integratorLabel: string;
  tasks: StudioDraftTaskSpec[];
  blockedReason?: string;
  planOrigin?: 'human' | 'discussion';
  draftDigest: string;
  status: 'pending_review' | 'approved' | 'superseded' | 'rejected';
  approvedGroupId?: string;
  approvedBy?: string;
  allowLocalCommands?: boolean;
  approvedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface StudioDataCheckMeta {
  cutoff: string;
  visibleAt: string;
  revisedAt?: string;
  snapshotId: string;
  ruleVersion: string;
  payloadDigest?: string;
  rerunStatus?: 'matched' | 'suspected_divergence';
  frozenReason?: string;
}

export interface StudioHandoffArtifact {
  taskId: string;
  handoffRev: number;
  cwd: string;
  relPath: string;
  contentHash: string;
  gitSha?: string;
  summary?: string;
  deliveredBy: string;
  deliveredAt: number;
  dataCheck?: StudioDataCheckMeta;
}

export interface StudioDependencyRef {
  taskId: string;
  handoffRev: number;
  label?: string;
  requestId?: string;
  contentHash?: string;
  relPath?: string;
}

export interface StudioRequestRecord {
  requestId: string;
  taskId: string;
  kind: 'question' | 'artifact_request';
  fromRunId: string;
  fromLabel: string;
  toRunId: string;
  toLabel: string;
  need: string;
  expectedForm?: string;
  neededBy?: number;
  neededAtStep: 'developing' | 'integration_review';
  required: boolean;
  supersedesRequestId?: string;
  supersededByRequestId?: string;
  status: 'open' | 'fulfilled' | 'rejected' | 'superseded' | 'awaiting_approval';
  answerText?: string;
  deliveredArtifact?: {
    cwd: string;
    relPath: string;
    contentHash: string;
    handoffRev: number;
    deliveredAt: number;
  };
  lateDeliveries?: Array<{
    cwd: string;
    relPath: string;
    contentHash: string;
    handoffRev: number;
    receivedAt: number;
    archivedReason: string;
  }>;
  approvalId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface StudioReviewRecord {
  reviewId: string;
  taskId: string;
  handoffRev: number;
  reviewerRunId: string;
  reviewerLabel: string;
  verdict: 'approved' | 'rejected';
  /** Exact task definition reviewed; absent only on reviews persisted before definition binding. */
  acceptedDefinitionDigest?: string;
  reproSteps?: string;
  comment?: string;
  staleArchived?: boolean;
  staleReason?: string;
  ts: number;
}

export interface StudioTimelineEntry {
  entryId: string;
  kind:
    | 'created'
    | 'question'
    | 'answer'
    | 'request'
    | 'request_replaced'
    | 'request_fulfilled'
    | 'late_archived'
    | 'delivered'
    | 'upstream_changed'
    | 'review_rejected'
    | 'review_approved'
    | 'stage_switched'
    | 'approval_required'
    | 'needs_review'
    | 'dispatched';
  actorLabel: string;
  summary: string;
  detail?: string;
  refId?: string;
  ts: number;
}

export type WorkflowEscalationCategory = 'goal' | 'budget' | 'permissions' | 'acceptance_criteria';

export interface StudioTaskStopLossRecord {
  status: 'internal_paused' | 'internal_resumed' | 'escalated_human';
  triggeredAt: number;
  rejectCountAtTrigger: number;
  ownerRunId: string;
  reviewerRunId?: string;
  summary: string;
  resolutionNote?: string;
  resolvedAt?: number;
  resolvedBy?: string;
  escalationCategory?: WorkflowEscalationCategory;
  escalationReason?: string;
}

export type WorkflowFiveStage = 'goal' | 'confirm_plan' | 'executing' | 'independent_review' | 'integration_delivery';

export type WorkflowNodeState =
  | 'todo'
  | 'waiting_dep'
  | 'running'
  | 'in_review'
  | 'rework'
  | 'internal_stop_loss'
  | 'escalated_human'
  | 'blocked'
  | 'verified';

export interface WorkflowGraphNode {
  taskId: string;
  title: string;
  deliverable: string;
  ownerRunId: string;
  ownerLabel: string;
  ownerTool?: ExternalToolKind;
  reviewerRunId?: string;
  reviewerLabel?: string;
  acceptanceCriteria: string;
  stage: WorkflowFiveStage;
  state: WorkflowNodeState;
  handoffRev: number;
  rejectCount: number;
  maxRejects: number;
  internalStopLoss: boolean;
  escalatedToHuman: boolean;
  needsIncrementalReverify: boolean;
  blockReason?: string;
  stopLoss?: StudioTaskStopLossRecord;
  dependsOnTaskIds: string[];
  evidenceRefs: string[];
  latestReviewVerdict?: 'approved' | 'rejected';
  latestReviewNote?: string;
  /** Worktree 隔离、Diff 可观测性与跨任务同文件冲突预警（Conflict Guard） */
  worktreeBranch?: string;
  worktreePath?: string;
  worktreeState?: StudioTaskWorktreeMeta['state'];
  worktreeMode?: StudioTaskWorktreeMeta['mode'];
  changedFiles?: string[];
  diffStat?: string;
  fileConflictPeers?: Array<{ taskId: string; title: string; ownerLabel: string; files: string[] }>;
  /** M12/M14 统一口径：最后有证据的动作、当前核对人与保留待核清原请求 ID */
  lastEvidencedAction?: string;
  verifierLabel?: string;
  needsReviewRelayId?: string;
}

export interface WorkflowGraphEdge {
  edgeId: string;
  fromTaskId: string;
  toTaskId: string;
  kind: 'depends_on' | 'rework_return' | 'collaboration';
  label: string;
  active: boolean;
  affectedByUpstreamChange?: boolean;
  defaultCollapsed: boolean;
}

export interface WorkflowSwimlane {
  runId: string;
  label: string;
  tool?: ExternalToolKind;
  seatNumber: number;
  nodeIds: string[];
  activeCount: number;
  blockedCount: number;
  verifiedCount: number;
}

export interface WorkflowIntegrationGate {
  required: boolean;
  currentComboDigest: string;
  lastVerifiedComboDigest?: string;
  currentComboVerified: boolean;
  blockingTaskIds: string[];
  reverifyTaskIds: string[];
  reason?: string;
}

export interface WorkflowCustomerDigest {
  progressSummary: string;
  activeBlockers: Array<{
    targetId: string;
    title: string;
    scope: 'local' | 'internal_stop_loss' | 'seat_lock';
    reason: string;
  }>;
  pendingDecisions: Array<{
    kind: 'confirm_plan' | 'scope_or_criteria_escalation' | 'seat_lock' | 'approval';
    targetId: string;
    title: string;
    reason: string;
    escalationCategory?: WorkflowEscalationCategory;
  }>;
}

export interface RoomWorkflowGraph {
  roomId: string;
  topic: string;
  mode: 'single_node' | 'dag';
  stages: WorkflowFiveStage[];
  currentStage: WorkflowFiveStage;
  lanes: WorkflowSwimlane[];
  nodes: WorkflowGraphNode[];
  edges: WorkflowGraphEdge[];
  integrationGate: WorkflowIntegrationGate;
  customerDigest: WorkflowCustomerDigest;
  generatedAt: number;
}

export interface StudioTaskRecord {
  taskId: string;
  roomId: string;
  groupId: string;
  title: string;
  deliverable: string;
  executionInstruction?: string;
  inputVersion?: string;
  acceptanceCriteria?: string;
  provenance?: StudioTaskProvenance;
  /** Draft owner approval is historical after a later task reassignment. */
  ownerOverrideSuperseded?: boolean;
  planDispatches?: StudioPlanDispatchRecord[];
  activePlanDispatchKey?: string;
  /** Definition accepted by the current successful review; historical reviews remain unchanged. */
  acceptedDefinitionDigest?: string;
  taskKind: 'code' | 'data_audit';
  ownerRunId: string;
  ownerLabel: string;
  ownerTool?: ExternalToolKind;
  ownerNodeId?: string;
  reviewerRunId?: string;
  reviewerLabel?: string;
  /** 由引擎严格派生的内部阶段，禁止人工手改 */
  currentStep: StudioStep;
  handoffRev: number;
  rejectCount: number;
  maxRejects: number;
  /** V21 内部止损记录（返工达阈值先内部暂停归因，仅涉及目标/预算/权限/验收条件变更才升级客户） */
  stopLoss?: StudioTaskStopLossRecord;
  dependsOn: StudioDependencyRef[];
  authScope: StudioAuthScope;
  /** 绑定的真实 Git Worktree 运行态元数据（含新建 -b / 返工复用状态、主仓脏文件 SHA-256 基线、Diff 摘要） */
  worktree?: StudioTaskWorktreeMeta;
  latestHandoff?: StudioHandoffArtifact;
  handoffHistory: StudioHandoffArtifact[];
  reviews: StudioReviewRecord[];
  requests: StudioRequestRecord[];
  /** 运行中卡内消息收件箱（普通排队/超时提醒 vs 紧急插话下次相关写入前暂停） */
  inbox?: StudioTaskMessage[];
  timeline: StudioTimelineEntry[];
  pendingApprovalId?: string;
  needsReviewNotice?: string;
  /** 通道幂等回执（按 taskId + handoffRev / requestId 防止 429/超时/双击重复执行） */
  dispatchReceipts?: Array<{
    receiptKey: string;
    requestId?: string;
    handoffRev: number;
    status: 'dispatched' | 'completed' | 'needs_review' | 'failed';
    summary?: string;
    ts: number;
  }>;
  /** 以下为引擎纯派生视图字段，前端直接消费 */
  displayStatus: StudioDisplayStatus;
  blocked: boolean;
  blockedReason?: string;
  pendingMissingCount: number;
  pendingMissingSummary?: string;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

/** Approved per-task execution snapshot. Delivery completion is not task acceptance. */
export interface StudioPlanDispatchRecord {
  idempotencyKey: string;
  specDigest: string;
  definitionDigest: string;
  approvedPlanVersion: number;
  approvedBy: string;
  approvedAt: number;
  handoffRev: number;
  instruction: string;
  status: 'waiting_dependency' | 'queued' | 'dispatched' | 'completed' | 'cancelled' | 'blocked';
  reason?: string;
  relayId?: string;
  updatedAt: number;
}

export interface StudioFileLeaseRecord {
  leaseId: string;
  roomId: string;
  taskId?: string;
  filePath: string;
  filePathNorm: string;
  holderRunId: string;
  holderLabel: string;
  reason?: string;
  ttlMs: number;
  acquiredAt: number;
  lastHeartbeatAt: number;
  expiresAt: number;
  status: 'active' | 'released' | 'expired';
  reclaimedAt?: number;
}

export interface StudioLeadDecisionRecord {
  decisionId: string;
  groupId: string;
  taskId?: string;
  actorRunId: string;
  actorLabel: string;
  scope: string;
  decisionKind: 'approve_minor' | 'reorder' | 'pause' | 'resume' | 'escalate_change';
  /** 关联依据（如 M14 / roomId#turnId / threadId） */
  basisRef?: string;
  summary: string;
  ts: number;
}

export interface StudioLeadHandoverRecord {
  fromRunId: string;
  fromLabel: string;
  toRunId: string;
  toLabel: string;
  reason: string;
  handedOverAt: number;
}

export interface StudioThreadMessage {
  messageId: string;
  senderRunId: string;
  senderLabel: string;
  content: string;
  round: number;
  ts: number;
}

export interface StudioMiniThreadRecord {
  threadId: string;
  roomId: string;
  taskId: string;
  topic: string;
  participantRunIds: string[];
  participantLabels: string[];
  /** 硬上限 3 轮，严禁在工作室内刷屏或绕过审批 */
  maxRounds: 3;
  currentRound: number;
  status: 'open' | 'resolved_minor' | 'escalated_change_card';
  messages: StudioThreadMessage[];
  decisionId?: string;
  changeCardId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface StudioChangeCardRecord {
  changeCardId: string;
  roomId: string;
  groupId: string;
  taskId?: string;
  threadId?: string;
  proposedByRunId: string;
  proposedByLabel: string;
  scopeKind: 'minor_internal' | 'contract_or_scope' | 'permission_or_budget';
  title: string;
  summary: string;
  impactedTaskIds: string[];
  basisRef?: string;
  status: 'lead_approved' | 'pending_human_approval' | 'human_approved' | 'rejected';
  approvalId?: string;
  leadDecisionId?: string;
  decidedBy?: string;
  contractVersionAfter?: number;
  createdAt: number;
  updatedAt: number;
}

export interface StudioGroupRecord {
  groupId: string;
  roomId: string;
  title: string;
  integratorRunId: string;
  integratorLabel: string;
  /** 工作室组长（默认由整合者担任，支持受限跨商轮值，落库「谁接、几时接」） */
  leadRunId?: string;
  leadLabel?: string;
  leadAssignedAt?: number;
  leadHandoverHistory?: StudioLeadHandoverRecord[];
  /** 组长结构化放行/排期审计记录（谁、范围、依据哪条） */
  leadDecisions?: StudioLeadDecisionRecord[];
  /** 组内契约版本号（仅人类批准变更卡后递增并精准通知受影响下游卡） */
  contractVersion?: number;
  status: StudioGroupStatus;
  integrationRunCount: number;
  lastComboDigest?: string;
  lastIntegrationPassed?: boolean;
  lastIntegrationErrors?: string[];
  finalReportTurnId?: string;
  finalReportShortId?: string;
  finalReportCount: number;
  /** 操作者一键直接确认完成交付标记（免繁琐形式化互审卡点，保留真实操作人审计） */
  humanQuickCompleted?: boolean;
  humanQuickCompletedAt?: number;
  humanQuickCompletedBy?: string;
  createdAt: number;
  updatedAt: number;
}

export interface RoomRequestUsageItem {
  requestId: string;
  model: string;
  tokens: number;
  ts: number;
}

export interface StudioTransferCardRecord {
  transferId: string;
  roomId: string;
  refTurnId?: string;
  refShortId?: string;
  refLink?: string;
  fromRunId: string;
  fromLabel: string;
  toRunId: string;
  toLabel: string;
  toTool?: ExternalToolKind;
  targetTaskId?: string;
  summary: string;
  instruction: string;
  withinApprovedScope: boolean;
  routeDecision: 'auto_routed' | 'pending_human_approval';
  status: 'routed' | 'pending_approval' | 'approved_and_routed' | 'rejected';
  approvalId?: string;
  decidedBy?: string;
  createdAt: number;
  updatedAt: number;
}

export interface DshPermissionTriageResult {
  layer: 'dsh_sandbox_acl' | 'approval_offline' | 'tool_disabled' | 'capability_snapshot_mismatch' | 'other';
  title: string;
  cause: string;
  recommendedAction: string;
  /** 安全铁律：绝不默认推荐 danger-full-access */
  allowDangerFullAccessByDefault: false;
  escalationPolicy?: {
    requiresHumanConfirm: true;
    maxDurationMinutes: number;
    requiresAuditLog: true;
  };
}

export interface QuotaPoolBucketRecord {
  poolKey: string;
  providerGroup: string;
  modelFamily: string;
  remainingStatus: 'known' | 'unknown';
  remainingRatio?: number;
  usedTokensToday: number;
  requestCountToday: number;
  inFlightHeavyCount: number;
  inFlightTaskIds: string[];
  cooldownUntil?: number;
  cooldownReason?: string;
  healthState: 'abundant' | 'tight' | 'cooling_down' | 'unknown_low';
  recentRequestIds: string[];
  updatedAt: number;
}

export type RoomRelayKind = 'plan_task' | 'mention_qa' | 'mention_handoff' | 'mention_review';

export type RoomRelayStatus =
  | 'queued'
  | 'dispatched'
  | 'accepted'
  | 'completed'
  | 'failed'
  | 'blocked_approval'
  | 'timeout_needs_review'
  | 'cancelled';

export interface RoomRelayReconciliationResult {
  relayId: string;
  tool?: ExternalToolKind;
  targetSessionId?: string;
  nativeRequestId?: string;
  probeStatus: 'completed' | 'aborted' | 'running' | 'unknown' | 'unsupported';
  reason: string;
  reply?: string;
  abortedReason?: string;
  sourcePath?: string;
  checkedAt: number;
}

export type RoomSandboxRestoreStatus = 'pending' | 'restored' | 'failed' | 'restored_by_operator';

export interface RoomRelayResolutionAudit {
  action: 'mark_failed' | 'mark_completed' | 'mark_cancelled' | 'auto_reconcile';
  resolvedBy: string;
  resolvedLabel: string;
  resolvedAt: number;
  reason: string;
  previousStatus: RoomRelayStatus;
  previousErrorReason?: string;
  probeStatus?: RoomRelayReconciliationResult['probeStatus'];
  probeReason?: string;
  sandboxRestoreConfirmation?: {
    confirmedBy: string;
    confirmedAt: number;
    reason: string;
    previousStatus: RoomSandboxRestoreStatus;
  };
}

export interface RoomRelaySeatBlocker {
  relayId: string;
  roomId: string;
  roomTopic?: string;
  status: RoomRelayStatus;
  sandboxRestoreStatus?: RoomSandboxRestoreStatus;
  errorReason?: string;
  reconciliation?: RoomRelayReconciliationResult;
  updatedAt: number;
}

export interface RoomRelayRecord {
  relayId: string;
  roomId: string;
  groupId?: string;
  taskId?: string;
  fromRunId: string;
  fromLabel: string;
  toRunId: string;
  toLabel: string;
  toTool?: ExternalToolKind;
  targetNodeId?: string;
  targetSessionId?: string;
  rpcReqId?: string;
  nativeRequestId?: string;
  specDigest?: string;
  sandboxRestoreStatus?: RoomSandboxRestoreStatus;
  kind: RoomRelayKind;
  content: string;
  threadRootTurnId?: string;
  relayTurnId?: string;
  replyTurnId?: string;
  roundDepth: number;
  maxDepth: number;
  idempotencyKey: string;
  status: RoomRelayStatus;
  errorReason?: string;
  reconciliation?: RoomRelayReconciliationResult;
  resolutionAudit?: RoomRelayResolutionAudit;
  seatBlocker?: RoomRelaySeatBlocker;
  createdAt: number;
  updatedAt: number;
}

export interface RoomRelayCardMeta {
  relayId: string;
  kind: RoomRelayKind;
  isReply?: boolean;
  fromRunId: string;
  fromLabel: string;
  toRunId: string;
  toLabel: string;
  toTool?: ExternalToolKind;
  taskId?: string;
  status: RoomRelayStatus;
  sandboxRestoreStatus?: RoomSandboxRestoreStatus;
  roundDepth: number;
  maxDepth: number;
  replyTurnId?: string;
  errorReason?: string;
  reconciliation?: RoomRelayReconciliationResult;
  resolutionAudit?: RoomRelayResolutionAudit;
  seatBlocker?: RoomRelaySeatBlocker;
  updatedAt: number;
}

export type RoomTurnRequestStatus =
  | 'pending'
  | 'pending_verify'
  | 'done'
  | 'expired'
  | 'cancelled'
  | 'needs_review';

export interface RoomTurnRequestRecord {
  requestId: string;
  roomId: string;
  round: number;
  proposalVersion: number;
  speakerRunId: string;
  targetSessionId?: string;
  verifyCode: string;
  status: RoomTurnRequestStatus;
  /** Transport status, independent of staging and verifying the reply. */
  deliveryStatus?: 'manual' | 'queued' | 'sending' | 'delivered' | 'not_started' | 'needs_review';
  deliveryNote?: string;
  stagedContent?: string;
  stagedSignal?: DialogueSignal;
  stagedContentHash?: string;
  replyTurnId?: string;
  verificationNote?: string;
  buddyIdCorroborated?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface StudioTaskPreflightItem {
  taskId: string;
  title: string;
  deliverable: string;
  ownerRunId: string;
  ownerLabel: string;
  ownerTool?: ExternalToolKind;
  ready: boolean;
  mode: 'direct_exec' | 'manual_pickup' | 'dsh_relay' | 'blocked';
  isGitRepo: boolean;
  worktreeExists: boolean;
  dependsPending: boolean;
  blockReasons: string[];
  warnings: string[];
}

export interface StudioPreflightReport {
  roomId: string;
  groupId: string;
  items: StudioTaskPreflightItem[];
  readyCount: number;
  blockedCount: number;
  queuedByDepCount: number;
  checkedAt: number;
}

export type RoomBrainTriggerKind = 'human_chat' | 'decision_execute' | 'decision_summary' | 'watchdog_stall' | 'stop_loss_mediate';
export type RoomBrainRequestStatus = 'pending' | 'claimed' | 'completed' | 'failed' | 'cancelled';

export interface RoomBrainActionReceipt {
  type: string;
  ok: boolean;
  summary: string;
  targetId?: string;
  error?: string;
}

export interface RoomBrainTurnMeta {
  requestId: string;
  triggerKind: RoomBrainTriggerKind;
  status: RoomBrainRequestStatus;
  model?: string;
  sessionId?: string;
  actions?: RoomBrainActionReceipt[];
  errorReason?: string;
  updatedAt: number;
}

export interface RoomBrainRequestRecord {
  requestId: string;
  roomId: string;
  triggerKind: RoomBrainTriggerKind;
  taskId?: string;
  userMessage?: string;
  prompt: string;
  targetSessionId: string;
  anchor: string;
  status: RoomBrainRequestStatus;
  claimedBy?: string;
  humanTurnId?: string;
  replyTurnId?: string;
  replyText?: string;
  actions?: RoomBrainActionReceipt[];
  errorReason?: string;
  createdAt: number;
  updatedAt: number;
}

export interface RoomTurnMeta {
  tool?: ExternalToolKind;
  sessionId?: string;
  sourceSessionId?: string;
  resumedOriginal?: boolean;
  /** 标识本条发言是由官方桌面软件原生原对话（通过共享对讲室 MCP）直接发出 */
  nativeDesktopDirect?: boolean;
  fallbackReason?: string;
  /** 所选模型（配置/切换意图，与真实执行模型分栏展示） */
  selectedModel?: string;
  /** Requested effort; never substituted for a provider-reported effort. */
  selectedReasoningEffort?: string;
  /** 实际执行模型（单模型兼容字段；缺失须为 unknown，禁回填预设名） */
  model?: string;
  /** 本回合实际执行模型数组（支持中途切模混用回合展示，不参与重复计费） */
  models?: string[];
  /** 是否发生回合中途切模混用 */
  mixed?: boolean;
  /** 真实模型来源 */
  modelSource?: 'response_receipt' | 'event_stream' | 'unknown';
  /** 逐请求精确记账明细（按 requestId 核对与计费，防迟到串轮与重复计数） */
  requestUsages?: RoomRequestUsageItem[];
  reasoningEffort?: string;
  thoughts?: string;
  tools?: ExternalChatToolItem[];
  durationMs?: number;
  /** 结构化群卡片类型：结论卡 / 派单回执卡 / 过期迟到总结折叠卡 / 主持超时待补要点 / 工作室实测终报卡 / 分级转交卡 / 执行期互@接力卡 / 主脑总管回复卡 */
  cardType?:
    | 'conclusion_card'
    | 'dispatch_receipt'
    | 'stale_summary'
    | 'host_timeout_fallback'
    | 'studio_report'
    | 'transfer_card'
    | 'exec_relay'
    | 'brain_reply';
  conclusionCard?: RoomConclusionCard;
  dispatchReceipt?: RoomDispatchReceipt;
  studioReport?: RoomStudioReportCard;
  transferCard?: StudioTransferCardRecord;
  execRelay?: RoomRelayCardMeta;
  brainMeta?: RoomBrainTurnMeta;
  /** 标记人类消息已路由给 DSH Flash 主脑（不直接惊动重型工兵、不计讨论投票） */
  routedToMasterBrain?: boolean;
  /** 绑定 WorkBuddy / 拉取席位待办请求 ID 与公开核对码（防重复入账与串轮） */
  turnRequestId?: string;
  verifyCode?: string;
  /** 针对哪个提案版本 V 发起的表态/讨论 */
  proposalVersion?: number;
  /** 投票动作类型：常规投票 / 撤回同意 */
  voteAction?: 'vote' | 'withdraw';
  /** 是否作为迟到旧版票仅入历史不计入当前 V */
  staleVote?: boolean;
  /** 引用目标的展示短编号、作者标识与原句片段 */
  replyToShortId?: string;
  replyToSpeakerLabel?: string;
  replyToExcerpt?: string;
  /** 总结水位线快照与迟到/过期未覆顶原因 */
  summaryWatermark?: RoomSummaryWatermark;
  staleReason?: string;
  staleSummary?: RoomPinnedSummary;
  /** 精准通道错误码（BRIDGE_OFFLINE / PERMISSION_DENIED / SESSION_LOCKED / NEEDS_REVIEW） */
  errorCode?: ChannelErrorCode;
  /** DSH 原对话写回验真元数据 */
  dshWriteback?: {
    sessionId: string;
    expectedMinSeq: number;
    matchedMessageId?: string;
    matchedTs?: number;
    verified: boolean;
  };
}

export interface RoomTurnRecord {
  turnId: string;
  /** 展示层稳定短编号 M1 / M2 ... */
  shortId?: string;
  /** 群内单调递增消息序号（供水位线精确比较） */
  turnSeq?: number;
  roomId: string;
  round: number;
  speakerRunId: string;
  speakerLabel: string;
  nodeId: string;
  replyToTurnId?: string;
  artifactRevision: string;
  content: string;
  compressedContent?: string;
  compressionSource?: 'rule' | 'l1_model';
  evidenceRefs: string[];
  signal: DialogueSignal;
  openQuestion?: string;
  sealed?: boolean;
  meta?: RoomTurnMeta;
  ts: number;
}

export interface ArtifactRecord {
  artifactId: string;
  taskId?: string;
  runId?: string;
  kind: 'diff' | 'log' | 'bundle' | 'handoff' | 'gate_output' | 'text';
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  version: string;
  projectScope: string;
  allowedDestinations: string[];
  truncated: boolean;
  createdAt: number;
}

export interface GateResultRecord {
  gateResultId: string;
  taskId: string;
  runId: string;
  gateId: string;
  gateDigest: string;
  candidateSha: string;
  targetOldSha: string;
  exitCode: number;
  passed: boolean;
  protectedChanges: string[];
  testFilesChanged: string[];
  artifactId?: string;
  stale: boolean;
  durationMs: number;
  createdAt: number;
}

export interface HandoffPacket {
  schemaVersion: 1;
  handoffId: string;
  taskId: string;
  mode: TaskMode;
  fromRunId: string;
  fromNodeId: string;
  toNodeId: string;
  repoId?: string;
  baseSha?: string;
  headSha?: string;
  metadataOnly?: boolean;
  changedPaths: string[];
  artifactRefs: string[];
  bundleRef?: {
    artifactId: string;
    sha256: string;
    sizeBytes: number;
    prerequisiteShas: string[];
  };
  gateEvidence?: { gateId: string; passed: boolean; candidateSha: string; exitCode: number };
  objective: string;
  completedSummary: string;
  remainingIssues: string[];
  constraints: string[];
  createdAt: number;
}

export interface BrainState {
  activeProfileId: string;
  activeNodeId: string;
  wakePolicy: 'manual' | 'auto_debounced' | 'muted';
  autoDispatchPlanId?: string;
  maxToolsPerWake: number;
  lastWakeAt?: number;
  messages: Array<{
    id: string;
    role: 'user' | 'brain' | 'tool';
    text: string;
    planId?: string;
    toolName?: string;
    ts: number;
  }>;
}

export interface SnapshotResponse {
  streamId: string;
  snapshotSeq: number;
  serverTime: number;
  brain: BrainState;
  nodes: NodeRecord[];
  plans: PlanRecord[];
  tasks: TaskRecord[];
  leases: LeaseRecord[];
  runs: RunRecord[];
  rooms: RoomRecord[];
  roomTurns: RoomTurnRecord[];
  studioGroups?: StudioGroupRecord[];
  studioTasks?: StudioTaskRecord[];
  approvals: ApprovalRecord[];
  commands: CommandRecord[];
  budgets: BudgetSummary[];
  gateResults: GateResultRecord[];
  recentEvents: EventRecord[];
}

/** 跨电脑真实 AI 工具会话聚合类型（DSH / Codex / ChatGPT 聊天 / Antigravity / WorkBuddy / Grok Build / Claude Code / OpenCode） */
export type ExternalToolKind = 'dsh' | 'codex' | 'chatgpt' | 'antigravity' | 'workbuddy' | 'grok' | 'claude' | 'opencode';

export interface SessionDiffStats {
  files: number;
  added: number;
  removed: number;
}

export interface ExternalSessionSummary {
  key: string; // `${nodeId}:${tool}:${sessionId}`
  nodeId: string;
  nodeLabel: string;
  tool: ExternalToolKind;
  sessionId: string;
  title: string;
  cwd: string;
  projectId?: string;
  projectName?: string;
  projectPosition?: number;
  isPinned?: boolean;
  model?: string;
  rawModel?: string;
  reasoningEffort?: string;
  accessMode?: string;
  gitBranch?: string;
  diffStats?: SessionDiffStats;
  /** Codex 桌面端当前是否持有该会话的活跃写入锁（EBUSY），锁定时无法从外部直接写回同一线程 */
  writerLocked?: boolean;
  /** Antigravity 会话存储来源：桌面端 (app) 或 CLI (cli) */
  sourceStore?: 'app' | 'cli';
  status: 'idle' | 'running' | 'needs_attention';
  messageCount: number;
  artifactCount: number;
  preview?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ExternalChatToolItem {
  name: string;
  summary: string;
  kind?: 'command' | 'subagent' | 'mcp' | 'file_change' | 'compaction' | 'sleep' | 'tool';
  durationMs?: number;
  running?: boolean;
  detail?: string;
  filePath?: string;
  ok?: boolean;
}

export interface SessionPlanStep {
  title: string;
  status: 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed';
}

export interface SessionPlanState {
  steps: SessionPlanStep[];
  currentFocus?: string;
  updatedAt?: number;
  planArtifacts?: Array<{ name: string; path: string }>;
}

export interface ExternalChatImageItem {
  path: string;
  label?: string;
  source: 'image_gen' | 'image_view' | 'markdown_link';
  prompt?: string;
}

export interface ExternalChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  kind?: 'chat' | 'activity' | 'compaction';
  /** 清晰标注用户发言来源（如：桌面端发送 / 控制台发送 / 指挥中心派单 / 讨论组传话），便于一眼分清是哪条提问触发的对端回复 */
  sourceLabel?: string;
  text: string;
  thoughts?: string;
  tools?: ExternalChatToolItem[];
  /** 本条消息关联生成的本地图片（如 Codex 原生 ImageGen / ImageView 产物），由前端经受鉴权图片端点安全直出 */
  images?: ExternalChatImageItem[];
  ts: number;
}

export interface SessionArtifactItem {
  path: string;
  name: string;
  relPath?: string;
  kind: 'code' | 'markdown' | 'image' | 'json' | 'file';
  status: 'created' | 'modified' | 'referenced';
  sizeBytes?: number;
}

export interface SessionArtifactPreview {
  path: string;
  name: string;
  kind: 'code' | 'markdown' | 'image' | 'json' | 'file';
  content?: string;
  diff?: string;
  dataUrl?: string;
  truncated?: boolean;
  isGitRepo?: boolean;
  error?: string;
}

export interface ExternalSessionDetail {
  session: ExternalSessionSummary;
  messages: ExternalChatMessage[];
  artifacts: SessionArtifactItem[];
  /** 会话当前的执行计划步骤与计划文档（如 Antigravity 的 update_steps / 计划文档） */
  plan?: SessionPlanState;
  hasMore?: boolean;
}

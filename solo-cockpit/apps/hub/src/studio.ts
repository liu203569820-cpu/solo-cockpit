import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  type DshPermissionTriageResult,
  type EventRecord,
  type PrimaryRepoBaseline,
  type PrimaryRepoVerifyResult,
  type RoomParticipant,
  type RoomStudioReportCard,
  type RoomTurnRecord,
  type StudioAllowedCmdRule,
  type StudioAuthScope,
  type StudioChangeCardRecord,
  type StudioDataCheckMeta,
  type StudioDependencyRef,
  type StudioDisplayStatus,
  type StudioDivisionDraft,
  type StudioDraftTaskSpec,
  type StudioFileLeaseRecord,
  type StudioGroupRecord,
  type StudioHandoffArtifact,
  type StudioLeadDecisionRecord,
  type StudioLeadHandoverRecord,
  type StudioMiniThreadRecord,
  type StudioPlanDispatchRecord,
  type StudioPreflightReport,
  type StudioRequestRecord,
  type StudioReviewRecord,
  type StudioStep,
  type StudioTaskMessage,
  type StudioTaskPreflightItem,
  type StudioTaskEvidenceCitation,
  type StudioTaskProvenance,
  type StudioTaskRecord,
  type StudioTaskStopLossRecord,
  type StudioTaskWorktreeMeta,
  type StudioThreadMessage,
  type StudioTimelineEntry,
  type StudioTransferCardRecord,
  type WorkBuddyAccessStage,
  type WorkflowEscalationCategory,
  type WorktreeInspectResult,
  digestObject,
  randomId,
  redactText,
  sha256Hex,
  codexTaskScopeBlockReason,
  resolveCodexTaskPaths,
} from '@cockpit/contracts';
import type { HubDatabase } from './db.js';
import type { QuotaPoolLedger } from './quota-ledger.js';
import { type DialogueRoomEngine, isRoomDiscussionFrozen, pickDeputyHost, resolveMemberDefaults } from './rooms.js';
import { buildStudioTaskInstruction, studioDependencyWaitReason, studioTaskAccepted, studioTaskDefinitionDigest,
  type StudioPlanDispatchItem } from './plan-dispatch.js';
import { MAX_STUDIO_PLAN_TASKS, studioPlanTaskSchema, type StudioPlanCitationInput } from './plan-synthesis.js';

type StudioDraftTaskInput = Partial<Omit<StudioDraftTaskSpec, 'provenance'>> & {
  title: string;
  source?: StudioPlanCitationInput;
  adoption?: StudioPlanCitationInput;
};

interface StudioDraftProposal {
  roomId: string;
  proposedByRunId: string;
  proposedByLabel?: string;
  hostTerm?: number;
  proposalVersion?: number;
  title?: string;
  integratorRunId?: string;
  allowManualTasks?: boolean;
  blockedReason?: string;
  tasks?: StudioDraftTaskInput[];
}

interface StudioStartTask {
  title: string;
  deliverable: string;
  executionInstruction?: string;
  inputVersion?: string;
  acceptanceCriteria?: string;
  ownerRunId: string;
  reviewerRunId?: string;
  taskKind?: 'code' | 'data_audit';
  dependsOn?: StudioDependencyRef[];
  authScope?: Partial<StudioAuthScope>;
  initialStep?: 'backlog' | 'developing';
}

interface StudioStartInput {
  roomId: string;
  title?: string;
  integratorRunId?: string;
  actorId: string;
  tasks?: StudioStartTask[];
}

type StudioGroupStarted = { group: StudioGroupRecord; tasks: StudioTaskRecord[]; draft?: undefined };
type StudioStartResult = StudioGroupStarted | { group?: undefined; tasks: []; draft: StudioDivisionDraft };

const studioDraftOverrides = z.array(z.object({
  draftTaskKey: z.string().min(1),
  ownerRunId: z.string().min(1).optional(),
  extraCannot: z.array(z.string()).optional(),
  rationale: z.string().optional(),
}).strict());
type StudioDraftOverride = z.infer<typeof studioDraftOverrides>[number];

interface StudioDraftApproval {
  roomId: string;
  draftId: string;
  approvedBy: string;
  expectedHostTerm?: number;
  allowLocalCommands?: boolean;
  taskOverrides?: StudioDraftOverride[];
}

type StudioDraftApprovalResult = {
  ok: boolean;
  duplicate?: boolean;
  rejectedStaleHost?: boolean;
  reason?: string;
  draft?: StudioDivisionDraft;
  group?: StudioGroupRecord;
  tasks?: StudioTaskRecord[];
};

const MISSING_STUDIO_PLAN = '待补分工任务：请提供已采纳的任务点、交付物、验收条件及其原话引用。';
const UNVERIFIED_STUDIO_PLAN = '旧草案缺少任务来源，请根据当前讨论重新拟定分工。';

function isHumanRunId(runId: string): boolean {
  return runId === 'human' || runId.startsWith('human:');
}

function studioEvidenceCitation(
  input: StudioPlanCitationInput,
  turns: Map<string, RoomTurnRecord>,
  proposalVersion: number,
): { turn: RoomTurnRecord; citation: StudioTaskEvidenceCitation } | undefined {
  const turn = turns.get('turnId' in input ? input.turnId : input.shortId);
  if (!turn || turn.sealed || turn.meta?.cardType || turn.meta?.staleVote || turn.meta?.voteAction === 'withdraw') return;
  const revisionMatch = /^v(\d+)$/i.exec(turn.artifactRevision.trim());
  const turnVersion = turn.meta?.proposalVersion ?? Math.max(1, Number(revisionMatch?.[1] ?? 1));
  if (turnVersion !== proposalVersion || !redactText(turn.content).includes(input.quote) ||
      /^(?:AGREE|同意|支持|赞同)[。.!！\s]*$/i.test(input.quote.trim())) return;
  return { turn, citation: { turnId: turn.turnId, shortId: turn.shortId, quote: input.quote } };
}

function isLinkedAdoption(source: RoomTurnRecord, adoption: RoomTurnRecord, participants: RoomParticipant[]): boolean {
  if (adoption.signal !== 'AGREE' || adoption.speakerRunId === source.speakerRunId ||
      (source.turnSeq ?? 0) >= (adoption.turnSeq ?? 0)) return false;

  const trustedHuman = isHumanRunId(adoption.speakerRunId) && adoption.nodeId === 'hub';
  const member = participants.some(p => p.runId === adoption.speakerRunId && p.nodeId === adoption.nodeId);
  if (!trustedHuman && !member) return false;
  if (adoption.replyToTurnId === source.turnId) return true;

  const shortId = source.shortId;
  return Boolean(shortId && /^M\d+$/.test(shortId) &&
    new RegExp(`(?:^|[^A-Za-z0-9_])${shortId}(?![A-Za-z0-9_])`).test(adoption.content));
}

const FORBIDDEN_SHELL_BASENAMES = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'fish',
  'ksh',
  'csh',
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
  'wsl',
  'wsl.exe',
]);

const FORBIDDEN_SHELL_FLAGS = new Set(['-c', '-lc', '/c', '/k', '-command', '-encodedcommand', '-enc']);

const SHELL_METACHAR_REGEX = /[;&|`\r\n<>]|\$\(/;

function normalizePathForCompare(p: string): string {
  const cleaned = resolve(p);
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

/**
 * 逐级回溯到最近存在的父目录做 realpathSync，再拼回尾部子路径：
 * 即使目标文件尚未创建，也能彻底堵死 `..` 与父目录符号链接逃逸。
 */
export function resolveRealPathSafe(targetPath: string): string {
  const abs = resolve(targetPath);
  if (existsSync(abs)) {
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  }
  const trailing: string[] = [];
  let cursor = abs;
  while (true) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    trailing.unshift(basename(cursor));
    cursor = parent;
    if (existsSync(cursor)) {
      try {
        return join(realpathSync(cursor), ...trailing);
      } catch {
        return join(cursor, ...trailing);
      }
    }
  }
  return abs;
}

/** 硬件级 `allow_write` 路径防逃逸校验：先 realpath 规范化，防止 `..` 和符号链接越界 */
export function validateStudioWritePath(
  targetPath: string,
  baseCwd: string,
  allowWrite: string[]
): { ok: boolean; resolvedTarget: string; reason?: string } {
  const rawCombined = isAbsolute(targetPath) ? targetPath : resolve(baseCwd, targetPath);
  const resolvedTarget = resolveRealPathSafe(rawCombined);
  if (!allowWrite || allowWrite.length === 0) {
    return { ok: false, resolvedTarget, reason: '当前任务未配置 allow_write 授权写目录，禁止直接写入' };
  }
  const targetCmp = normalizePathForCompare(resolvedTarget);
  for (const allowedEntry of allowWrite) {
    const allowedAbs = isAbsolute(allowedEntry) ? allowedEntry : resolve(baseCwd, allowedEntry);
    const allowedReal = resolveRealPathSafe(allowedAbs);
    const allowedCmp = normalizePathForCompare(allowedReal);
    if (targetCmp === allowedCmp) {
      return { ok: true, resolvedTarget };
    }
    const rel = relative(allowedCmp, targetCmp);
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      return { ok: true, resolvedTarget };
    }
  }
  return {
    ok: false,
    resolvedTarget,
    reason: `写入目标越界：${resolvedTarget} 不在 allow_write 白名单 (${allowWrite.join(', ')}) 内`,
  };
}

/** 硬件级 `allow_cmd` 最小防逃逸校验：禁 shell、强制绝对路径可执行体 + 固定子命令白名单 + 禁元字符 */
export function validateStudioCommand(
  argv: string[],
  allowCmd: StudioAllowedCmdRule[]
): { ok: boolean; reason?: string } {
  if (!Array.isArray(argv) || argv.length === 0 || !argv[0]?.trim()) {
    return { ok: false, reason: '命令参数为空，拒绝执行' };
  }
  const exeRaw = argv[0]!.trim();
  if (!isAbsolute(exeRaw)) {
    return { ok: false, reason: `可执行体必须为绝对路径，拒绝相对命令：${exeRaw}` };
  }
  const exeBase = basename(exeRaw).toLowerCase();
  if (FORBIDDEN_SHELL_BASENAMES.has(exeBase)) {
    return { ok: false, reason: `禁止通过 Shell 启动命令（${exeBase}），必须直接 exec argv` };
  }
  for (const arg of argv) {
    if (typeof arg !== 'string') return { ok: false, reason: '命令参数包含非法非字符串项' };
    if (SHELL_METACHAR_REGEX.test(arg)) {
      return { ok: false, reason: `命令参数命中禁止元字符（; & | \` $( 换行 重定向）：${arg}` };
    }
    if (FORBIDDEN_SHELL_FLAGS.has(arg.trim().toLowerCase())) {
      return { ok: false, reason: `禁止 shell 执行参数（${arg}）` };
    }
  }

  if (!allowCmd || allowCmd.length === 0) {
    return { ok: false, reason: '当前任务未配置 allow_cmd 白名单，须转人类拍板' };
  }

  const exeRealCmp = normalizePathForCompare(resolveRealPathSafe(exeRaw));
  const subCmd = argv[1]?.trim() ?? '';

  for (const rule of allowCmd) {
    if (!rule.executable || !isAbsolute(rule.executable)) continue;
    const ruleRealCmp = normalizePathForCompare(resolveRealPathSafe(rule.executable));
    if (ruleRealCmp !== exeRealCmp) continue;
    if (!rule.subcommands || rule.subcommands.length === 0) {
      return { ok: true };
    }
    if (subCmd && rule.subcommands.includes(subCmd)) {
      return { ok: true };
    }
    return {
      ok: false,
      reason: `子命令「${subCmd || '(空)'}」不在白名单 (${rule.subcommands.join(', ')}) 内`,
    };
  }
  return { ok: false, reason: `可执行体 ${exeRaw} 不在 allow_cmd 绝对路径白名单内` };
}

function parseComparableTime(val: string): number {
  const num = Number(val);
  if (Number.isFinite(num) && /^\d+$/.test(val.trim())) return num;
  const parsed = Date.parse(val);
  return Number.isFinite(parsed) ? parsed : NaN;
}

/**
 * 纯派生任务状态计算（M20 / M22 / M23 核心不变量）：
 * - blocked = any(r.required && r.neededAtStep == task.currentStep && r.open && !r.superseded)
 * - 叠加越界审批挂起 / 退回满上限待拍板
 * - 绝不允许手动置阻塞，也绝不允许提前卡死还在开发阶段的任务
 */
export function computeDerivedStudioTask(task: StudioTaskRecord, pendingApprovalExists = false): StudioTaskRecord {
  const activeReqs = task.requests.filter(
    (r) => r.kind === 'artifact_request' && r.required && !r.supersededByRequestId
  );

  // 1. 审批待拍板阻塞（越界或涉敏）
  const awaitingApprovalReq = activeReqs.find((r) => r.status === 'awaiting_approval');
  let blocked = false;
  let blockedReason: string | undefined;

  if (task.pendingApprovalId || pendingApprovalExists || awaitingApprovalReq) {
    blocked = true;
    blockedReason = awaitingApprovalReq
      ? `待拍板：向 ${awaitingApprovalReq.toLabel} 索取「${awaitingApprovalReq.need}」涉及审批`
      : '越界操作待人类拍板（禁自动重试）';
  }

  // 1b. 紧急插话（写入前暂停待目标负责人确认，仅影响本卡，绝不牵连无关卡）
  const pendingUrgentMsg = (task.inbox ?? []).find(
    (m) => m.priority === 'urgent' && m.pauseBeforeNextWrite && m.deliveryState === 'delivered'
  );
  if (!blocked && pendingUrgentMsg) {
    blocked = true;
    blockedReason = `紧急插话待确认（下次相关写入前暂停 · ${pendingUrgentMsg.affectedScope ?? '接口/文件变更'}）`;
  }

  // 2. 退回达上限触发内部止损（默认 2 次防拉锯死循环；次数本身不自动打扰客户，仅改目标/预算/权限/验收条件才升级客户）
  if (!blocked && task.currentStep !== 'done') {
    if (task.stopLoss?.status === 'escalated_human') {
      blocked = true;
      blockedReason = `已升级客户拍板（${task.stopLoss.escalationCategory ?? '范围/验收变更'}）：${task.stopLoss.escalationReason ?? task.stopLoss.summary}`;
    } else if (task.stopLoss?.status === 'internal_paused') {
      blocked = true;
      blockedReason = `已触达 ${task.maxRejects} 次返工内部止损：暂停该项，由负责人联合验收人归因调方案（仅涉及变更目标/预算/权限/验收条件时升级客户）`;
    } else if (task.rejectCount >= task.maxRejects) {
      const latestReview = [...task.reviews].reverse().find((r) => !r.staleArchived);
      if (latestReview && latestReview.verdict === 'rejected' && latestReview.handoffRev >= task.handoffRev) {
        blocked = true;
        blockedReason = `已触达 ${task.maxRejects} 次返工内部止损：暂停该项，由负责人联合验收人归因调方案（仅涉及变更目标/预算/权限/验收条件时升级客户）`;
      }
    }
  }

  // 3. 当前阶段必需协件缺件阻塞（严格按 currentStep 匹配）
  const currentStepMissing = activeReqs.filter(
    (r) =>
      r.neededAtStep === task.currentStep &&
      (r.status === 'open' || r.status === 'rejected')
  );
  if (!blocked && task.currentStep !== 'done' && currentStepMissing.length > 0) {
    blocked = true;
    const first = currentStepMissing[0]!;
    if (first.status === 'rejected') {
      blockedReason = `${first.toLabel} 拒绝提交「${first.need}」`;
    } else if (currentStepMissing.length === 1) {
      blockedReason = `等 ${first.toLabel} 提交 ${first.need}`;
    } else {
      blockedReason = `等 ${first.toLabel} 提交 ${first.need} 等 ${currentStepMissing.length} 件`;
    }
  }

  // 4. 未来阶段（例如开发中提前索取的联测必需件）绝不阻塞，仅显「联测还缺 N 件」
  const futureMissing = activeReqs.filter(
    (r) =>
      r.neededAtStep !== task.currentStep &&
      (r.status === 'open' || r.status === 'rejected')
  );
  const pendingMissingCount = task.currentStep === 'done' ? 0 : futureMissing.length;
  const pendingMissingSummary =
    pendingMissingCount > 0 ? `联测还缺 ${pendingMissingCount} 件` : undefined;

  let displayStatus: StudioDisplayStatus;
  if (task.currentStep === 'done') {
    displayStatus = 'done';
  } else if (blocked) {
    displayStatus = 'blocked';
  } else if (task.currentStep === 'integration_review') {
    displayStatus = 'review';
  } else if (task.currentStep === 'developing') {
    displayStatus = 'in_progress';
  } else {
    displayStatus = 'todo';
  }

  return {
    ...task,
    displayStatus,
    blocked,
    blockedReason,
    pendingMissingCount,
    pendingMissingSummary,
  };
}

export interface StudioClosureCheckResult {
  ready: boolean;
  comboDigest: string;
  mismatches: Array<{
    taskId: string;
    taskTitle: string;
    ownerRunId: string;
    ownerLabel: string;
    upstreamTaskId: string;
    upstreamTitle: string;
    expectedRev: number;
    actualRev: number;
    reason: string;
  }>;
  missingRequests: Array<{
    taskId: string;
    taskTitle: string;
    requestId: string;
    toLabel: string;
    need: string;
  }>;
  undeliveredTasks: Array<{ taskId: string; title: string; ownerLabel: string }>;
  unapprovedTasks: Array<{ taskId: string; title: string; ownerLabel: string }>;
  blockedTasks: Array<{ taskId: string; title: string; reason: string }>;
  divergedDataTasks: Array<{ taskId: string; title: string; reason: string }>;
}

/**
 * DSH 拒权三层自动分流器（严守安全铁律：绝不默认推荐 danger-full-access）：
 * 1. `dsh_sandbox_acl`：命中 `sandbox-local: windows-acl` / Windows ACL / 目录沙箱拒写 → 引导修 ACL 或精确扩写白名单，临时提权须人类确认+限时自动收回+审计；
 * 2. `approval_offline`：命中 `approval unavailable` / `fail closed` → 审批响应器离线，引导重连审批通道；
 * 3. `tool_disabled`：命中 `enabled:false` / 工具禁用 → 工具开关关闭，非权限问题；
 * 4. `other`：未命中三层策略的一般性错误。
 */
export function classifyDshPermissionError(errorText: string): DshPermissionTriageResult {
  const raw = String(errorText ?? '').trim();

  if (/CAPABILITY_SNAPSHOT_MISMATCH|Observed capability snapshot differs|MODEL_POLICY_ROUTE_DENIED/i.test(raw)) {
    return {
      layer: 'capability_snapshot_mismatch',
      title: 'DSH 旧会话能力快照失配（MCP 工具或路由已更新）',
      cause:
        '该 DSH 会话创建于 hermes-governed 托管预设下，其会锁定建会话时的 MCP 工具列表与路由 SHA-256 快照；当全局新增或改动 MCP 工具（或修改路由）后，旧会话被保护性拒绝原地续跑，以防工具列表漂移。',
      recommendedAction:
        '请新建一个 DSH 对话（或允许讨论组自动热交接至带最新工具集的新会话）重新初始化合法快照；切勿删改或绕过 hermes-governed 策略数据库，也严禁默认开 danger-full-access。',
      allowDangerFullAccessByDefault: false,
    };
  }

  if (
    /windows[-_ ]?acl|sandbox[-_ ]?local|access\s+is\s+denied|eperm|eacces|sandbox.*deny|outside.*sandbox|readonly\s+sandbox|拒绝访问/i.test(
      raw
    )
  ) {
    return {
      layer: 'dsh_sandbox_acl',
      title: 'DSH 文件沙箱拦截（Windows ACL / 路径白名单）',
      cause: '触发了 DeepSeek Harness 本地文件沙箱（sandbox-local: windows-acl）或目标目录写保护，属于文件系统隔离层限制。',
      recommendedAction:
        '请优先修复目标目录 Windows ACL 权限或在工作区白名单中精确放行所需子目录；严禁默认切至 danger-full-access。如确需临时提权，必须由人类显式确认、设置限时自动收回（≤15 分钟）并记录审计日志。',
      allowDangerFullAccessByDefault: false,
      escalationPolicy: {
        requiresHumanConfirm: true,
        maxDurationMinutes: 15,
        requiresAuditLog: true,
      },
    };
  }

  if (
    /approval\s+unavailable|fail[\s_-]*closed|approval.*responder.*offline|no\s+approval\s+handler|审批.*不可用|审批.*离线/i.test(
      raw
    )
  ) {
    return {
      layer: 'approval_offline',
      title: '审批响应器离线（Fail-Closed 安全关闭）',
      cause: '当前未连接到可用的审批确认响应器（approval unavailable），DSH 按 fail-closed 策略主动拒权。',
      recommendedAction:
        '请先打开或重连 DeepSeek Harness 桌面端审批弹窗/工作台审批通道，待审批响应器恢复在线后重试；切勿绕过审批或放宽全局权限。',
      allowDangerFullAccessByDefault: false,
    };
  }

  if (/enabled\s*[:=]\s*false|tool\s+disabled|tools?\s+not\s+enabled|工具未启用|工具已禁用/i.test(raw)) {
    return {
      layer: 'tool_disabled',
      title: '工具开关已关闭（非权限问题）',
      cause: '当前 DSH 预设或配置中目标工具处于 enabled:false 禁用状态，并非文件权限或审批失败。',
      recommendedAction: '请检查当前 DSH 预设（Preset）的工具启用列表并按需开启该工具，无需修改 Windows ACL 或沙箱模式。',
      allowDangerFullAccessByDefault: false,
    };
  }

  return {
    layer: 'other',
    title: '常规执行错误（未命中三层权限策略）',
    cause: '该报错未命中文件沙箱 ACL、审批响应器离线或工具禁用特征，建议结合完整堆栈与会话日志排查。',
    recommendedAction: '请先核对目标路径、进程与网络状态，勿直接放宽 DSH 沙箱权限。',
    allowDangerFullAccessByDefault: false,
  };
}

export class StudioEngine {
  private clockFn: () => number;

  constructor(
    private readonly db: HubDatabase,
    private readonly rooms: DialogueRoomEngine,
    private readonly onEvents?: (events: EventRecord[]) => void,
    private readonly quotaLedger?: QuotaPoolLedger,
    clockFn?: () => number
  ) {
    this.clockFn = clockFn ?? (() => Date.now());
  }

  /** 统一时钟源：TTL 文件锁回收与组长统筹看板共享同一时钟（支持测试注入假时钟防 flaky） */
  public now(): number {
    return this.clockFn();
  }

  public setClock(fn: () => number): void {
    this.clockFn = fn;
  }

  private emit(events: EventRecord[]): void {
    if (events.length > 0) this.onEvents?.(events);
  }

  private isApprovalPending(approvalId?: string): boolean {
    if (!approvalId) return false;
    const row = this.db.db
      .prepare('SELECT status FROM approvals WHERE approval_id = ?')
      .get(approvalId) as { status?: string } | undefined;
    return row?.status === 'pending';
  }

  private hydrateTask(raw: StudioTaskRecord): StudioTaskRecord {
    const stillPending = this.isApprovalPending(raw.pendingApprovalId);
    const owner = this.rooms.getRoom(raw.roomId)?.participants.find(item => item.runId === raw.ownerRunId);
    const acceptedDefinitionChanged = raw.currentStep === 'done' && raw.acceptedDefinitionDigest &&
      raw.acceptedDefinitionDigest !== studioTaskDefinitionDigest(raw, owner);
    const cleaned: StudioTaskRecord = {
      ...raw,
      currentStep: acceptedDefinitionChanged ? 'developing' : raw.currentStep,
      pendingApprovalId: stillPending ? raw.pendingApprovalId : undefined,
      requests: raw.requests.map((r) => {
        if (r.status === 'awaiting_approval' && r.approvalId && !this.isApprovalPending(r.approvalId)) {
          const row = this.db.db
            .prepare('SELECT status FROM approvals WHERE approval_id = ?')
            .get(r.approvalId) as { status?: string } | undefined;
          if (row?.status === 'approved') {
            return { ...r, status: 'open' as const };
          }
          if (row?.status === 'denied' || row?.status === 'expired') {
            return { ...r, status: 'rejected' as const };
          }
        }
        return r;
      }),
    };
    return computeDerivedStudioTask(cleaned, stillPending);
  }

  private saveGroupInTx(group: StudioGroupRecord): void {
    this.db.db
      .prepare(
        `INSERT INTO studio_groups (group_id, room_id, title, integrator_run_id, integrator_label, status, state_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(group_id) DO UPDATE SET
           title = excluded.title,
           integrator_run_id = excluded.integrator_run_id,
           integrator_label = excluded.integrator_label,
           status = excluded.status,
           state_json = excluded.state_json,
           updated_at = excluded.updated_at`
      )
      .run(
        group.groupId,
        group.roomId,
        group.title,
        group.integratorRunId,
        group.integratorLabel,
        group.status,
        JSON.stringify(group),
        group.createdAt,
        group.updatedAt
      );
  }

  private saveTaskInTx(task: StudioTaskRecord): StudioTaskRecord {
    // Every mutation entrypoint (definition edits, reassignments and scope changes) must
    // invalidate current acceptance together with the edit, without deleting its history.
    const priorRow = this.db.db.prepare('SELECT state_json FROM studio_tasks WHERE task_id = ?')
      .get(task.taskId) as { state_json: string } | undefined;
    if (priorRow) {
      const prior = JSON.parse(String(priorRow.state_json)) as StudioTaskRecord;
      if (prior.provenance?.ownerOverride) {
        task = {
          ...task,
          ownerOverrideSuperseded: prior.ownerRunId !== task.ownerRunId ? true : prior.ownerOverrideSuperseded,
        };
      }
      if (prior.currentStep === 'done') {
        const participants = this.rooms.getRoom(task.roomId)?.participants;
        const priorDigest = studioTaskDefinitionDigest(prior, participants?.find(item => item.runId === prior.ownerRunId));
        const nextDigest = studioTaskDefinitionDigest(task, participants?.find(item => item.runId === task.ownerRunId));
        if (priorDigest !== nextDigest) {
          task = { ...task, currentStep: task.currentStep === 'done' ? 'developing' : task.currentStep,
            acceptedDefinitionDigest: prior.acceptedDefinitionDigest ?? priorDigest };
        }
      }
    }
    const derived = this.hydrateTask(task);
    this.db.db
      .prepare(
        `INSERT INTO studio_tasks (task_id, room_id, group_id, title, owner_run_id, status, current_step, handoff_rev, state_json, revision, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(task_id) DO UPDATE SET
           title = excluded.title,
           owner_run_id = excluded.owner_run_id,
           status = excluded.status,
           current_step = excluded.current_step,
           handoff_rev = excluded.handoff_rev,
           state_json = excluded.state_json,
           revision = excluded.revision,
           updated_at = excluded.updated_at`
      )
      .run(
        derived.taskId,
        derived.roomId,
        derived.groupId,
        derived.title,
        derived.ownerRunId,
        derived.displayStatus,
        derived.currentStep,
        derived.handoffRev,
        JSON.stringify(derived),
        derived.revision,
        derived.createdAt,
        derived.updatedAt
      );
    return derived;
  }

  public getGroup(groupId: string): StudioGroupRecord | undefined {
    const row = this.db.db
      .prepare('SELECT state_json FROM studio_groups WHERE group_id = ?')
      .get(groupId) as { state_json: string } | undefined;
    return row ? (JSON.parse(String(row.state_json)) as StudioGroupRecord) : undefined;
  }

  public getTask(taskId: string): StudioTaskRecord | undefined {
    const row = this.db.db
      .prepare('SELECT state_json FROM studio_tasks WHERE task_id = ?')
      .get(taskId) as { state_json: string } | undefined;
    return row ? this.hydrateTask(JSON.parse(String(row.state_json)) as StudioTaskRecord) : undefined;
  }

  public getRoomDrafts(roomId: string): StudioDivisionDraft[] {
    const room = this.rooms.getRoom(roomId);
    const frozen = room ? isRoomDiscussionFrozen(room) : false;
    return (
      this.db.db
        .prepare('SELECT state_json FROM studio_drafts WHERE room_id = ? ORDER BY created_at DESC LIMIT 20')
        .all(roomId) as Array<{ state_json: string }>
    ).map((r) => {
      const draft = JSON.parse(String(r.state_json)) as StudioDivisionDraft;
      if (draft.status === 'pending_review' && room &&
          (frozen || draft.proposalVersion !== (room.proposalVersion ?? 1) || draft.hostTerm !== (room.hostTerm ?? 1))) {
        return { ...draft, status: 'superseded' };
      }
      if (draft.status === 'pending_review' && !draft.planOrigin) {
        return { ...draft, blockedReason: draft.blockedReason ?? UNVERIFIED_STUDIO_PLAN };
      }
      return draft;
    });
  }

  public listTransferCards(roomId: string): StudioTransferCardRecord[] {
    return (
      this.db.db
        .prepare('SELECT state_json FROM studio_transfers WHERE room_id = ? ORDER BY created_at DESC LIMIT 50')
        .all(roomId) as Array<{ state_json: string }>
    ).map((r) => JSON.parse(String(r.state_json)) as StudioTransferCardRecord);
  }

  public getRoomStudio(roomId: string): {
    groups: StudioGroupRecord[];
    tasks: StudioTaskRecord[];
    drafts: StudioDivisionDraft[];
    transfers: StudioTransferCardRecord[];
    fileLeases: StudioFileLeaseRecord[];
    threads: StudioMiniThreadRecord[];
    changeCards: StudioChangeCardRecord[];
    clockNowMs: number;
    closureByGroup: Record<string, StudioClosureCheckResult>;
    conflictsByTask: Record<string, Array<{ taskId: string; title: string; ownerLabel: string; files: string[] }>>;
    summary: {
      integratedGroups: number;
      totalGroups: number;
      doneTasks: number;
      totalTasks: number;
      blockedTasks: number;
    };
  } {
    const now = this.now();
    this.sweepExpiredFileLeases(roomId);

    const groups = (
      this.db.db
        .prepare('SELECT state_json FROM studio_groups WHERE room_id = ? ORDER BY created_at DESC')
        .all(roomId) as Array<{ state_json: string }>
    ).map((r) => JSON.parse(String(r.state_json)) as StudioGroupRecord);

    const tasks = (
      this.db.db
        .prepare('SELECT state_json FROM studio_tasks WHERE room_id = ? ORDER BY created_at ASC')
        .all(roomId) as Array<{ state_json: string }>
    ).map((r) => this.hydrateTask(JSON.parse(String(r.state_json)) as StudioTaskRecord));

    const drafts = this.getRoomDrafts(roomId);
    const transfers = this.listTransferCards(roomId);
    const fileLeases = this.listFileLeases(roomId, true);
    const threads = this.listStudioThreads(roomId);
    const changeCards = this.listChangeCards(roomId);

    const closureByGroup: Record<string, StudioClosureCheckResult> = {};
    const conflictsByTask: Record<string, Array<{ taskId: string; title: string; ownerLabel: string; files: string[] }>> = {};
    for (const g of groups) {
      closureByGroup[g.groupId] = this.evaluateGroupClosure(g.groupId);
      const groupTasks = tasks.filter((t) => t.groupId === g.groupId);
      for (const [tid, peers] of computeTaskFileConflictMap(groupTasks)) {
        conflictsByTask[tid] = peers;
      }
    }

    return {
      groups,
      tasks,
      drafts,
      transfers,
      fileLeases,
      threads,
      changeCards,
      clockNowMs: now,
      closureByGroup,
      conflictsByTask,
      summary: {
        integratedGroups: groups.filter((g) => g.status === 'integrated').length,
        totalGroups: groups.length,
        doneTasks: tasks.filter((t) => t.displayStatus === 'done').length,
        totalTasks: tasks.length,
        blockedTasks: tasks.filter((t) => t.blocked).length,
      },
    };
  }

  private buildEnforcedAuthScope(owner: RoomParticipant, incoming?: Partial<StudioAuthScope>): StudioAuthScope {
    const defaults = resolveMemberDefaults(owner);
    // WorkBuddy 三阶段受控门禁：默认强制进入阶段 1（readonly_review），绝不静默放权写入或分配可写 worktree；
    // 阶段 3（isolated_auto）不能通过创建任务默认注入，必须经人工调用 setWorkBuddyTaskStage 且附带四项本地实测通过证据。
    if (owner.tool === 'workbuddy') {
      const requestedStage = incoming?.workbuddyStage;
      const workbuddyStage: WorkBuddyAccessStage =
        requestedStage === 'semi_auto_manual_cwd' ? 'semi_auto_manual_cwd' : 'readonly_review';
      const wbStage1Rule = 'WorkBuddy 阶段 1（只读评审）：默认禁止写入工作区与挂载可写 Worktree，仅可参与讨论、看 Diff 与给方案';
      const defaultCannot = defaults.defaultCannot.includes(wbStage1Rule)
        ? defaults.defaultCannot
        : [...defaults.defaultCannot, wbStage1Rule];
      if (workbuddyStage === 'readonly_review') {
        return {
          allowWrite: [],
          allowCmd: [],
          worktreePath: undefined,
          branch: undefined,
          sensitiveDataRequireApproval: incoming?.sensitiveDataRequireApproval ?? true,
          defaultCannot,
          extraCannot: incoming?.extraCannot ?? [],
          allowWriteDefault: false,
          allowCmdDefault: false,
          workbuddyStage: 'readonly_review',
        };
      }
      const allowWrite = incoming?.worktreePath
        ? [incoming.worktreePath]
        : incoming?.allowWrite ?? [];
      return {
        allowWrite,
        allowCmd: incoming?.allowCmd ?? [],
        worktreePath: incoming?.worktreePath,
        branch: incoming?.branch,
        sensitiveDataRequireApproval: incoming?.sensitiveDataRequireApproval ?? true,
        defaultCannot: defaults.defaultCannot,
        extraCannot: incoming?.extraCannot ?? [],
        allowWriteDefault: incoming?.allowWriteDefault ?? true,
        allowCmdDefault: incoming?.allowCmdDefault ?? false,
        workbuddyStage: 'semi_auto_manual_cwd',
      };
    }

    const allowWriteDefault = incoming?.allowWriteDefault ?? defaults.allowWriteDefault;
    const allowCmdDefault = incoming?.allowCmdDefault ?? defaults.allowCmdDefault;
    // 环境层默认拒绝铁律：当成员默认无写权（如 ④ 低额度轻评审），默认清空 allowWrite，任何写入均强制走审批拍板
    const allowWrite = allowWriteDefault
      ? incoming?.allowWrite ?? (owner.cwd ? [owner.cwd] : [])
      : [];
    const allowCmd = incoming?.allowCmd ?? [];
    return {
      allowWrite,
      allowCmd,
      worktreePath: incoming?.worktreePath,
      branch: incoming?.branch,
      sensitiveDataRequireApproval: incoming?.sensitiveDataRequireApproval ?? true,
      defaultCannot: defaults.defaultCannot,
      extraCannot: incoming?.extraCannot ?? [],
      allowWriteDefault,
      allowCmdDefault,
    };
  }

  private pickDistinctReviewer(
    participants: RoomParticipant[],
    ownerRunId: string,
    preferredReviewerRunId?: string
  ): RoomParticipant | undefined {
    const cleanPref = preferredReviewerRunId?.trim();
    if (cleanPref) {
      if (cleanPref === ownerRunId) {
        throw new Error('禁止自审：验收人不能与任务负责人为同一成员');
      }
      const matched = participants.find((p) => p.runId === cleanPref);
      if (matched) return matched;
    }
    return (
      participants.find((p) => p.runId !== ownerRunId && resolveMemberDefaults(p).roleKind === 'light_reviewer') ??
      participants.find((p) => p.runId !== ownerRunId)
    );
  }

  /** 在现有讨论组中点「开始协作」一键创建工作室组与初始并行任务卡 */
  public startStudioGroup(params: StudioStartInput & { tasks: [StudioStartTask, ...StudioStartTask[]] }): StudioGroupStarted;
  public startStudioGroup(params: StudioStartInput): StudioStartResult;
  public startStudioGroup(params: StudioStartInput): StudioStartResult {
    const events: EventRecord[] = [];
    const out = this.db.transaction(() => this.startStudioGroupInTx(params, events));
    const room = this.rooms.getRoom(params.roomId);
    if (this.quotaLedger && room) {
      for (const t of out.tasks) {
        if (t.currentStep !== 'developing') continue;
        const owner = room.participants.find((p) => p.runId === t.ownerRunId);
        if (owner && resolveMemberDefaults(owner).roleKind !== 'light_reviewer') {
          this.quotaLedger.reserveInFlightTask({ participant: owner, taskId: t.taskId });
        }
      }
    }
    this.emit(events);
    return out;
  }

  public startStudioGroupInTx(
    params: StudioStartInput,
    events: EventRecord[]
  ): StudioStartResult {
    const room = this.rooms.getRoom(params.roomId);
    if (!room) throw new Error(`讨论组 ${params.roomId} 不存在`);
    if (isRoomDiscussionFrozen(room)) throw new Error('讨论已停止，不能新建工作室执行组');
    if (params.tasks?.length) return this.createStudioGroupInTx(params, params.tasks, events);
    const existing = this.getRoomDrafts(room.roomId).find((draft) =>
      draft.status === 'pending_review' && draft.planOrigin && draft.proposalVersion === (room.proposalVersion ?? 1) &&
      draft.hostTerm === (room.hostTerm ?? 1)
    );
    if (existing) return { draft: existing, tasks: [] };

    const prepared = this.proposeDivisionDraftInTx({
      roomId: room.roomId,
      proposedByRunId: room.hostRunId ?? room.participants[0]?.runId ?? '',
      title: params.title,
      integratorRunId: params.integratorRunId,
    }, events);
    if (!prepared.draft) throw new Error(prepared.reason ?? MISSING_STUDIO_PLAN);
    return { draft: prepared.draft, tasks: [] };
  }

  private createStudioGroupInTx(
    params: StudioStartInput,
    taskSpecs: StudioStartTask[],
    events: EventRecord[],
  ): StudioGroupStarted {
    const room = this.rooms.getRoom(params.roomId);
    if (!room) throw new Error(`讨论组 ${params.roomId} 不存在`);

    const now = Date.now();
    const groupId = randomId('sg', 6);
    const integrator =
      room.participants.find((p) => p.runId === params.integratorRunId) ??
      room.participants.find((p) => p.runId === room.hostRunId) ??
      room.participants[0];
    if (!integrator) throw new Error('讨论组暂无成员，无法开启工作室');

    const group: StudioGroupRecord = {
      groupId,
      roomId: room.roomId,
      title: redactText((params.title?.trim() || `${room.topic} · 工作室`).slice(0, 60)),
      integratorRunId: integrator.runId,
      integratorLabel: integrator.roleLabel,
      leadRunId: integrator.runId,
      leadLabel: integrator.roleLabel,
      leadAssignedAt: now,
      leadHandoverHistory: [],
      leadDecisions: [],
      contractVersion: 1,
      status: 'active',
      integrationRunCount: 0,
      finalReportCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.saveGroupInTx(group);

    const createdTasks: StudioTaskRecord[] = [];
    for (const spec of taskSpecs) {
      const owner = room.participants.find((p) => p.runId === spec.ownerRunId);
      if (!owner) throw new Error(`成员 ${spec.ownerRunId} 不在该讨论组内`);
      if (!spec.title?.trim() || !spec.deliverable?.trim()) throw new Error('任务需要标题和交付物');
      const reviewer = this.pickDistinctReviewer(room.participants, owner.runId, spec.reviewerRunId);
      const taskId = randomId('st', 6);
      const rawTask: StudioTaskRecord = {
        taskId,
        roomId: room.roomId,
        groupId,
        title: redactText(spec.title.trim()),
        deliverable: redactText(spec.deliverable.trim()),
        executionInstruction: spec.executionInstruction ? redactText(spec.executionInstruction) : undefined,
        inputVersion: spec.inputVersion,
        acceptanceCriteria: spec.acceptanceCriteria ? redactText(spec.acceptanceCriteria) : undefined,
        taskKind: spec.taskKind ?? 'code',
        ownerRunId: owner.runId,
        ownerLabel: owner.roleLabel,
        ownerTool: owner.tool,
        ownerNodeId: owner.nodeId,
        reviewerRunId: reviewer?.runId,
        reviewerLabel: reviewer?.roleLabel,
        currentStep: spec.initialStep ?? 'developing',
        handoffRev: 0,
        rejectCount: 0,
        maxRejects: 2,
        dependsOn: Array.isArray(spec.dependsOn) ? spec.dependsOn : [],
        authScope: this.buildEnforcedAuthScope(owner, spec.authScope),
        handoffHistory: [],
        reviews: [],
        requests: [],
        inbox: [],
        timeline: [
          {
            entryId: randomId('tl', 5),
            kind: 'created',
            actorLabel: params.actorId,
            summary: `已创建任务卡，指派给 ${owner.roleLabel}${spec.authScope?.branch ? `（独立 worktree 分支 ${spec.authScope.branch}）` : ''}`,
            ts: now,
          },
        ],
        displayStatus: 'in_progress',
        blocked: false,
        pendingMissingCount: 0,
        revision: 1,
        createdAt: now,
        updatedAt: now,
      };
      createdTasks.push(this.saveTaskInTx(rawTask));
    }

    events.push(
      this.db.appendEvent({
        roomId: room.roomId,
        kind: 'system.notice',
        body: {
          notice: `工作室「${group.title}」已开启，共拆出 ${createdTasks.length} 张并行任务卡`,
          studioGroupId: groupId,
        },
        causedBy: params.actorId,
        ts: now,
      })
    );
    return { group, tasks: createdTasks };
  }

  /** 追加任务卡或改派负责人 */
  public addTask(params: {
    roomId: string;
    groupId: string;
    title: string;
    deliverable: string;
    executionInstruction?: string;
    inputVersion?: string;
    acceptanceCriteria?: string;
    ownerRunId: string;
    reviewerRunId?: string;
    taskKind?: 'code' | 'data_audit';
    dependsOn?: StudioDependencyRef[];
    authScope?: Partial<StudioAuthScope>;
    actorLabel: string;
  }): StudioTaskRecord {
    const room = this.rooms.getRoom(params.roomId);
    if (!room) throw new Error(`讨论组 ${params.roomId} 不存在`);
    const group = this.getGroup(params.groupId);
    if (!group || group.roomId !== params.roomId) throw new Error(`工作室组 ${params.groupId} 不存在`);
    const owner = room.participants.find((p) => p.runId === params.ownerRunId);
    if (!owner) throw new Error(`成员 ${params.ownerRunId} 不在该讨论组内`);
    const reviewer = params.reviewerRunId
      ? room.participants.find((p) => p.runId === params.reviewerRunId)
      : undefined;

    const now = Date.now();
    const events: EventRecord[] = [];
    const saved = this.db.transaction(() => {
      const taskId = randomId('st', 6);
      const raw: StudioTaskRecord = {
        taskId,
        roomId: params.roomId,
        groupId: params.groupId,
        title: redactText(params.title.trim()),
        deliverable: redactText(params.deliverable.trim() || '按需求交付可复现产物'),
        executionInstruction: params.executionInstruction ? redactText(params.executionInstruction) : undefined,
        inputVersion: params.inputVersion,
        acceptanceCriteria: params.acceptanceCriteria ? redactText(params.acceptanceCriteria) : undefined,
        taskKind: params.taskKind ?? 'code',
        ownerRunId: owner.runId,
        ownerLabel: owner.roleLabel,
        ownerTool: owner.tool,
        ownerNodeId: owner.nodeId,
        reviewerRunId: reviewer?.runId,
        reviewerLabel: reviewer?.roleLabel,
        currentStep: 'developing',
        handoffRev: 0,
        rejectCount: 0,
        maxRejects: 2,
        dependsOn: params.dependsOn ?? [],
        authScope: this.buildEnforcedAuthScope(owner, params.authScope),
        handoffHistory: [],
        reviews: [],
        requests: [],
        inbox: [],
        timeline: [
          {
            entryId: randomId('tl', 5),
            kind: 'created',
            actorLabel: params.actorLabel,
            summary: `新增任务卡并指派给 ${owner.roleLabel}`,
            ts: now,
          },
        ],
        displayStatus: 'in_progress',
        blocked: false,
        pendingMissingCount: 0,
        revision: 1,
        createdAt: now,
        updatedAt: now,
      };
      const out = this.saveTaskInTx(raw);
      events.push(
        this.db.appendEvent({
          roomId: params.roomId,
          taskId,
          kind: 'system.notice',
          body: { notice: `工作室新增任务卡「${out.title}」→ ${owner.roleLabel}` },
          causedBy: params.actorLabel,
          ts: now,
        })
      );
      return out;
    });
    if (this.quotaLedger && saved.currentStep === 'developing' && resolveMemberDefaults(owner).roleKind !== 'light_reviewer') {
      this.quotaLedger.reserveInFlightTask({ participant: owner, taskId: saved.taskId });
    }
    this.emit(events);
    return saved;
  }

  public reassignTask(params: {
    roomId: string;
    taskId: string;
    ownerRunId?: string;
    reviewerRunId?: string;
    allowWrite?: string[];
    actorLabel: string;
  }): StudioTaskRecord {
    const room = this.rooms.getRoom(params.roomId);
    if (!room) throw new Error(`讨论组 ${params.roomId} 不存在`);
    const task = this.getTask(params.taskId);
    if (!task || task.roomId !== params.roomId) throw new Error(`任务卡 ${params.taskId} 不存在`);

    const resolveMember = (raw?: string): RoomParticipant | undefined => {
      const key = String(raw ?? '').trim();
      if (!key) return undefined;
      return (
        room.participants.find((p) => p.runId === key) ??
        room.participants.find((p) => p.roleLabel.trim().toLowerCase() === key.toLowerCase()) ??
        room.participants.find((p) => (p.sessionTitle ?? '').trim().toLowerCase() === key.toLowerCase())
      );
    };

    const hasOwnerInput = Boolean(params.ownerRunId && params.ownerRunId.trim());
    const hasReviewerInput = Boolean(params.reviewerRunId && params.reviewerRunId.trim());
    const hasAllowWriteInput = Array.isArray(params.allowWrite);
    if (!hasOwnerInput && !hasReviewerInput && !hasAllowWriteInput) {
      throw new Error('请至少指定新负责人、新独立验收人或授权写目录中的一项');
    }

    const nextOwner = hasOwnerInput
      ? resolveMember(params.ownerRunId)
      : room.participants.find((p) => p.runId === task.ownerRunId);
    if (!nextOwner) {
      throw new Error(`目标成员 ${params.ownerRunId ?? task.ownerRunId} 不存在`);
    }
    const ownerChanged = nextOwner.runId !== task.ownerRunId;

    // 联动 1：独立验收人自动避让自审、避让离线成员，并支持显式改派验收人
    let nextReviewer: RoomParticipant | undefined;
    let reviewerAutoAdjusted = false;
    if (hasReviewerInput) {
      nextReviewer = resolveMember(params.reviewerRunId);
      if (!nextReviewer) throw new Error(`目标验收人 ${params.reviewerRunId} 不存在`);
      if (nextReviewer.runId === nextOwner.runId) {
        throw new Error('禁止自审：验收人不能与任务负责人为同一成员');
      }
    } else {
      const existingReviewer = task.reviewerRunId
        ? room.participants.find((p) => p.runId === task.reviewerRunId)
        : undefined;
      const mustReassignReviewer =
        !existingReviewer ||
        existingReviewer.runId === nextOwner.runId ||
        (ownerChanged && existingReviewer.online === false);
      if (mustReassignReviewer) {
        // 优先挑选在线且既非新负责人也非旧负责人的独立成员，避免改派后立即撞车或再派给离线席位
        nextReviewer =
          room.participants.find(
            (p) => p.runId !== nextOwner.runId && p.runId !== task.ownerRunId && p.online !== false
          ) ??
          room.participants.find((p) => p.runId !== nextOwner.runId && p.online !== false) ??
          this.pickDistinctReviewer(room.participants, nextOwner.runId);
        reviewerAutoAdjusted = Boolean(nextReviewer && nextReviewer.runId !== task.reviewerRunId);
      } else {
        nextReviewer = existingReviewer;
      }
    }
    const reviewerChanged = Boolean(nextReviewer && nextReviewer.runId !== task.reviewerRunId);

    const explicitDirs = params.allowWrite
      ? Array.from(new Set(params.allowWrite.map((d) => d.trim()).filter(Boolean)))
      : undefined;
    let nextAuthScope = task.authScope;
    let authScopeUpdated = false;
    if (ownerChanged || explicitDirs) {
      const defaults = resolveMemberDefaults(nextOwner);
      nextAuthScope = this.buildEnforcedAuthScope(nextOwner, {
        ...task.authScope,
        allowWrite: explicitDirs ?? task.authScope.allowWrite,
        allowWriteDefault: defaults.allowWriteDefault && (explicitDirs ? explicitDirs.length > 0 : task.authScope.allowWriteDefault),
        allowCmdDefault: defaults.allowCmdDefault && task.authScope.allowCmdDefault,
        allowCmd: defaults.allowCmdDefault && task.authScope.allowCmdDefault ? task.authScope.allowCmd : [],
        workbuddyStage: ownerChanged ? undefined : task.authScope.workbuddyStage,
      });
      authScopeUpdated =
        JSON.stringify(nextAuthScope.allowWrite) !== JSON.stringify(task.authScope.allowWrite) ||
        nextAuthScope.allowWriteDefault !== task.authScope.allowWriteDefault;
    }

    // 联动 3：若原卡仅因旧负责人的 allow_write 缺失阻塞，且新权限已具备可写目录，同步解除该写权阻塞
    const writeBlockedBefore = Boolean(
      task.blocked && /allow_write|授权写目录|只读|禁止直接写入/.test(task.blockedReason ?? '')
    );
    const shouldClearWriteBlock = writeBlockedBefore && nextAuthScope.allowWrite.length > 0;

    const changeParts: string[] = [];
    if (ownerChanged) {
      changeParts.push(`负责人由 ${task.ownerLabel} 改派为 ${nextOwner.roleLabel}`);
    }
    if (reviewerChanged && nextReviewer) {
      changeParts.push(
        reviewerAutoAdjusted
          ? `独立验收人自动联动调整为 ${nextReviewer.roleLabel}（防自审/避离线）`
          : `独立验收人由 ${task.reviewerLabel ?? '未指定'} 改派为 ${nextReviewer.roleLabel}`
      );
    }
    if (authScopeUpdated) {
      changeParts.push(
        nextAuthScope.allowWrite.length > 0
          ? `已联动同步授权写目录（${nextAuthScope.allowWrite.join('、')}）`
          : '已按新负责人安全策略同步为只读权限'
      );
    }
    const changeSummary = changeParts.join('；') || `已确认任务卡负责人 ${nextOwner.roleLabel}`;

    const now = Date.now();
    const events: EventRecord[] = [];
    const saved = this.db.transaction(() => {
      const updated: StudioTaskRecord = {
        ...task,
        ownerRunId: nextOwner.runId,
        ownerLabel: nextOwner.roleLabel,
        ownerTool: nextOwner.tool,
        ownerNodeId: nextOwner.nodeId,
        reviewerRunId: nextReviewer?.runId,
        reviewerLabel: nextReviewer?.roleLabel,
        authScope: nextAuthScope,
        blocked: shouldClearWriteBlock ? false : task.blocked,
        blockedReason: shouldClearWriteBlock ? undefined : task.blockedReason,
        revision: task.revision + 1,
        updatedAt: now,
        timeline: [
          ...task.timeline,
          {
            entryId: randomId('tl', 5),
            kind: 'created',
            actorLabel: params.actorLabel,
            summary: changeSummary,
            ts: now,
          },
        ],
      };
      const out = this.saveTaskInTx(updated);
      events.push(
        this.db.appendEvent({
          roomId: params.roomId,
          taskId: task.taskId,
          kind: 'system.notice',
          body: {
            studioTaskUpdated: true,
            taskId: task.taskId,
            ownerRunId: out.ownerRunId,
            reviewerRunId: out.reviewerRunId,
            allowWrite: out.authScope.allowWrite,
            notice: `任务卡「${task.title}」已联动更新：${changeSummary}`,
          },
          causedBy: params.actorLabel,
          ts: now,
        })
      );
      return out;
    });
    this.emit(events);
    return saved;
  }

  /**
   * 越界操作硬件拦截并自动写入现有 `approvals` 表（绝不自动重试，等待人类拍板）。
   */
  public guardAction(params: {
    roomId: string;
    taskId: string;
    actorId: string;
    actionType: 'write' | 'cmd';
    targetPath?: string;
    baseCwd?: string;
    argv?: string[];
  }): { allowed: boolean; reason?: string; approvalId?: string; task: StudioTaskRecord } {
    const task = this.getTask(params.taskId);
    if (!task || task.roomId !== params.roomId) throw new Error(`任务卡 ${params.taskId} 不存在`);

    let check: { ok: boolean; reason?: string };
    let actionSummary = '';
    let actionDetail = '';
    if (params.actionType === 'write') {
      const baseCwd = params.baseCwd || task.authScope.worktreePath || task.latestHandoff?.cwd || process.cwd();
      const res = validateStudioWritePath(String(params.targetPath ?? ''), baseCwd, task.authScope.allowWrite);
      check = { ok: res.ok, reason: res.reason };
      actionSummary = `工作室越界写文件审批：${params.targetPath}`;
      actionDetail = JSON.stringify({ taskId: task.taskId, targetPath: params.targetPath, resolved: res.resolvedTarget, allowWrite: task.authScope.allowWrite });
    } else {
      check = validateStudioCommand(params.argv ?? [], task.authScope.allowCmd);
      actionSummary = `工作室越界命令审批：${(params.argv ?? []).join(' ').slice(0, 80)}`;
      actionDetail = JSON.stringify({ taskId: task.taskId, argv: params.argv ?? [], allowCmd: task.authScope.allowCmd });
    }

    if (check.ok) {
      return { allowed: true, task };
    }

    const now = Date.now();
    const events: EventRecord[] = [];
    const out = this.db.transaction(() => {
      const approvalId = this.createApprovalInTx({
        taskId: task.taskId,
        runId: task.ownerRunId,
        nodeId: task.ownerNodeId ?? 'local-win11',
        actionCategory: 'studio_scope_violation',
        actionSummary,
        actionDetail,
        workingDir: params.baseCwd ?? task.authScope.worktreePath,
        reason: check.reason ?? '超出工作室任务授权范围',
      });
      const updated: StudioTaskRecord = {
        ...task,
        pendingApprovalId: approvalId,
        revision: task.revision + 1,
        updatedAt: now,
        timeline: [
          ...task.timeline,
          {
            entryId: randomId('tl', 5),
            kind: 'approval_required',
            actorLabel: params.actorId,
            summary: `触发安全拦截（已停等人类拍板，禁自动重试）：${check.reason}`,
            refId: approvalId,
            ts: now,
          },
        ],
      };
      const saved = this.saveTaskInTx(updated);
      events.push(
        this.db.appendEvent({
          roomId: params.roomId,
          taskId: task.taskId,
          kind: 'approval.required',
          body: { approvalId, actionSummary, reason: check.reason },
          causedBy: params.actorId,
          ts: now,
        })
      );
      return { allowed: false, reason: check.reason, approvalId, task: saved };
    });
    this.emit(events);
    return out;
  }

  private createApprovalInTx(opts: {
    taskId: string;
    runId: string;
    nodeId: string;
    actionCategory: string;
    actionSummary: string;
    actionDetail: string;
    workingDir?: string;
    reason: string;
  }): string {
    const now = Date.now();
    const approvalId = randomId('appr', 6);
    const actionDigest = digestObject({
      taskId: opts.taskId,
      category: opts.actionCategory,
      detail: opts.actionDetail,
    });
    this.db.db
      .prepare(
        `INSERT INTO approvals (
           approval_id, task_id, run_id, node_id, native_request_id, lease_epoch,
           action_category, action_summary, action_detail, working_dir, reason,
           action_digest, scope, supports_task_rule, status, revision, expires_at, created_at
         ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 'once', 0, 'pending', 1, ?, ?)`
      )
      .run(
        approvalId,
        opts.taskId,
        opts.runId,
        opts.nodeId,
        `studio_${approvalId}`,
        opts.actionCategory,
        redactText(opts.actionSummary),
        redactText(opts.actionDetail),
        opts.workingDir ?? null,
        redactText(opts.reason),
        actionDigest,
        now + 15 * 60_000,
        now
      );
    return approvalId;
  }

  /**
   * 发起卡内请求：
   * - `question`：默认 @搭档 提问（永不进 depends_on、永不阻塞）
   * - `artifact_request`：结构化协件请求，required 发起即锁定不可修改；支持 `supersedesRequestId` 有向无环替换旧单
   */
  public createRequest(params: {
    roomId: string;
    taskId: string;
    kind: 'question' | 'artifact_request';
    fromRunId: string;
    fromLabel: string;
    toRunId: string;
    toLabel: string;
    need: string;
    expectedForm?: string;
    neededBy?: number;
    neededAtStep?: 'developing' | 'integration_review';
    required?: boolean;
    supersedesRequestId?: string;
  }): { request: StudioRequestRecord; task: StudioTaskRecord } {
    const task = this.getTask(params.taskId);
    if (!task || task.roomId !== params.roomId) throw new Error(`任务卡 ${params.taskId} 不存在`);
    const need = redactText(params.need.trim());
    if (!need) throw new Error('请求内容不能为空');

    const now = Date.now();
    const requestId = randomId('req', 5);
    const events: EventRecord[] = [];

    const out = this.db.transaction(() => {
      let nextRequests = [...task.requests];
      let nextDependsOn = [...task.dependsOn];
      const nextTimeline = [...task.timeline];

      // 校验有向无环替换（仅新指旧，拒绝自指、不存在、已被替换或成环）
      if (params.supersedesRequestId) {
        if (params.kind !== 'artifact_request') {
          throw new Error('仅结构化协件请求支持 supersedes 替换');
        }
        if (params.supersedesRequestId === requestId) {
          throw new Error('禁止自指替换');
        }
        const oldIdx = nextRequests.findIndex((r) => r.requestId === params.supersedesRequestId);
        if (oldIdx < 0) {
          throw new Error(`待替换的旧请求 ${params.supersedesRequestId} 不存在于该任务卡`);
        }
        const oldReq = nextRequests[oldIdx]!;
        if (oldReq.kind !== 'artifact_request') {
          throw new Error('只能替换结构化协件请求，不能替换普通提问');
        }
        if (oldReq.supersededByRequestId || oldReq.status === 'superseded') {
          throw new Error(`旧请求 ${oldReq.requestId} 已被 ${oldReq.supersededByRequestId} 替代，禁止重复或环状替换`);
        }
        // 顺链检查是否存在任何环路
        const visited = new Set<string>([requestId, oldReq.requestId]);
        let cursor = oldReq.supersedesRequestId;
        while (cursor) {
          if (visited.has(cursor)) {
            throw new Error('检测到协件替换链存在环路，已拒绝');
          }
          visited.add(cursor);
          const anc = nextRequests.find((r) => r.requestId === cursor);
          cursor = anc?.supersedesRequestId;
        }

        // 旧单留档可审计，彻底退出阻塞与依赖闭包计算
        nextRequests[oldIdx] = {
          ...oldReq,
          status: 'superseded',
          supersededByRequestId: requestId,
          updatedAt: now,
        };
        nextDependsOn = nextDependsOn.filter((d) => d.requestId !== oldReq.requestId);
        nextTimeline.push({
          entryId: randomId('tl', 5),
          kind: 'request_replaced',
          actorLabel: params.fromLabel,
          summary: `发新协件单 ${requestId} 替换旧单 ${oldReq.requestId}（旧单留档并退出阻塞计算）`,
          refId: oldReq.requestId,
          ts: now,
        });
      }

      const newReq: StudioRequestRecord = {
        requestId,
        taskId: task.taskId,
        kind: params.kind,
        fromRunId: params.fromRunId,
        fromLabel: params.fromLabel,
        toRunId: params.toRunId,
        toLabel: params.toLabel,
        need,
        expectedForm: params.expectedForm ? redactText(params.expectedForm.trim()) : undefined,
        neededBy: params.neededBy,
        neededAtStep: params.neededAtStep ?? 'integration_review',
        // 普通提问永不阻塞；必需协件在发起时即锁定不可原地修改
        required: params.kind === 'artifact_request' ? (params.required ?? true) : false,
        supersedesRequestId: params.supersedesRequestId,
        status: 'open',
        createdAt: now,
        updatedAt: now,
      };
      nextRequests.push(newReq);
      nextTimeline.push({
        entryId: randomId('tl', 5),
        kind: params.kind === 'question' ? 'question' : 'request',
        actorLabel: params.fromLabel,
        summary:
          params.kind === 'question'
            ? `@${params.toLabel} 提问：${need}`
            : `@${params.toLabel} 索取协件（${newReq.neededAtStep === 'integration_review' ? '联测阶段' : '开发阶段'}${newReq.required ? '·必需' : '·可选'}）：${need}`,
        refId: requestId,
        ts: now,
      });

      const updated: StudioTaskRecord = {
        ...task,
        requests: nextRequests,
        dependsOn: nextDependsOn,
        timeline: nextTimeline,
        revision: task.revision + 1,
        updatedAt: now,
      };
      const saved = this.saveTaskInTx(updated);
      events.push(
        this.db.appendEvent({
          roomId: params.roomId,
          taskId: task.taskId,
          kind: 'system.notice',
          body: { notice: `任务「${task.title}」发起${params.kind === 'question' ? '提问' : '协件请求'} → ${params.toLabel}` },
          causedBy: params.fromLabel,
          ts: now,
        })
      );
      return { request: newReq, task: saved };
    });

    this.emit(events);
    return out;
  }

  /**
   * 答复卡内提问或交回协件：
   * - 普通提问：只写回答进卡内时间线，绝不改主状态机（不把 DONE 打回）
   * - 已被替代的旧协件迟到交付：仅追加 lateDeliveries 留档，绝不覆盖新单、绝不进闭包、绝不触发解阻
   * - 敏感/越权协件：搭档 @ 不构成授权，走现有 `approvals` 拍板
   * - 正常交回协件：必含 cwd + relPath + contentHash + handoffRev，验真后写入 dependsOn 闭包并自动重算派生阻塞
   */
  public respondRequest(params: {
    roomId: string;
    taskId: string;
    requestId: string;
    actorRunId: string;
    actorLabel: string;
    answerText?: string;
    cwd?: string;
    relPath?: string;
    contentHash?: string;
    handoffRev?: number;
    upstreamTaskId?: string;
    reject?: boolean;
    rejectReason?: string;
    sensitiveData?: boolean;
  }): {
    task: StudioTaskRecord;
    request: StudioRequestRecord;
    archivedLate?: boolean;
    approvalId?: string;
    autoUnblocked?: boolean;
  } {
    const task = this.getTask(params.taskId);
    if (!task || task.roomId !== params.roomId) throw new Error(`任务卡 ${params.taskId} 不存在`);
    const idx = task.requests.findIndex((r) => r.requestId === params.requestId);
    if (idx < 0) throw new Error(`请求 ${params.requestId} 不存在`);
    const req = task.requests[idx]!;
    const wasBlocked = task.blocked;
    const now = Date.now();
    const events: EventRecord[] = [];

    const out = this.db.transaction(() => {
      const nextRequests = [...task.requests];
      let nextDependsOn = [...task.dependsOn];
      const nextTimeline = [...task.timeline];

      // 分支 A：普通提问（不进闭包、不改状态机）
      if (req.kind === 'question') {
        const ans = redactText(String(params.answerText ?? '').trim());
        if (!ans) throw new Error('回复提问不能为空');
        const nextReq: StudioRequestRecord = {
          ...req,
          status: 'fulfilled',
          answerText: ans,
          updatedAt: now,
        };
        nextRequests[idx] = nextReq;
        nextTimeline.push({
          entryId: randomId('tl', 5),
          kind: 'answer',
          actorLabel: params.actorLabel,
          summary: `回复 ${req.fromLabel}（${req.need}）：${ans}`,
          refId: req.requestId,
          ts: now,
        });
        const saved = this.saveTaskInTx({
          ...task,
          requests: nextRequests,
          timeline: nextTimeline,
          revision: task.revision + 1,
          updatedAt: now,
        });
        return { task: saved, request: nextReq, archivedLate: false, autoUnblocked: false };
      }

      // 分支 B：已被新单替代的旧协件迟到交付 -> 严禁覆盖/解阻/进闭包，仅留档！
      if (req.status === 'superseded' || req.supersededByRequestId) {
        const archivedReason = `该协件单已被新单 ${req.supersededByRequestId ?? ''} 替代，迟到旧样例仅留档不生效`;
        const lateEntry = {
          cwd: String(params.cwd ?? '').trim(),
          relPath: String(params.relPath ?? '').trim(),
          contentHash: String(params.contentHash ?? '').trim() || 'late_unverified',
          handoffRev: Number(params.handoffRev ?? 1),
          receivedAt: now,
          archivedReason,
        };
        const nextReq: StudioRequestRecord = {
          ...req,
          lateDeliveries: [...(req.lateDeliveries ?? []), lateEntry],
          updatedAt: now,
        };
        nextRequests[idx] = nextReq;
        nextTimeline.push({
          entryId: randomId('tl', 5),
          kind: 'late_archived',
          actorLabel: params.actorLabel,
          summary: `拦截旧协件 ${req.requestId} 迟到交付（${lateEntry.relPath || '未具名'}）：${archivedReason}`,
          refId: req.requestId,
          ts: now,
        });
        const saved = this.saveTaskInTx({
          ...task,
          requests: nextRequests,
          timeline: nextTimeline,
          revision: task.revision + 1,
          updatedAt: now,
        });
        return { task: saved, request: nextReq, archivedLate: true, autoUnblocked: false };
      }

      // 分支 C：涉敏/越权交件 -> 同事 @ 不等于授权，转 approvals 人工拍板
      if (params.sensitiveData && task.authScope.sensitiveDataRequireApproval !== false) {
        const approvalId = this.createApprovalInTx({
          taskId: task.taskId,
          runId: params.actorRunId,
          nodeId: task.ownerNodeId ?? 'local-win11',
          actionCategory: 'studio_sensitive_handoff',
          actionSummary: `工作室敏感协件交付审批：${req.need}`,
          actionDetail: JSON.stringify({
            requestId: req.requestId,
            fromLabel: req.fromLabel,
            toLabel: req.toLabel,
            relPath: params.relPath,
          }),
          workingDir: params.cwd,
          reason: '同事 @ 索取不构成敏感/生产数据授权，须人工拍板放行',
        });
        const nextReq: StudioRequestRecord = {
          ...req,
          status: 'awaiting_approval',
          approvalId,
          updatedAt: now,
        };
        nextRequests[idx] = nextReq;
        nextTimeline.push({
          entryId: randomId('tl', 5),
          kind: 'approval_required',
          actorLabel: params.actorLabel,
          summary: `交回「${req.need}」涉及敏感数据，已转人工审批 (${approvalId})`,
          refId: approvalId,
          ts: now,
        });
        const saved = this.saveTaskInTx({
          ...task,
          requests: nextRequests,
          timeline: nextTimeline,
          revision: task.revision + 1,
          updatedAt: now,
        });
        events.push(
          this.db.appendEvent({
            roomId: params.roomId,
            taskId: task.taskId,
            kind: 'approval.required',
            body: { approvalId, actionSummary: `工作室敏感协件审批：${req.need}` },
            causedBy: params.actorLabel,
            ts: now,
          })
        );
        return { task: saved, request: nextReq, approvalId, autoUnblocked: false };
      }

      // 分支 D：明确拒绝交件
      if (params.reject) {
        const reason = redactText(String(params.rejectReason ?? '对方拒绝提供该协件').trim());
        const nextReq: StudioRequestRecord = {
          ...req,
          status: 'rejected',
          answerText: reason,
          updatedAt: now,
        };
        nextRequests[idx] = nextReq;
        nextTimeline.push({
          entryId: randomId('tl', 5),
          kind: 'answer',
          actorLabel: params.actorLabel,
          summary: `拒绝提交协件「${req.need}」：${reason}`,
          refId: req.requestId,
          ts: now,
        });
        const saved = this.saveTaskInTx({
          ...task,
          requests: nextRequests,
          timeline: nextTimeline,
          revision: task.revision + 1,
          updatedAt: now,
        });
        return { task: saved, request: nextReq, autoUnblocked: false };
      }

      // 分支 E：正常合规交回协件（强制 path + contentHash + handoffRev，拒绝口头糊弄）
      const cwd = String(params.cwd ?? '').trim();
      const relPath = String(params.relPath ?? '').trim();
      let contentHash = String(params.contentHash ?? '').trim();
      const handoffRev = Number(params.handoffRev ?? 1);
      if (!cwd || !relPath) {
        throw new Error('交回必需协件必须提供有效工作目录(cwd)与相对路径(relPath)，不接受口头答复');
      }
      const fullPath = resolve(cwd, relPath);
      if (existsSync(fullPath)) {
        const realHash = sha256Hex(readFileSync(fullPath).toString('utf8'));
        if (contentHash && contentHash !== realHash) {
          throw new Error(`协件内容哈希校验失败：声明 ${contentHash.slice(0, 12)} ≠ 文件实算 ${realHash.slice(0, 12)}`);
        }
        contentHash = realHash;
      } else if (!contentHash) {
        throw new Error('文件不在当前可直读磁盘路径时，必须提供非空 contentHash 作为版本锚点');
      }
      if (!Number.isInteger(handoffRev) || handoffRev < 1) {
        throw new Error('handoffRev 必须为正整数');
      }

      const nextReq: StudioRequestRecord = {
        ...req,
        status: 'fulfilled',
        deliveredArtifact: {
          cwd,
          relPath,
          contentHash,
          handoffRev,
          deliveredAt: now,
        },
        updatedAt: now,
      };
      nextRequests[idx] = nextReq;

      // 自动纳入当前任务卡的 dependsOn 依赖闭包
      const depTaskId = params.upstreamTaskId?.trim() || req.toRunId;
      nextDependsOn = nextDependsOn.filter((d) => d.requestId !== req.requestId);
      nextDependsOn.push({
        taskId: depTaskId,
        handoffRev,
        label: req.need,
        requestId: req.requestId,
        relPath,
        contentHash,
      });

      nextTimeline.push({
        entryId: randomId('tl', 5),
        kind: 'request_fulfilled',
        actorLabel: params.actorLabel,
        summary: `已交回协件「${req.need}」：${relPath} (V${handoffRev}, hash=${contentHash.slice(0, 8)})`,
        refId: req.requestId,
        ts: now,
      });

      const saved = this.saveTaskInTx({
        ...task,
        requests: nextRequests,
        dependsOn: nextDependsOn,
        timeline: nextTimeline,
        revision: task.revision + 1,
        updatedAt: now,
      });
      const autoUnblocked = wasBlocked && !saved.blocked;
      events.push(
        this.db.appendEvent({
          roomId: params.roomId,
          taskId: task.taskId,
          kind: 'system.notice',
          body: {
            notice: `协件「${req.need}」已校验交回${autoUnblocked ? '，任务已自动解除阻塞' : ''}`,
          },
          causedBy: params.actorLabel,
          ts: now,
        })
      );
      return { task: saved, request: nextReq, archivedLate: false, autoUnblocked };
    });

    this.emit(events);
    return out;
  }

  /**
   * 显式「申请联测」阶段切换事件（M25）：
   * - 引擎把 currentStep 从 backlog/developing 切至 integration_review
   * - 立刻重新评估必需协件：若缺件，立刻转「阻塞 · 等某搭档提交某件」；若齐备，则进入「待审/待联测」
   */
  public requestIntegration(params: {
    roomId: string;
    taskId: string;
    actorLabel: string;
  }): { task: StudioTaskRecord; readyForIntegration: boolean } {
    const task = this.getTask(params.taskId);
    if (!task || task.roomId !== params.roomId) throw new Error(`任务卡 ${params.taskId} 不存在`);
    if (task.currentStep === 'done') {
      return { task, readyForIntegration: true };
    }
    const now = Date.now();
    const events: EventRecord[] = [];
    const saved = this.db.transaction(() => {
      const updated: StudioTaskRecord = {
        ...task,
        currentStep: 'integration_review',
        revision: task.revision + 1,
        updatedAt: now,
        timeline: [
          ...task.timeline,
          {
            entryId: randomId('tl', 5),
            kind: 'stage_switched',
            actorLabel: params.actorLabel,
            summary: '发起「申请联测」，引擎切换阶段并自动核对必需协件',
            ts: now,
          },
        ],
      };
      const out = this.saveTaskInTx(updated);
      events.push(
        this.db.appendEvent({
          roomId: params.roomId,
          taskId: task.taskId,
          kind: 'system.notice',
          body: {
            notice: out.blocked
              ? `任务「${task.title}」申请联测时触发阻塞：${out.blockedReason}`
              : `任务「${task.title}」必需协件已齐备，进入联测/待审阶段`,
          },
          causedBy: params.actorLabel,
          ts: now,
        })
      );
      return out;
    });
    this.emit(events);
    return { task: saved, readyForIntegration: !saved.blocked };
  }

  /**
   * 任务交付（升 handoffRev，锚定 cwd + relPath + contentHash，并仅精准通知依赖闭包内的下游任务卡）
   * 若任务已绑定独立 Worktree，则自动落实交付三重校验：
   * ① 目录白名单：cwd + relPath 必须落在绑定 worktreePath 内；
   * ② Worktree Diff / baseSha 谱系与敏感文件防外泄校验；
   * ③ 主仓 SHA-256 防串写基线复核（异常 fail-closed 保留现场，绝不自动回滚）。
   */
  public deliverTask(params: {
    roomId: string;
    taskId: string;
    actorRunId?: string;
    actorLabel: string;
    cwd: string;
    relPath: string;
    contentHash?: string;
    gitSha?: string;
    summary?: string;
    dependsOn?: StudioDependencyRef[];
    worktreePath?: string;
    branch?: string;
    submitForReview?: boolean;
    expectedHandoffRev?: number;
    enforceApprovedRole?: boolean;
    dataCheck?: StudioDataCheckMeta;
    worktreeInspection?: WorktreeInspectResult;
    primaryCheck?: PrimaryRepoVerifyResult;
  }): {
    task: StudioTaskRecord;
    notifiedDownstreamTaskIds: string[];
    approvalId?: string;
    rerunDiverged?: boolean;
  } {
    const task = this.getTask(params.taskId);
    if (!task || task.roomId !== params.roomId) throw new Error(`任务卡 ${params.taskId} 不存在`);
    if (params.enforceApprovedRole) {
      const grp = this.getGroup(task.groupId);
      if (!grp || grp.status !== 'active') {
        throw new Error('仅允许在已批准的活跃工作室计划中提交任务交付物');
      }
      if (!params.actorRunId || params.actorRunId !== task.ownerRunId) {
        throw new Error(`无权代交：仅任务指定负责人（${task.ownerLabel} / ${task.ownerRunId}）可提交本卡交付物`);
      }
    }
    if (typeof params.expectedHandoffRev === 'number' && params.expectedHandoffRev !== task.handoffRev) {
      throw new Error(`交付版本冲突：期望当前版本 V${params.expectedHandoffRev}，实际为 V${task.handoffRev}`);
    }
    if (task.stopLoss?.status === 'internal_paused') {
      throw new Error('该任务已触发返工内部止损暂停，请先由负责人联合独立验收人完成归因调方案并解除止损（或在涉及目标/预算/权限/验收变更时升级客户）');
    }
    if (task.stopLoss?.status === 'escalated_human') {
      throw new Error('该任务已升级客户拍板变更，等待客户决策后再继续交付');
    }

    // WorkBuddy 阶段 1（只读评审）硬拦截代码写入交付
    if (task.ownerTool === 'workbuddy' && (task.authScope.workbuddyStage ?? 'readonly_review') === 'readonly_review') {
      throw new Error('WorkBuddy 当前处于阶段 1（只读评审），禁止代码写入交付；如需修改代码，请先由人工切至阶段 2（半自动切目录）并绑定独立 Worktree');
    }

    const cwd = params.cwd.trim();
    const relPath = params.relPath.trim();
    if (!cwd || !relPath) throw new Error('交付必须包含工作目录(cwd)与相对路径(relPath)');

    // 0. 紧急插话写入前暂停检查：若存在未确认的紧急插话，先暂停确认，防止误写（其他无关卡照常推进）
    const pendingUrgent = (task.inbox ?? []).find(
      (m) => m.priority === 'urgent' && m.pauseBeforeNextWrite && m.deliveryState === 'delivered'
    );
    if (pendingUrgent) {
      throw new Error(
        `写入已暂停：收到来自 ${pendingUrgent.fromLabel} 的紧急插话（影响：${pendingUrgent.affectedScope ?? '契约/文件'}），请先确认已读后再继续写入`
      );
    }

    // 0b. 已绑定独立 Worktree 时的交付三重校验（fail-closed，保留现场绝不自动回滚）
    if (
      task.worktree &&
      (task.worktree.state === 'active' ||
        task.worktree.state === 'rework_reused' ||
        task.worktree.state === 'primary_tampered')
    ) {
      // 校验①：交付文件必须落在绑定 Worktree 目录内，绝不允许落回主仓
      const wtPathCheck = validateStudioWritePath(relPath, cwd, [task.worktree.worktreePath]);
      if (!wtPathCheck.ok) {
        throw new Error(
          `交付目录越界：文件不在本任务绑定的独立 Worktree（${task.worktree.worktreePath}）内，已拒绝交付以防主仓串写`
        );
      }
      // 校验②：Worktree 谱系与敏感凭据防外泄校验
      if (params.worktreeInspection) {
        if (!params.worktreeInspection.ancestorOk) {
          throw new Error('Worktree 基线谱系异常（baseSha 不是当前 HEAD 祖先），已拦截交付并保留现场待人工核查');
        }
        if (params.worktreeInspection.suspiciousSecrets.length > 0) {
          throw new Error(
            `Worktree 检测到疑似密钥/本地凭据文件（${params.worktreeInspection.suspiciousSecrets.join(', ')}），已拦截交付以防敏感信息外泄`
          );
        }
      }
      // 校验③：主仓既有脏文件 SHA-256 基线复核（异常立即落库标记 primary_tampered，保留现场绝不自动回滚）
      if (params.primaryCheck && !params.primaryCheck.ok) {
        this.recordTaskPrimaryCheck({
          roomId: params.roomId,
          taskId: params.taskId,
          check: params.primaryCheck,
          actorLabel: params.actorLabel,
        });
        throw new Error(
          `主仓防串写校验未通过，已拦截交付并完整保留现场（绝不自动回滚）：${params.primaryCheck.reason ?? '主仓存在未授权变动'}`
        );
      }
    }

    // 1. 环境层默认拒绝 + 硬件级 allow_write 防逃逸校验（allowWriteDefault=false 或白名单外均拦截并转 approvals）
    if (task.authScope.allowWriteDefault === false || task.authScope.allowWrite.length > 0) {
      const writeCheck = validateStudioWritePath(relPath, cwd, task.authScope.allowWrite);
      if (!writeCheck.ok) {
        const guarded = this.guardAction({
          roomId: params.roomId,
          taskId: params.taskId,
          actorId: params.actorLabel,
          actionType: 'write',
          targetPath: relPath,
          baseCwd: cwd,
        });
        return {
          task: guarded.task,
          notifiedDownstreamTaskIds: [],
          approvalId: guarded.approvalId,
        };
      }
    }

    // 2. 文件哈希校验（本地存在则实算 SHA-256 锚定未提交改动）
    let contentHash = (params.contentHash ?? '').trim();
    const fullPath = resolve(cwd, relPath);
    if (existsSync(fullPath)) {
      const realHash = sha256Hex(readFileSync(fullPath).toString('utf8'));
      if (contentHash && contentHash !== realHash) {
        throw new Error(`交付物哈希不匹配：声明 ${contentHash.slice(0, 12)} ≠ 实算 ${realHash.slice(0, 12)}`);
      }
      contentHash = realHash;
    } else if (!contentHash) {
      throw new Error('非本机直读文件交付时必须提供 contentHash 锚定版本');
    }

    // 3. 数据类任务可选时点校验 + 重跑分歧保护（不武断归因，标「疑似分歧·排查中」）
    let dataCheck: StudioDataCheckMeta | undefined = params.dataCheck;
    let rerunDiverged = false;
    if (task.taskKind === 'data_audit' && dataCheck) {
      const visTs = parseComparableTime(dataCheck.visibleAt);
      const cutTs = parseComparableTime(dataCheck.cutoff);
      if (Number.isFinite(visTs) && Number.isFinite(cutTs) && visTs > cutTs) {
        throw new Error(`数据可见时间 (${dataCheck.visibleAt}) 晚于截点 (${dataCheck.cutoff})，已拦截避免未来数据污染`);
      }
      const prevSameRun = task.handoffHistory.find(
        (h) =>
          h.dataCheck &&
          h.dataCheck.cutoff === dataCheck!.cutoff &&
          h.dataCheck.snapshotId === dataCheck!.snapshotId &&
          h.dataCheck.ruleVersion === dataCheck!.ruleVersion
      );
      if (prevSameRun?.dataCheck?.payloadDigest && dataCheck.payloadDigest) {
        if (prevSameRun.dataCheck.payloadDigest !== dataCheck.payloadDigest) {
          rerunDiverged = true;
          dataCheck = {
            ...dataCheck,
            rerunStatus: 'suspected_divergence',
            frozenReason: `同截点(${dataCheck.cutoff})/快照(${dataCheck.snapshotId})/规则(${dataCheck.ruleVersion})重跑结果存在分歧，状态：疑似分歧·排查中`,
          };
        } else {
          dataCheck = { ...dataCheck, rerunStatus: 'matched' };
        }
      }
    }

    const now = Date.now();
    const nextRev = task.handoffRev + 1;
    const artifact: StudioHandoffArtifact = {
      taskId: task.taskId,
      handoffRev: nextRev,
      cwd,
      relPath,
      contentHash,
      gitSha: params.gitSha?.trim() || undefined,
      summary: params.summary ? redactText(params.summary.trim()) : undefined,
      deliveredBy: params.actorLabel,
      deliveredAt: now,
      dataCheck,
    };

    const events: EventRecord[] = [];
    const out = this.db.transaction(() => {
      // 合并用户显式传入的 dependsOn（保留由协件自动写入的依赖，同时覆盖同 taskId 的版本号）
      let mergedDeps = [...task.dependsOn];
      if (Array.isArray(params.dependsOn)) {
        for (const incoming of params.dependsOn) {
          mergedDeps = mergedDeps.filter(
            (d) => !(d.taskId === incoming.taskId && (!incoming.requestId || d.requestId === incoming.requestId))
          );
          mergedDeps.push(incoming);
        }
      }

      const nextStep: StudioStep = params.submitForReview ? 'integration_review' : 'developing';
      const nextWorktree: StudioTaskWorktreeMeta | undefined = task.worktree
        ? {
            ...task.worktree,
            headSha: params.worktreeInspection?.headSha ?? params.gitSha?.trim() ?? task.worktree.headSha,
            changedFiles: params.worktreeInspection?.changedFiles ?? task.worktree.changedFiles,
            diffStat: params.worktreeInspection?.diffStat ?? task.worktree.diffStat,
            suspiciousSecrets: params.worktreeInspection?.suspiciousSecrets ?? task.worktree.suspiciousSecrets,
            lastPrimaryCheck: params.primaryCheck ? { ...params.primaryCheck, checkedAt: now } : task.worktree.lastPrimaryCheck,
            state:
              params.primaryCheck?.ok && task.worktree.state === 'primary_tampered'
                ? task.rejectCount > 0
                  ? 'rework_reused'
                  : 'active'
                : task.worktree.state,
            updatedAt: now,
          }
        : undefined;
      const updated: StudioTaskRecord = {
        ...task,
        currentStep: nextStep,
        handoffRev: nextRev,
        dependsOn: mergedDeps,
        authScope: {
          ...task.authScope,
          worktreePath: params.worktreePath ?? task.authScope.worktreePath,
          branch: params.branch ?? task.authScope.branch,
        },
        worktree: nextWorktree,
        latestHandoff: artifact,
        handoffHistory: [...task.handoffHistory, artifact],
        needsReviewNotice: undefined,
        revision: task.revision + 1,
        updatedAt: now,
        timeline: [
          ...task.timeline,
          {
            entryId: randomId('tl', 5),
            kind: 'delivered',
            actorLabel: params.actorLabel,
            summary: `提交 V${nextRev} 交付物：${relPath} (hash=${contentHash.slice(0, 8)})${artifact.summary ? ` · ${artifact.summary}` : ''}`,
            ts: now,
          },
        ],
      };
      const saved = this.saveTaskInTx(updated);

      // 精准通知依赖闭包内的下游任务（只通知依赖本任务且版本落后的负责人，绝不群广播、绝不打扰独立任务！）
      const siblingRows = this.db.db
        .prepare('SELECT state_json FROM studio_tasks WHERE group_id = ? AND task_id != ?')
        .all(task.groupId, task.taskId) as Array<{ state_json: string }>;
      const notifiedDownstreamTaskIds: string[] = [];
      for (const row of siblingRows) {
        const peer = this.hydrateTask(JSON.parse(String(row.state_json)) as StudioTaskRecord);
        const outdatedDep = peer.dependsOn.find((d) => d.taskId === task.taskId && d.handoffRev < nextRev);
        if (!outdatedDep) continue;
        notifiedDownstreamTaskIds.push(peer.taskId);
        const peerUpdated: StudioTaskRecord = {
          ...peer,
          revision: peer.revision + 1,
          updatedAt: now,
          timeline: [
            ...peer.timeline,
            {
              entryId: randomId('tl', 5),
              kind: 'upstream_changed',
              actorLabel: params.actorLabel,
              summary: `上游「${task.title}」已升级至 V${nextRev}（你当前基于 V${outdatedDep.handoffRev}）${artifact.summary ? `，变更摘要：${artifact.summary}` : ''}`,
              refId: task.taskId,
              ts: now,
            },
          ],
        };
        this.saveTaskInTx(peerUpdated);
      }

      // 若所在组原本已 INTEGRATED，新版本交付后组状态自动退回 active 等待新组合重新联测
      const grp = this.getGroup(task.groupId);
      if (grp && grp.status === 'integrated') {
        this.saveGroupInTx({
          ...grp,
          status: 'active',
          updatedAt: now,
        });
      }

      events.push(
        this.db.appendEvent({
          roomId: params.roomId,
          taskId: task.taskId,
          kind: 'system.notice',
          body: {
            notice: `任务「${task.title}」已交付 V${nextRev}${notifiedDownstreamTaskIds.length > 0 ? `，已精准提醒 ${notifiedDownstreamTaskIds.length} 个依赖任务` : ''}`,
          },
          causedBy: params.actorLabel,
          ts: now,
        })
      );

      return { task: saved, notifiedDownstreamTaskIds, rerunDiverged };
    });

    this.emit(events);
    return out;
  }

  /** 同一交付版本只有明确核对过当前任务版本，且退回后转通过或原验收定义已失效时才可复核。 */
  public canReviewTaskRevision(
    task: StudioTaskRecord,
    verdict: 'approved' | 'rejected',
    expectedTaskRevision?: number
  ): boolean {
    if (expectedTaskRevision !== undefined && expectedTaskRevision !== task.revision) return false;
    const prior = task.reviews.findLast(r => !r.staleArchived && r.handoffRev === task.handoffRev);
    if (!prior) return true;
    if (expectedTaskRevision !== task.revision) return false;
    if (prior.verdict === 'rejected') return verdict === 'approved';
    const owner = this.rooms.getRoom(task.roomId)?.participants.find(p => p.runId === task.ownerRunId);
    return task.currentStep !== 'done' && Boolean(prior.acceptedDefinitionDigest) &&
      prior.acceptedDefinitionDigest !== studioTaskDefinitionDigest(task, owner);
  }

  /**
   * 第三方复现验收（M5 / M10）：
   * - 迟到的旧版验收回执（handoffRev < task.handoffRev）只能归档，任务保持当前最新版待审，绝不提前发终报！
   * - 退回必附复现步骤，退回原负责人；达上限自动阻塞转人工拍板
   * - 通过将单卡标 DONE（默认折叠），整组仍需整合联测才 INTEGRATED
   */
  public reviewTask(params: {
    roomId: string;
    taskId: string;
    handoffRev: number;
    expectedTaskRevision?: number;
    reviewerRunId: string;
    reviewerLabel: string;
    verdict: 'approved' | 'rejected';
    reproSteps?: string;
    comment?: string;
    enforceApprovedRole?: boolean;
  }): { task: StudioTaskRecord; review: StudioReviewRecord; staleArchived: boolean } {
    const task = this.getTask(params.taskId);
    if (!task || task.roomId !== params.roomId) throw new Error(`任务卡 ${params.taskId} 不存在`);
    if (!Number.isSafeInteger(params.handoffRev) || params.handoffRev < 1 ||
        !['approved', 'rejected'].includes(params.verdict) || !params.reviewerRunId?.trim()) {
      throw new Error('请明确验收人、交付版本及通过或退回的结论');
    }
    if (task.handoffRev < 1) throw new Error('该任务尚未提交交付物，无法验收');

    // 硬性禁自审不变量：任务负责人与独立评审人绝不可为同一成员或同一原会话
    if (params.reviewerRunId === task.ownerRunId ||
        (isHumanRunId(params.reviewerRunId) && isHumanRunId(task.ownerRunId))) {
      throw new Error('禁止自审：任务负责人不能评审或验收自己负责的任务卡');
    }
    const room = this.rooms.getRoom(params.roomId);
    const ownerSeat = room?.participants.find((p) => p.runId === task.ownerRunId);
    const reviewerSeat = room?.participants.find((p) => p.runId === params.reviewerRunId);
    const ownerSessions = [ownerSeat?.sourceSessionId, ownerSeat?.actualSessionId, ownerSeat?.sessionId].filter(Boolean);
    const reviewerSessions = [reviewerSeat?.sourceSessionId, reviewerSeat?.actualSessionId, reviewerSeat?.sessionId];
    if (ownerSessions.some(id => reviewerSessions.includes(id))) {
      throw new Error('禁止自审：评审人与负责人绑定了同一原会话，无法自审');
    }
    if (params.enforceApprovedRole) {
      const grp = this.getGroup(task.groupId);
      if (!grp || grp.status !== 'active') {
        throw new Error('仅允许在已批准的活跃工作室计划中提交评审');
      }
      if (!task.reviewerRunId || params.reviewerRunId !== task.reviewerRunId) {
        throw new Error(
          `无权评审：仅已批准计划指定的独立评审人（${task.reviewerLabel ?? task.reviewerRunId ?? '未指派'}）可提交评审`
        );
      }
      if (params.handoffRev !== task.handoffRev) {
        throw new Error(`评审版本不匹配：仅允许评审当前最新交付版本 V${task.handoffRev}（收到 V${params.handoffRev}）`);
      }
    }

    const now = Date.now();
    const events: EventRecord[] = [];
    const out = this.db.transaction(() => {
      const current = this.getTask(params.taskId);
      if (!current || current.revision !== task.revision) throw new Error('任务卡已更新，请刷新后重新核对');
      if (params.handoffRev === current.handoffRev &&
          !this.canReviewTaskRevision(current, params.verdict, params.expectedTaskRevision)) {
        throw new Error('当前交付版本已有验收结论或任务已更新，请刷新后核对');
      }
      // 1. 旧版验收迟到防覆写拦截！
      if (params.handoffRev < task.handoffRev) {
        const staleReason = `V${params.handoffRev} 验收回执迟到，当前已提交 V${task.handoffRev}，仅归档不影响第 ${task.handoffRev} 版待审状态`;
        const review: StudioReviewRecord = {
          reviewId: randomId('rev', 5),
          taskId: task.taskId,
          handoffRev: params.handoffRev,
          reviewerRunId: params.reviewerRunId,
          reviewerLabel: params.reviewerLabel,
          verdict: params.verdict,
          reproSteps: params.reproSteps ? redactText(params.reproSteps.trim()) : undefined,
          comment: params.comment ? redactText(params.comment.trim()) : undefined,
          staleArchived: true,
          staleReason,
          ts: now,
        };
        const saved = this.saveTaskInTx({
          ...task,
          reviews: [...task.reviews, review],
          timeline: [
            ...task.timeline,
            {
              entryId: randomId('tl', 5),
              kind: 'late_archived',
              actorLabel: params.reviewerLabel,
              summary: `拦截旧版验收迟到：${staleReason}`,
              refId: review.reviewId,
              ts: now,
            },
          ],
          revision: task.revision + 1,
          updatedAt: now,
        });
        return { task: saved, review, staleArchived: true };
      }

      if (params.handoffRev > task.handoffRev) {
        throw new Error(`验收版本 V${params.handoffRev} 超出当前最新交付版本 V${task.handoffRev}`);
      }

      // 2. 退回：必附复现步骤
      if (params.verdict === 'rejected') {
        const reproSteps = redactText(String(params.reproSteps ?? '').trim());
        if (!reproSteps) throw new Error('验收退回必须附带可复现步骤 (reproSteps)');
        const review: StudioReviewRecord = {
          reviewId: randomId('rev', 5),
          taskId: task.taskId,
          handoffRev: params.handoffRev,
          reviewerRunId: params.reviewerRunId,
          reviewerLabel: params.reviewerLabel,
          verdict: 'rejected',
          reproSteps,
          comment: params.comment ? redactText(params.comment.trim()) : undefined,
          ts: now,
        };
        const nextRejectCount = task.rejectCount + 1;
        const hitInternalStopLoss = nextRejectCount >= task.maxRejects;
        const nextStopLoss: StudioTaskStopLossRecord | undefined = hitInternalStopLoss
          ? {
              status: 'internal_paused',
              triggeredAt: now,
              rejectCountAtTrigger: nextRejectCount,
              ownerRunId: task.ownerRunId,
              reviewerRunId: task.reviewerRunId ?? params.reviewerRunId,
              summary: `返工达 ${task.maxRejects} 次内部止损阈值：${reproSteps}`,
            }
          : task.stopLoss;
        const saved = this.saveTaskInTx({
          ...task,
          currentStep: 'developing',
          rejectCount: nextRejectCount,
          stopLoss: nextStopLoss,
          // 返工严禁重建或用 -B 冲掉原分支：显式锁定原绑定 worktree 供返工复用，完整保留历史提交与现场
          worktree: task.worktree
            ? {
                ...task.worktree,
                state: 'rework_reused',
                updatedAt: now,
              }
            : undefined,
          reviews: [...task.reviews, review],
          timeline: [
            ...task.timeline,
            {
              entryId: randomId('tl', 5),
              kind: 'review_rejected',
              actorLabel: params.reviewerLabel,
              summary: hitInternalStopLoss
                ? `验收退回 V${params.handoffRev}（累计 ${nextRejectCount} 次触发内部止损，暂停该项由负责人联合验收人归因调方案）：${reproSteps}`
                : `验收退回 V${params.handoffRev}（退回原负责人 ${task.ownerLabel}）：${reproSteps}`,
              refId: review.reviewId,
              ts: now,
            },
          ],
          revision: task.revision + 1,
          updatedAt: now,
        });
        events.push(
          this.db.appendEvent({
            roomId: params.roomId,
            taskId: task.taskId,
            kind: 'system.notice',
            body: {
              notice: hitInternalStopLoss
                ? `任务「${task.title}」V${params.handoffRev} 退回达 ${nextRejectCount} 次触发内部止损（不惊动客户，负责人联合验收人归因调方案；独立任务照常推进）`
                : `任务「${task.title}」V${params.handoffRev} 被 ${params.reviewerLabel} 退回修正`,
            },
            causedBy: params.reviewerLabel,
            ts: now,
          })
        );
        return { task: saved, review, staleArchived: false };
      }

      // 3. 通过：若当前阻塞（缺必需件或待拍板），严禁通过
      if (task.blocked) {
        throw new Error(`当前任务处于阻塞状态（${task.blockedReason}），不能直接验收通过`);
      }
      const owner = this.rooms.getRoom(task.roomId)?.participants.find(item => item.runId === task.ownerRunId);
      const acceptedDefinitionDigest = studioTaskDefinitionDigest(task, owner);
      const review: StudioReviewRecord = {
        reviewId: randomId('rev', 5),
        taskId: task.taskId,
        handoffRev: params.handoffRev,
        reviewerRunId: params.reviewerRunId,
        reviewerLabel: params.reviewerLabel,
        verdict: 'approved',
        acceptedDefinitionDigest,
        comment: params.comment ? redactText(params.comment.trim()) : undefined,
        ts: now,
      };
      const saved = this.saveTaskInTx({
        ...task,
        currentStep: 'done',
        acceptedDefinitionDigest,
        reviews: [...task.reviews, review],
        timeline: [
          ...task.timeline,
          {
            entryId: randomId('tl', 5),
            kind: 'review_approved',
            actorLabel: params.reviewerLabel,
            summary: `V${params.handoffRev} 单卡验收通过（已标 DONE 默认折叠，待整组闭包联测晋级 INTEGRATED）`,
            refId: review.reviewId,
            ts: now,
          },
        ],
        revision: task.revision + 1,
        updatedAt: now,
      });
      events.push(
        this.db.appendEvent({
          roomId: params.roomId,
          taskId: task.taskId,
          kind: 'system.notice',
          body: { notice: `任务「${task.title}」V${params.handoffRev} 单卡验收通过 (DONE)` },
          causedBy: params.reviewerLabel,
          ts: now,
        })
      );
      return { task: saved, review, staleArchived: false };
    });

    if (this.quotaLedger && !out.staleArchived && params.verdict === 'approved') {
      this.quotaLedger.releaseInFlightTask(out.task.taskId);
    }

    this.emit(events);
    return out;
  }

  /**
   * 处置内部止损（V21）：
   * - internal_resume：负责人联合验收人在已批准范围内归因调方案并解除止损（不打扰客户）；
   * - escalate_human：仅当确需变更目标/预算/权限/验收条件时显式升级客户拍板。
   */
  public resolveTaskStopLoss(params: {
    roomId: string;
    taskId: string;
    action: 'internal_resume' | 'escalate_human';
    actorRunId?: string;
    actorLabel: string;
    isHuman?: boolean;
    isMasterBrain?: boolean;
    resolutionNote?: string;
    escalationCategory?: WorkflowEscalationCategory;
    escalationReason?: string;
  }): StudioTaskRecord {
    const now = Date.now();
    const events: EventRecord[] = [];
    const saved = this.db.transaction(() => {
      const task = this.getTask(params.taskId);
      if (!task || task.roomId !== params.roomId) throw new Error(`任务卡 ${params.taskId} 不存在`);
      if (!task.stopLoss || (task.stopLoss.status !== 'internal_paused' && task.stopLoss.status !== 'escalated_human')) {
        throw new Error('该任务当前未处于内部止损或升级暂停态');
      }
      const isParticipantAuthorized =
        Boolean(params.isHuman) ||
        Boolean(params.isMasterBrain) ||
        (Boolean(params.actorRunId) && (params.actorRunId === task.ownerRunId || params.actorRunId === task.reviewerRunId));
      if (!isParticipantAuthorized) {
        throw new Error('仅任务负责人、独立验收人、主脑或人类操作者可处置该项止损');
      }

      if (params.action === 'internal_resume') {
        const note = redactText(String(params.resolutionNote ?? '').trim());
        if (!note) throw new Error('内部归因恢复必须填写归因结论与调整方案 (resolutionNote)');
        const nextStopLoss: StudioTaskStopLossRecord = {
          ...task.stopLoss,
          status: 'internal_resumed',
          resolutionNote: note,
          resolvedAt: now,
          resolvedBy: params.actorLabel,
        };
        // 主脑自动调解一次只放行 +1 轮返工（第 3 次仍退回则立即升级人类拍板）；人类/双方手工调解保留 +2 余裕
        const nextMaxRejects = params.isMasterBrain
          ? Math.max(task.maxRejects, task.rejectCount + 1)
          : Math.max(task.maxRejects, task.rejectCount + 2);
        const out = this.saveTaskInTx({
          ...task,
          maxRejects: nextMaxRejects,
          stopLoss: nextStopLoss,
          timeline: [
            ...task.timeline,
            {
              entryId: randomId('tl', 5),
              kind: 'stage_switched',
              actorLabel: params.actorLabel,
              summary: `${params.isMasterBrain ? '主脑自动调解止损并恢复执行' : '内部止损归因完成并恢复执行（不打扰客户）'}：${note}`,
              ts: now,
            },
          ],
          revision: task.revision + 1,
          updatedAt: now,
        });
        events.push(
          this.db.appendEvent({
            roomId: params.roomId,
            taskId: task.taskId,
            kind: 'system.notice',
            body: { notice: `任务「${task.title}」已${params.isMasterBrain ? '由主脑调解' : '完成内部归因'}恢复执行：${note}` },
            causedBy: params.actorLabel,
            ts: now,
          })
        );
        return out;
      }

      const validCats: WorkflowEscalationCategory[] = ['goal', 'budget', 'permissions', 'acceptance_criteria'];
      if (!params.escalationCategory || !validCats.includes(params.escalationCategory)) {
        throw new Error('升级客户拍板必须明确指明变更类别：goal / budget / permissions / acceptance_criteria');
      }
      const escReason = redactText(String(params.escalationReason ?? '').trim());
      if (!escReason) throw new Error('升级客户拍板必须填写具体取舍说明 (escalationReason)');
      const nextStopLoss: StudioTaskStopLossRecord = {
        ...task.stopLoss,
        status: 'escalated_human',
        escalationCategory: params.escalationCategory,
        escalationReason: escReason,
        resolvedAt: now,
        resolvedBy: params.actorLabel,
      };
      const out = this.saveTaskInTx({
        ...task,
        stopLoss: nextStopLoss,
        timeline: [
          ...task.timeline,
          {
            entryId: randomId('tl', 5),
            kind: 'approval_required',
            actorLabel: params.actorLabel,
            summary: `因涉及 ${params.escalationCategory} 变更升级客户拍板：${escReason}`,
            ts: now,
          },
        ],
        revision: task.revision + 1,
        updatedAt: now,
      });
      events.push(
        this.db.appendEvent({
          roomId: params.roomId,
          taskId: task.taskId,
          kind: 'system.notice',
          body: { notice: `任务「${task.title}」涉及 ${params.escalationCategory} 变更，已升级客户拍板：${escReason}` },
          causedBy: params.actorLabel,
          ts: now,
        })
      );
      return out;
    });
    this.emit(events);
    return saved;
  }

  /**
   * 通道异常 429/超时待核对登记 + 按 (taskId + handoffRev) 幂等查回执（M10）
   * 绝不清空已有表态和已交付成果，避免盲目重复执行
   */
  public recordChannelNeedsReview(params: {
    roomId: string;
    taskId: string;
    handoffRev: number;
    reason: string;
    actorLabel: string;
  }): StudioTaskRecord {
    const task = this.getTask(params.taskId);
    if (!task || task.roomId !== params.roomId) throw new Error(`任务卡 ${params.taskId} 不存在`);
    const now = Date.now();
    const receiptKey = `${task.taskId}:v${params.handoffRev}`;
    const notice = `调用失败，待核对（已保留原表态与已交付成果）：${redactText(params.reason)}`;
    const saved = this.db.transaction(() =>
      this.saveTaskInTx({
        ...task,
        needsReviewNotice: notice,
        dispatchReceipts: [
          ...(task.dispatchReceipts ?? []).filter((r) => r.receiptKey !== receiptKey),
          { receiptKey, handoffRev: params.handoffRev, status: 'needs_review', summary: notice, ts: now },
        ],
        timeline: [
          ...task.timeline,
          {
            entryId: randomId('tl', 5),
            kind: 'needs_review',
            actorLabel: params.actorLabel,
            summary: notice,
            ts: now,
          },
        ],
        revision: task.revision + 1,
        updatedAt: now,
      })
    );
    return saved;
  }

  public getDispatchReceipt(taskId: string, handoffRev?: number, requestId?: string) {
    const task = this.getTask(taskId);
    if (!task) return undefined;
    const receipts = task.dispatchReceipts ?? [];
    if (requestId) {
      const byReq = receipts.find((r) => r.requestId === requestId);
      if (byReq) return byReq;
    }
    if (typeof handoffRev === 'number') {
      return [...receipts].reverse().find((r) => r.handoffRev === handoffRev);
    }
    return receipts[receipts.length - 1];
  }

  public recordDispatchReceipt(params: {
    roomId: string;
    taskId: string;
    handoffRev: number;
    requestId?: string;
    status: 'dispatched' | 'completed' | 'needs_review' | 'failed';
    summary?: string;
  }): StudioTaskRecord {
    const events: EventRecord[] = [];
    const task = this.db.transaction(() => this.recordDispatchReceiptInTx(params, events));
    this.emit(events);
    return task;
  }

  public recordDispatchReceiptInTx(params: {
    roomId: string;
    taskId: string;
    handoffRev: number;
    requestId?: string;
    status: 'dispatched' | 'completed' | 'needs_review' | 'failed';
    summary?: string;
  }, events: EventRecord[]): StudioTaskRecord {
    const task = this.getTask(params.taskId);
    if (!task || task.roomId !== params.roomId) throw new Error(`任务卡 ${params.taskId} 不存在`);
    const now = Date.now();
    const receiptKey = params.requestId || `${task.taskId}:v${params.handoffRev}`;
    const previous = (task.dispatchReceipts ?? []).find(r => (r.requestId || r.receiptKey) === receiptKey);
    if (previous?.status === 'completed' ||
      (previous?.status === params.status && previous.summary === params.summary)) return task;
    const saved = this.saveTaskInTx({
      ...task,
      dispatchReceipts: [
        ...(task.dispatchReceipts ?? []).filter((r) => (r.requestId || r.receiptKey) !== receiptKey),
        {
          receiptKey,
          requestId: params.requestId,
          handoffRev: params.handoffRev,
          status: params.status,
          summary: params.summary,
          ts: now,
        },
      ],
      revision: task.revision + 1,
      updatedAt: now,
    });
    events.push(this.db.appendEvent({
      roomId: params.roomId,
      taskId: params.taskId,
      kind: 'system.notice',
      body: { notice: `任务「${task.title}」通道回执：${params.status}`, studioTask: saved },
      causedBy: params.requestId,
      ts: now,
    }));
    return saved;
  }

  /** 主持汇总已采纳的任务点，交由人类审批。 */
  public proposeDivisionDraft(params: StudioDraftProposal) {
    const events: EventRecord[] = [];
    const result = this.db.transaction(() => this.proposeDivisionDraftInTx(params, events));
    this.emit(events);
    return result;
  }

  public proposeDivisionDraftInTx(
    params: StudioDraftProposal,
    events: EventRecord[],
  ): { ok: boolean; rejectedStaleHost?: boolean; reason?: string; draft?: StudioDivisionDraft } {
    const room = this.rooms.getRoom(params.roomId);
    if (!room) throw new Error(`讨论组 ${params.roomId} 不存在`);
    if (isRoomDiscussionFrozen(room)) return { ok: false, reason: '讨论已停止，不能生成新的分工草案' };
    const curHostTerm = room.hostTerm ?? 1;
    const curHostRunId = room.hostRunId ?? room.participants[0]?.runId;
    const proposalVersion = room.proposalVersion ?? 1;
    const maySupplyManualTasks = params.allowManualTasks ?? isHumanRunId(params.proposedByRunId);

    // 防旧主持迟到草案覆盖现主持！
    if (
      (params.hostTerm !== undefined && params.hostTerm !== curHostTerm) ||
      (params.proposedByRunId !== curHostRunId && !(maySupplyManualTasks && isHumanRunId(params.proposedByRunId)))
    ) {
      return {
        ok: false,
        rejectedStaleHost: true,
        reason: `旧主持（任期 T${params.hostTerm ?? '?'} / ${params.proposedByRunId}）的迟到分工草案已被拦截，当前主持任期为 T${curHostTerm}`,
      };
    }
    if (params.proposalVersion !== undefined && params.proposalVersion !== proposalVersion) {
      return { ok: false, reason: `分工草案基于 V${params.proposalVersion}，当前提案为 V${proposalVersion}` };
    }

    const now = Date.now();
    const proposer =
      room.participants.find((p) => p.runId === params.proposedByRunId) ??
      room.participants.find((p) => p.runId === curHostRunId) ??
      room.participants[0]!;
    const onlineMembers = room.participants.filter((p) => p.online !== false);
    const offlineCount = room.participants.length - onlineMembers.length;
    const voteSummary =
      room.statusBanner ||
      `${onlineMembers.length}/${room.participants.length} 在线${offlineCount > 0 ? `，${offlineCount} 人待回应` : ''}`;

    const integrator =
      room.participants.find((p) => p.runId === params.integratorRunId) ??
      onlineMembers.find((p) => resolveMemberDefaults(p).roleKind === 'full_executor') ??
      proposer;

    const inputTasks = params.tasks ?? [];
    const manual = maySupplyManualTasks && inputTasks.length > 0 && inputTasks.every(task => !task?.source && !task?.adoption);
    const normalized = this.normalizeDivisionTasks(room.roomId, room.participants, proposalVersion, inputTasks, manual);
    const taskSpecs = normalized.tasks;
    const blockedReason = normalized.error ??
      (!taskSpecs.length ? redactText(params.blockedReason?.trim().slice(0, 500) || MISSING_STUDIO_PLAN) : undefined);
    const planOrigin = manual ? 'human' : 'discussion';

    const draftId = randomId('draft', 6);
    const draftDigest = digestObject({
      roomId: room.roomId,
      hostTerm: curHostTerm,
      proposalVersion,
      integratorRunId: integrator.runId,
      planOrigin,
      tasks: taskSpecs,
    });

    const draft: StudioDivisionDraft = {
      draftId,
      roomId: room.roomId,
      title: redactText((params.title?.trim() || `${room.topic} · 分工草案`).slice(0, 64)),
      proposedByRunId: params.proposedByRunId,
      proposedByLabel: redactText(params.proposedByLabel || (isHumanRunId(params.proposedByRunId) ? '操作者' : proposer.roleLabel)),
      hostTerm: curHostTerm,
      proposalVersion,
      voteSummary,
      integratorRunId: integrator.runId,
      integratorLabel: integrator.roleLabel,
      tasks: taskSpecs,
      blockedReason,
      planOrigin,
      draftDigest,
      status: 'pending_review',
      createdAt: now,
      updatedAt: now,
    };

    // 待补的模型草案保留已有可审核的当前分工，避免无证据的回复覆盖有效计划。
    const oldPending = this.getRoomDrafts(room.roomId).filter(old => old.status === 'pending_review');
    const readyCurrent = oldPending.find(old => old.hostTerm === curHostTerm && old.proposalVersion === proposalVersion &&
      old.planOrigin && old.tasks.length > 0 && !old.blockedReason);
    if (blockedReason && readyCurrent) return { ok: !normalized.error, draft: readyCurrent, reason: blockedReason };
    for (const old of oldPending) {
      const sup: StudioDivisionDraft = { ...old, status: 'superseded', updatedAt: now };
      this.db.db
        .prepare('UPDATE studio_drafts SET status = ?, state_json = ?, updated_at = ? WHERE draft_id = ?')
        .run('superseded', JSON.stringify(sup), now, old.draftId);
    }
    this.db.db
      .prepare(
        `INSERT INTO studio_drafts (draft_id, room_id, host_term, draft_digest, status, approved_group_id, state_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending_review', NULL, ?, ?, ?)`
      )
      .run(draft.draftId, draft.roomId, draft.hostTerm, draft.draftDigest, JSON.stringify(draft), now, now);
    events.push(this.db.appendEvent({
      roomId: room.roomId,
      kind: 'system.notice',
      body: { notice: blockedReason ??
        `${draft.proposedByLabel} 已拟定分工草案（${draft.tasks.length} 项任务，${draft.voteSummary}），待人类审核开工` },
      causedBy: draft.proposedByRunId,
      ts: now,
    }));
    return { ok: !normalized.error, draft, reason: normalized.error };
  }

  private normalizeDivisionTasks(
    roomId: string,
    participants: RoomParticipant[],
    proposalVersion: number,
    inputs: StudioDraftTaskInput[],
    manual: boolean,
  ): { tasks: StudioDraftTaskSpec[]; error?: string } {
    if (!manual && inputs.length > MAX_STUDIO_PLAN_TASKS) {
      return { tasks: [], error: `待补分工任务：讨论草案最多 ${MAX_STUDIO_PLAN_TASKS} 项。` };
    }
    const turns = new Map<string, RoomTurnRecord>();
    if (!manual && inputs.length) {
      for (const turn of this.rooms.getTurns(roomId)) {
        turns.set(turn.turnId, turn);
        if (turn.shortId) turns.set(turn.shortId, turn);
      }
    }
    const reviewerPool = manual ? participants :
      [...participants].sort((a, b) => Number(a.online === false) - Number(b.online === false) || a.runId.localeCompare(b.runId));
    const tasks: StudioDraftTaskSpec[] = [];
    const taskKeys = new Set<string>();
    for (const [index, input] of inputs.entries()) {
      const reject = (reason: string) => ({ tasks: [], error: `待补分工任务：第 ${index + 1} 项${reason}。` });
      if (!input || typeof input.title !== 'string' || !input.title.trim() ||
          typeof input.deliverable !== 'string' || !input.deliverable.trim()) {
        return reject('缺少标题或交付物');
      }
      let owner = participants.find(p => p.runId === input.ownerRunId && !isHumanRunId(p.runId));
      let provenance: StudioTaskProvenance | undefined;
      let title = input.title.trim();
      let deliverable = input.deliverable.trim();
      let acceptanceCriteria = input.acceptanceCriteria;
      if (!manual) {
        const parsed = studioPlanTaskSchema.safeParse({
          title, deliverable, acceptanceCriteria, source: input.source, adoption: input.adoption,
        });
        if (!parsed.success) return reject('缺少可核验的验收条件、提议引用或采纳引用');
        ({ title, deliverable, acceptanceCriteria } = parsed.data);
        const source = studioEvidenceCitation(parsed.data.source, turns, proposalVersion);
        const adoption = studioEvidenceCitation(parsed.data.adoption, turns, proposalVersion);
        if (!source || !adoption) {
          return reject(`的提议或采纳原话无法在 V${proposalVersion} 的同房间发言中核对`);
        }
        if (!isLinkedAdoption(source.turn, adoption.turn, participants)) {
          return reject('缺少其他成员明确回复或引用原提议的同意发言');
        }
        owner = participants.find(p => p.runId === source.turn.speakerRunId && !isHumanRunId(p.runId));
        if (!owner || source.turn.nodeId !== owner.nodeId ||
            (input.ownerRunId !== undefined && input.ownerRunId !== owner.runId)) {
          return reject('的提议人、采纳人或负责人无法核对');
        }
        provenance = {
          proposalVersion,
          proposerRunId: owner.runId,
          proposerLabel: redactText(owner.roleLabel),
          source: source.citation,
          adoption: adoption.citation,
        };
      }
      if (!owner) return reject('的负责人不在该讨论组内');
      const reviewer = this.pickDistinctReviewer(reviewerPool, owner.runId, manual ? input.reviewerRunId : undefined);
      if (!manual && !reviewer) return reject('缺少独立验收人');
      const draftTaskKey = (manual && input.draftTaskKey) || `dt_${index + 1}`;
      if (taskKeys.has(draftTaskKey)) return reject('的任务编号重复');
      taskKeys.add(draftTaskKey);
      tasks.push({
        draftTaskKey,
        title: redactText(title),
        deliverable: redactText(deliverable),
        acceptanceCriteria: acceptanceCriteria ? redactText(acceptanceCriteria) : undefined,
        provenance,
        ownerRunId: owner.runId,
        ownerLabel: owner.roleLabel,
        ownerTool: owner.tool,
        reviewerRunId: reviewer?.runId,
        reviewerLabel: reviewer?.roleLabel,
        taskKind: (manual && input.taskKind) || 'code',
        initialStep: manual ? input.initialStep : undefined,
        ...(manual ? {
          executionInstruction: input.executionInstruction ? redactText(input.executionInstruction) : undefined,
          inputVersion: input.inputVersion,
          extraCannot: input.extraCannot ?? [],
          rationale: input.rationale ? redactText(input.rationale) : undefined,
          authScope: input.authScope,
        } : {}),
      });
    }
    return { tasks };
  }

  /** 共识自动挂分工草案（幂等：已有活跃工作室组或已有当前版本待审草案时绝不重复创建） */
  public ensureConsensusDivisionDraft(roomId: string): { created: boolean; draft?: StudioDivisionDraft } {
    const room = this.rooms.getRoom(roomId);
    if (!room || room.status !== 'consensus' || room.participants.length < 2 || isRoomDiscussionFrozen(room)) {
      return { created: false };
    }
    const groups = this.listGroups(roomId);
    if (groups.some((g) => g.status === 'active' && g.groupId !== room.activeGroupId)) {
      return { created: false };
    }
    const existingPending = this.getRoomDrafts(roomId).find(
      (d) => d.status === 'pending_review' && d.planOrigin && d.proposalVersion === (room.proposalVersion ?? 1) &&
        d.hostTerm === (room.hostTerm ?? 1)
    );
    if (existingPending) {
      return { created: false, draft: existingPending };
    }
    const hostRunId = room.hostRunId ?? room.participants[0]!.runId;
    const host = room.participants.find((p) => p.runId === hostRunId) ?? room.participants[0]!;
    const out = this.proposeDivisionDraft({
      roomId,
      proposedByRunId: host.runId,
      proposedByLabel: host.roleLabel,
      hostTerm: room.hostTerm ?? 1,
      title: `${room.topic} · 分工草案`,
    });
    return { created: Boolean(out.ok && out.draft), draft: out.draft };
  }

  /**
   * 人类审核「按此开工」：
   * - 支持在「2/4 同意，2 人待回应（离线）」下直接批准开工；
   * - SQLite 原子防双击 + 防旧主持迟到重派：同 draftId 或同 draftDigest 仅建 1 组、仅派 1 次！
   */
  public approveDivisionDraft(params: StudioDraftApproval): StudioDraftApprovalResult {
    const events: EventRecord[] = [];
    const txOut = this.db.transaction(() => this.approveDivisionDraftInTx(params, events));
    const room = this.rooms.getRoom(params.roomId);
    if (this.quotaLedger && room && txOut.ok && !txOut.duplicate && txOut.tasks) {
      for (const t of txOut.tasks) {
        if (t.currentStep !== 'developing') continue;
        const owner = room.participants.find((p) => p.runId === t.ownerRunId);
        if (owner && resolveMemberDefaults(owner).roleKind !== 'light_reviewer') {
          this.quotaLedger.reserveInFlightTask({ participant: owner, taskId: t.taskId });
        }
      }
    }
    this.emit(events);
    return txOut;
  }

  public approveDivisionDraftInTx(
    params: StudioDraftApproval,
    events: EventRecord[]
  ): StudioDraftApprovalResult {
    const allowLocalCommands = params.allowLocalCommands === true;
    if (allowLocalCommands && !isHumanRunId(params.approvedBy)) {
      return { ok: false, reason: '本地命令仅能由操作者在批准分工时确认' };
    }
    const room = this.rooms.getRoom(params.roomId);
    if (!room) throw new Error(`讨论组 ${params.roomId} 不存在`);
    const curHostTerm = room.hostTerm ?? 1;
    if (typeof params.expectedHostTerm === 'number' && params.expectedHostTerm < curHostTerm) {
      return {
        ok: false,
        rejectedStaleHost: true,
        reason: `旧主持任期 T${params.expectedHostTerm} 回执迟到，当前任期为 T${curHostTerm}，已拦截防止重派`,
      };
    }

    const lockedRow = this.db.db
      .prepare('SELECT state_json FROM studio_drafts WHERE draft_id = ? AND room_id = ?')
      .get(params.draftId, params.roomId) as { state_json: string } | undefined;
    if (!lockedRow) throw new Error(`分工草案 ${params.draftId} 不存在`);
    const now = Date.now();
    const draft = JSON.parse(String(lockedRow.state_json)) as StudioDivisionDraft;

    if (draft.hostTerm < curHostTerm) {
      return {
        ok: false,
        rejectedStaleHost: true,
        reason: `该草案属于过期主持任期 T${draft.hostTerm}（当前 T${curHostTerm}），已拦截防重派`,
      };
    }

    const overrides = studioDraftOverrides.safeParse(params.taskOverrides === undefined ? [] : params.taskOverrides);
    if (!overrides.success) return { ok: false, draft, reason: '分工改派参数格式不合规。' };
    const overrideMap = new Map(overrides.data.map(override => [override.draftTaskKey, override]));
    if (overrideMap.size !== overrides.data.length ||
        [...overrideMap.keys()].some(key => !draft.tasks.some(spec => spec.draftTaskKey === key))) {
      return { ok: false, draft, reason: '改派任务编号重复或不在当前草案内。' };
    }

    // 幂等检查 1：本 draftId 已批准
    if (draft.status === 'approved' && draft.approvedGroupId) {
      return this.reuseDivisionDraftApprovalInTx(draft, draft, overrides.data, params.approvedBy, now, params.allowLocalCommands);
    }
    if (isRoomDiscussionFrozen(room)) return { ok: false, draft, reason: '讨论已停止，不能批准新的分工草案' };

    const proposalVersion = room.proposalVersion ?? 1;
    if (draft.status !== 'pending_review' || draft.proposalVersion !== proposalVersion) {
      return { ok: false, draft, reason: '分工草案已被替换或提案版本已变更，请刷新后重新核对。' };
    }
    if (draft.blockedReason || !draft.tasks.length) {
      return { ok: false, draft, reason: draft.blockedReason ?? MISSING_STUDIO_PLAN };
    }
    if (draft.planOrigin !== 'human' &&
        draft.tasks.some(task => !task.provenance || task.provenance.proposalVersion !== proposalVersion ||
          task.provenance.proposerRunId !== task.ownerRunId)) {
      return { ok: false, draft, reason: UNVERIFIED_STUDIO_PLAN };
    }

    // 幂等检查 2：相同 draftDigest 已由另一草案批准
    const sameDigestApproved = this.db.db
      .prepare(`SELECT state_json FROM studio_drafts WHERE room_id = ? AND draft_digest = ? AND status = 'approved' LIMIT 1`)
      .get(params.roomId, draft.draftDigest) as { state_json: string } | undefined;
    if (sameDigestApproved) {
      const prev = JSON.parse(String(sameDigestApproved.state_json)) as StudioDivisionDraft;
      return this.reuseDivisionDraftApprovalInTx(draft, prev, overrides.data, params.approvedBy, now, params.allowLocalCommands);
    }

    // 先检查改派和独立验收，整份草案通过后才创建工作室。
    const assignments = [];
    for (const spec of draft.tasks) {
      const override = overrideMap.get(spec.draftTaskKey);
      const ownerRunId = override?.ownerRunId ?? spec.ownerRunId;
      const owner = room.participants.find((p) => p.runId === ownerRunId && !isHumanRunId(p.runId));
      if (!owner) return { ok: false, draft, reason: `任务负责人 ${redactText(ownerRunId)} 不在该讨论组内。` };
      const preferredReviewer = spec.reviewerRunId !== owner.runId ? spec.reviewerRunId : undefined;
      const reviewer = this.pickDistinctReviewer(room.participants, owner.runId, preferredReviewer);
      if (spec.provenance && !reviewer) return { ok: false, draft, reason: '任务缺少独立验收人。' };
      const ownerOverride = owner.runId !== spec.ownerRunId ? {
        fromRunId: spec.ownerRunId,
        toRunId: owner.runId,
        approvedBy: params.approvedBy,
        rationale: redactText(override?.rationale?.trim().slice(0, 1_000) || '人工审核改派负责人'),
        ts: now,
      } : undefined;
      const provenance = spec.provenance && ownerOverride ? { ...spec.provenance, ownerOverride } : spec.provenance;
      const initialStep = (draft.planOrigin === 'human' && spec.initialStep === 'backlog') || owner.online === false
        ? 'backlog' as const
        : 'developing' as const;
      const approvedSpec: StudioDraftTaskSpec = {
        ...spec,
        ownerRunId: owner.runId,
        ownerLabel: owner.roleLabel,
        ownerTool: owner.tool,
        reviewerRunId: reviewer?.runId,
        reviewerLabel: reviewer?.roleLabel,
        extraCannot: override?.extraCannot ?? spec.extraCannot ?? [],
        ...(params.allowLocalCommands !== undefined
          ? { authScope: { ...spec.authScope, allowCmdDefault: allowLocalCommands, allowCmd: [] } }
          : {}),
        initialStep,
        provenance,
      };
      assignments.push({ spec: approvedSpec, owner, reviewer, ownerOverride });
    }
    const groupId = randomId('sg', 6);
    const group: StudioGroupRecord = {
      groupId,
      roomId: room.roomId,
      title: draft.title.replace(/分工草案$/, '工作室'),
      integratorRunId: draft.integratorRunId,
      integratorLabel: draft.integratorLabel,
      leadRunId: draft.integratorRunId,
      leadLabel: draft.integratorLabel,
      leadAssignedAt: now,
      leadHandoverHistory: [],
      leadDecisions: [],
      contractVersion: 1,
      status: 'active',
      integrationRunCount: 0,
      finalReportCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.saveGroupInTx(group);

    const createdTasks: StudioTaskRecord[] = [];
    for (const [idx, { spec, owner, reviewer, ownerOverride }] of assignments.entries()) {
      const taskId = randomId('st', 6);
      const baseCwd = owner.cwd || process.cwd();
      const slug = `wt-${groupId}-${idx + 1}`;
      const hasGitRepo = existsSync(join(baseCwd, '.git'));
      const isWorkBuddyReadonly =
        owner.tool === 'workbuddy' && (spec.authScope?.workbuddyStage ?? 'readonly_review') === 'readonly_review';
      const scope = this.buildEnforcedAuthScope(owner, {
        ...spec.authScope,
        extraCannot: spec.extraCannot,
        ...(isWorkBuddyReadonly
          ? {}
          : spec.authScope?.worktreePath
            ? {
                worktreePath: spec.authScope.worktreePath,
                branch: spec.authScope.branch ?? `studio/${slug}`,
              }
            : hasGitRepo
              ? {
                  worktreePath: join(baseCwd, '.worktrees', slug),
                  branch: spec.authScope?.branch ?? `studio/${slug}`,
                }
              : {}),
      });
      const initialStep = spec.initialStep === 'backlog' ? 'backlog' : 'developing';
      const rawTask: StudioTaskRecord = {
        taskId,
        roomId: room.roomId,
        groupId,
        title: spec.title,
        deliverable: spec.deliverable,
        executionInstruction: spec.executionInstruction,
        inputVersion: spec.inputVersion,
        acceptanceCriteria: spec.acceptanceCriteria,
        provenance: spec.provenance,
        ownerOverrideSuperseded: spec.provenance?.ownerOverride ? false : undefined,
        taskKind: spec.taskKind ?? 'code',
        ownerRunId: owner.runId,
        ownerLabel: owner.roleLabel,
        ownerTool: owner.tool,
        ownerNodeId: owner.nodeId,
        reviewerRunId: reviewer?.runId,
        reviewerLabel: reviewer?.roleLabel,
        currentStep: initialStep,
        handoffRev: 0,
        rejectCount: 0,
        maxRejects: 2,
        dependsOn: [],
        authScope: scope,
        handoffHistory: [],
        reviews: [],
        requests: [],
        inbox: [],
        timeline: [
          {
            entryId: randomId('tl', 5),
            kind: 'created',
            actorLabel: params.approvedBy,
            summary: `已批准草案 ${draft.draftId} 开工（状态：${initialStep === 'backlog' ? '未开工/待领' : '进行中'}，默认禁项 ${scope.defaultCannot?.length ?? 0} 条）`,
            detail: ownerOverride ? `改派负责人：${ownerOverride.fromRunId} → ${ownerOverride.toRunId}。理由：${ownerOverride.rationale}` : undefined,
            refId: draft.draftId,
            ts: now,
          },
        ],
        dispatchReceipts:
          initialStep === 'developing'
            ? [
                {
                  receiptKey: `${taskId}:v0`,
                  requestId: `draft_${draft.draftId}_${spec.draftTaskKey}`,
                  handoffRev: 0,
                  status: 'dispatched',
                  summary: `批准分工草案 ${draft.draftId} 首次派单`,
                  ts: now,
                },
              ]
            : [],
        displayStatus: initialStep === 'backlog' ? 'todo' : 'in_progress',
        blocked: false,
        pendingMissingCount: 0,
        revision: 1,
        createdAt: now,
        updatedAt: now,
      };
      createdTasks.push(this.saveTaskInTx(rawTask));
    }

    const approvedDraft = this.markDivisionDraftApprovedInTx(
      draft, groupId, assignments.map(({ spec }) => spec), params.approvedBy, now, allowLocalCommands,
    );

    events.push(
      this.db.appendEvent({
        roomId: room.roomId,
        kind: 'system.notice',
        body: {
          notice: `人类已批准分工草案（${draft.voteSummary}），工作室「${group.title}」正式开工（${createdTasks.length} 张任务卡）`,
          studioGroupId: groupId,
          draftId: draft.draftId,
          allowLocalCommands,
        },
        causedBy: params.approvedBy,
        ts: now,
      })
    );
    return { ok: true, duplicate: false, draft: approvedDraft, group, tasks: createdTasks };
  }

  private markDivisionDraftApprovedInTx(
    draft: StudioDivisionDraft,
    groupId: string,
    tasks: StudioDraftTaskSpec[],
    approvedBy: string,
    now: number,
    allowLocalCommands: boolean,
  ): StudioDivisionDraft {
    const approved: StudioDivisionDraft = {
      ...draft, tasks, status: 'approved', approvedGroupId: groupId, approvedBy, allowLocalCommands, approvedAt: now, updatedAt: now,
    };
    this.db.db
      .prepare('UPDATE studio_drafts SET status = ?, approved_group_id = ?, state_json = ?, updated_at = ? WHERE draft_id = ?')
      .run('approved', groupId, JSON.stringify(approved), now, draft.draftId);
    return approved;
  }

  private reuseDivisionDraftApprovalInTx(
    draft: StudioDivisionDraft,
    prior: StudioDivisionDraft,
    overrides: StudioDraftOverride[],
    approvedBy: string,
    now: number,
    allowLocalCommands: boolean | undefined,
  ): StudioDraftApprovalResult {
    const conflictsWithApprovedScope = allowLocalCommands === false && prior.tasks.some(({ authScope }) =>
      authScope?.allowCmdDefault === true || (authScope?.allowCmd?.length ?? 0) > 0);
    if (allowLocalCommands !== undefined &&
        (allowLocalCommands !== (prior.allowLocalCommands === true) || conflictsWithApprovedScope)) {
      return { ok: false, draft, reason: '该分工已按不同的本地命令权限批准，请在工作室内发起变更。' };
    }
    for (const override of overrides) {
      const spec = prior.tasks.find(task => task.draftTaskKey === override.draftTaskKey);
      const ownerRunId = spec?.provenance?.ownerOverride?.toRunId ?? spec?.ownerRunId;
      if (!spec || (override.ownerRunId !== undefined && override.ownerRunId !== ownerRunId) ||
          (override.extraCannot !== undefined &&
            digestObject([...new Set(override.extraCannot)].sort()) !== digestObject([...new Set(spec.extraCannot ?? [])].sort()))) {
        return { ok: false, draft, reason: '该分工已按另一负责人或权限限制批准，请在工作室内发起变更。' };
      }
    }
    const group = prior.approvedGroupId ? this.getGroup(prior.approvedGroupId) : undefined;
    if (!group) return { ok: false, draft, reason: '该分工的已批准工作室无法核对。' };
    const rows = this.db.db
      .prepare('SELECT state_json FROM studio_tasks WHERE group_id = ? ORDER BY created_at ASC')
      .all(group.groupId) as Array<{ state_json: string }>;
    const tasks = rows.map(row => this.hydrateTask(JSON.parse(String(row.state_json)) as StudioTaskRecord));
    if (allowLocalCommands !== undefined && tasks.some(task => allowLocalCommands
      ? task.authScope.allowCmdDefault !== true || task.authScope.allowCmd.length > 0
      : task.authScope.allowCmdDefault === true || task.authScope.allowCmd.length > 0)) {
      return { ok: false, draft, reason: '当前任务的本地命令权限已变更，请刷新后核对本任务授权，不能重放旧草案权限。' };
    }
    const approvedDraft = draft.draftId === prior.draftId ? prior :
      this.markDivisionDraftApprovedInTx(draft, group.groupId, prior.tasks,
        prior.approvedBy ?? approvedBy, now, prior.allowLocalCommands === true);
    return { ok: true, duplicate: true, draft: approvedDraft, group, tasks };
  }

  /**
   * 运行中 1 找 2 交互：
   * - 普通消息（normal）：挂入任务卡收件箱，标 deliveryState='delivered'，等待下一步读取，不打断写码；
   * - 紧急插话（urgent）：必写 affectedScope（影响的文件/接口），立标 pauseBeforeNextWrite=true，在下次相关写入前暂停确认，其他无关任务继续。
   */
  public postTaskMessage(params: {
    roomId: string;
    taskId: string;
    fromRunId: string;
    fromLabel: string;
    priority: 'normal' | 'urgent';
    content: string;
    affectedScope?: string;
    remindAfterMs?: number;
    fromReturnedMember?: boolean;
  }): { message: StudioTaskMessage; task: StudioTaskRecord } {
    const task = this.getTask(params.taskId);
    if (!task || task.roomId !== params.roomId) throw new Error(`任务卡 ${params.taskId} 不存在`);
    const content = redactText(params.content.trim());
    if (!content) throw new Error('消息正文不能为空');
    const affectedScope = params.affectedScope ? redactText(params.affectedScope.trim()) : undefined;
    if (params.priority === 'urgent' && !affectedScope) {
      throw new Error('紧急插话必须明确写明「受影响的文件或接口」(affectedScope)');
    }

    const now = Date.now();
    const msg: StudioTaskMessage = {
      messageId: randomId('smsg', 5),
      taskId: task.taskId,
      fromRunId: params.fromRunId,
      fromLabel: params.fromLabel,
      priority: params.priority,
      content,
      affectedScope,
      deliveryState: 'delivered',
      pauseBeforeNextWrite: params.priority === 'urgent',
      fromReturnedMember: params.fromReturnedMember,
      remindAfterMs: params.priority === 'normal' ? (params.remindAfterMs ?? 5 * 60_000) : undefined,
      createdAt: now,
    };

    const events: EventRecord[] = [];
    const saved = this.db.transaction(() => {
      const updated: StudioTaskRecord = {
        ...task,
        inbox: [...(task.inbox ?? []), msg],
        timeline: [
          ...task.timeline,
          {
            entryId: randomId('tl', 5),
            kind: params.priority === 'urgent' ? 'approval_required' : 'question',
            actorLabel: params.fromLabel,
            summary:
              params.priority === 'urgent'
                ? `【紧急插话·下次写入前暂停】影响 ${affectedScope}：${content}`
                : `【普通留言·已送达待下一步处理】${content}`,
            refId: msg.messageId,
            ts: now,
          },
        ],
        revision: task.revision + 1,
        updatedAt: now,
      };
      const out = this.saveTaskInTx(updated);
      events.push(
        this.db.appendEvent({
          roomId: params.roomId,
          taskId: task.taskId,
          kind: 'system.notice',
          body: {
            notice:
              params.priority === 'urgent'
                ? `任务「${task.title}」收到紧急插话（影响 ${affectedScope}），将在下次相关写入前暂停确认`
                : `任务「${task.title}」收到来自 ${params.fromLabel} 的排队消息（已送达）`,
          },
          causedBy: params.fromLabel,
          ts: now,
        })
      );
      return out;
    });
    this.emit(events);
    return { message: msg, task: saved };
  }

  /** 更新卡内消息状态：delivered -> acknowledged（解除写入暂停） -> processed（已处理完毕） */
  public updateTaskMessageState(params: {
    roomId: string;
    taskId: string;
    messageId: string;
    action: 'acknowledge' | 'process';
    actorLabel: string;
  }): { message: StudioTaskMessage; task: StudioTaskRecord } {
    const task = this.getTask(params.taskId);
    if (!task || task.roomId !== params.roomId) throw new Error(`任务卡 ${params.taskId} 不存在`);
    const inbox = [...(task.inbox ?? [])];
    const idx = inbox.findIndex((m) => m.messageId === params.messageId);
    if (idx < 0) throw new Error(`卡内消息 ${params.messageId} 不存在`);
    const cur = inbox[idx]!;
    const now = Date.now();
    const nextMsg: StudioTaskMessage =
      params.action === 'acknowledge'
        ? {
            ...cur,
            deliveryState: cur.deliveryState === 'processed' ? 'processed' : 'acknowledged',
            pauseBeforeNextWrite: false,
            acknowledgedAt: cur.acknowledgedAt ?? now,
          }
        : {
            ...cur,
            deliveryState: 'processed',
            pauseBeforeNextWrite: false,
            acknowledgedAt: cur.acknowledgedAt ?? now,
            processedAt: now,
          };
    inbox[idx] = nextMsg;
    const saved = this.db.transaction(() =>
      this.saveTaskInTx({
        ...task,
        inbox,
        timeline: [
          ...task.timeline,
          {
            entryId: randomId('tl', 5),
            kind: 'answer',
            actorLabel: params.actorLabel,
            summary:
              params.action === 'acknowledge'
                ? `已确认消息 ${cur.messageId}（解除写入暂停）`
                : `已处理完消息 ${cur.messageId}`,
            refId: cur.messageId,
            ts: now,
          },
        ],
        revision: task.revision + 1,
        updatedAt: now,
      })
    );
    return { message: nextMsg, task: saved };
  }

  /** 巡检排队超时的普通消息并提醒主持防止一直沉底（M4） */
  public checkOverdueTaskMessages(roomId: string, nowMs = Date.now()): {
    remindedMessages: Array<{ taskId: string; messageId: string; fromLabel: string; content: string }>;
  } {
    const rows = this.db.db
      .prepare('SELECT state_json FROM studio_tasks WHERE room_id = ?')
      .all(roomId) as Array<{ state_json: string }>;
    const remindedMessages: Array<{ taskId: string; messageId: string; fromLabel: string; content: string }> = [];
    const events: EventRecord[] = [];
    this.db.transaction(() => {
      for (const row of rows) {
        const task = this.hydrateTask(JSON.parse(String(row.state_json)) as StudioTaskRecord);
        const inbox = task.inbox ?? [];
        let changed = false;
        const nextInbox = inbox.map((m) => {
          const threshold = m.remindAfterMs ?? 5 * 60_000;
          if (
            m.priority === 'normal' &&
            m.deliveryState !== 'processed' &&
            !m.remindedHostAt &&
            nowMs - m.createdAt >= threshold
          ) {
            changed = true;
            remindedMessages.push({
              taskId: task.taskId,
              messageId: m.messageId,
              fromLabel: m.fromLabel,
              content: m.content,
            });
            events.push(
              this.db.appendEvent({
                roomId,
                taskId: task.taskId,
                kind: 'system.notice',
                body: {
                  notice: `提醒主持：任务「${task.title}」收到 ${m.fromLabel} 的排队消息已超时未处理（${m.content.slice(0, 60)}）`,
                },
                causedBy: 'system:inbox_sla',
                ts: nowMs,
              })
            );
            return { ...m, remindedHostAt: nowMs };
          }
          return m;
        });
        if (changed) {
          this.saveTaskInTx({ ...task, inbox: nextInbox, revision: task.revision + 1, updatedAt: nowMs });
        }
      }
    });
    this.emit(events);
    return { remindedMessages };
  }

  /**
   * 返场成员提异议规则（M8）：
   * - 未开工的任务（currentStep === 'backlog' && handoffRev === 0）：可直接修改任务单；
   * - 已开工的任务：绝不回滚！仅涉及接口契约或安全问题时走带 affectedScope 的紧急插话，否则走普通排队消息。
   */
  public submitReturnedMemberObjection(params: {
    roomId: string;
    taskId: string;
    fromRunId: string;
    fromLabel: string;
    content: string;
    isContractOrSecurity: boolean;
    affectedScope?: string;
    updatedTitle?: string;
    updatedDeliverable?: string;
  }): {
    action: 'modified_unstarted_task' | 'urgent_interrupt_queued' | 'normal_message_queued';
    rolledBack: boolean;
    task: StudioTaskRecord;
    message?: StudioTaskMessage;
  } {
    const task = this.getTask(params.taskId);
    if (!task || task.roomId !== params.roomId) throw new Error(`任务卡 ${params.taskId} 不存在`);
    const now = Date.now();

    // 1. 未开工任务 -> 允许直接修订
    if (task.currentStep === 'backlog' && task.handoffRev === 0) {
      const saved = this.db.transaction(() =>
        this.saveTaskInTx({
          ...task,
          title: params.updatedTitle?.trim() ? redactText(params.updatedTitle.trim()) : task.title,
          deliverable: params.updatedDeliverable?.trim()
            ? redactText(params.updatedDeliverable.trim())
            : task.deliverable,
          timeline: [
            ...task.timeline,
            {
              entryId: randomId('tl', 5),
              kind: 'created',
              actorLabel: params.fromLabel,
              summary: `返场成员修订未开工任务：${redactText(params.content.trim())}`,
              ts: now,
            },
          ],
          revision: task.revision + 1,
          updatedAt: now,
        })
      );
      return { action: 'modified_unstarted_task', rolledBack: false, task: saved };
    }

    // 2. 已开工任务 -> 绝不回滚！涉契约/安全走紧急插话，否则走普通排队消息
    if (params.isContractOrSecurity) {
      const res = this.postTaskMessage({
        roomId: params.roomId,
        taskId: params.taskId,
        fromRunId: params.fromRunId,
        fromLabel: params.fromLabel,
        priority: 'urgent',
        content: params.content,
        affectedScope: params.affectedScope,
        fromReturnedMember: true,
      });
      return { action: 'urgent_interrupt_queued', rolledBack: false, task: res.task, message: res.message };
    }

    const res = this.postTaskMessage({
      roomId: params.roomId,
      taskId: params.taskId,
      fromRunId: params.fromRunId,
      fromLabel: params.fromLabel,
      priority: 'normal',
      content: params.content,
      fromReturnedMember: true,
    });
    return { action: 'normal_message_queued', rolledBack: false, task: res.task, message: res.message };
  }

  /**
   * 计算整组依赖闭包一致性（M14 核心机判）：
   * 逐项核对 depends_on 中的 (taskId, handoffRev) 是否与上游当前版本一致，以及全部必需协件是否已收齐。
   */
  public evaluateGroupClosure(groupId: string): StudioClosureCheckResult {
    const rows = this.db.db
      .prepare('SELECT state_json FROM studio_tasks WHERE group_id = ? ORDER BY created_at ASC')
      .all(groupId) as Array<{ state_json: string }>;
    const tasks = rows.map((r) => this.hydrateTask(JSON.parse(String(r.state_json)) as StudioTaskRecord));
    const taskById = new Map(tasks.map((t) => [t.taskId, t]));

    const mismatches: StudioClosureCheckResult['mismatches'] = [];
    const missingRequests: StudioClosureCheckResult['missingRequests'] = [];
    const undeliveredTasks: StudioClosureCheckResult['undeliveredTasks'] = [];
    const unapprovedTasks: StudioClosureCheckResult['unapprovedTasks'] = [];
    const blockedTasks: StudioClosureCheckResult['blockedTasks'] = [];
    const divergedDataTasks: StudioClosureCheckResult['divergedDataTasks'] = [];

    for (const t of tasks) {
      if (t.handoffRev < 1 || !t.latestHandoff) {
        undeliveredTasks.push({ taskId: t.taskId, title: t.title, ownerLabel: t.ownerLabel });
      } else if (!studioTaskAccepted(t)) {
        unapprovedTasks.push({ taskId: t.taskId, title: t.title, ownerLabel: t.ownerLabel });
      }
      if (t.blocked) {
        blockedTasks.push({ taskId: t.taskId, title: t.title, reason: t.blockedReason ?? '阻塞中' });
      }
      if (t.latestHandoff?.dataCheck?.rerunStatus === 'suspected_divergence') {
        divergedDataTasks.push({
          taskId: t.taskId,
          title: t.title,
          reason: t.latestHandoff.dataCheck.frozenReason ?? '疑似分歧·排查中',
        });
      }
      for (const req of t.requests) {
        if (
          req.kind === 'artifact_request' &&
          req.required &&
          !req.supersededByRequestId &&
          req.status !== 'fulfilled'
        ) {
          missingRequests.push({
            taskId: t.taskId,
            taskTitle: t.title,
            requestId: req.requestId,
            toLabel: req.toLabel,
            need: req.need,
          });
        }
      }
      for (const dep of t.dependsOn) {
        const up = taskById.get(dep.taskId);
        if (up && up.handoffRev !== dep.handoffRev) {
          mismatches.push({
            taskId: t.taskId,
            taskTitle: t.title,
            ownerRunId: t.ownerRunId,
            ownerLabel: t.ownerLabel,
            upstreamTaskId: up.taskId,
            upstreamTitle: up.title,
            expectedRev: dep.handoffRev,
            actualRev: up.handoffRev,
            reason: `「${t.title}」仍基于「${up.title}」V${dep.handoffRev}，但上游已升至 V${up.handoffRev}，存在组合版本漂移`,
          });
        }
      }
    }

    const comboPayload = tasks.map((t) => ({
      taskId: t.taskId,
      handoffRev: t.handoffRev,
      hash: t.latestHandoff?.contentHash ?? '',
      reqs: t.requests
        .filter((r) => r.kind === 'artifact_request' && r.required && !r.supersededByRequestId)
        .map((r) => ({ id: r.requestId, rev: r.deliveredArtifact?.handoffRev ?? 0, hash: r.deliveredArtifact?.contentHash ?? '' })),
    }));
    const comboDigest = digestObject(comboPayload);

    const ready =
      tasks.length > 0 &&
      undeliveredTasks.length === 0 &&
      unapprovedTasks.length === 0 &&
      blockedTasks.length === 0 &&
      missingRequests.length === 0 &&
      mismatches.length === 0 &&
      divergedDataTasks.length === 0;

    return {
      ready,
      comboDigest,
      mismatches,
      missingRequests,
      undeliveredTasks,
      unapprovedTasks,
      blockedTasks,
      divergedDataTasks,
    };
  }

  /**
   * 整合者执行整组组合联测（M13 / M14 / M25）：
   * - 先机判依赖闭包，版本漂移/缺件/未独立验收立即拦截且不增加联测次数
   * - 同一有效版本组合已通过时幂等防重：联测仅启动一次、群内终报仅发一次！
   * - 联测通过后整组晋级 INTEGRATED，向群内写入唯一一条带任务卡链接的实测汇报卡
   */
  public runGroupIntegration(params: {
    roomId: string;
    groupId: string;
    actorRunId?: string;
    integratorLabel: string;
    testSummary: string;
    passed: boolean;
    failureDetail?: string;
    enforceApprovedRole?: boolean;
  }): {
    ok: boolean;
    alreadyIntegrated?: boolean;
    blockedByClosure?: boolean;
    closure: StudioClosureCheckResult;
    group: StudioGroupRecord;
    reportTurnId?: string;
    reportShortId?: string;
  } {
    const group = this.getGroup(params.groupId);
    if (!group || group.roomId !== params.roomId) throw new Error(`工作室组 ${params.groupId} 不存在`);

    const groupTasksAll = this.listTasks(params.roomId).filter((t) => t.groupId === group.groupId);
    if (params.enforceApprovedRole) {
      if (group.status !== 'active' && group.status !== 'integrated') {
        throw new Error('仅允许对已批准的工作室计划执行整合联测');
      }
      const allowedRoles = new Set<string>([
        group.integratorRunId,
        ...(group.leadRunId ? [group.leadRunId] : []),
        ...groupTasksAll.map((t) => t.reviewerRunId).filter((x): x is string => Boolean(x)),
      ]);
      if (!params.actorRunId || !allowedRoles.has(params.actorRunId)) {
        throw new Error(`无权执行联测结案：仅组长/整合者 (${group.integratorLabel}) 或指定评审人可提交联测结果`);
      }
    }
    // 纵深防线：核验每一张任务卡当前有效验收均满足独立互审（严禁自审）
    for (const t of groupTasksAll) {
      const latestApproved = [...t.reviews]
        .reverse()
        .find((r) => !r.staleArchived && r.handoffRev === t.handoffRev && r.verdict === 'approved');
      if (latestApproved && latestApproved.reviewerRunId === t.ownerRunId) {
        throw new Error(`禁止自审：任务卡 ${t.taskId} 的验收人与负责人为同一成员，无法结案`);
      }
    }

    const closure = this.evaluateGroupClosure(params.groupId);
    const now = Date.now();
    const events: EventRecord[] = [];

    // 1. 依赖闭包/缺件/未验收/阻塞硬拦截（绝不提前启动联测）
    if (!closure.ready) {
      const errors = [
        ...closure.mismatches.map((m) => m.reason),
        ...closure.missingRequests.map((m) => `「${m.taskTitle}」缺少必需协件：等 ${m.toLabel} 提交 ${m.need}`),
        ...closure.undeliveredTasks.map((u) => `「${u.title}」(${u.ownerLabel}) 尚未交付产物`),
        ...closure.unapprovedTasks.map((u) => `「${u.title}」(${u.ownerLabel}) 尚未完成独立互审验收`),
        ...closure.blockedTasks.map((b) => `「${b.title}」阻塞中：${b.reason}`),
        ...closure.divergedDataTasks.map((d) => `「${d.title}」${d.reason}`),
      ];
      const savedGroup = this.db.transaction(() => {
        const next: StudioGroupRecord = {
          ...group,
          status: 'active',
          lastIntegrationPassed: false,
          lastIntegrationErrors: errors,
          updatedAt: now,
        };
        this.saveGroupInTx(next);
        return next;
      });
      return {
        ok: false,
        blockedByClosure: true,
        closure,
        group: savedGroup,
      };
    }

    // 2. 幂等防重：同一有效组合已通过并已发过终报 -> 联测只启动一次，绝不重复发汇报！
    if (
      params.passed &&
      group.status === 'integrated' &&
      group.lastComboDigest === closure.comboDigest &&
      group.finalReportTurnId
    ) {
      return {
        ok: true,
        alreadyIntegrated: true,
        closure,
        group,
        reportTurnId: group.finalReportTurnId,
        reportShortId: group.finalReportShortId,
      };
    }

    // 3. 组合联测未通过（例如集成测试检出字段或行为问题）-> 不晋级、不发完工终报
    if (!params.passed) {
      const detail = redactText(params.failureDetail?.trim() || params.testSummary.trim() || '组合联测未通过');
      const savedGroup = this.db.transaction(() => {
        const next: StudioGroupRecord = {
          ...group,
          status: 'active',
          integrationRunCount: group.integrationRunCount + 1,
          lastComboDigest: closure.comboDigest,
          lastIntegrationPassed: false,
          lastIntegrationErrors: [detail],
          updatedAt: now,
        };
        this.saveGroupInTx(next);
        events.push(
          this.db.appendEvent({
            roomId: params.roomId,
            kind: 'system.notice',
            body: { notice: `工作室「${group.title}」组合联测未通过：${detail}` },
            causedBy: params.integratorLabel,
            ts: now,
          })
        );
        return next;
      });
      this.emit(events);
      return { ok: false, blockedByClosure: false, closure, group: savedGroup };
    }

    // 4. 组合联测通过！整组晋级 INTEGRATED 并在讨论组产出唯一一条带任务卡链接的实测汇报
    const roomStudioBefore = this.getRoomStudio(params.roomId);
    const groupTasks = roomStudioBefore.tasks.filter((t) => t.groupId === group.groupId);
    const totalGroups = roomStudioBefore.groups.length;
    const integratedCount =
      roomStudioBefore.groups.filter((g) => g.groupId !== group.groupId && g.status === 'integrated').length + 1;

    const nextRunCount = group.integrationRunCount + 1;
    const reportCard: RoomStudioReportCard = {
      groupId: group.groupId,
      title: group.title,
      stageLabel: 'verified_live',
      summary: redactText(params.testSummary.trim() || '全部依赖闭包校验一致且组合联测通过'),
      integratedCount,
      totalGroups,
      integrationRunCount: nextRunCount,
      comboDigest: closure.comboDigest,
      taskLinks: groupTasks.map((t) => ({
        taskId: t.taskId,
        title: t.title,
        ownerLabel: t.ownerLabel,
        ownerTool: t.ownerTool,
        handoffRev: t.handoffRev,
        status: t.displayStatus === 'done' ? 'DONE' : 'INTEGRATED',
        worktreeBranch: t.authScope.branch,
        relPath: t.latestHandoff?.relPath,
      })),
      verifiedAt: now,
    };

    const reportText = [
      `【工作室实测终报 · 实际跑通 (INTEGRATED ${integratedCount}/${totalGroups})】`,
      `结论：${reportCard.summary}`,
      `任务卡清单：${reportCard.taskLinks.map((x) => `[${x.title} V${x.handoffRev} · ${x.ownerLabel}${x.worktreeBranch ? ` · ${x.worktreeBranch}` : ''}]`).join('；')}`,
    ].join('\n');

    const turnRec = this.rooms.recordTurn({
      roomId: params.roomId,
      speakerRunId: group.integratorRunId,
      speakerLabel: `${params.integratorLabel} · 工作室整合`,
      nodeId: 'hub',
      artifactRevision: `studio:${closure.comboDigest.slice(0, 8)}`,
      content: reportText,
      evidenceRefs: reportCard.taskLinks.map((x) => x.relPath).filter((x): x is string => Boolean(x)),
      signal: 'AGREE',
      meta: {
        cardType: 'studio_report',
        studioReport: reportCard,
      },
    });

    const savedGroup = this.db.transaction(() => {
      // 同步将所有未标 done 的子卡归档收拢
      for (const t of groupTasks) {
        if (t.currentStep !== 'done') {
          this.saveTaskInTx({
            ...t,
            currentStep: 'done',
            revision: t.revision + 1,
            updatedAt: now,
          });
        }
      }
      const next: StudioGroupRecord = {
        ...group,
        status: 'integrated',
        integrationRunCount: nextRunCount,
        lastComboDigest: closure.comboDigest,
        lastIntegrationPassed: true,
        lastIntegrationErrors: [],
        finalReportTurnId: turnRec.turn.turnId,
        finalReportShortId: turnRec.turn.shortId,
        finalReportCount: group.finalReportCount + 1,
        updatedAt: now,
      };
      this.saveGroupInTx(next);
      events.push(
        this.db.appendEvent({
          roomId: params.roomId,
          kind: 'system.notice',
          body: {
            notice: `工作室「${group.title}」已实际跑通并晋级 INTEGRATED (${integratedCount}/${totalGroups})`,
            reportTurnId: turnRec.turn.turnId,
          },
          causedBy: params.integratorLabel,
          ts: now,
        })
      );
      return next;
    });

    if (this.quotaLedger) {
      for (const t of groupTasks) {
        this.quotaLedger.releaseInFlightTask(t.taskId);
      }
    }

    this.emit(events);
    return {
      ok: true,
      alreadyIntegrated: false,
      closure,
      group: savedGroup,
      reportTurnId: turnRec.turn.turnId,
      reportShortId: turnRec.turn.shortId,
    };
  }

  /**
   * 操作者一键直接确认完成交付结案（不卡形式化互审，直接收口当前执行协作并晋级交付态）：
   * - 若房间尚无工作室组，自动补建结案归档组；
   * - 将组内未结任务收拢为 done，标记 humanQuickCompleted=true + status='integrated'；
   * - 取消本群尚未发出的 queued 排队单，避免结案后迟到补发。
   */
  public quickCompleteGroup(params: {
    roomId: string;
    groupId?: string;
    actorId: string;
    actorLabel?: string;
    summary?: string;
  }): {
    ok: boolean;
    group: StudioGroupRecord;
    reportTurnId: string;
    reportShortId?: string;
  } {
    const room = this.rooms.getRoom(params.roomId);
    if (!room) throw new Error(`讨论组不存在: ${params.roomId}`);
    const actorLabel = params.actorLabel?.trim() || '你（操作者）';
    const existingGroups = this.listGroups(params.roomId);
    let group =
      (params.groupId ? existingGroups.find((g) => g.groupId === params.groupId) : undefined) ??
      (room.activeGroupId ? existingGroups.find((g) => g.groupId === room.activeGroupId) : undefined) ??
      existingGroups.find((g) => g.status === 'active') ??
      existingGroups[0];

    if (!group) {
      const events: EventRecord[] = [];
      const archive = this.db.transaction(() => this.createStudioGroupInTx({
        roomId: params.roomId,
        title: `${room.topic} · 直接交付归档`,
        actorId: params.actorId,
      }, [], events));
      this.emit(events);
      group = archive.group;
    }

    if (group.status === 'integrated' && group.humanQuickCompleted && group.finalReportTurnId) {
      return {
        ok: true,
        group,
        reportTurnId: group.finalReportTurnId,
        reportShortId: group.finalReportShortId,
      };
    }

    const now = Date.now();
    const closure = this.evaluateGroupClosure(group.groupId);
    const groupTasks = this.listTasks(params.roomId).filter((t) => t.groupId === group!.groupId);
    const allGroups = this.listGroups(params.roomId);
    const totalGroups = Math.max(1, allGroups.length);
    const integratedCount =
      allGroups.filter((g) => g.groupId !== group!.groupId && g.status === 'integrated').length + 1;
    const nextRunCount = group.integrationRunCount + 1;
    const cleanSummary = redactText(
      params.summary?.trim() || '操作者已直接确认完成本轮执行协作并一键交付结案'
    );

    const reportCard: RoomStudioReportCard = {
      groupId: group.groupId,
      title: group.title,
      stageLabel: 'verified_live',
      summary: cleanSummary,
      integratedCount,
      totalGroups,
      integrationRunCount: nextRunCount,
      comboDigest: closure.comboDigest,
      taskLinks: groupTasks.map((t) => ({
        taskId: t.taskId,
        title: t.title,
        ownerLabel: t.ownerLabel,
        ownerTool: t.ownerTool,
        handoffRev: Math.max(1, t.handoffRev),
        status: 'DONE',
        worktreeBranch: t.authScope.branch,
        relPath: t.latestHandoff?.relPath,
      })),
      verifiedAt: now,
    };

    const reportText = [
      `【交付结案 · 操作者直接确认完成 (INTEGRATED ${integratedCount}/${totalGroups})】`,
      `结论：${cleanSummary}`,
      groupTasks.length > 0
        ? `任务清单：${reportCard.taskLinks.map((x) => `[${x.title} · ${x.ownerLabel}]`).join('；')}`
        : '',
    ]
      .filter(Boolean)
      .join('\n');

    const turnRec = this.rooms.recordTurn({
      roomId: params.roomId,
      speakerRunId: params.actorId,
      speakerLabel: actorLabel,
      nodeId: 'hub',
      artifactRevision: `quick:${group.groupId.slice(-6)}`,
      content: reportText,
      evidenceRefs: reportCard.taskLinks.map((x) => x.relPath).filter((x): x is string => Boolean(x)),
      signal: 'AGREE',
      meta: {
        cardType: 'studio_report',
        studioReport: reportCard,
      },
    });

    const events: EventRecord[] = [];
    const savedGroup = this.db.transaction(() => {
      for (const t of groupTasks) {
        if (t.currentStep !== 'done' || t.blocked) {
          this.saveTaskInTx({
            ...t,
            currentStep: 'done',
            handoffRev: Math.max(1, t.handoffRev),
            blocked: false,
            blockedReason: undefined,
            timeline: [
              ...t.timeline,
              {
                entryId: randomId('tl', 5),
                kind: 'review_approved',
                actorLabel,
                summary: cleanSummary,
                ts: now,
              },
            ],
            revision: t.revision + 1,
            updatedAt: now,
          });
        }
      }
      this.db.db
        .prepare(
          `UPDATE room_relay_queue SET status='cancelled', error_reason='话题已一键确认完成交付，取消未发出排队单', updated_at=?
           WHERE room_id=? AND status='queued'`
        )
        .run(now, params.roomId);
      this.db.db
        .prepare(`UPDATE rooms SET status='consensus', updated_at=? WHERE room_id=? AND status='executing'`)
        .run(now, params.roomId);

      const next: StudioGroupRecord = {
        ...group!,
        status: 'integrated',
        integrationRunCount: nextRunCount,
        lastComboDigest: closure.comboDigest,
        lastIntegrationPassed: true,
        lastIntegrationErrors: [],
        finalReportTurnId: turnRec.turn.turnId,
        finalReportShortId: turnRec.turn.shortId,
        finalReportCount: group!.finalReportCount + 1,
        humanQuickCompleted: true,
        humanQuickCompletedAt: now,
        humanQuickCompletedBy: params.actorId,
        updatedAt: now,
      };
      this.saveGroupInTx(next);
      events.push(
        this.db.appendEvent({
          roomId: params.roomId,
          kind: 'system.notice',
          body: {
            notice: `已由操作者一键确认完成交付：「${group!.title}」`,
            reportTurnId: turnRec.turn.turnId,
          },
          causedBy: params.actorId,
          ts: now,
        })
      );
      return next;
    });

    if (this.quotaLedger) {
      for (const t of groupTasks) {
        this.quotaLedger.releaseInFlightTask(t.taskId);
      }
    }
    this.emit(events);
    return {
      ok: true,
      group: savedGroup,
      reportTurnId: turnRec.turn.turnId,
      reportShortId: turnRec.turn.shortId,
    };
  }

  private saveTransferInTx(rec: StudioTransferCardRecord): void {
    this.db.db
      .prepare(
        `INSERT INTO studio_transfers (transfer_id, room_id, status, state_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(transfer_id) DO UPDATE SET
           status = excluded.status,
           state_json = excluded.state_json,
           updated_at = excluded.updated_at`
      )
      .run(rec.transferId, rec.roomId, rec.status, JSON.stringify(rec), rec.createdAt, rec.updatedAt);
  }

  private syncTransferCardTurnMeta(roomId: string, transfer: StudioTransferCardRecord): void {
    const rows = this.db.db
      .prepare('SELECT turn_id, meta_json FROM room_turns WHERE room_id = ? AND meta_json IS NOT NULL ORDER BY ts DESC LIMIT 60')
      .all(roomId) as Array<{ turn_id: string; meta_json: string }>;
    for (const row of rows) {
      try {
        const meta = JSON.parse(String(row.meta_json)) as Record<string, unknown>;
        const tc = meta.transferCard as { transferId?: string } | undefined;
        if (meta.cardType === 'transfer_card' && tc?.transferId === transfer.transferId) {
          meta.transferCard = transfer;
          this.db.db
            .prepare('UPDATE room_turns SET meta_json = ? WHERE turn_id = ?')
            .run(JSON.stringify(meta), row.turn_id);
          break;
        }
      } catch {
        // 忽略无效 JSON
      }
    }
  }

  /**
   * 跨会话分级转交卡（支持单聊 AI 凭 `roomId` / `roomId#turnId` 查原话后回传结构化转交卡）：
   * - 已批准工作室分工范围内（目标任务已存在、归属目标成员、未完结、非新建任务）→ 自动路由至目标任务收件箱；
   * - 新建任务或超出已批准分工范围 → 落入 `approvals` 审批表，等待人类在群内或审批队列一键批准放行。
   */
  public createTransferCard(params: {
    roomId: string;
    refTurnId?: string;
    refShortId?: string;
    fromRunId: string;
    fromLabel?: string;
    toRunId: string;
    targetTaskId?: string;
    summary: string;
    instruction: string;
    isNewTask?: boolean;
    priority?: 'normal' | 'urgent';
    affectedScope?: string;
  }): {
    transfer: StudioTransferCardRecord;
    turn: RoomTurnRecord;
    task?: StudioTaskRecord;
    approvalId?: string;
  } {
    const room = this.rooms.getRoom(params.roomId);
    if (!room) throw new Error(`讨论组 ${params.roomId} 不存在`);

    const summary = redactText(String(params.summary ?? '').trim());
    const instruction = redactText(String(params.instruction ?? '').trim());
    if (!summary || !instruction) {
      throw new Error('转交卡必须包含摘要 (summary) 与交办说明 (instruction)');
    }

    const toMember =
      room.participants.find((p) => p.runId === params.toRunId) ??
      room.participants.find((p) => p.sessionId && p.sessionId === params.toRunId);
    if (!toMember) {
      throw new Error(`目标成员 ${params.toRunId} 不在讨论组 ${params.roomId} 中`);
    }

    const fromMember = room.participants.find((p) => p.runId === params.fromRunId);
    const fromLabel = redactText(
      String(params.fromLabel?.trim() || fromMember?.roleLabel || params.fromRunId || '外部单聊').slice(0, 64)
    );

    // 解析 `roomId#turnId` 或独立 turnId / shortId 引用
    let parsedRefTurnId = String(params.refTurnId ?? '').trim() || undefined;
    if (parsedRefTurnId && parsedRefTurnId.includes('#')) {
      const parts = parsedRefTurnId.split('#');
      parsedRefTurnId = parts[1]?.trim() || parsedRefTurnId;
    }
    const turns = this.rooms.getTurns(room.roomId);
    const matchedTurn =
      (parsedRefTurnId ? turns.find((t) => t.turnId === parsedRefTurnId || t.shortId === parsedRefTurnId) : undefined) ??
      (params.refShortId ? turns.find((t) => t.shortId === params.refShortId) : undefined);

    const refTurnId = matchedTurn?.turnId ?? parsedRefTurnId;
    const refShortId = matchedTurn?.shortId ?? params.refShortId;
    const refLink = refTurnId ? `${room.roomId}#${refTurnId}` : room.roomId;

    // 判定是否落入「已批准分工范围」
    const targetTask = params.targetTaskId ? this.getTask(params.targetTaskId) : undefined;
    const withinApprovedScope = Boolean(
      !params.isNewTask &&
        targetTask &&
        targetTask.roomId === room.roomId &&
        targetTask.ownerRunId === toMember.runId &&
        targetTask.currentStep !== 'done'
    );

    const now = Date.now();
    const transferId = randomId('xfr', 6);
    const events: EventRecord[] = [];
    let approvalId: string | undefined;
    let routedTask: StudioTaskRecord | undefined;

    const transfer: StudioTransferCardRecord = {
      transferId,
      roomId: room.roomId,
      refTurnId,
      refShortId,
      refLink,
      fromRunId: params.fromRunId,
      fromLabel,
      toRunId: toMember.runId,
      toLabel: toMember.roleLabel,
      toTool: toMember.tool,
      targetTaskId: targetTask?.taskId ?? params.targetTaskId,
      summary,
      instruction,
      withinApprovedScope,
      routeDecision: withinApprovedScope ? 'auto_routed' : 'pending_human_approval',
      status: withinApprovedScope ? 'routed' : 'pending_approval',
      createdAt: now,
      updatedAt: now,
    };

    if (withinApprovedScope && targetTask) {
      // 已批准任务范围内 → 自动路由进目标任务卡收件箱
      const msgRes = this.postTaskMessage({
        roomId: room.roomId,
        taskId: targetTask.taskId,
        fromRunId: params.fromRunId,
        fromLabel,
        priority: params.priority ?? 'normal',
        content: `【跨会话转交 ${refLink}】${summary}\n${instruction}`,
        affectedScope: params.priority === 'urgent' ? params.affectedScope || targetTask.title : undefined,
      });
      routedTask = msgRes.task;
      this.db.transaction(() => {
        this.saveTransferInTx(transfer);
        events.push(
          this.db.appendEvent({
            roomId: room.roomId,
            taskId: targetTask.taskId,
            kind: 'system.notice',
            body: {
              notice: `转交卡 ${transferId} 已在批准分工范围内自动路由给 ${toMember.roleLabel}（任务「${targetTask.title}」）`,
              transferId,
              refLink,
            },
            causedBy: fromLabel,
            ts: now,
          })
        );
      });
    } else {
      // 新建或超范围任务 → 必须进 approvals 审批，等待人类一键批准
      this.db.transaction(() => {
        approvalId = this.createApprovalInTx({
          taskId: targetTask?.taskId ?? `transfer:${transferId}`,
          runId: toMember.runId,
          nodeId: toMember.nodeId ?? 'local-win11',
          actionCategory: 'studio_transfer_card',
          actionSummary: `跨会话分级转交审批 → ${toMember.roleLabel}：${summary.slice(0, 60)}`,
          actionDetail: JSON.stringify({
            transferId,
            roomId: room.roomId,
            refLink,
            fromLabel,
            toRunId: toMember.runId,
            toLabel: toMember.roleLabel,
            targetTaskId: params.targetTaskId,
            isNewTask: Boolean(params.isNewTask),
            summary,
            instruction,
          }),
          workingDir: toMember.cwd,
          reason: '新建或超出已批准工作室分工范围的跨会话转交，须由人类一键批准后方可执行',
        });
        transfer.approvalId = approvalId;
        this.saveTransferInTx(transfer);
        events.push(
          this.db.appendEvent({
            roomId: room.roomId,
            taskId: targetTask?.taskId,
            kind: 'approval.required',
            body: {
              approvalId,
              transferId,
              actionSummary: `跨会话转交待拍板 → ${toMember.roleLabel}：${summary.slice(0, 60)}`,
              reason: '新建或超范围转交任务待人类一键批准',
            },
            causedBy: fromLabel,
            ts: now,
          })
        );
      });
    }

    const cardText = [
      `【分级转交卡 · ${withinApprovedScope ? '已自动路由（已批准分工内）' : '待人类批准（新建/超范围任务）'}】`,
      `引用：${refLink}${refShortId ? ` (${refShortId})` : ''}`,
      `发起：${fromLabel} → 接收：${toMember.roleLabel}`,
      `摘要：${summary}`,
      `交办：${instruction}`,
    ].join('\n');

    const turnRec = this.rooms.recordTurn({
      roomId: room.roomId,
      speakerRunId: fromMember?.runId ?? toMember.runId,
      speakerLabel: `${fromLabel} · 转交卡`,
      nodeId: fromMember?.nodeId ?? toMember.nodeId ?? 'hub',
      replyToTurnId: refTurnId,
      artifactRevision: `transfer:${transferId}`,
      content: cardText,
      evidenceRefs: [refLink],
      signal: withinApprovedScope ? 'AGREE' : 'ESCALATE',
      meta: {
        cardType: 'transfer_card',
        transferCard: transfer,
      },
    });

    this.emit(events);
    return { transfer, turn: turnRec.turn, task: routedTask, approvalId };
  }

  /**
   * 人类一键审批/拒绝「待人类批准」的跨会话转交卡（幂等防双击；禁止 Agent 自批）
   */
  public decideTransferCard(params: {
    roomId: string;
    transferId: string;
    decision: 'approve' | 'reject';
    decidedBy: string;
    actorType?: 'human' | 'agent';
    reason?: string;
    createTaskInGroupId?: string;
  }): {
    ok: boolean;
    duplicate?: boolean;
    transfer: StudioTransferCardRecord;
    task?: StudioTaskRecord;
  } {
    if (params.actorType === 'agent' || params.decidedBy.startsWith('agent:')) {
      throw new Error('越权或新建转交审批仅限人类拍板，禁止 Agent 自批');
    }

    const row = this.db.db
      .prepare('SELECT state_json FROM studio_transfers WHERE transfer_id = ? AND room_id = ?')
      .get(params.transferId, params.roomId) as { state_json: string } | undefined;
    if (!row) throw new Error(`转交卡 ${params.transferId} 不存在`);

    const now = Date.now();
    const events: EventRecord[] = [];

    const txRes = this.db.transaction(() => {
      const locked = this.db.db
        .prepare('SELECT state_json FROM studio_transfers WHERE transfer_id = ? AND room_id = ?')
        .get(params.transferId, params.roomId) as { state_json: string };
      const cur = JSON.parse(String(locked.state_json)) as StudioTransferCardRecord;

      // 幂等保护：已路由/已批准/已拒绝的重复点击直接返回当前态，绝不重复建任务或重发收件箱！
      if (cur.status === 'routed' || cur.status === 'approved_and_routed' || cur.status === 'rejected') {
        return { duplicate: true as const, transfer: cur };
      }

      const nextStatus: StudioTransferCardRecord['status'] =
        params.decision === 'approve' ? 'approved_and_routed' : 'rejected';
      const updated: StudioTransferCardRecord = {
        ...cur,
        status: nextStatus,
        decidedBy: params.decidedBy,
        updatedAt: now,
      };
      this.saveTransferInTx(updated);

      if (cur.approvalId) {
        this.db.db
          .prepare(
            `UPDATE approvals
             SET status = ?, decided_by = ?, decision_reason = ?, applied_at = ?, revision = revision + 1
             WHERE approval_id = ? AND status = 'pending'`
          )
          .run(
            params.decision === 'approve' ? 'approved' : 'denied',
            params.decidedBy,
            params.reason ?? (params.decision === 'approve' ? '人类批准转交卡' : '人类拒绝转交卡'),
            now,
            cur.approvalId
          );
      }

      this.syncTransferCardTurnMeta(params.roomId, updated);
      events.push(
        this.db.appendEvent({
          roomId: params.roomId,
          taskId: cur.targetTaskId,
          kind: 'system.notice',
          body: {
            notice:
              params.decision === 'approve'
                ? `人类已批准转交卡 ${cur.transferId}，放行路由至 ${cur.toLabel}`
                : `人类已拒绝转交卡 ${cur.transferId}${params.reason ? `（${params.reason}）` : ''}`,
            transferId: cur.transferId,
          },
          causedBy: params.decidedBy,
          ts: now,
        })
      );

      return { duplicate: false as const, transfer: updated };
    });

    if (txRes.duplicate) {
      return { ok: true, duplicate: true, transfer: txRes.transfer };
    }

    let routedTask: StudioTaskRecord | undefined;
    let finalTransfer = txRes.transfer;

    if (params.decision === 'approve') {
      const existingTask = finalTransfer.targetTaskId ? this.getTask(finalTransfer.targetTaskId) : undefined;
      if (existingTask && existingTask.roomId === params.roomId) {
        const msgRes = this.postTaskMessage({
          roomId: params.roomId,
          taskId: existingTask.taskId,
          fromRunId: finalTransfer.fromRunId,
          fromLabel: `${finalTransfer.fromLabel}（人类已批准）`,
          priority: 'normal',
          content: `【已批准跨会话转交 ${finalTransfer.refLink ?? params.roomId}】${finalTransfer.summary}\n${finalTransfer.instruction}`,
        });
        routedTask = msgRes.task;
      } else {
        // 若房间已有工作室组，则在对应组内自动创建新任务卡落地
        const studio = this.getRoomStudio(params.roomId);
        const targetGroupId = params.createTaskInGroupId || studio.groups[0]?.groupId;
        if (targetGroupId) {
          routedTask = this.addTask({
            roomId: params.roomId,
            groupId: targetGroupId,
            title: finalTransfer.summary.slice(0, 64),
            deliverable: finalTransfer.instruction,
            ownerRunId: finalTransfer.toRunId,
            actorLabel: params.decidedBy,
          });
          finalTransfer = {
            ...finalTransfer,
            targetTaskId: routedTask.taskId,
            updatedAt: Date.now(),
          };
          this.db.transaction(() => {
            this.saveTransferInTx(finalTransfer);
            this.syncTransferCardTurnMeta(params.roomId, finalTransfer);
          });
        }
      }
    }

    this.emit(events);
    return { ok: true, duplicate: false, transfer: finalTransfer, task: routedTask };
  }

  // ==================== 模块 2：文件锁 TTL + 写者心跳 + 共享时钟超时自动回收 ====================

  private saveFileLeaseInTx(rec: StudioFileLeaseRecord): void {
    this.db.db
      .prepare(
        `INSERT INTO studio_file_leases (lease_id, room_id, file_path_norm, status, expires_at, state_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(lease_id) DO UPDATE SET
           status = excluded.status,
           expires_at = excluded.expires_at,
           state_json = excluded.state_json,
           updated_at = excluded.updated_at`
      )
      .run(
        rec.leaseId,
        rec.roomId,
        rec.filePathNorm,
        rec.status,
        rec.expiresAt,
        JSON.stringify(rec),
        rec.reclaimedAt ?? rec.lastHeartbeatAt
      );
  }

  /**
   * 扫描并自动回收所有超时文件锁（与组长看板共用 `this.now()` 同一时钟源）：
   * 持有进程崩溃或停止心跳后，超时自动释放并写入 `system.notice` 事件流，防单点死锁卡死全组。
   */
  public sweepExpiredFileLeases(roomId?: string): StudioFileLeaseRecord[] {
    const now = this.now();
    const events: EventRecord[] = [];
    const reclaimed: StudioFileLeaseRecord[] = [];

    this.db.transaction(() => {
      const rows = roomId
        ? (this.db.db
            .prepare(`SELECT state_json FROM studio_file_leases WHERE room_id = ? AND status = 'active' AND expires_at <= ?`)
            .all(roomId, now) as Array<{ state_json: string }>)
        : (this.db.db
            .prepare(`SELECT state_json FROM studio_file_leases WHERE status = 'active' AND expires_at <= ?`)
            .all(now) as Array<{ state_json: string }>);

      for (const row of rows) {
        const cur = JSON.parse(String(row.state_json)) as StudioFileLeaseRecord;
        const expired: StudioFileLeaseRecord = {
          ...cur,
          status: 'expired',
          reclaimedAt: now,
        };
        this.saveFileLeaseInTx(expired);
        reclaimed.push(expired);
        events.push(
          this.db.appendEvent({
            roomId: cur.roomId,
            taskId: cur.taskId,
            kind: 'system.notice',
            body: {
              notice: `文件锁超时自动回收：${cur.filePath}（原持有者 ${cur.holderLabel} 心跳超时，已自动释放防死锁）`,
              leaseId: cur.leaseId,
              filePath: cur.filePath,
              reclaimedAt: now,
            },
            causedBy: 'system:file_lease_ttl',
            ts: now,
          })
        );
      }
    });

    this.emit(events);
    return reclaimed;
  }

  public listFileLeases(roomId: string, skipSweep = false): StudioFileLeaseRecord[] {
    if (!skipSweep) this.sweepExpiredFileLeases(roomId);
    return (
      this.db.db
        .prepare('SELECT state_json FROM studio_file_leases WHERE room_id = ? ORDER BY updated_at DESC LIMIT 60')
        .all(roomId) as Array<{ state_json: string }>
    ).map((r) => JSON.parse(String(r.state_json)) as StudioFileLeaseRecord);
  }

  /** 写前申请文件锁（带 TTL 与写者心跳，避免多成员写同一文件撞车） */
  public acquireFileLease(params: {
    roomId: string;
    taskId?: string;
    filePath: string;
    holderRunId: string;
    holderLabel: string;
    reason?: string;
    ttlMs?: number;
  }): { ok: boolean; renewed?: boolean; conflict?: StudioFileLeaseRecord; lease: StudioFileLeaseRecord; reason?: string } {
    const room = this.rooms.getRoom(params.roomId);
    if (!room) throw new Error(`讨论组 ${params.roomId} 不存在`);
    const filePath = String(params.filePath ?? '').trim();
    if (!filePath) throw new Error('申请文件锁必须提供文件路径 (filePath)');

    this.sweepExpiredFileLeases(params.roomId);
    const now = this.now();
    const ttlMs = Math.min(10 * 60_000, Math.max(3_000, Number(params.ttlMs ?? 60_000) || 60_000));
    const filePathNorm = normalizePathForCompare(resolveRealPathSafe(filePath));
    const events: EventRecord[] = [];

    const out = this.db.transaction(() => {
      const existingRow = this.db.db
        .prepare(`SELECT state_json FROM studio_file_leases WHERE file_path_norm = ? AND status = 'active' LIMIT 1`)
        .get(filePathNorm) as { state_json: string } | undefined;

      if (existingRow) {
        const existing = JSON.parse(String(existingRow.state_json)) as StudioFileLeaseRecord;
        if (existing.holderRunId !== params.holderRunId) {
          return {
            ok: false as const,
            conflict: existing,
            lease: existing,
            reason: `文件 ${filePath} 正由 ${existing.holderLabel} 持有写锁（到期时间 ${new Date(existing.expiresAt).toLocaleTimeString('zh-CN', { hour12: false })}），已阻止撞车写入`,
          };
        }
        const renewed: StudioFileLeaseRecord = {
          ...existing,
          ttlMs,
          lastHeartbeatAt: now,
          expiresAt: now + ttlMs,
          reason: params.reason ? redactText(params.reason.trim()) : existing.reason,
        };
        this.saveFileLeaseInTx(renewed);
        return { ok: true as const, renewed: true, lease: renewed };
      }

      const rec: StudioFileLeaseRecord = {
        leaseId: randomId('fl', 6),
        roomId: params.roomId,
        taskId: params.taskId,
        filePath,
        filePathNorm,
        holderRunId: params.holderRunId,
        holderLabel: redactText(params.holderLabel.trim() || params.holderRunId),
        reason: params.reason ? redactText(params.reason.trim()) : undefined,
        ttlMs,
        acquiredAt: now,
        lastHeartbeatAt: now,
        expiresAt: now + ttlMs,
        status: 'active',
      };
      this.saveFileLeaseInTx(rec);
      events.push(
        this.db.appendEvent({
          roomId: params.roomId,
          taskId: params.taskId,
          kind: 'system.notice',
          body: { notice: `${rec.holderLabel} 已获取写前文件锁：${filePath}（TTL ${Math.round(ttlMs / 1000)}s）`, leaseId: rec.leaseId },
          causedBy: rec.holderLabel,
          ts: now,
        })
      );
      return { ok: true as const, renewed: false, lease: rec };
    });

    this.emit(events);
    return out;
  }

  /** 写者心跳续租（维持活锁不误回收） */
  public heartbeatFileLease(params: {
    roomId: string;
    leaseId: string;
    holderRunId: string;
    ttlMs?: number;
  }): { ok: boolean; lease?: StudioFileLeaseRecord; reason?: string } {
    this.sweepExpiredFileLeases(params.roomId);
    const now = this.now();
    return this.db.transaction(() => {
      const row = this.db.db
        .prepare('SELECT state_json FROM studio_file_leases WHERE lease_id = ? AND room_id = ?')
        .get(params.leaseId, params.roomId) as { state_json: string } | undefined;
      if (!row) return { ok: false, reason: `文件锁 ${params.leaseId} 不存在` };
      const cur = JSON.parse(String(row.state_json)) as StudioFileLeaseRecord;
      if (cur.status !== 'active') {
        return { ok: false, lease: cur, reason: `文件锁当前状态为 ${cur.status}，已无法续租，请重新申请` };
      }
      if (cur.holderRunId !== params.holderRunId) {
        return { ok: false, lease: cur, reason: '非原锁持有者禁止续租心跳' };
      }
      const ttlMs = Math.min(10 * 60_000, Math.max(3_000, Number(params.ttlMs ?? cur.ttlMs) || cur.ttlMs));
      const updated: StudioFileLeaseRecord = {
        ...cur,
        ttlMs,
        lastHeartbeatAt: now,
        expiresAt: now + ttlMs,
      };
      this.saveFileLeaseInTx(updated);
      return { ok: true, lease: updated };
    });
  }

  /** 写完主动释放文件锁 */
  public releaseFileLease(params: {
    roomId: string;
    leaseId: string;
    holderRunId: string;
  }): { ok: boolean; lease?: StudioFileLeaseRecord; reason?: string } {
    const now = this.now();
    const events: EventRecord[] = [];
    const out = this.db.transaction(() => {
      const row = this.db.db
        .prepare('SELECT state_json FROM studio_file_leases WHERE lease_id = ? AND room_id = ?')
        .get(params.leaseId, params.roomId) as { state_json: string } | undefined;
      if (!row) return { ok: false, reason: `文件锁 ${params.leaseId} 不存在` };
      const cur = JSON.parse(String(row.state_json)) as StudioFileLeaseRecord;
      if (cur.holderRunId !== params.holderRunId && params.holderRunId !== 'human:owner') {
        return { ok: false, lease: cur, reason: '仅锁持有者或人类可提前释放文件锁' };
      }
      const released: StudioFileLeaseRecord = {
        ...cur,
        status: 'released',
        reclaimedAt: now,
      };
      this.saveFileLeaseInTx(released);
      events.push(
        this.db.appendEvent({
          roomId: params.roomId,
          taskId: cur.taskId,
          kind: 'system.notice',
          body: { notice: `${cur.holderLabel} 已释放文件锁：${cur.filePath}`, leaseId: cur.leaseId },
          causedBy: cur.holderLabel,
          ts: now,
        })
      );
      return { ok: true, lease: released };
    });
    this.emit(events);
    return out;
  }

  // ==================== 模块 1：工作室组长全局统筹视角、结构化放行审计与跨商轮值 ====================

  /** 组长全局统筹视角（与 TTL 回收共用同一时钟源 `this.now()`，确保租约状态与任务看板零矛盾） */
  public getStudioLeadOverview(roomId: string): {
    clockNowMs: number;
    group: StudioGroupRecord | null;
    lead: {
      runId: string;
      label: string;
      assignedAt: number;
      handoverHistory: StudioLeadHandoverRecord[];
    } | null;
    tasks: StudioTaskRecord[];
    blockedTasks: StudioTaskRecord[];
    activeLeases: StudioFileLeaseRecord[];
    expiredLeases: StudioFileLeaseRecord[];
    openThreads: StudioMiniThreadRecord[];
    pendingChangeCards: StudioChangeCardRecord[];
    recentDecisions: StudioLeadDecisionRecord[];
  } {
    const studio = this.getRoomStudio(roomId);
    const group = studio.groups[0] ?? null;
    const activeLeases = studio.fileLeases.filter((l) => l.status === 'active');
    const expiredLeases = studio.fileLeases.filter((l) => l.status === 'expired');
    return {
      clockNowMs: studio.clockNowMs,
      group,
      lead: group
        ? {
            runId: group.leadRunId ?? group.integratorRunId,
            label: group.leadLabel ?? group.integratorLabel,
            assignedAt: group.leadAssignedAt ?? group.createdAt,
            handoverHistory: group.leadHandoverHistory ?? [],
          }
        : null,
      tasks: studio.tasks,
      blockedTasks: studio.tasks.filter((t) => t.blocked),
      activeLeases,
      expiredLeases,
      openThreads: studio.threads.filter((th) => th.status === 'open'),
      pendingChangeCards: studio.changeCards.filter((c) => c.status === 'pending_human_approval'),
      recentDecisions: group?.leadDecisions ?? [],
    };
  }

  /**
   * 组长结构化放行/排期/暂停记录（拒绝口头放行不可追溯，必写谁、范围、依据哪条、时间）。
   * 严格限制：组长只可放行内部微调或调整已批准范围内的排期/暂停，严禁借此修改契约/权限或代写他人文件。
   */
  public recordLeadDecision(params: {
    roomId: string;
    groupId: string;
    taskId?: string;
    actorRunId: string;
    actorLabel: string;
    scope: string;
    decisionKind: StudioLeadDecisionRecord['decisionKind'];
    basisRef?: string;
    summary: string;
  }): { decision: StudioLeadDecisionRecord; group: StudioGroupRecord } {
    const group = this.getGroup(params.groupId);
    if (!group || group.roomId !== params.roomId) throw new Error(`工作室组 ${params.groupId} 不存在`);
    const currentLeadRunId = group.leadRunId ?? group.integratorRunId;
    if (params.actorRunId !== currentLeadRunId && params.actorRunId !== 'human:owner') {
      throw new Error(`仅当前工作室组长（${group.leadLabel ?? group.integratorLabel}）或人类可落盘组长决策`);
    }
    const scope = redactText(String(params.scope ?? '').trim());
    const summary = redactText(String(params.summary ?? '').trim());
    if (!scope || !summary) {
      throw new Error('组长放行/决策记录必须明确写明范围 (scope) 与内容摘要 (summary)，禁止无痕口头放行');
    }

    const now = this.now();
    const decision: StudioLeadDecisionRecord = {
      decisionId: randomId('ldec', 6),
      groupId: group.groupId,
      taskId: params.taskId,
      actorRunId: params.actorRunId,
      actorLabel: redactText(params.actorLabel.trim() || group.leadLabel || group.integratorLabel),
      scope,
      decisionKind: params.decisionKind,
      basisRef: params.basisRef?.trim() || undefined,
      summary,
      ts: now,
    };

    const events: EventRecord[] = [];
    const savedGroup = this.db.transaction(() => {
      const latest = this.getGroup(group.groupId) ?? group;
      const nextGroup: StudioGroupRecord = {
        ...latest,
        leadDecisions: [...(latest.leadDecisions ?? []), decision],
        updatedAt: now,
      };
      this.saveGroupInTx(nextGroup);
      events.push(
        this.db.appendEvent({
          roomId: params.roomId,
          taskId: params.taskId,
          kind: 'system.notice',
          body: {
            notice: `组长审计记录 [${decision.decisionKind}]：${decision.actorLabel} 放行/裁定「${scope}」${decision.basisRef ? `（依据 ${decision.basisRef}）` : ''}：${summary}`,
            decisionId: decision.decisionId,
          },
          causedBy: decision.actorLabel,
          ts: now,
        })
      );
      return nextGroup;
    });

    this.emit(events);
    return { decision, group: savedGroup };
  }

  /**
   * 工作室组长受限/离线跨商轮值接棒（显式落库「谁接、几时接、因何接」到 leadHandoverHistory）
   */
  public rotateStudioLead(params: {
    roomId: string;
    groupId: string;
    reason: string;
    targetRunId?: string;
    actorLabel: string;
  }): { ok: boolean; handover: StudioLeadHandoverRecord; group: StudioGroupRecord } {
    const room = this.rooms.getRoom(params.roomId);
    if (!room) throw new Error(`讨论组 ${params.roomId} 不存在`);
    const group = this.getGroup(params.groupId);
    if (!group || group.roomId !== params.roomId) throw new Error(`工作室组 ${params.groupId} 不存在`);

    const curLeadRunId = group.leadRunId ?? group.integratorRunId;
    const curLeadLabel = group.leadLabel ?? group.integratorLabel;
    let nextLead: RoomParticipant | undefined;

    if (params.targetRunId) {
      nextLead = room.participants.find((p) => p.runId === params.targetRunId);
      if (!nextLead) throw new Error(`指定接棒成员 ${params.targetRunId} 不在该讨论组中`);
    } else {
      // 优先跨服务商且共享池健康的在线成员接棒，防止同商额度同时受限
      const candidates = room.participants.filter((p) => p.runId !== curLeadRunId && p.online !== false);
      if (this.quotaLedger && candidates.length > 0) {
        const ranked = this.quotaLedger.rankParticipantsForHeavyWork(candidates);
        const healthyCross = ranked.find(
          (r) =>
            r.pool.healthState !== 'cooling_down' &&
            r.participant.runId === pickDeputyHost(room.participants, curLeadRunId)?.runId
        );
        nextLead = healthyCross?.participant ?? ranked.find((r) => r.pool.healthState !== 'cooling_down')?.participant;
      }
      nextLead = nextLead ?? pickDeputyHost(room.participants, curLeadRunId);
    }

    if (!nextLead) {
      throw new Error('当前无其他在线候选成员可接棒工作室组长');
    }

    const now = this.now();
    const handover: StudioLeadHandoverRecord = {
      fromRunId: curLeadRunId,
      fromLabel: curLeadLabel,
      toRunId: nextLead.runId,
      toLabel: nextLead.roleLabel,
      reason: redactText(String(params.reason ?? '原组长受限或离线，触发跨商轮值').trim()),
      handedOverAt: now,
    };

    const events: EventRecord[] = [];
    const savedGroup = this.db.transaction(() => {
      const latest = this.getGroup(group.groupId) ?? group;
      const nextGroup: StudioGroupRecord = {
        ...latest,
        leadRunId: nextLead!.runId,
        leadLabel: nextLead!.roleLabel,
        leadAssignedAt: now,
        leadHandoverHistory: [...(latest.leadHandoverHistory ?? []), handover],
        updatedAt: now,
      };
      this.saveGroupInTx(nextGroup);
      events.push(
        this.db.appendEvent({
          roomId: params.roomId,
          kind: 'system.notice',
          body: {
            notice: `工作室组长跨商轮值：${handover.fromLabel} → ${handover.toLabel}（原因：${handover.reason}）`,
            handover,
          },
          causedBy: params.actorLabel,
          ts: now,
        })
      );
      return nextGroup;
    });

    this.emit(events);
    return { ok: true, handover, group: savedGroup };
  }

  // ==================== 模块 3：工作室内 3 轮短聊子线程 + 变更卡审批闭环 ====================

  private saveThreadInTx(rec: StudioMiniThreadRecord): void {
    this.db.db
      .prepare(
        `INSERT INTO studio_threads (thread_id, room_id, task_id, status, state_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET
           status = excluded.status,
           state_json = excluded.state_json,
           updated_at = excluded.updated_at`
      )
      .run(rec.threadId, rec.roomId, rec.taskId, rec.status, JSON.stringify(rec), rec.createdAt, rec.updatedAt);
  }

  private saveChangeCardInTx(rec: StudioChangeCardRecord): void {
    this.db.db
      .prepare(
        `INSERT INTO studio_change_cards (change_card_id, room_id, group_id, status, state_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(change_card_id) DO UPDATE SET
           status = excluded.status,
           state_json = excluded.state_json,
           updated_at = excluded.updated_at`
      )
      .run(rec.changeCardId, rec.roomId, rec.groupId, rec.status, JSON.stringify(rec), rec.createdAt, rec.updatedAt);
  }

  public listStudioThreads(roomId: string): StudioMiniThreadRecord[] {
    return (
      this.db.db
        .prepare('SELECT state_json FROM studio_threads WHERE room_id = ? ORDER BY created_at DESC LIMIT 40')
        .all(roomId) as Array<{ state_json: string }>
    ).map((r) => JSON.parse(String(r.state_json)) as StudioMiniThreadRecord);
  }

  public listChangeCards(roomId: string): StudioChangeCardRecord[] {
    return (
      this.db.db
        .prepare('SELECT state_json FROM studio_change_cards WHERE room_id = ? ORDER BY created_at DESC LIMIT 40')
        .all(roomId) as Array<{ state_json: string }>
    ).map((r) => JSON.parse(String(r.state_json)) as StudioChangeCardRecord);
  }

  /** 在工作室内围绕具体任务卡开启 2~3 人、硬顶 3 轮的短聊子线程（不刷主群） */
  public openStudioThread(params: {
    roomId: string;
    taskId: string;
    topic: string;
    participantRunIds: string[];
    openingMessage: string;
    senderRunId: string;
    senderLabel: string;
  }): StudioMiniThreadRecord {
    const room = this.rooms.getRoom(params.roomId);
    if (!room) throw new Error(`讨论组 ${params.roomId} 不存在`);
    const task = this.getTask(params.taskId);
    if (!task || task.roomId !== params.roomId) throw new Error(`任务卡 ${params.taskId} 不存在`);
    const uniqueIds = [...new Set((params.participantRunIds ?? []).map((x) => String(x).trim()).filter(Boolean))];
    if (uniqueIds.length < 2 || uniqueIds.length > 3) {
      throw new Error('工作室内短聊仅允许拉 2~3 位相关成员（防刷屏）');
    }
    const topic = redactText(String(params.topic ?? '').trim());
    const content = redactText(String(params.openingMessage ?? '').trim());
    if (!topic || !content) throw new Error('短聊议题与首条内容不能为空');

    const now = this.now();
    const participantLabels = uniqueIds.map(
      (id) => room.participants.find((p) => p.runId === id)?.roleLabel ?? id
    );
    const msg: StudioThreadMessage = {
      messageId: randomId('thm', 5),
      senderRunId: params.senderRunId,
      senderLabel: redactText(params.senderLabel.trim() || params.senderRunId),
      content,
      round: 1,
      ts: now,
    };
    const thread: StudioMiniThreadRecord = {
      threadId: randomId('sth', 6),
      roomId: params.roomId,
      taskId: task.taskId,
      topic,
      participantRunIds: uniqueIds,
      participantLabels,
      maxRounds: 3,
      currentRound: 1,
      status: 'open',
      messages: [msg],
      createdAt: now,
      updatedAt: now,
    };

    const events: EventRecord[] = [];
    this.db.transaction(() => {
      this.saveThreadInTx(thread);
      events.push(
        this.db.appendEvent({
          roomId: params.roomId,
          taskId: task.taskId,
          kind: 'system.notice',
          body: { notice: `工作室内开启 3 轮短聊「${topic}」（参与：${participantLabels.join('、')}）`, threadId: thread.threadId },
          causedBy: msg.senderLabel,
          ts: now,
        })
      );
    });
    this.emit(events);
    return thread;
  }

  /**
   * 卡内短聊续发消息：
   * - 硬上限 3 轮（第 4 轮硬拒绝）；
   * - 一旦涉及扩大范围/改契约/改权限（`escalateToChangeCard` 或 `scopeKind !== 'minor_internal'`），自动转为变更卡进 `approvals`，绝不允许短聊绕过审批！
   */
  public postStudioThreadMessage(params: {
    roomId: string;
    threadId: string;
    senderRunId: string;
    senderLabel: string;
    content: string;
    escalateToChangeCard?: boolean;
    scopeKind?: StudioChangeCardRecord['scopeKind'];
    changeTitle?: string;
    impactedTaskIds?: string[];
    basisRef?: string;
  }): { thread: StudioMiniThreadRecord; changeCard?: StudioChangeCardRecord; approvalId?: string } {
    const row = this.db.db
      .prepare('SELECT state_json FROM studio_threads WHERE thread_id = ? AND room_id = ?')
      .get(params.threadId, params.roomId) as { state_json: string } | undefined;
    if (!row) throw new Error(`短聊子线程 ${params.threadId} 不存在`);
    const cur = JSON.parse(String(row.state_json)) as StudioMiniThreadRecord;
    if (cur.status !== 'open') {
      throw new Error(`短聊 ${cur.threadId} 已结束（状态：${cur.status}），无法继续发言`);
    }

    const content = redactText(String(params.content ?? '').trim());
    if (!content) throw new Error('短聊消息不能为空');

    const wantsEscalate = Boolean(
      params.escalateToChangeCard || (params.scopeKind && params.scopeKind !== 'minor_internal')
    );
    if (!wantsEscalate && cur.currentRound >= cur.maxRounds) {
      throw new Error('工作室内短聊已达 3 轮硬上限（防刷屏），请由组长放行内部微调或转为变更卡待人类拍板');
    }

    const now = this.now();
    const nextRound = Math.min(cur.maxRounds, cur.currentRound + 1);
    const msg: StudioThreadMessage = {
      messageId: randomId('thm', 5),
      senderRunId: params.senderRunId,
      senderLabel: redactText(params.senderLabel.trim() || params.senderRunId),
      content,
      round: nextRound,
      ts: now,
    };

    if (wantsEscalate) {
      const task = this.getTask(cur.taskId);
      if (!task) throw new Error(`关联任务卡 ${cur.taskId} 不存在`);
      const scopeKind =
        params.scopeKind === 'permission_or_budget' ? 'permission_or_budget' : 'contract_or_scope';
      const cardOut = this.proposeChangeCard({
        roomId: params.roomId,
        groupId: task.groupId,
        taskId: cur.taskId,
        threadId: cur.threadId,
        proposedByRunId: params.senderRunId,
        proposedByLabel: msg.senderLabel,
        scopeKind,
        title: params.changeTitle?.trim() || `${cur.topic} · 方案变更`,
        summary: content,
        impactedTaskIds: params.impactedTaskIds ?? [cur.taskId],
        basisRef: params.basisRef || `thread:${cur.threadId}`,
      });
      const updated: StudioMiniThreadRecord = {
        ...cur,
        currentRound: nextRound,
        status: 'escalated_change_card',
        changeCardId: cardOut.changeCard.changeCardId,
        messages: [...cur.messages, msg],
        updatedAt: now,
      };
      this.db.transaction(() => this.saveThreadInTx(updated));
      return { thread: updated, changeCard: cardOut.changeCard, approvalId: cardOut.approvalId };
    }

    const updated: StudioMiniThreadRecord = {
      ...cur,
      currentRound: nextRound,
      messages: [...cur.messages, msg],
      updatedAt: now,
    };
    this.db.transaction(() => this.saveThreadInTx(updated));
    return { thread: updated };
  }

  /** 组长将 3 轮短聊结论收口为「不改契约的内部微调」并写入结构化审计记录 */
  public resolveStudioThreadMinor(params: {
    roomId: string;
    threadId: string;
    leadRunId: string;
    leadLabel: string;
    scope: string;
    summary: string;
    basisRef?: string;
  }): { thread: StudioMiniThreadRecord; decision: StudioLeadDecisionRecord; group: StudioGroupRecord } {
    const row = this.db.db
      .prepare('SELECT state_json FROM studio_threads WHERE thread_id = ? AND room_id = ?')
      .get(params.threadId, params.roomId) as { state_json: string } | undefined;
    if (!row) throw new Error(`短聊子线程 ${params.threadId} 不存在`);
    const cur = JSON.parse(String(row.state_json)) as StudioMiniThreadRecord;
    if (cur.status !== 'open') throw new Error(`短聊 ${cur.threadId} 已非 open 状态`);
    const task = this.getTask(cur.taskId);
    if (!task) throw new Error(`关联任务卡 ${cur.taskId} 不存在`);

    const decOut = this.recordLeadDecision({
      roomId: params.roomId,
      groupId: task.groupId,
      taskId: task.taskId,
      actorRunId: params.leadRunId,
      actorLabel: params.leadLabel,
      scope: params.scope,
      decisionKind: 'approve_minor',
      basisRef: params.basisRef || `thread:${cur.threadId}`,
      summary: params.summary,
    });

    const now = this.now();
    const updated: StudioMiniThreadRecord = {
      ...cur,
      status: 'resolved_minor',
      decisionId: decOut.decision.decisionId,
      updatedAt: now,
    };
    this.db.transaction(() => this.saveThreadInTx(updated));
    return { thread: updated, decision: decOut.decision, group: decOut.group };
  }

  /**
   * 实践中途演进变更卡：
   * - `minor_internal` 且由当前组长/人类提出 → 落组长结构化审计记录直接放行 (`lead_approved`)；
   * - `contract_or_scope` / `permission_or_budget` 或非组长提出 → 硬走现有 `approvals` 审批表待人类一键拍板！
   */
  public proposeChangeCard(params: {
    roomId: string;
    groupId: string;
    taskId?: string;
    threadId?: string;
    proposedByRunId: string;
    proposedByLabel: string;
    scopeKind: StudioChangeCardRecord['scopeKind'];
    title: string;
    summary: string;
    impactedTaskIds?: string[];
    basisRef?: string;
  }): { changeCard: StudioChangeCardRecord; approvalId?: string; decision?: StudioLeadDecisionRecord } {
    const group = this.getGroup(params.groupId);
    if (!group || group.roomId !== params.roomId) throw new Error(`工作室组 ${params.groupId} 不存在`);
    const title = redactText(String(params.title ?? '').trim());
    const summary = redactText(String(params.summary ?? '').trim());
    if (!title || !summary) throw new Error('变更卡必须包含标题 (title) 与变更摘要 (summary)');

    const now = this.now();
    const changeCardId = randomId('chg', 6);
    const currentLeadRunId = group.leadRunId ?? group.integratorRunId;
    const isMinorByLead =
      params.scopeKind === 'minor_internal' &&
      (params.proposedByRunId === currentLeadRunId || params.proposedByRunId === 'human:owner');
    const impactedTaskIds = [...new Set((params.impactedTaskIds ?? []).map((x) => String(x).trim()).filter(Boolean))];

    if (isMinorByLead) {
      const decOut = this.recordLeadDecision({
        roomId: params.roomId,
        groupId: group.groupId,
        taskId: params.taskId,
        actorRunId: params.proposedByRunId,
        actorLabel: params.proposedByLabel,
        scope: title,
        decisionKind: 'approve_minor',
        basisRef: params.basisRef,
        summary,
      });
      const card: StudioChangeCardRecord = {
        changeCardId,
        roomId: params.roomId,
        groupId: group.groupId,
        taskId: params.taskId,
        threadId: params.threadId,
        proposedByRunId: params.proposedByRunId,
        proposedByLabel: redactText(params.proposedByLabel.trim() || params.proposedByRunId),
        scopeKind: params.scopeKind,
        title,
        summary,
        impactedTaskIds,
        basisRef: params.basisRef,
        status: 'lead_approved',
        leadDecisionId: decOut.decision.decisionId,
        decidedBy: params.proposedByRunId,
        createdAt: now,
        updatedAt: now,
      };
      this.db.transaction(() => this.saveChangeCardInTx(card));
      return { changeCard: card, decision: decOut.decision };
    }

    // 涉及契约、范围或权限变更 → 强制落 approvals 待人类拍板（绝不可由组长或短聊私放！）
    const events: EventRecord[] = [];
    let approvalId = '';
    const card: StudioChangeCardRecord = {
      changeCardId,
      roomId: params.roomId,
      groupId: group.groupId,
      taskId: params.taskId,
      threadId: params.threadId,
      proposedByRunId: params.proposedByRunId,
      proposedByLabel: redactText(params.proposedByLabel.trim() || params.proposedByRunId),
      scopeKind: params.scopeKind,
      title,
      summary,
      impactedTaskIds,
      basisRef: params.basisRef,
      status: 'pending_human_approval',
      createdAt: now,
      updatedAt: now,
    };

    this.db.transaction(() => {
      approvalId = this.createApprovalInTx({
        taskId: params.taskId ?? `change:${changeCardId}`,
        runId: params.proposedByRunId,
        nodeId: 'local-win11',
        actionCategory: 'studio_change_card',
        actionSummary: `工作室方案变更卡审批（${params.scopeKind}）：${title}`,
        actionDetail: JSON.stringify({
          changeCardId,
          roomId: params.roomId,
          groupId: group.groupId,
          scopeKind: params.scopeKind,
          title,
          summary,
          impactedTaskIds,
          basisRef: params.basisRef,
        }),
        reason: '实践中途涉及契约/权限/范围变更，须由人类一键审批，过审后升契约版本并仅通知受影响下游',
      });
      card.approvalId = approvalId;
      this.saveChangeCardInTx(card);
      events.push(
        this.db.appendEvent({
          roomId: params.roomId,
          taskId: params.taskId,
          kind: 'approval.required',
          body: { approvalId, changeCardId, actionSummary: `方案变更卡待人类批准：${title}`, reason: summary },
          causedBy: card.proposedByLabel,
          ts: now,
        })
      );
    });
    this.emit(events);
    return { changeCard: card, approvalId };
  }

  /**
   * 人类一键审批/拒绝变更卡（严禁 Agent 自批、原子防双击）：
   * 批准后升级组内 `contractVersion + 1`，并仅精准通知 `impactedTaskIds` 受影响下游任务（不打扰无关卡）。
   */
  public decideChangeCard(params: {
    roomId: string;
    changeCardId: string;
    decision: 'approve' | 'reject';
    decidedBy: string;
    actorType?: 'human' | 'agent';
    reason?: string;
  }): {
    ok: boolean;
    duplicate?: boolean;
    changeCard: StudioChangeCardRecord;
    notifiedTaskIds: string[];
    contractVersion?: number;
  } {
    if (params.actorType === 'agent' || params.decidedBy.startsWith('agent:')) {
      throw new Error('变更卡审批仅限人类拍板，禁止 Agent/组长自批');
    }

    const row = this.db.db
      .prepare('SELECT state_json FROM studio_change_cards WHERE change_card_id = ? AND room_id = ?')
      .get(params.changeCardId, params.roomId) as { state_json: string } | undefined;
    if (!row) throw new Error(`变更卡 ${params.changeCardId} 不存在`);

    const now = this.now();
    const events: EventRecord[] = [];

    const txOut = this.db.transaction(() => {
      const locked = this.db.db
        .prepare('SELECT state_json FROM studio_change_cards WHERE change_card_id = ? AND room_id = ?')
        .get(params.changeCardId, params.roomId) as { state_json: string };
      const cur = JSON.parse(String(locked.state_json)) as StudioChangeCardRecord;

      if (cur.status === 'lead_approved' || cur.status === 'human_approved' || cur.status === 'rejected') {
        return { duplicate: true as const, changeCard: cur, contractVersion: cur.contractVersionAfter };
      }

      let nextContractVersion: number | undefined;
      if (params.decision === 'approve') {
        const grp = this.getGroup(cur.groupId);
        if (grp) {
          nextContractVersion = (grp.contractVersion ?? 1) + 1;
          this.saveGroupInTx({ ...grp, contractVersion: nextContractVersion, updatedAt: now });
        }
      }

      const updated: StudioChangeCardRecord = {
        ...cur,
        status: params.decision === 'approve' ? 'human_approved' : 'rejected',
        decidedBy: params.decidedBy,
        contractVersionAfter: nextContractVersion,
        updatedAt: now,
      };
      this.saveChangeCardInTx(updated);

      if (cur.approvalId) {
        this.db.db
          .prepare(
            `UPDATE approvals
             SET status = ?, decided_by = ?, decision_reason = ?, applied_at = ?, revision = revision + 1
             WHERE approval_id = ? AND status = 'pending'`
          )
          .run(
            params.decision === 'approve' ? 'approved' : 'denied',
            params.decidedBy,
            params.reason ?? (params.decision === 'approve' ? '人类批准变更卡' : '人类拒绝变更卡'),
            now,
            cur.approvalId
          );
      }

      events.push(
        this.db.appendEvent({
          roomId: params.roomId,
          taskId: cur.taskId,
          kind: 'system.notice',
          body: {
            notice:
              params.decision === 'approve'
                ? `人类已批准变更卡「${cur.title}」（契约升至 V${nextContractVersion ?? 2}），仅通知 ${cur.impactedTaskIds.length} 个受影响下游卡`
                : `人类已拒绝变更卡「${cur.title}」`,
            changeCardId: cur.changeCardId,
          },
          causedBy: params.decidedBy,
          ts: now,
        })
      );

      return { duplicate: false as const, changeCard: updated, contractVersion: nextContractVersion };
    });

    if (txOut.duplicate) {
      return {
        ok: true,
        duplicate: true,
        changeCard: txOut.changeCard,
        notifiedTaskIds: [],
        contractVersion: txOut.contractVersion,
      };
    }

    const notifiedTaskIds: string[] = [];
    if (params.decision === 'approve') {
      for (const tid of txOut.changeCard.impactedTaskIds) {
        const target = this.getTask(tid);
        if (!target || target.roomId !== params.roomId) continue;
        this.postTaskMessage({
          roomId: params.roomId,
          taskId: tid,
          fromRunId: params.decidedBy,
          fromLabel: '变更卡已过审（契约升级）',
          priority: 'urgent',
          affectedScope: `${txOut.changeCard.title} (V${txOut.contractVersion ?? 2})`,
          content: `【变更卡 ${txOut.changeCard.changeCardId} 已批准 · 契约 V${txOut.contractVersion ?? 2}】${txOut.changeCard.summary}`,
        });
        notifiedTaskIds.push(tid);
      }
    }

    this.emit(events);
    return {
      ok: true,
      duplicate: false,
      changeCard: txOut.changeCard,
      notifiedTaskIds,
      contractVersion: txOut.contractVersion,
    };
  }

  public listGroups(roomId: string): StudioGroupRecord[] {
    return (
      this.db.db
        .prepare('SELECT state_json FROM studio_groups WHERE room_id = ? ORDER BY created_at DESC')
        .all(roomId) as Array<{ state_json: string }>
    ).map((r) => JSON.parse(String(r.state_json)) as StudioGroupRecord);
  }

  public listTasks(roomId: string): StudioTaskRecord[] {
    return (
      this.db.db
        .prepare('SELECT state_json FROM studio_tasks WHERE room_id = ? ORDER BY created_at ASC')
        .all(roomId) as Array<{ state_json: string }>
    ).map((r) => this.hydrateTask(JSON.parse(String(r.state_json)) as StudioTaskRecord));
  }

  /** A human click freezes one independently idempotent execution definition per task. */
  public approveDispatchPlan(params: {
    roomId: string;
    groupId?: string;
    actorId: string;
    onlineNodeIds?: Set<string>;
  }): { groupId: string; items: StudioPlanDispatchItem[] } {
    return this.db.transaction(() => this.approveDispatchPlanInTx(params));
  }

  public approveDispatchPlanInTx(params: {
    roomId: string;
    groupId?: string;
    actorId: string;
    onlineNodeIds?: Set<string>;
  }): { groupId: string; items: StudioPlanDispatchItem[] } {
    const room = this.rooms.getRoom(params.roomId);
    if (!room) throw new Error('讨论组不存在');
    const group = this.listGroups(params.roomId).find(g => !params.groupId || g.groupId === params.groupId);
    if (!group) throw new Error('工作室组不存在');
    for (let task of this.listTasks(params.roomId).filter(t => t.groupId === group.groupId)) {
      const owner = room.participants.find(p => p.runId === task.ownerRunId);
      const definitionDigest = studioTaskDefinitionDigest(task, owner);
      const records = task.planDispatches ?? [];
      const latestReview = [...task.reviews].reverse().find(r => !r.staleArchived && r.handoffRev === task.handoffRev);
      const rejectedCurrent = latestReview?.verdict === 'rejected';
      const previous = [...records].reverse().find(r => r.definitionDigest === definitionDigest &&
        (!rejectedCurrent || r.handoffRev === task.handoffRev));
      const prevTransport = previous?.relayId
        ? (this.db.db.prepare('SELECT status FROM room_relay_queue WHERE relay_id=?').get(previous.relayId) as { status: string } | undefined)
        : undefined;
      const prevTransportFailed = previous?.status !== 'cancelled' && prevTransport?.status === 'failed';
      if (previous && prevTransportFailed) {
        const preflight = this.preflightStudioGroup({ ...params, groupId: group.groupId }).items.find(item => item.taskId === task.taskId);
        if (!preflight?.ready || studioDependencyWaitReason(task, new Map(this.listTasks(params.roomId).map(item => [item.taskId, item])))) {
          if (task.activePlanDispatchKey !== previous.idempotencyKey) this.saveTaskInTx({ ...task, activePlanDispatchKey: previous.idempotencyKey });
          continue;
        }
      }
      if (previous && !prevTransportFailed) {
        if (task.activePlanDispatchKey !== previous.idempotencyKey) {
          this.saveTaskInTx({ ...task, activePlanDispatchKey: previous.idempotencyKey });
        }
        continue;
      }
      const now = this.now();
      const specDigest = digestObject({ definitionDigest, handoffRev: task.handoffRev });
      const baseKey = `plan:${group.groupId}:${task.taskId}:${specDigest}`;
      const idempotencyKey = records.some(r => r.idempotencyKey === baseKey)
        ? `${baseKey}:retry${records.length + 1}`
        : baseKey;
      const record: StudioPlanDispatchRecord = {
        idempotencyKey,
        specDigest,
        definitionDigest,
        approvedPlanVersion: group.contractVersion ?? 1,
        approvedBy: params.actorId,
        approvedAt: now,
        handoffRev: task.handoffRev,
        instruction: buildStudioTaskInstruction(task),
        status: records.length === 0 && studioTaskAccepted(task) ? 'completed' : 'waiting_dependency',
        updatedAt: now,
      };
      // A revised definition gets a new execution while preserving the old output and acceptance history.
      if (records.length && studioTaskAccepted(task)) task = { ...task, currentStep: 'developing' };
      this.saveTaskInTx({
        ...task,
        planDispatches: [...records, record],
        activePlanDispatchKey: idempotencyKey,
        revision: task.revision + 1,
        updatedAt: now
      });
    }
    return { groupId: group.groupId, items: this.reconcileDispatchPlanInTx(params).filter(i => i.groupId === group.groupId) };
  }

  private planDispatchItem(
    task: StudioTaskRecord,
    record: StudioPlanDispatchRecord,
    mode: StudioPlanDispatchItem['mode']
  ): StudioPlanDispatchItem {
    return {
      ...record, roomId: task.roomId, groupId: task.groupId, taskId: task.taskId, title: task.title,
      ownerRunId: task.ownerRunId, ownerLabel: task.ownerLabel, mode
    };
  }

  /** Re-evaluates only previously approved records. Calling it after restart cannot approve new work. */
  public reconcileDispatchPlan(params: { roomId?: string; onlineNodeIds?: Set<string> } = {}): StudioPlanDispatchItem[] {
    return this.db.transaction(() => this.reconcileDispatchPlanInTx(params));
  }

  public reconcileDispatchPlanInTx(params: { roomId?: string; onlineNodeIds?: Set<string> } = {}): StudioPlanDispatchItem[] {
    const roomIds = params.roomId ? [params.roomId] : (this.db.db.prepare('SELECT DISTINCT room_id FROM studio_tasks')
      .all() as { room_id: string }[]).map(row => row.room_id);
    const result: StudioPlanDispatchItem[] = [];
    for (const roomId of roomIds) {
      const room = this.rooms.getRoom(roomId);
      if (!room) continue;
      const tasks = this.listTasks(roomId);
      const byId = new Map(tasks.map(t => [t.taskId, t]));
      const groups = new Map(this.listGroups(roomId).map(g => [g.groupId, g]));
      const preflights = new Map(this.listGroups(roomId).map(g => [g.groupId,
      this.preflightStudioGroup({ roomId, groupId: g.groupId, onlineNodeIds: params.onlineNodeIds })]));
      for (const task of tasks) {
        const record = task.planDispatches?.find(r => r.idempotencyKey === task.activePlanDispatchKey);
        if (!record) continue;
        const item = preflights.get(task.groupId)?.items.find(i => i.taskId === task.taskId);
        const owner = room.participants.find(p => p.runId === task.ownerRunId);
        const transport = record.relayId
          ? this.db.db.prepare('SELECT status FROM room_relay_queue WHERE relay_id=?').get(record.relayId) as { status: string } | undefined
          : undefined;
        let next = { ...record };
        if (!['completed', 'cancelled'].includes(record.status)) {
          const group = groups.get(task.groupId);
          const changed = studioTaskDefinitionDigest(task, owner) !== record.definitionDigest;
          if (!group || changed) {
            next = { ...next, status: 'cancelled', reason: '已批准任务定义发生变化，待重新批准' };
          } else if (studioTaskAccepted(task)) {
            next = { ...next, status: 'completed', reason: '任务验收通过' };
          } else if (transport && ['dispatched', 'accepted', 'timeout_needs_review', 'completed'].includes(transport.status)) {
            next = { ...next, status: 'dispatched', reason: transport.status === 'timeout_needs_review'
              ? '原请求投递待核对' : '已派发，等待任务验收' };
          } else if (transport && transport.status === 'failed') {
            next = { ...next, status: 'blocked', reason: '前序派发已中断或失败，待操作者以新批次重派' };
          } else if (record.status !== 'dispatched' || transport?.status === 'queued') {
            const wait = studioDependencyWaitReason(task, byId);
            if (wait) next = { ...next, status: 'waiting_dependency', reason: wait };
            else if (item && !item.ready) next = { ...next, status: 'blocked', reason: item.blockReasons.join('；') };
            else if (!item || item.mode === 'blocked') next = { ...next, status: 'blocked', reason: '当前任务未满足派发条件' };
            else next = { ...next, status: 'queued', reason: undefined };
          }
        }
        if (next.status !== record.status || next.reason !== record.reason) {
          next.updatedAt = this.now();
          this.saveTaskInTx({
            ...task, planDispatches: task.planDispatches!.map(r => r.idempotencyKey === next.idempotencyKey ? next : r),
            revision: task.revision + 1, updatedAt: next.updatedAt
          });
        }
        result.push(this.planDispatchItem(task, next, item?.mode ?? (owner?.tool === 'workbuddy' ? 'manual_pickup' : owner?.tool === 'dsh' ? 'dsh_relay' : 'direct_exec')));
      }
    }
    return result;
  }

  /** Mints a brand-new dispatch record for a single failed/interrupted plan task while preserving prior audit records. */
  public retryFailedPlanTaskInTx(params: {
    roomId: string;
    taskId: string;
    actorId: string;
    onlineNodeIds?: Set<string>;
    allowWaitingDependency?: boolean;
  }): StudioPlanDispatchItem | undefined {
    const room = this.rooms.getRoom(params.roomId);
    const task = this.getTask(params.taskId);
    if (!room || !task || task.roomId !== params.roomId) throw new Error('任务不存在');
    const group = this.getGroup(task.groupId);
    if (!group) throw new Error('工作室组不存在');
    const preflight = this.preflightStudioGroup({ ...params, groupId: task.groupId }).items.find(item => item.taskId === task.taskId);
    if (!preflight?.ready || preflight.mode !== 'direct_exec') {
      throw new Error(preflight?.blockReasons.join('；') || '当前任务不满足直接派发条件');
    }
    const dependencyReason = studioDependencyWaitReason(task, new Map(this.listTasks(params.roomId).map(item => [item.taskId, item])));
    if (dependencyReason && !params.allowWaitingDependency) throw new Error(dependencyReason);
    if (studioTaskAccepted(task)) throw new Error('该任务已通过验收，无需重派');
    const owner = room.participants.find(p => p.runId === task.ownerRunId);
    const definitionDigest = studioTaskDefinitionDigest(task, owner);
    const records = task.planDispatches ?? [];
    const now = this.now();
    const specDigest = digestObject({ definitionDigest, handoffRev: task.handoffRev });
    const idempotencyKey = `plan:${group.groupId}:${task.taskId}:${specDigest}:retry${records.length + 1}_${now}`;
    const record: StudioPlanDispatchRecord = {
      idempotencyKey,
      specDigest,
      definitionDigest,
      approvedPlanVersion: group.contractVersion ?? 1,
      approvedBy: params.actorId,
      approvedAt: now,
      handoffRev: task.handoffRev,
      instruction: buildStudioTaskInstruction(task),
      status: 'waiting_dependency',
      updatedAt: now,
    };
    this.saveTaskInTx({
      ...task,
      planDispatches: [...records, record],
      activePlanDispatchKey: idempotencyKey,
      revision: task.revision + 1,
      updatedAt: now,
    });
    return this.reconcileDispatchPlanInTx({ roomId: params.roomId, onlineNodeIds: params.onlineNodeIds })
      .find(i => i.taskId === params.taskId && i.idempotencyKey === idempotencyKey);
  }

  /** Human confirmation only; called inside the same transaction as a fresh retry. */
  public approveTaskSandboxedCommandsInTx(params: {
    roomId: string; taskId: string; actorId: string; sourceRelayId?: string;
    expectedTaskRevision: number; expectedActivePlanDispatchKey: string;
  }, events: EventRecord[]): void {
    const task = this.getTask(params.taskId);
    const room = this.rooms.getRoom(params.roomId);
    const owner = room?.participants.find(member => member.runId === task?.ownerRunId);
    const active = task?.planDispatches?.find(record => record.idempotencyKey === task.activePlanDispatchKey);
    if (!isHumanRunId(params.actorId) || !task || task.roomId !== params.roomId || owner?.tool !== 'codex' || !room
      || this.getGroup(task.groupId)?.status !== 'active' || studioTaskAccepted(task)) throw new Error('当前任务不允许修改命令授权');
    if (room.topicPaused || room.topicWithdrawn || room.topicStage === 'delivered' || room.activeGroupId !== task.groupId
      || this.rooms.isPreviousStudioProposal(room, task.groupId)) throw new Error('话题已暂停、撤回、交付或执行组已变更，不能确认授权');
    if (task.revision !== params.expectedTaskRevision || task.activePlanDispatchKey !== params.expectedActivePlanDispatchKey
      || !active || ['cancelled', 'completed'].includes(active.status) || active.relayId !== params.sourceRelayId
      || studioTaskDefinitionDigest(task, owner) !== active.definitionDigest) throw new Error('任务或派发批次已变更，请刷新后重新核对授权');
    const inFlight = this.db.db.prepare("SELECT 1 FROM room_relay_queue WHERE task_id=? AND status IN ('queued','dispatched','accepted','timeout_needs_review') LIMIT 1").get(task.taskId);
    if (inFlight) throw new Error('任务仍有排队、在途或待核对的请求，请先核清原请求');
    if (task.authScope.allowWriteDefault === false || !task.authScope.allowWrite.length
      || !codexTaskScopeBlockReason(task.authScope, owner.sourceSessionId || owner.actualSessionId || owner.sessionId)
      || !(owner.sourceSessionId || owner.actualSessionId || owner.sessionId)?.trim()) throw new Error('当前任务无需或无法通过命令授权恢复');
    const before = task.authScope;
    const after = { ...before, allowCmdDefault: true, allowCmd: [] };
    const now = this.now();
    this.saveTaskInTx({ ...task, authScope: after, revision: task.revision + 1, updatedAt: now,
      timeline: [...task.timeline, { entryId: randomId('tle', 6), kind: 'stage_switched', actorLabel: params.actorId,
        summary: '操作者确认仅本任务允许沙箱内本地命令；写目录不变、外网仍禁用，旧失败记录保留',
        detail: JSON.stringify({ before, after, sourceRelayId: params.sourceRelayId, approvedBy: params.actorId }),
        refId: params.sourceRelayId ?? active.idempotencyKey, ts: now }] });
    events.push(this.db.appendEvent({ roomId: params.roomId, taskId: task.taskId, kind: 'system.notice',
      body: { notice: '操作者已确认本任务命令授权变更，保留原失败并创建新批次', sourceRelayId: params.sourceRelayId,
        commandScopeApproval: { before, after, approvedBy: params.actorId } }, causedBy: params.actorId, ts: now }));
  }

  /** Call in the same transaction that creates or recovers the stable-key relay. */
  public recordPlanDispatchRelayInTx(params: {
    roomId: string;
    taskId: string;
    idempotencyKey: string;
    relayId: string;
  }): boolean {
    const task = this.getTask(params.taskId);
    if (!task || task.roomId !== params.roomId || task.activePlanDispatchKey !== params.idempotencyKey) return false;
    const records = task.planDispatches ?? [];
    const record = records.find(r => r.idempotencyKey === params.idempotencyKey);
    if (!record || !['queued', 'dispatched'].includes(record.status)) return false;
    if (record.relayId && record.relayId !== params.relayId) throw new Error('任务已绑定其他派发回执');
    const now = this.now();
    const updated = { ...record, status: 'dispatched' as const, reason: '已派发，等待任务验收', relayId: params.relayId, updatedAt: now };
    this.saveTaskInTx({
      ...task, planDispatches: records.map(r => r.idempotencyKey === updated.idempotencyKey ? updated : r),
      revision: task.revision + 1, updatedAt: now
    });
    return true;
  }

  /** Must be called before enqueueing the relay while holding the same write transaction. */
  public getQueuedPlanDispatchInTx(params: {
    roomId: string;
    taskId: string;
    idempotencyKey: string;
    onlineNodeIds?: Set<string>;
  }): StudioPlanDispatchItem | undefined {
    return this.reconcileDispatchPlanInTx(params).find(item => item.taskId === params.taskId &&
      item.idempotencyKey === params.idempotencyKey && item.status === 'queued');
  }

  /** Validates a queued transport immediately before its single delivery attempt. */
  public canSendPlanDispatchInTx(params: {
    roomId: string;
    taskId: string;
    idempotencyKey: string;
    relayId: string;
    onlineNodeIds?: Set<string>;
  }): { allowed: boolean; reason?: string; cancelled?: boolean } {
    const task = this.getTask(params.taskId);
    if (!task || task.roomId !== params.roomId) return { allowed: false, cancelled: true, reason: '任务不存在' };
    const record = task.planDispatches?.find(item => item.idempotencyKey === task.activePlanDispatchKey);
    if (!record || record.idempotencyKey !== params.idempotencyKey || record.relayId !== params.relayId) {
      return { allowed: false, cancelled: true, reason: '任务已批准的请求绑定已变更' };
    }
    if (studioTaskAccepted(task) || record.status === 'completed') {
      return { allowed: false, cancelled: true, reason: '任务已验收，沿用完成记录' };
    }
    if (record.status !== 'queued' && record.status !== 'dispatched') {
      return { allowed: false, cancelled: record.status === 'cancelled', reason: record.reason || `任务当前状态为 ${record.status}` };
    }
    const room = this.rooms.getRoom(params.roomId);
    const group = this.getGroup(task.groupId);
    const owner = room?.participants.find(item => item.runId === task.ownerRunId);
    if (!group || studioTaskDefinitionDigest(task, owner) !== record.definitionDigest) {
      return { allowed: false, cancelled: true, reason: '任务定义已发生变化' };
    }
    const transport = this.db.db.prepare('SELECT status FROM room_relay_queue WHERE relay_id=?').get(params.relayId) as { status: string } | undefined;
    if (transport && transport.status !== 'queued') {
      return { allowed: false, reason: transport.status === 'timeout_needs_review'
        ? '原请求投递待核对' : `原请求已有投递状态 ${transport.status}` };
    }
    const tasks = new Map(this.listTasks(params.roomId).map(item => [item.taskId, item]));
    const dependencyReason = studioDependencyWaitReason(task, tasks);
    if (dependencyReason) return { allowed: false, reason: dependencyReason };
    const preflight = this.preflightStudioGroup({
      roomId: params.roomId,
      groupId: task.groupId,
      onlineNodeIds: params.onlineNodeIds,
    }).items.find(item => item.taskId === task.taskId);
    if (!preflight || !preflight.ready || preflight.mode === 'blocked') {
      return { allowed: false, reason: preflight?.blockReasons.join('；') || '任务已验收或当前不可执行' };
    }
    return { allowed: true };
  }

  public cancelPlanDispatch(params: {
    roomId: string;
    taskId: string;
    actorId: string;
    reason?: string;
  }): StudioTaskRecord {
    return this.db.transaction(() => {
      const task = this.getTask(params.taskId);
      if (!task || task.roomId !== params.roomId) throw new Error('任务不存在');
      const now = this.now();
      return this.saveTaskInTx({
        ...task, planDispatches: (task.planDispatches ?? []).map(record =>
          record.idempotencyKey === task.activePlanDispatchKey && record.status !== 'completed'
            ? { ...record, status: 'cancelled', reason: redactText(params.reason || '操作者撤销任务派发'), updatedAt: now } : record),
        revision: task.revision + 1, updatedAt: now
      });
    });
  }

  public updateDispatchTaskDefinition(params: {
    roomId: string;
    taskId: string;
    actorId: string;
    title?: string;
    executionInstruction?: string;
    inputVersion?: string;
    deliverable?: string;
    acceptanceCriteria?: string;
    dependsOn?: StudioDependencyRef[];
  }): StudioTaskRecord {
    const events: EventRecord[] = [];
    const saved = this.db.transaction(() => {
      const task = this.getTask(params.taskId);
      if (!task || task.roomId !== params.roomId) throw new Error('任务不存在');
      const now = this.now();
      const updated = this.saveTaskInTx({
        ...task,
        title: params.title === undefined ? task.title : redactText(params.title),
        executionInstruction: params.executionInstruction === undefined
          ? task.executionInstruction : redactText(params.executionInstruction),
        inputVersion: params.inputVersion ?? task.inputVersion,
        deliverable: params.deliverable === undefined ? task.deliverable : redactText(params.deliverable),
        acceptanceCriteria: params.acceptanceCriteria === undefined
          ? task.acceptanceCriteria : redactText(params.acceptanceCriteria),
        dependsOn: params.dependsOn ?? task.dependsOn,
        revision: task.revision + 1,
        updatedAt: now,
      });
      this.reconcileDispatchPlanInTx({ roomId: params.roomId });
      events.push(this.db.appendEvent({
        roomId: params.roomId,
        taskId: params.taskId,
        kind: 'system.notice',
        body: { notice: `任务「${updated.title}」定义已更新，新增执行需使用已批准的任务定义` },
        causedBy: params.actorId,
        ts: now,
      }));
      return this.getTask(params.taskId)!;
    });
    this.emit(events);
    return saved;
  }

  /**
   * 一键派发计划前置体检（组长视角）：
   * - 逐卡检查：授权目录是否存在、若声明了独立 Worktree 是否真实存在、依赖上游是否已交付、负责节点与通道是否可执行；
   * - 某卡缺少前置条件只标红该卡，绝不阻断其他已就绪任务照常派发！
   */
  public preflightStudioGroup(params: {
    roomId: string;
    groupId?: string;
    onlineNodeIds?: Set<string>;
  }): StudioPreflightReport {
    const room = this.rooms.getRoom(params.roomId);
    if (!room) throw new Error(`讨论组 ${params.roomId} 不存在`);
    const groups = this.listGroups(params.roomId);
    const group = params.groupId ? groups.find((g) => g.groupId === params.groupId) : groups[0];
    if (!group) throw new Error(`讨论组 ${params.roomId} 尚未开启工作室`);

    const tasks = this.listTasks(params.roomId).filter((t) => t.groupId === group.groupId);
    const taskById = new Map(tasks.map((t) => [t.taskId, t]));
    const items: StudioTaskPreflightItem[] = [];
    let readyCount = 0;
    let blockedCount = 0;
    let queuedByDepCount = 0;

    for (const t of tasks) {
      if (t.currentStep === 'done') continue;
      const owner = room.participants.find((p) => p.runId === t.ownerRunId);
      const blockReasons: string[] = [];
      const warnings: string[] = [];
      const primaryDir = t.authScope.allowWrite[0] || owner?.cwd || '';
      const isGitRepo = Boolean(primaryDir && existsSync(join(primaryDir, '.git')));
      const declaredWt = t.authScope.worktreePath?.trim() || '';
      const worktreeExists = declaredWt ? existsSync(declaredWt) : false;

      if (t.blocked && t.blockedReason) {
        blockReasons.push(t.blockedReason);
      }
      if (t.authScope.allowWriteDefault !== false && t.authScope.allowWrite.length > 0) {
        for (const dir of t.authScope.allowWrite) {
          if (!existsSync(dir)) {
            blockReasons.push(`授权写目录不存在：${dir}`);
          }
        }
      }
      if (owner?.tool === 'codex') {
        const reason = codexTaskScopeBlockReason(t.authScope, owner.sourceSessionId || owner.actualSessionId || owner.sessionId);
        if (reason) blockReasons.push(reason);
        if (owner.nodeId === (process.env.COCKPIT_LOCAL_NODE_ID ?? 'local-win11') && t.authScope.allowWriteDefault !== false && t.authScope.allowWrite.length) {
          try { resolveCodexTaskPaths(t.authScope.allowWrite, owner.cwd ?? primaryDir, t.authScope.worktreePath); }
          catch (err) { blockReasons.push(err instanceof Error ? err.message : 'Codex 写入目录范围无法落实'); }
        } else if (owner.nodeId !== (process.env.COCKPIT_LOCAL_NODE_ID ?? 'local-win11')) {
          warnings.push('远程写入路径仍须由目标 Runner 校验，Hub 未代替远程文件系统核验');
        }
      }
      if (declaredWt && !worktreeExists) {
        if (isGitRepo || owner?.tool === 'codex') {
          blockReasons.push(`指定 Worktree 不存在：${declaredWt}`);
        } else {
          warnings.push('非 Git 目录：将直接在授权目录就地修改（忽略旧模板 Worktree 路径）');
        }
      }
      if (!owner) {
        blockReasons.push(`负责人 ${t.ownerRunId} 不在群成员列表`);
      } else if (owner.online === false) {
        blockReasons.push(`负责人「${owner.roleLabel}」当前离线`);
      }

      const dependsPending = Boolean(studioDependencyWaitReason(t,taskById));
      if (dependsPending) {
        warnings.push('等待上游依赖交付后自动按序派发');
      }

      let mode: StudioTaskPreflightItem['mode'] = 'direct_exec';
      if (owner?.tool === 'workbuddy') {
        mode = 'manual_pickup';
        const wbStage = t.authScope.workbuddyStage ?? 'readonly_review';
        if (wbStage === 'readonly_review') {
          warnings.push('WorkBuddy 阶段 1（只读评审）：默认不分配可写 Worktree，仅讨论/看 Diff/出方案；如需写码请人工切至阶段 2');
        } else if (wbStage === 'semi_auto_manual_cwd') {
          warnings.push(
            `WorkBuddy 阶段 2（半自动切目录）：请在桌面端手动切换至独立 Worktree${t.worktree?.worktreePath ? ` (${t.worktree.worktreePath})` : ''}，交付自动触发三重校验（目录/Diff/主仓SHA-256）`
          );
        } else {
          warnings.push('WorkBuddy 阶段 3（隔离全自动）：已通过本地四项隔离实测门禁');
        }
      } else if (owner?.tool === 'dsh') {
        mode = 'dsh_relay';
      } else if (!owner?.tool) {
        blockReasons.push('未绑定可执行 AI 通道');
      } else if (params.onlineNodeIds && !params.onlineNodeIds.has(owner.nodeId)) {
        blockReasons.push(`执行节点「${owner.nodeId}」当前离线`);
      }

      const ready = blockReasons.length === 0;
      if (!ready) {
        mode = 'blocked';
        blockedCount += 1;
      } else if (dependsPending) {
        queuedByDepCount += 1;
      } else {
        readyCount += 1;
      }

      items.push({
        taskId: t.taskId,
        title: t.title,
        deliverable: t.deliverable,
        ownerRunId: t.ownerRunId,
        ownerLabel: t.ownerLabel,
        ownerTool: owner?.tool ?? t.ownerTool,
        ready,
        mode,
        isGitRepo,
        worktreeExists,
        dependsPending,
        blockReasons,
        warnings,
      });
    }

    return {
      roomId: params.roomId,
      groupId: group.groupId,
      items,
      readyCount,
      blockedCount,
      queuedByDepCount,
      checkedAt: this.now(),
    };
  }

  /**
   * WorkBuddy 三阶段受控门禁切换（仅人类操作者可切换）：
   * - 阶段 1（readonly_review）：默认只读评审，清空写白名单、不分配可写 Worktree；
   * - 阶段 2（semi_auto_manual_cwd）：人工在 WorkBuddy 桌面端切至独立 Worktree，交付自动跑三重校验；
   * - 阶段 3（isolated_auto）：须同时提交本地四项前置实测通过证据才可解锁，否则 fail-closed 拒绝。
   */
  public setWorkBuddyTaskStage(params: {
    roomId: string;
    taskId: string;
    stage: WorkBuddyAccessStage;
    actorLabel: string;
    isHuman?: boolean;
    verifiedIsolationEvidence?: {
      cliAuthPassed?: boolean;
      cwdEnforced?: boolean;
      primaryUntouchedVerified?: boolean;
      workspaceWriteVerified?: boolean;
    };
  }): StudioTaskRecord {
    if (!params.isHuman) {
      throw new Error('仅人类操作者可切换 WorkBuddy 能力阶段');
    }
    const task = this.getTask(params.taskId);
    if (!task || task.roomId !== params.roomId) throw new Error(`任务卡 ${params.taskId} 不存在`);
    if (task.ownerTool !== 'workbuddy') {
      throw new Error('仅 WorkBuddy 负责的任务卡适用 WorkBuddy 三阶段能力门禁');
    }
    if (params.stage === 'isolated_auto') {
      const ev = params.verifiedIsolationEvidence;
      const allVerified = Boolean(
        ev?.cliAuthPassed === true &&
          ev?.cwdEnforced === true &&
          ev?.primaryUntouchedVerified === true &&
          ev?.workspaceWriteVerified === true
      );
      if (!allVerified) {
        throw new Error(
          'WorkBuddy 阶段 3（隔离全自动）默认锁定：须先完成四项本机前置实测（非交互 CLI 鉴权、目标目录强约束、主仓防串写复核、Worktree 写回验证），当前状态 NOT_RUN'
        );
      }
    }

    const room = this.rooms.getRoom(params.roomId);
    const owner = room?.participants.find((p) => p.runId === task.ownerRunId);
    const now = this.now();
    const events: EventRecord[] = [];

    const saved = this.db.transaction(() => {
      let nextAuthScope: StudioAuthScope;
      let nextWorktree: StudioTaskWorktreeMeta | undefined = task.worktree;
      let summary = '';

      if (params.stage === 'readonly_review') {
        const wbStage1Rule = 'WorkBuddy 阶段 1（只读评审）：默认禁止写入工作区与挂载可写 Worktree，仅可参与讨论、看 Diff 与给方案';
        const defaultCannot = task.authScope.defaultCannot ?? [];
        nextAuthScope = {
          ...task.authScope,
          workbuddyStage: 'readonly_review',
          allowWriteDefault: false,
          allowCmdDefault: false,
          allowWrite: [],
          allowCmd: [],
          worktreePath: undefined,
          branch: undefined,
          defaultCannot: defaultCannot.includes(wbStage1Rule) ? defaultCannot : [...defaultCannot, wbStage1Rule],
        };
        if (nextWorktree) {
          nextWorktree = { ...nextWorktree, mode: 'readonly_review', updatedAt: now };
        }
        summary = '已将 WorkBuddy 切回阶段 1（只读评审）：清空写目录白名单，禁止代码写入';
      } else {
        const baseCwd = task.worktree?.repoPath || owner?.cwd || '';
        const hasGitRepo = Boolean(baseCwd && existsSync(join(baseCwd, '.git')));
        const plannedSlug = `wt-${task.groupId}-${task.taskId.slice(-6)}`;
        const plannedWtPath =
          task.worktree?.worktreePath ||
          task.authScope.worktreePath ||
          (hasGitRepo ? join(baseCwd, '.worktrees', plannedSlug) : undefined);
        const plannedBranch =
          task.worktree?.branch ||
          task.authScope.branch ||
          (hasGitRepo ? `studio/${plannedSlug}` : undefined);
        const wbStage1Rule = 'WorkBuddy 阶段 1（只读评审）：默认禁止写入工作区与挂载可写 Worktree，仅可参与讨论、看 Diff 与给方案';
        nextAuthScope = {
          ...task.authScope,
          workbuddyStage: params.stage,
          allowWriteDefault: true,
          allowCmdDefault: false,
          allowWrite: plannedWtPath ? [plannedWtPath] : [],
          worktreePath: plannedWtPath,
          branch: plannedBranch,
          defaultCannot: (task.authScope.defaultCannot ?? []).filter((rule) => rule !== wbStage1Rule),
        };
        if (nextWorktree) {
          nextWorktree = { ...nextWorktree, mode: params.stage, updatedAt: now };
        }
        summary =
          params.stage === 'semi_auto_manual_cwd'
            ? `已将 WorkBuddy 切换为阶段 2（半自动切目录）：须先准备并复制独立 Worktree 路径给桌面端手动切换，交付自动执行三重校验${plannedWtPath ? `（目标目录 ${plannedWtPath}）` : ''}`
            : '已基于四项本机隔离实测证据解锁 WorkBuddy 阶段 3（隔离全自动）';
      }

      const out = this.saveTaskInTx({
        ...task,
        authScope: nextAuthScope,
        worktree: nextWorktree,
        timeline: [
          ...task.timeline,
          {
            entryId: randomId('tl', 5),
            kind: 'stage_switched',
            actorLabel: params.actorLabel,
            summary,
            ts: now,
          },
        ],
        revision: task.revision + 1,
        updatedAt: now,
      });
      events.push(
        this.db.appendEvent({
          roomId: params.roomId,
          taskId: task.taskId,
          kind: 'system.notice',
          body: { notice: `任务「${task.title}」${summary}` },
          causedBy: params.actorLabel,
          ts: now,
        })
      );
      return out;
    });
    this.emit(events);
    return saved;
  }

  /**
   * 绑定真实 Git Worktree 现场到任务卡，并将 allowWrite 严格收敛为绑定 worktreePath（绝不回退主仓写权）
   */
  public bindTaskWorktree(params: {
    roomId: string;
    taskId: string;
    repoPath: string;
    worktreePath: string;
    branch: string;
    baseSha: string;
    headSha?: string;
    portBase?: number;
    reused?: boolean;
    primaryBaseline?: PrimaryRepoBaseline;
    actorLabel: string;
  }): StudioTaskRecord {
    const task = this.getTask(params.taskId);
    if (!task || task.roomId !== params.roomId) throw new Error(`任务卡 ${params.taskId} 不存在`);
    if (task.ownerTool === 'workbuddy' && (task.authScope.workbuddyStage ?? 'readonly_review') === 'readonly_review') {
      throw new Error('WorkBuddy 当前处于阶段 1（只读评审），禁止创建或绑定可写 Worktree；请先由人工切至阶段 2');
    }
    const now = this.now();
    const mode: StudioTaskWorktreeMeta['mode'] =
      task.ownerTool === 'workbuddy'
        ? (task.authScope.workbuddyStage ?? 'semi_auto_manual_cwd')
        : 'standard';
    const nextMeta: StudioTaskWorktreeMeta = {
      repoPath: params.repoPath,
      worktreePath: params.worktreePath,
      branch: params.branch,
      baseSha: params.baseSha,
      headSha: params.headSha ?? params.baseSha,
      portBase: params.portBase ?? task.worktree?.portBase,
      state: params.reused ? 'rework_reused' : 'active',
      mode,
      // 返工复用时优先保留最初开工采集的主仓基线，防跨返工轮次漏检主仓串写
      primaryBaseline:
        params.reused && task.worktree?.primaryBaseline ? task.worktree.primaryBaseline : params.primaryBaseline,
      changedFiles: task.worktree?.changedFiles ?? [],
      diffStat: task.worktree?.diffStat,
      suspiciousSecrets: task.worktree?.suspiciousSecrets,
      lastPrimaryCheck: task.worktree?.lastPrimaryCheck,
      preparedAt: task.worktree?.preparedAt ?? now,
      updatedAt: now,
    };

    const events: EventRecord[] = [];
    const saved = this.db.transaction(() => {
      const out = this.saveTaskInTx({
        ...task,
        authScope: {
          ...task.authScope,
          worktreePath: params.worktreePath,
          branch: params.branch,
          allowWriteDefault: true,
          allowWrite: [params.worktreePath],
        },
        worktree: nextMeta,
        timeline: [
          ...task.timeline,
          {
            entryId: randomId('tl', 5),
            kind: 'stage_switched',
            actorLabel: params.actorLabel,
            summary: params.reused
              ? `返工复用原 Worktree：${params.branch}（保留历史提交与现场，端口基准 ${nextMeta.portBase ?? '-'}）`
              : `已创建独立 Worktree：${params.branch}（base=${params.baseSha.slice(0, 8)}，端口基准 ${nextMeta.portBase ?? '-'}，写权已收敛至 worktree 目录）`,
            ts: now,
          },
        ],
        revision: task.revision + 1,
        updatedAt: now,
      });
      events.push(
        this.db.appendEvent({
          roomId: params.roomId,
          taskId: task.taskId,
          kind: 'system.notice',
          body: {
            notice: params.reused
              ? `任务「${task.title}」已复用原 Worktree 分支 ${params.branch}`
              : `任务「${task.title}」已就绪独立 Worktree 分支 ${params.branch}（主仓基线已采集）`,
          },
          causedBy: params.actorLabel,
          ts: now,
        })
      );
      return out;
    });
    this.emit(events);
    return saved;
  }

  /** 记录实时 Worktree Diff 扫描结果（供群内任务卡、Conflict Guard 预警与审查面板展示） */
  public recordTaskWorktreeInspection(params: {
    roomId: string;
    taskId: string;
    inspection: WorktreeInspectResult;
  }): StudioTaskRecord {
    const task = this.getTask(params.taskId);
    if (!task || task.roomId !== params.roomId) throw new Error(`任务卡 ${params.taskId} 不存在`);
    if (!task.worktree) throw new Error('该任务尚未绑定独立 Worktree');
    const now = this.now();
    return this.db.transaction(() =>
      this.saveTaskInTx({
        ...task,
        worktree: {
          ...task.worktree!,
          headSha: params.inspection.headSha,
          changedFiles: params.inspection.changedFiles,
          diffStat: params.inspection.diffStat,
          suspiciousSecrets: params.inspection.suspiciousSecrets,
          updatedAt: now,
        },
        revision: task.revision + 1,
        updatedAt: now,
      })
    );
  }

  /** 记录主仓 SHA-256 防串写核查结果（异常仅标记 primary_tampered 与告警，绝不自动回滚主仓） */
  public recordTaskPrimaryCheck(params: {
    roomId: string;
    taskId: string;
    check: PrimaryRepoVerifyResult;
    actorLabel: string;
  }): StudioTaskRecord {
    const task = this.getTask(params.taskId);
    if (!task || task.roomId !== params.roomId) throw new Error(`任务卡 ${params.taskId} 不存在`);
    if (!task.worktree) throw new Error('该任务尚未绑定独立 Worktree');
    const now = this.now();
    const events: EventRecord[] = [];
    const saved = this.db.transaction(() => {
      const nextState = params.check.ok
        ? task.worktree!.state === 'primary_tampered'
          ? task.rejectCount > 0
            ? 'rework_reused'
            : 'active'
          : task.worktree!.state
        : 'primary_tampered';
      const out = this.saveTaskInTx({
        ...task,
        worktree: {
          ...task.worktree!,
          state: nextState,
          lastPrimaryCheck: { ...params.check, checkedAt: now },
          updatedAt: now,
        },
        timeline: [
          ...task.timeline,
          {
            entryId: randomId('tl', 5),
            kind: params.check.ok ? 'stage_switched' : 'needs_review',
            actorLabel: params.actorLabel,
            summary: params.check.ok
              ? '主仓防串写 SHA-256 复核通过（主仓相对开工基线无未授权改动）'
              : `主仓防串写告警（已保留现场，绝不自动回滚）：${params.check.reason ?? '主仓存在未授权变动'}`,
            ts: now,
          },
        ],
        revision: task.revision + 1,
        updatedAt: now,
      });
      if (!params.check.ok) {
        events.push(
          this.db.appendEvent({
            roomId: params.roomId,
            taskId: task.taskId,
            kind: 'system.notice',
            body: { notice: `⚠️ 任务「${task.title}」主仓防串写核查异常：${params.check.reason ?? '主仓被改写'}` },
            causedBy: params.actorLabel,
            ts: now,
          })
        );
      }
      return out;
    });
    this.emit(events);
    return saved;
  }

  /** 记录可信串行安全试合并结果（支持非检出分支原子更新与已检出主分支候选引用交付） */
  public recordTaskWorktreeMerge(params: {
    roomId: string;
    taskId: string;
    mergedSha: string;
    deliveryMode: 'updated_ref' | 'checked_out_handoff';
    targetBranch: string;
    actorLabel: string;
  }): StudioTaskRecord {
    const task = this.getTask(params.taskId);
    if (!task || task.roomId !== params.roomId) throw new Error(`任务卡 ${params.taskId} 不存在`);
    if (!task.worktree) throw new Error('该任务尚未绑定独立 Worktree');
    const now = this.now();
    const events: EventRecord[] = [];
    const saved = this.db.transaction(() => {
      const summary =
        params.deliveryMode === 'checked_out_handoff'
          ? `已生成候选合并提交 ${params.mergedSha.slice(0, 8)}（因目标分支 ${params.targetBranch} 已在人工工作树检出，绝不后台改写，已写入 refs/cockpit/ready/${params.targetBranch} 供人工合入）`
          : `已原子前移目标分支 ${params.targetBranch} 至 ${params.mergedSha.slice(0, 8)}`;
      const out = this.saveTaskInTx({
        ...task,
        worktree: {
          ...task.worktree!,
          state: params.deliveryMode === 'updated_ref' ? 'merged' : 'checked_out_handoff',
          mergedSha: params.mergedSha,
          mergeDeliveryMode: params.deliveryMode,
          updatedAt: now,
        },
        timeline: [
          ...task.timeline,
          {
            entryId: randomId('tl', 5),
            kind: 'stage_switched',
            actorLabel: params.actorLabel,
            summary,
            ts: now,
          },
        ],
        revision: task.revision + 1,
        updatedAt: now,
      });
      events.push(
        this.db.appendEvent({
          roomId: params.roomId,
          taskId: task.taskId,
          kind: 'system.notice',
          body: { notice: `任务「${task.title}」${summary}` },
          causedBy: params.actorLabel,
          ts: now,
        })
      );
      return out;
    });
    this.emit(events);
    return saved;
  }

  /** 计算同工作室组内未结案任务之间的同文件修改重叠预警（轻量 Conflict Guard） */
  public computeGroupFileConflicts(
    roomId: string,
    groupId: string
  ): Map<string, Array<{ taskId: string; title: string; ownerLabel: string; files: string[] }>> {
    const tasks = this.listTasks(roomId).filter((t) => t.groupId === groupId);
    return computeTaskFileConflictMap(tasks);
  }
}

/**
 * 纯函数 Conflict Guard：交叉比对同一组内尚未结案（非 done）任务的改动文件集合，
 * 产出每张任务卡的同文件冲突对端清单（用于任务卡预警与审查 Diff 面板）。
 */
export function computeTaskFileConflictMap(
  tasks: StudioTaskRecord[]
): Map<string, Array<{ taskId: string; title: string; ownerLabel: string; files: string[] }>> {
  const active = tasks.filter((t) => t.currentStep !== 'done');
  const norm = (p: string) => {
    const slash = p.replace(/\\/g, '/').replace(/^\.\//, '');
    return process.platform === 'win32' ? slash.toLowerCase() : slash;
  };
  const filesByTask = new Map<string, { rawByNorm: Map<string, string> }>();
  for (const t of active) {
    const candidates =
      t.worktree?.changedFiles && t.worktree.changedFiles.length > 0
        ? t.worktree.changedFiles
        : t.latestHandoff?.relPath
          ? [t.latestHandoff.relPath]
          : [];
    const rawByNorm = new Map<string, string>();
    for (const f of candidates) {
      const clean = f.trim();
      if (!clean) continue;
      rawByNorm.set(norm(clean), clean.replace(/\\/g, '/'));
    }
    filesByTask.set(t.taskId, { rawByNorm });
  }

  const out = new Map<string, Array<{ taskId: string; title: string; ownerLabel: string; files: string[] }>>();
  for (const a of active) {
    const aFiles = filesByTask.get(a.taskId)!.rawByNorm;
    if (aFiles.size === 0) continue;
    const peers: Array<{ taskId: string; title: string; ownerLabel: string; files: string[] }> = [];
    for (const b of active) {
      if (a.taskId === b.taskId) continue;
      const bFiles = filesByTask.get(b.taskId)!.rawByNorm;
      const overlap: string[] = [];
      for (const [k, raw] of aFiles) {
        if (bFiles.has(k)) overlap.push(raw);
      }
      if (overlap.length > 0) {
        peers.push({
          taskId: b.taskId,
          title: b.title,
          ownerLabel: b.ownerLabel,
          files: overlap.sort(),
        });
      }
    }
    if (peers.length > 0) out.set(a.taskId, peers);
  }
  return out;
}

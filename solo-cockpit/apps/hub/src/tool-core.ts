import {
  type ApprovalRecord,
  type CommandRecord,
  type CommandRequest,
  type EventRecord,
  type PlanRecord,
  type PlanStep,
  type RoomParticipant,
  type RoomPlaybook,
  type TaskRecord,
  digestObject,
  randomId,
  redactText,
  redactUnknown,
  validateDag,
} from '@cockpit/contracts';
import type { AuthContext } from './auth.js';
import { HubDatabase } from './db.js';
import { DialogueRoomEngine } from './rooms.js';
import { MasterBrainService } from './brain.js';

export class CommandHttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string
  ) {
    super(message);
  }
}

export interface DispatchHooks {
  onEvents: (events: EventRecord[]) => void;
  flushNodeOutbox: (nodeId: string) => void;
  revokeNodeConnection: (nodeId: string) => void;
}

/**
 * 统一工具核心 ToolCore：
 * 浏览器 UI、内置主脑、外部 MCP 三入口共用同一套幂等事务与策略校验。
 * 铁律：审批、预算修改、计划确认、节点吊销、最终合并只能由 actorKind === 'human' 触发。
 */
export class ToolCore {
  constructor(
    private readonly db: HubDatabase,
    private readonly rooms: DialogueRoomEngine,
    private readonly brain: MasterBrainService,
    private readonly hooks: DispatchHooks
  ) {}

  public async executeCommand(actor: AuthContext, req: CommandRequest): Promise<{ status: number; command: CommandRecord; data?: unknown }> {
    const requestDigest = digestObject({ kind: req.kind, targetId: req.targetId, expectedRevision: req.expectedRevision, payload: req.payload });

    // 1. 严格权限边界：模型（brain_mcp）绝不可触碰人类专属控制动作
    const humanOnlyKinds = new Set([
      'plan.confirm',
      'approval.decide',
      'task.merge',
      'task.discard',
      'budget.update',
      'node.revoke',
      'brain.config',
    ]);
    if (humanOnlyKinds.has(req.kind) && actor.actorKind !== 'human') {
      throw new CommandHttpError(403, `权限拒绝：动作 ${req.kind} 仅允许已认证人类操作者执行（当前身份 ${actor.actorKind}）`);
    }

    // 2. 先检查幂等命令表：相同 commandId + 相同载荷 -> 直接返回原收据；同 ID 换参数 -> 409 冲突
    const existing = this.db.getCommand(req.commandId);
    if (existing) {
      if (existing.requestDigest !== requestDigest) {
        throw new CommandHttpError(409, `命令冲突：commandId=${req.commandId} 已被不同参数摘要占用，禁止复用 ID 换载荷`);
      }
      if (existing.actorId !== actor.actorId) {
        throw new CommandHttpError(403, `命令归属冲突：commandId=${req.commandId} 属于其他主体`);
      }
      return { status: 200, command: existing };
    }

    // 特殊异步动作：向内置旗舰主脑提问（不把外部模型 HTTP 请求放进 SQLite 事务内！）
    if (req.kind === 'brain.prompt') {
      const text = String(req.payload.text ?? '').trim();
      if (!text) throw new CommandHttpError(400, '主脑指令不能为空');
      this.db.transaction(() => {
        this.insertCommandRow(actor, req, requestDigest, 'accepted');
      });
      const result = await this.brain.handleUserPrompt(text, req.commandId);
      const updatedCmd = this.db.transaction(() => {
        this.updateCommandStatus(req.commandId, 'succeeded', result.plan?.planId);
        return this.db.getCommand(req.commandId)!;
      });
      return { status: 200, command: updatedCmd, data: { plan: result.plan, replyText: result.replyText } };
    }

    // 3. 其余全部命令在单一 SQLite 事务内原子写入：命令 + 业务状态 + 预算预留 + 事件 + Outbox
    const nodesToFlush = new Set<string>();
    const revokedNodes: string[] = [];
    let emittedEvents: EventRecord[] = [];
    let responseData: unknown;

    const command = this.db.transaction(() => {
      this.insertCommandRow(actor, req, requestDigest, 'accepted');
      const now = Date.now();

      switch (req.kind) {
        case 'plan.propose': {
          const title = redactText(String(req.payload.title ?? '未命名提案'));
          const steps = (req.payload.steps as PlanStep[]) ?? [];
          if (!Array.isArray(steps) || steps.length === 0) throw new CommandHttpError(400, '提案至少需要 1 个步骤');
          const dagCheck = validateDag(steps.map((s) => ({ id: s.stepId, dependsOn: s.dependsOn ?? [] })));
          if (!dagCheck.ok) throw new CommandHttpError(400, dagCheck.reason);

          const planId = req.targetId.startsWith('plan_') ? req.targetId : randomId('plan', 6);
          const maxRevRow = this.db.db
            .prepare('SELECT COALESCE(MAX(plan_revision), 0) AS r FROM plans WHERE plan_id = ?')
            .get(planId) as { r: number };
          const nextRev = Number(maxRevRow.r) + 1;
          if (req.expectedRevision !== undefined && Number(maxRevRow.r) !== req.expectedRevision) {
            throw new CommandHttpError(409, `计划版本冲突：期望 ${req.expectedRevision}，当前 ${maxRevRow.r}`);
          }
          const digest = digestObject({ title, steps });
          const plan: PlanRecord = {
            planId,
            planRevision: nextRev,
            title,
            digest,
            createdBy: actor.actorId,
            status: 'proposed',
            expiresAt: now + 30 * 60_000,
            steps,
            createdAt: now,
          };
          this.db.db
            .prepare(
              `INSERT INTO plans (plan_id, plan_revision, title, digest, created_by, status, expires_at, steps_json, created_at)
               VALUES (?, ?, ?, ?, ?, 'proposed', ?, ?, ?)`
            )
            .run(plan.planId, plan.planRevision, plan.title, plan.digest, plan.createdBy, plan.expiresAt ?? null, JSON.stringify(plan.steps), now);
          emittedEvents.push(this.db.appendEvent({ kind: 'plan.proposed', body: { plan }, causedBy: req.commandId, ts: now }));
          this.updateCommandStatus(req.commandId, 'succeeded', `${plan.planId}@${plan.planRevision}`);
          responseData = { plan };
          break;
        }

        case 'plan.confirm': {
          const planId = req.targetId;
          const planRevision = Number(req.payload.planRevision ?? req.expectedRevision ?? 1);
          const selectedStepIds = new Set<string>(Array.isArray(req.payload.selectedStepIds) ? (req.payload.selectedStepIds as string[]) : []);
          const expectedDigest = req.payload.digest ? String(req.payload.digest) : undefined;

          const row = this.db.db
            .prepare('SELECT * FROM plans WHERE plan_id = ? AND plan_revision = ?')
            .get(planId, planRevision) as Record<string, unknown> | undefined;
          if (!row) throw new CommandHttpError(404, `计划 ${planId}@${planRevision} 不存在`);
          if (String(row.status) !== 'proposed') throw new CommandHttpError(409, `计划状态为 ${row.status}，无法重复确认`);
          if (row.expires_at && Number(row.expires_at) < now) throw new CommandHttpError(409, '该提案已过期，请重新生成');
          if (expectedDigest && String(row.digest) !== expectedDigest) {
            throw new CommandHttpError(409, '提案内容摘要不匹配，页面版本已过旧，请刷新核对');
          }

          const allSteps = JSON.parse(String(row.steps_json)) as PlanStep[];
          const chosenSteps = selectedStepIds.size > 0 ? allSteps.filter((s) => selectedStepIds.has(s.stepId)) : allSteps;
          if (chosenSteps.length === 0) throw new CommandHttpError(400, '至少勾选 1 个执行步骤');

          // 校验勾选子集依赖完整性与无环
          const dagCheck = validateDag(chosenSteps.map((s) => ({ id: s.stepId, dependsOn: s.dependsOn ?? [] })));
          if (!dagCheck.ok) throw new CommandHttpError(400, `勾选子集依赖无效：${dagCheck.reason}`);

          this.db.db
            .prepare(`UPDATE plans SET status = 'confirmed', confirmed_by = ?, confirmed_at = ? WHERE plan_id = ? AND plan_revision = ?`)
            .run(actor.actorId, now, planId, planRevision);

          emittedEvents.push(
            this.db.appendEvent({
              kind: 'plan.confirmed',
              body: { planId, planRevision, confirmedBy: actor.actorId, stepCount: chosenSteps.length },
              causedBy: req.commandId,
              ts: now,
            })
          );

          // 立即为已选步骤建任务，无未完成依赖的步骤直接派发，有依赖的进入 queued
          const stepToTaskId = new Map<string, string>();
          for (const s of chosenSteps) {
            stepToTaskId.set(s.stepId, randomId('task', 6));
          }
          const createdTasks: TaskRecord[] = [];
          for (const s of chosenSteps) {
            const tid = stepToTaskId.get(s.stepId)!;
            const depTaskIds = (s.dependsOn ?? []).map((d) => stepToTaskId.get(d)!).filter(Boolean);
            const spawned = this.createTaskAndMaybeDispatchInTx({
              taskId: tid,
              planId,
              step: s,
              dependsOnTaskIds: depTaskIds,
              actorId: actor.actorId,
              causedBy: req.commandId,
              autoDispatchNow: depTaskIds.length === 0,
              nodesToFlush,
              emittedEvents,
            });
            createdTasks.push(spawned.task);
          }

          this.updateCommandStatus(req.commandId, 'succeeded', planId);
          responseData = { planId, planRevision, tasks: createdTasks };
          break;
        }

        case 'task.spawn': {
          // 人工直接派单（记作单步骤确认计划，沿用同一预算、校验与 Outbox 路径）
          const title = redactText(String(req.payload.title ?? '人工派发任务'));
          const goal = redactText(String(req.payload.goal ?? title));
          const mode = req.payload.mode === 'code' ? 'code' : 'chat';
          const nodeId = String(req.payload.nodeId ?? '');
          const profileId = String(req.payload.profileId ?? '');
          if (!nodeId || !profileId) throw new CommandHttpError(400, '必须指定 nodeId 与 profileId');

          const step: PlanStep = {
            stepId: 'manual_1',
            title,
            objective: goal,
            mode,
            nodeId,
            profileId,
            workspaceId: req.payload.workspaceId ? String(req.payload.workspaceId) : undefined,
            baseRef: req.payload.baseRef ? String(req.payload.baseRef) : undefined,
            gateId: req.payload.gateId ? String(req.payload.gateId) : undefined,
            dependsOn: [],
            budgetLimitUsd: typeof req.payload.budgetLimitUsd === 'number' ? req.payload.budgetLimitUsd : 0.5,
            maxRepairs: typeof req.payload.maxRepairs === 'number' ? req.payload.maxRepairs : 2,
            writeScope: mode === 'code' ? 'worktree' : 'chat_only',
            allowedDataScope: ['summary', 'diff'],
          };

          const planId = randomId('plan', 6);
          const digest = digestObject({ title, steps: [step] });
          this.db.db
            .prepare(
              `INSERT INTO plans (plan_id, plan_revision, title, digest, created_by, status, confirmed_by, confirmed_at, steps_json, created_at)
               VALUES (?, 1, ?, ?, ?, 'confirmed', ?, ?, ?, ?)`
            )
            .run(planId, title, digest, actor.actorId, actor.actorId, now, JSON.stringify([step]), now);

          const taskId = req.targetId.startsWith('task_') ? req.targetId : randomId('task', 6);
          const spawned = this.createTaskAndMaybeDispatchInTx({
            taskId,
            planId,
            step,
            dependsOnTaskIds: [],
            actorId: actor.actorId,
            causedBy: req.commandId,
            autoDispatchNow: true,
            scenario: req.payload.scenario ? String(req.payload.scenario) : undefined,
            nodesToFlush,
            emittedEvents,
          });
          this.updateCommandStatus(req.commandId, 'accepted', spawned.run?.runId ?? taskId);
          responseData = spawned;
          break;
        }

        case 'run.steer':
        case 'run.relay': {
          const taskId = req.targetId;
          const runId = String(req.payload.runId ?? '');
          const instruction = redactText(String(req.payload.instruction ?? '')).trim();
          if (!runId || !instruction) throw new CommandHttpError(400, '缺少 runId 或插话内容');
          const run = this.db.db.prepare('SELECT * FROM runs WHERE run_id = ? AND task_id = ?').get(runId, taskId) as
            | Record<string, unknown>
            | undefined;
          if (!run) throw new CommandHttpError(404, `Run ${runId} 不存在`);
          const nodeId = String(run.node_id);
          const leaseId = run.lease_id ? String(run.lease_id) : undefined;
          const leaseEpoch = run.lease_epoch !== null && run.lease_epoch !== undefined ? Number(run.lease_epoch) : undefined;

          const outPayload = {
            instruction,
            sourceRef: req.payload.sourceRef ?? null,
            relay: req.kind === 'run.relay',
          };
          this.db.enqueueOutbox({
            commandId: req.commandId,
            nodeId,
            kind: 'run.steer',
            runId,
            taskId,
            leaseId,
            leaseEpoch,
            expiresAt: now + 5 * 60_000,
            payloadDigest: digestObject(outPayload),
            payload: outPayload,
          });
          emittedEvents.push(
            this.db.appendEvent({
              taskId,
              runId,
              nodeId,
              kind: 'steer.accepted',
              body: {
                commandId: req.commandId,
                actorId: actor.actorId,
                instruction,
                sourceRef: req.payload.sourceRef ?? undefined,
                isRelay: req.kind === 'run.relay',
              },
              causedBy: req.payload.causedBy ? String(req.payload.causedBy) : req.commandId,
              ts: now,
            })
          );
          nodesToFlush.add(nodeId);
          responseData = { runId, nodeId };
          break;
        }

        case 'run.cancel': {
          const taskId = req.targetId;
          const runId = String(req.payload.runId ?? '');
          const run = this.db.db.prepare('SELECT * FROM runs WHERE run_id = ? AND task_id = ?').get(runId, taskId) as
            | Record<string, unknown>
            | undefined;
          if (!run) throw new CommandHttpError(404, `Run ${runId} 不存在`);
          const nodeId = String(run.node_id);
          // 取消申请在节点确认之前只显示 cancelling，绝不抢先置为 cancelled 或释放预算！
          this.db.db.prepare(`UPDATE runs SET status = 'cancelling' WHERE run_id = ?`).run(runId);
          const outPayload = { reason: String(req.payload.reason ?? '操作者请求取消') };
          this.db.enqueueOutbox({
            commandId: req.commandId,
            nodeId,
            kind: 'run.cancel',
            runId,
            taskId,
            leaseId: run.lease_id ? String(run.lease_id) : undefined,
            leaseEpoch: run.lease_epoch !== null && run.lease_epoch !== undefined ? Number(run.lease_epoch) : undefined,
            expiresAt: now + 3 * 60_000,
            payloadDigest: digestObject(outPayload),
            payload: outPayload,
          });
          emittedEvents.push(
            this.db.appendEvent({
              taskId,
              runId,
              nodeId,
              kind: 'run.status',
              body: { status: 'cancelling', reason: outPayload.reason },
              causedBy: req.commandId,
              ts: now,
            })
          );
          nodesToFlush.add(nodeId);
          responseData = { runId, status: 'cancelling' };
          break;
        }

        case 'approval.decide': {
          const approvalId = req.targetId;
          const decision = String(req.payload.decision ?? '');
          const expectedActionDigest = String(req.payload.actionDigest ?? '');
          const reason = req.payload.reason ? redactText(String(req.payload.reason)) : undefined;

          if (!['allow_once', 'allow_task', 'deny'].includes(decision)) {
            throw new CommandHttpError(400, `非法审批决定: ${decision}`);
          }
          const row = this.db.db.prepare('SELECT * FROM approvals WHERE approval_id = ?').get(approvalId) as
            | Record<string, unknown>
            | undefined;
          if (!row) throw new CommandHttpError(404, `审批项 ${approvalId} 不存在`);
          if (String(row.status) !== 'pending') {
            throw new CommandHttpError(409, `审批项状态已变为 ${row.status}，无法重复裁决`);
          }
          if (Number(row.expires_at) < now) {
            this.db.db.prepare(`UPDATE approvals SET status = 'expired', revision = revision + 1 WHERE approval_id = ?`).run(approvalId);
            throw new CommandHttpError(409, '审批已超时，系统已按默认拒绝处理');
          }
          if (req.expectedRevision !== undefined && Number(row.revision) !== req.expectedRevision) {
            throw new CommandHttpError(409, `审批版本冲突：期望 ${req.expectedRevision}，当前 ${row.revision}`);
          }
          if (expectedActionDigest && String(row.action_digest) !== expectedActionDigest) {
            throw new CommandHttpError(409, '审批动作摘要已变更，请刷新核对最新命令内容后再决定');
          }
          if (decision === 'allow_task' && !row.supports_task_rule) {
            throw new CommandHttpError(400, '该引擎档位不支持可撤销的同类精确放行，仅支持单次允许或拒绝');
          }

          // 若关联写租约，校验当前 leaseEpoch 仍有效
          if (row.lease_epoch !== null && row.lease_epoch !== undefined) {
            const runRow = this.db.db.prepare('SELECT lease_id FROM runs WHERE run_id = ?').get(String(row.run_id)) as
              | { lease_id: string | null }
              | undefined;
            if (runRow?.lease_id) {
              const leaseRow = this.db.db.prepare('SELECT lease_epoch, status FROM leases WHERE lease_id = ?').get(runRow.lease_id) as
                | { lease_epoch: number; status: string }
                | undefined;
              if (leaseRow && (leaseRow.lease_epoch !== Number(row.lease_epoch) || leaseRow.status !== 'active')) {
                throw new CommandHttpError(409, '写租约代次已变更或已冻结，旧审批作废');
              }
            }
          }

          const newStatus: ApprovalRecord['status'] =
            decision === 'allow_once' ? 'approved_once' : decision === 'allow_task' ? 'approved_task' : 'denied';
          const nextRev = Number(row.revision) + 1;

          this.db.db
            .prepare(`UPDATE approvals SET status = ?, decided_by = ?, decision_reason = ?, revision = ? WHERE approval_id = ?`)
            .run(newStatus, actor.actorId, reason ?? null, nextRev, approvalId);

          const nodeId = String(row.node_id);
          const outPayload = {
            approvalId,
            nativeRequestId: String(row.native_request_id),
            actionDigest: String(row.action_digest),
            decision,
            reason: reason ?? null,
          };
          this.db.enqueueOutbox({
            commandId: req.commandId,
            nodeId,
            kind: 'run.approval',
            runId: String(row.run_id),
            taskId: String(row.task_id),
            leaseEpoch: row.lease_epoch !== null && row.lease_epoch !== undefined ? Number(row.lease_epoch) : undefined,
            expiresAt: Number(row.expires_at),
            payloadDigest: digestObject(outPayload),
            payload: outPayload,
          });
          emittedEvents.push(
            this.db.appendEvent({
              taskId: String(row.task_id),
              runId: String(row.run_id),
              nodeId,
              kind: 'approval.decided',
              body: { approvalId, decision, decidedBy: actor.actorId, reason, actionSummary: String(row.action_summary) },
              causedBy: req.commandId,
              ts: now,
            })
          );
          nodesToFlush.add(nodeId);
          responseData = { approvalId, status: newStatus };
          break;
        }

        case 'room.auto_chat': {
          const topic = redactText(String(req.payload.topic ?? '').trim());
          const question = redactText(String(req.payload.question ?? topic).trim());
          const playbook = (String(req.payload.playbook ?? 'api_contract') as RoomPlaybook) || 'api_contract';
          const maxRounds = Math.min(6, Math.max(1, Number(req.payload.maxRounds ?? 3)));
          const agentA = req.payload.agentA as { nodeId?: string; profileId?: string; roleLabel?: string } | undefined;
          const agentB = req.payload.agentB as { nodeId?: string; profileId?: string; roleLabel?: string } | undefined;
          if (!topic || !agentA?.nodeId || !agentA?.profileId || !agentB?.nodeId || !agentB?.profileId) {
            throw new CommandHttpError(400, '启动双 AI 自动互聊必须提供 topic、agentA(nodeId, profileId) 与 agentB(nodeId, profileId)');
          }

          // 为 A / B 各自建一个轻量占位 Task（不建 Worktree），并赋予稳定 slotId 用于轮流发球
          const roomId = req.targetId.startsWith('room_') ? req.targetId : randomId('room', 6);
          const taskA = randomId('dtask', 5);
          const taskB = randomId('dtask', 5);
          const slotA = `slot_${roomId}_a`;
          const slotB = `slot_${roomId}_b`;
          const labelA = redactText(agentA.roleLabel?.trim() || `AI-A (${agentA.profileId})`);
          const labelB = redactText(agentB.roleLabel?.trim() || `AI-B (${agentB.profileId})`);

          for (const [tid, ag, lbl] of [
            [taskA, agentA, labelA],
            [taskB, agentB, labelB],
          ] as const) {
            this.db.db
              .prepare(
                `INSERT INTO tasks (task_id, mode, title, goal, revision, status, node_id, profile_id, depends_on_json, spent_usd, reserved_usd, usage_known, repair_count, max_repairs, created_at, updated_at)
                 VALUES (?, 'chat', ?, ?, 1, 'running', ?, ?, '[]', 0, 0, 1, 0, 0, ?, ?)`
              )
              .run(tid, `互聊参与 · ${lbl}`, topic, ag.nodeId!, ag.profileId!, now, now);
          }

          const participants: RoomParticipant[] = [
            { runId: slotA, taskId: taskA, nodeId: agentA.nodeId, profileId: agentA.profileId, roleLabel: labelA },
            { runId: slotB, taskId: taskB, nodeId: agentB.nodeId, profileId: agentB.profileId, roleLabel: labelB },
          ];
          const opened = this.rooms.openRoomInTx({
            roomId,
            topic,
            question,
            playbook,
            participants,
            artifactRevision: 'v1',
            maxRounds,
            budgetLimitUsd: typeof req.payload.budgetLimitUsd === 'number' ? req.payload.budgetLimitUsd : 1.0,
            causedBy: req.commandId,
          });
          emittedEvents.push(opened.event);

          const firstDispatch = this.rooms.dispatchAutoSpeakerInTx({ room: opened.room, causedBy: req.commandId });
          if (firstDispatch) {
            emittedEvents.push(firstDispatch.event);
            nodesToFlush.add(firstDispatch.nodeId);
          }
          this.updateCommandStatus(req.commandId, 'succeeded', opened.room.roomId);
          responseData = { room: opened.room, autoDispatchedRunId: firstDispatch?.runId };
          break;
        }

        case 'room.open': {
          const topic = String(req.payload.topic ?? '').trim();
          const question = String(req.payload.question ?? topic).trim();
          const playbook = (String(req.payload.playbook ?? 'api_contract') as RoomPlaybook) || 'api_contract';
          const participantRunIds = (req.payload.participantRunIds as string[]) ?? [];
          if (!topic || participantRunIds.length < 2) {
            throw new CommandHttpError(400, '开启联调对话房需提供议题和至少 2 个参与 Run');
          }
          const participants: RoomParticipant[] = participantRunIds.map((rid, i) => {
            const r = this.db.db.prepare('SELECT * FROM runs WHERE run_id = ?').get(rid) as Record<string, unknown> | undefined;
            if (!r) throw new CommandHttpError(404, `参与 Run 不存在: ${rid}`);
            const t = this.db.db.prepare('SELECT title FROM tasks WHERE task_id = ?').get(String(r.task_id)) as { title: string } | undefined;
            return {
              runId: rid,
              taskId: String(r.task_id),
              nodeId: String(r.node_id),
              profileId: String(r.profile_id),
              roleLabel: `${t?.title?.slice(0, 14) ?? `参与者${i + 1}`} (${String(r.profile_id)})`,
            };
          });
          const opened = this.rooms.openRoomInTx({
            roomId: req.targetId.startsWith('room_') ? req.targetId : undefined,
            topic,
            question,
            playbook,
            participants,
            artifactRevision: req.payload.artifactRevision ? String(req.payload.artifactRevision) : 'v1',
            maxRounds: typeof req.payload.maxRounds === 'number' ? req.payload.maxRounds : undefined,
            budgetLimitUsd: typeof req.payload.budgetLimitUsd === 'number' ? req.payload.budgetLimitUsd : 1.0,
            causedBy: req.commandId,
          });
          emittedEvents.push(opened.event);
          this.updateCommandStatus(req.commandId, 'succeeded', opened.room.roomId);
          responseData = { room: opened.room };
          break;
        }

        case 'room.intervene':
        case 'room.action': {
          const action = String(req.payload.action ?? 'intervene') as 'pause' | 'resume' | 'intervene' | 'converge' | 'extend' | 'withdraw';
          if ((action === 'extend' || action === 'withdraw') && actor.actorKind !== 'human') {
            throw new CommandHttpError(403, action === 'withdraw' ? '撤回话题仅允许人类操作者确认' : '延期加轮与追加预算仅允许人类确认');
          }
          const applied = this.rooms.applyRoomActionInTx({
            roomId: req.targetId,
            action,
            actorLabel: actor.actorKind === 'human' ? '你（操作者）' : `主脑 (${actor.actorId})`,
            actorId: actor.actorId,
            text: req.payload.text ? String(req.payload.text) : undefined,
            replyToTurnId: req.payload.replyToTurnId ? String(req.payload.replyToTurnId) : undefined,
            addRounds: typeof req.payload.addRounds === 'number' ? req.payload.addRounds : undefined,
            addBudgetUsd: typeof req.payload.addBudgetUsd === 'number' ? req.payload.addBudgetUsd : undefined,
            causedBy: req.commandId,
          });
          emittedEvents.push(...applied.events);
          this.updateCommandStatus(req.commandId, 'succeeded', applied.room.roomId);
          responseData = applied.withdrawImpact
            ? { room: applied.room, withdrawImpact: applied.withdrawImpact }
            : { room: applied.room };
          break;
        }

        case 'task.handoff': {
          const taskId = req.targetId;
          const toNodeId = String(req.payload.toNodeId ?? '');
          const toProfileId = String(req.payload.toProfileId ?? '');
          const reason = redactText(String(req.payload.reason ?? '热交接换将'));
          const taskRow = this.db.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId) as Record<string, unknown> | undefined;
          if (!taskRow) throw new CommandHttpError(404, `任务 ${taskId} 不存在`);
          const fromNodeId = String(taskRow.node_id);
          const fromRunId = taskRow.active_run_id ? String(taskRow.active_run_id) : '';
          const leaseId = taskRow.active_lease_id ? String(taskRow.active_lease_id) : undefined;
          let oldEpoch: number | undefined;
          if (leaseId) {
            const lease = this.db.db.prepare('SELECT lease_epoch FROM leases WHERE lease_id = ?').get(leaseId) as { lease_epoch: number } | undefined;
            oldEpoch = lease?.lease_epoch;
            // 立即冻结原租约（先停写取证，目标验证后才切写权）
            this.db.db.prepare(`UPDATE leases SET status = 'frozen', updated_at = ? WHERE lease_id = ?`).run(now, leaseId);
          }
          const handoffId = randomId('hof', 6);
          this.db.db
            .prepare(
              `INSERT INTO handoffs (handoff_id, task_id, from_run_id, from_node_id, to_node_id, old_lease_epoch, state, packet_json, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, 'freezing_source', ?, ?, ?)`
            )
            .run(handoffId, taskId, fromRunId, fromNodeId, toNodeId, oldEpoch ?? null, JSON.stringify({ toProfileId, reason }), now, now);
          this.db.db.prepare(`UPDATE tasks SET status = 'handoff_pending', revision = revision + 1, updated_at = ? WHERE task_id = ?`).run(now, taskId);

          const outPayload = { handoffId, toNodeId, toProfileId, reason };
          this.db.enqueueOutbox({
            commandId: req.commandId,
            nodeId: fromNodeId,
            kind: 'lease.freeze',
            runId: fromRunId || undefined,
            taskId,
            leaseId,
            leaseEpoch: oldEpoch,
            expiresAt: now + 5 * 60_000,
            payloadDigest: digestObject(outPayload),
            payload: outPayload,
          });
          emittedEvents.push(
            this.db.appendEvent({
              taskId,
              runId: fromRunId || undefined,
              nodeId: fromNodeId,
              kind: 'handoff.updated',
              body: { handoffId, stage: 'freezing_source', fromNodeId, toNodeId, toProfileId, oldEpoch, reason },
              causedBy: req.commandId,
              ts: now,
            })
          );
          nodesToFlush.add(fromNodeId);
          responseData = { handoffId, stage: 'freezing_source' };
          break;
        }

        case 'task.verify': {
          const taskId = req.targetId;
          const gateId = String(req.payload.gateId ?? '');
          const taskRow = this.db.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId) as Record<string, unknown> | undefined;
          if (!taskRow) throw new CommandHttpError(404, `任务 ${taskId} 不存在`);
          const nodeId = String(taskRow.node_id);
          const resolvedGateId = gateId || (taskRow.gate_id ? String(taskRow.gate_id) : 'default-gate');
          const outPayload = { gateId: resolvedGateId, candidateSha: taskRow.candidate_sha ?? null };
          this.db.db.prepare(`UPDATE tasks SET status = 'verifying', revision = revision + 1, updated_at = ? WHERE task_id = ?`).run(now, taskId);
          this.db.enqueueOutbox({
            commandId: req.commandId,
            nodeId,
            kind: 'lease.verify',
            runId: taskRow.active_run_id ? String(taskRow.active_run_id) : undefined,
            taskId,
            leaseId: taskRow.active_lease_id ? String(taskRow.active_lease_id) : undefined,
            expiresAt: now + 10 * 60_000,
            payloadDigest: digestObject(outPayload),
            payload: outPayload,
          });
          nodesToFlush.add(nodeId);
          responseData = { taskId, gateId: resolvedGateId, status: 'verifying' };
          break;
        }

        case 'task.merge': {
          const taskId = req.targetId;
          const expectedCandidateSha = String(req.payload.candidateSha ?? '');
          const expectedTargetOldSha = String(req.payload.targetOldSha ?? '');
          const taskRow = this.db.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId) as Record<string, unknown> | undefined;
          if (!taskRow) throw new CommandHttpError(404, `任务 ${taskId} 不存在`);

          // 校验最新门禁结果未过期且与眼前候选 SHA 严格绑定
          const gate = this.db.db
            .prepare('SELECT * FROM gate_results WHERE task_id = ? ORDER BY created_at DESC LIMIT 1')
            .get(taskId) as Record<string, unknown> | undefined;
          if (gate && (Boolean(gate.stale) || !Boolean(gate.passed))) {
            throw new CommandHttpError(409, '最近一次门禁未通过或已过期，请重新验证候选版本后再合并');
          }
          if (expectedCandidateSha && taskRow.candidate_sha && String(taskRow.candidate_sha) !== expectedCandidateSha) {
            throw new CommandHttpError(409, '候选提交已更新，页面所见版本过期，请重新审阅 Diff');
          }

          const nodeId = String(taskRow.node_id);
          const outPayload = {
            candidateSha: expectedCandidateSha || taskRow.candidate_sha || '',
            targetOldSha: expectedTargetOldSha || taskRow.target_old_sha || '',
            targetBranch: taskRow.target_branch ? String(taskRow.target_branch) : 'main',
          };
          this.db.enqueueOutbox({
            commandId: req.commandId,
            nodeId,
            kind: 'lease.merge',
            taskId,
            leaseId: taskRow.active_lease_id ? String(taskRow.active_lease_id) : undefined,
            expiresAt: now + 5 * 60_000,
            payloadDigest: digestObject(outPayload),
            payload: outPayload,
          });
          nodesToFlush.add(nodeId);
          responseData = { taskId, queuedForMerge: true };
          break;
        }

        case 'task.discard': {
          const taskId = req.targetId;
          const taskRow = this.db.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId) as Record<string, unknown> | undefined;
          if (!taskRow) throw new CommandHttpError(404, `任务 ${taskId} 不存在`);
          const nodeId = String(taskRow.node_id);
          this.db.db.prepare(`UPDATE tasks SET status = 'cancelled', revision = revision + 1, updated_at = ? WHERE task_id = ?`).run(now, taskId);
          if (taskRow.active_lease_id) {
            this.db.db.prepare(`UPDATE leases SET status = 'discarded', updated_at = ? WHERE lease_id = ?`).run(now, String(taskRow.active_lease_id));
            const outPayload = { leaseId: String(taskRow.active_lease_id) };
            this.db.enqueueOutbox({
              commandId: req.commandId,
              nodeId,
              kind: 'lease.discard',
              taskId,
              leaseId: String(taskRow.active_lease_id),
              expiresAt: now + 5 * 60_000,
              payloadDigest: digestObject(outPayload),
              payload: outPayload,
            });
            nodesToFlush.add(nodeId);
          }
          emittedEvents.push(
            this.db.appendEvent({
              taskId,
              nodeId,
              kind: 'run.status',
              body: { status: 'cancelled', reason: '操作者已废弃任务与工作区' },
              causedBy: req.commandId,
              ts: now,
            })
          );
          this.updateCommandStatus(req.commandId, 'succeeded', taskId);
          responseData = { taskId, status: 'cancelled' };
          break;
        }

        case 'brain.config': {
          const cur = this.db.getBrainState();
          if (req.payload.activeProfileId) cur.activeProfileId = String(req.payload.activeProfileId);
          if (req.payload.activeNodeId) cur.activeNodeId = String(req.payload.activeNodeId);
          if (req.payload.wakePolicy && ['manual', 'auto_debounced', 'muted'].includes(String(req.payload.wakePolicy))) {
            cur.wakePolicy = String(req.payload.wakePolicy) as typeof cur.wakePolicy;
          }
          this.db.saveBrainState(cur);
          emittedEvents.push(this.db.appendEvent({ kind: 'system.notice', body: { brainConfig: cur }, causedBy: req.commandId, ts: now }));
          this.updateCommandStatus(req.commandId, 'succeeded', 'brain');
          responseData = { brain: cur };
          break;
        }

        case 'budget.update': {
          const accountGroup = String(req.payload.accountGroup ?? 'default-api');
          const dailyLimit = Number(req.payload.dailyLimit);
          if (!Number.isFinite(dailyLimit) || dailyLimit < 0) throw new CommandHttpError(400, '日预算必须为非负数值');
          const billingDate = this.db.getBillingDate('Asia/Shanghai');
          this.db.db
            .prepare(
              `INSERT INTO budgets (account_group, billing_date, timezone, currency, daily_limit, spent, reserved, pending_unknown, unknown_usage_count, warning_ratio)
               VALUES (?, ?, 'Asia/Shanghai', 'USD', ?, 0, 0, 0, 0, 0.8)
               ON CONFLICT(account_group, billing_date) DO UPDATE SET daily_limit = excluded.daily_limit`
            )
            .run(accountGroup, billingDate, dailyLimit);
          emittedEvents.push(
            this.db.appendEvent({ kind: 'budget.updated', body: { accountGroup, billingDate, dailyLimit }, causedBy: req.commandId, ts: now })
          );
          this.updateCommandStatus(req.commandId, 'succeeded', accountGroup);
          responseData = { accountGroup, dailyLimit };
          break;
        }

        case 'node.revoke': {
          const nodeId = req.targetId;
          this.db.db.prepare('UPDATE node_tokens SET revoked_at = ? WHERE node_id = ?').run(now, nodeId);
          this.db.db.prepare(`UPDATE nodes SET status = 'revoked' WHERE node_id = ?`).run(nodeId);
          emittedEvents.push(
            this.db.appendEvent({
              nodeId,
              kind: 'node.status',
              body: { nodeId, status: 'revoked', reason: '操作者已吊销该节点凭据' },
              causedBy: req.commandId,
              ts: now,
            })
          );
          revokedNodes.push(nodeId);
          this.updateCommandStatus(req.commandId, 'succeeded', nodeId);
          responseData = { nodeId, revoked: true };
          break;
        }

        case 'node.probe': {
          const nodeId = req.targetId;
          const profileId = String(req.payload.profileId ?? '');
          const outPayload = { profileId, runMinimalTurn: Boolean(req.payload.runMinimalTurn) };
          this.db.enqueueOutbox({
            commandId: req.commandId,
            nodeId,
            kind: 'profile.probe',
            expiresAt: now + 2 * 60_000,
            payloadDigest: digestObject(outPayload),
            payload: outPayload,
          });
          nodesToFlush.add(nodeId);
          responseData = { nodeId, profileId, probing: true };
          break;
        }

        case 'demo.replay': {
          // 零 Token 合成回放演示（M0 核心自测：自动起 2 个模拟工兵 + 审批 + 联调对话房）
          const onlineNode = this.db.db.prepare(`SELECT node_id FROM nodes WHERE status = 'online' LIMIT 1`).get() as
            | { node_id: string }
            | undefined;
          if (!onlineNode) throw new CommandHttpError(409, '当前无在线 Runner 节点，请先启动本地 node-runner');
          const nodeId = onlineNode.node_id;
          const count = Math.min(8, Math.max(1, Number(req.payload.streams ?? 2)));
          const createdRunIds: string[] = [];
          for (let i = 0; i < count; i++) {
            const step: PlanStep = {
              stepId: `demo_${i + 1}`,
              title: i === 0 ? '模拟后端 · 修复登录接口空值约定' : i === 1 ? '模拟审阅 · 核查边界与单测' : `模拟流压测 #${i + 1}`,
              objective: i === 0 ? '在独立工作区修改 auth/login.ts 并触发一次审批演练' : '独立审阅候选改动并验证边界样例',
              mode: i === 0 ? 'code' : 'chat',
              nodeId,
              profileId: 'mock-harness',
              dependsOn: [],
              budgetLimitUsd: 0,
              maxRepairs: 2,
              writeScope: i === 0 ? 'worktree' : 'chat_only',
              allowedDataScope: ['summary', 'diff'],
            };
            const spawned = this.createTaskAndMaybeDispatchInTx({
              taskId: randomId('task', 5),
              step,
              dependsOnTaskIds: [],
              actorId: actor.actorId,
              causedBy: req.commandId,
              autoDispatchNow: true,
              scenario: i === 0 ? 'approval_and_diff' : count >= 8 ? 'flood_8x' : 'review_fast',
              nodesToFlush,
              emittedEvents,
            });
            if (spawned.run) createdRunIds.push(spawned.run.runId);
          }

          let demoRoomId: string | undefined;
          if (createdRunIds.length >= 2 && count <= 4) {
            const participants: RoomParticipant[] = createdRunIds.slice(0, 2).map((rid, idx) => {
              const r = this.db.db.prepare('SELECT task_id FROM runs WHERE run_id = ?').get(rid) as { task_id: string };
              return {
                runId: rid,
                taskId: r.task_id,
                nodeId,
                profileId: 'mock-harness',
                roleLabel: idx === 0 ? '后端修改者 (模拟)' : '独立审阅者 (模拟)',
              };
            });
            const opened = this.rooms.openRoomInTx({
              topic: '模拟联调：登录接口空值返回规范',
              question: '用户头像为空时应返回 null 还是省略字段？请基于 v1 契约对齐。',
              playbook: 'api_contract',
              participants,
              artifactRevision: 'v1',
              maxRounds: 4,
              causedBy: req.commandId,
            });
            demoRoomId = opened.room.roomId;
            emittedEvents.push(opened.event);
          }
          this.updateCommandStatus(req.commandId, 'succeeded', demoRoomId ?? createdRunIds[0]);
          responseData = { runIds: createdRunIds, roomId: demoRoomId, synthetic: true };
          break;
        }
      }

      return this.db.getCommand(req.commandId)!;
    });

    // 4. 事务提交成功之后，才向浏览器推送事件并投递 Outbox 到 Node！
    if (emittedEvents.length > 0) this.hooks.onEvents(emittedEvents);
    for (const nid of nodesToFlush) this.hooks.flushNodeOutbox(nid);
    for (const nid of revokedNodes) this.hooks.revokeNodeConnection(nid);

    return { status: 202, command, data: responseData };
  }

  private createTaskAndMaybeDispatchInTx(opts: {
    taskId: string;
    planId?: string;
    step: PlanStep;
    dependsOnTaskIds: string[];
    actorId: string;
    causedBy: string;
    autoDispatchNow: boolean;
    scenario?: string;
    nodesToFlush: Set<string>;
    emittedEvents: EventRecord[];
  }): { task: TaskRecord; run?: { runId: string; leaseId?: string } } {
    const now = Date.now();
    const { step } = opts;

    // 校验节点存在且未被吊销
    const nodeRow = this.db.db.prepare('SELECT * FROM nodes WHERE node_id = ?').get(step.nodeId) as Record<string, unknown> | undefined;
    if (!nodeRow) throw new CommandHttpError(404, `目标节点 ${step.nodeId} 不存在`);
    if (String(nodeRow.status) === 'revoked') throw new CommandHttpError(403, `节点 ${step.nodeId} 已被吊销`);

    const profiles = JSON.parse(String(nodeRow.profiles_json)) as Array<{
      profileId: string;
      version: string;
      accountQuotaGroup: string;
      architecture: string;
      executionIdentity: string;
    }>;
    const profile = profiles.find((p) => p.profileId === step.profileId);
    if (!profile) throw new CommandHttpError(400, `节点 ${step.nodeId} 上未注册档位 ${step.profileId}`);

    // 调用前原子预算预留（仅对配置了正额度的付费/受控档位）
    const reserveAmt = step.budgetLimitUsd && step.budgetLimitUsd > 0 && profile.architecture !== 'mock' ? Math.min(step.budgetLimitUsd, 0.25) : 0;
    const runId = opts.autoDispatchNow ? randomId('run', 6) : undefined;
    if (runId && reserveAmt > 0) {
      const budgetRes = this.db.reserveBudgetAtomic({
        callId: `call_${runId}`,
        accountGroup: profile.accountQuotaGroup || 'default-api',
        amount: reserveAmt,
        taskId: opts.taskId,
      });
      if (!budgetRes.ok) throw new CommandHttpError(402, budgetRes.reason);
    }

    let leaseId: string | undefined;
    let leaseEpoch: number | undefined;
    if (opts.autoDispatchNow && step.mode === 'code') {
      leaseId = randomId('lease', 6);
      leaseEpoch = 1;
      const branch = `agent/${opts.taskId}`;
      const portBase = 4100 + Math.floor(Math.random() * 600);
      this.db.db
        .prepare(
          `INSERT INTO leases (lease_id, task_id, node_id, workspace_id, lease_epoch, worktree_path, branch, base_sha, port_base, holder_run_id, status, updated_at)
           VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 'active', ?)`
        )
        .run(
          leaseId,
          opts.taskId,
          step.nodeId,
          step.workspaceId ?? 'ws_default',
          `worktrees/${opts.taskId}`,
          branch,
          step.baseRef ?? 'HEAD',
          portBase,
          runId ?? null,
          now
        );
    }

    const initialStatus = opts.autoDispatchNow ? 'running' : 'queued';
    this.db.db
      .prepare(
        `INSERT INTO tasks (task_id, plan_id, step_id, mode, title, goal, revision, status, node_id, profile_id, workspace_id, gate_id, depends_on_json, active_run_id, active_lease_id, target_branch, budget_limit_usd, spent_usd, reserved_usd, usage_known, repair_count, max_repairs, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 1, 0, ?, ?, ?)`
      )
      .run(
        opts.taskId,
        opts.planId ?? null,
        step.stepId,
        step.mode,
        redactText(step.title),
        redactText(step.objective),
        initialStatus,
        step.nodeId,
        step.profileId,
        step.workspaceId ?? null,
        step.gateId ?? null,
        JSON.stringify(opts.dependsOnTaskIds),
        runId ?? null,
        leaseId ?? null,
        step.baseRef ?? 'main',
        step.budgetLimitUsd ?? null,
        reserveAmt,
        step.maxRepairs ?? 2,
        now,
        now
      );

    if (runId) {
      const sourceKind = profile.architecture === 'mock' ? 'synthetic' : 'real';
      this.db.db
        .prepare(
          `INSERT INTO runs (run_id, task_id, node_id, profile_id, profile_version, attempt, lease_id, lease_epoch, execution_identity, status, source_kind, last_source_seq, usage_status, started_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, 'starting', ?, 0, ?, ?)`
        )
        .run(
          runId,
          opts.taskId,
          step.nodeId,
          profile.profileId,
          profile.version,
          leaseId ?? null,
          leaseEpoch ?? null,
          profile.executionIdentity,
          sourceKind,
          sourceKind === 'synthetic' ? 'reported' : 'unknown',
          now
        );

      const outPayload = {
        taskId: opts.taskId,
        mode: step.mode,
        profileId: profile.profileId,
        title: step.title,
        objective: step.objective,
        workspaceId: step.workspaceId ?? null,
        baseRef: step.baseRef ?? 'HEAD',
        gateId: step.gateId ?? null,
        scenario: opts.scenario ?? null,
      };
      this.db.enqueueOutbox({
        commandId: `start_${runId}`,
        nodeId: step.nodeId,
        kind: 'run.start',
        runId,
        taskId: opts.taskId,
        leaseId,
        leaseEpoch,
        expiresAt: now + 10 * 60_000,
        payloadDigest: digestObject(outPayload),
        payload: outPayload,
      });
      opts.emittedEvents.push(
        this.db.appendEvent({
          taskId: opts.taskId,
          runId,
          nodeId: step.nodeId,
          kind: 'run.started',
          body: {
            title: step.title,
            mode: step.mode,
            profileId: profile.profileId,
            sourceKind,
            leaseId,
            leaseEpoch,
          },
          causedBy: opts.causedBy,
          ts: now,
        })
      );
      opts.nodesToFlush.add(step.nodeId);
    }

    const task: TaskRecord = {
      taskId: opts.taskId,
      planId: opts.planId,
      stepId: step.stepId,
      mode: step.mode,
      title: step.title,
      goal: step.objective,
      revision: 1,
      status: initialStatus,
      nodeId: step.nodeId,
      profileId: step.profileId,
      workspaceId: step.workspaceId,
      gateId: step.gateId,
      dependsOn: opts.dependsOnTaskIds,
      activeRunId: runId,
      activeLeaseId: leaseId,
      targetBranch: step.baseRef ?? 'main',
      budgetLimitUsd: step.budgetLimitUsd,
      spentUsd: 0,
      reservedUsd: reserveAmt,
      usageKnown: true,
      repairCount: 0,
      maxRepairs: step.maxRepairs ?? 2,
      createdAt: now,
      updatedAt: now,
    };
    return { task, run: runId ? { runId, leaseId } : undefined };
  }

  private insertCommandRow(actor: AuthContext, req: CommandRequest, requestDigest: string, status: CommandRecord['status']): void {
    const now = Date.now();
    this.db.db
      .prepare(
        `INSERT INTO commands (command_id, actor_id, actor_kind, kind, target_id, expected_revision, request_digest, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        req.commandId,
        actor.actorId,
        actor.actorKind,
        req.kind,
        req.targetId,
        req.expectedRevision ?? null,
        requestDigest,
        status,
        now,
        now
      );
  }

  private updateCommandStatus(commandId: string, status: CommandRecord['status'], resultRef?: string, error?: string): void {
    this.db.db
      .prepare('UPDATE commands SET status = ?, result_ref = COALESCE(?, result_ref), error = ?, updated_at = ? WHERE command_id = ?')
      .run(status, resultRef ?? null, error ?? null, Date.now(), commandId);
  }

  /** 对外查询指定任务的规则压缩摘要（供主脑 / MCP 按需 Pull，不灌全量日志） */
  public getTaskSummary(taskId: string): Record<string, unknown> {
    const t = this.db.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId) as Record<string, unknown> | undefined;
    if (!t) throw new CommandHttpError(404, `任务 ${taskId} 不存在`);
    const recent = this.db.db
      .prepare('SELECT global_seq, kind, body_json, ts FROM events WHERE task_id = ? ORDER BY global_seq DESC LIMIT 20')
      .all(taskId) as Array<Record<string, unknown>>;
    const gate = this.db.db
      .prepare('SELECT * FROM gate_results WHERE task_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(taskId) as Record<string, unknown> | undefined;
    const artifacts = this.db.db
      .prepare('SELECT artifact_id, kind, filename, size_bytes, version FROM artifacts WHERE task_id = ? ORDER BY created_at DESC LIMIT 10')
      .all(taskId);
    return redactUnknown({
      taskId,
      title: t.title,
      mode: t.mode,
      status: t.status,
      nodeId: t.node_id,
      profileId: t.profile_id,
      candidateSha: t.candidate_sha,
      spentUsd: t.spent_usd,
      reservedUsd: t.reserved_usd,
      latestGate: gate ?? null,
      artifacts,
      recentHighlights: recent.reverse().map((e) => ({
        seq: e.global_seq,
        kind: e.kind,
        snippet: JSON.stringify(JSON.parse(String(e.body_json))).slice(0, 180),
      })),
    });
  }
}

import { z } from 'zod';
import type { EventRecord, HarnessProfile, NodeMetrics, WorkspaceRecord } from './types.js';

/** 浏览器 / 外部入口提交命令的统一校验 Schema */
export const CommandRequestSchema = z.object({
  commandId: z.string().min(6).max(128),
  kind: z.enum([
    'plan.propose',
    'plan.confirm',
    'task.spawn',
    'run.steer',
    'run.cancel',
    'run.relay',
    'approval.decide',
    'room.open',
    'room.auto_chat',
    'room.intervene',
    'room.action',
    'task.handoff',
    'task.verify',
    'task.merge',
    'task.discard',
    'brain.prompt',
    'brain.config',
    'budget.update',
    'node.revoke',
    'node.probe',
    'demo.replay',
  ]),
  targetId: z.string().min(1).max(128),
  expectedRevision: z.number().int().nonnegative().optional(),
  payload: z.record(z.unknown()),
});

export type CommandRequest = z.infer<typeof CommandRequestSchema>;

/** 浏览器 WS 订阅协议 */
export type UiWsClientMsg =
  | { type: 'subscribe'; streamId: string; afterSeq: number }
  | { type: 'ping'; ts: number };

export type UiWsServerMsg =
  | {
      type: 'event.batch';
      streamId: string;
      fromExclusive: number;
      throughSeq: number;
      events: EventRecord[];
    }
  | { type: 'resync_required'; reason: string; currentStreamId: string; oldestAvailableSeq: number }
  | { type: 'pong'; ts: number };

/** Hub <-> Node Runner 反向 WSS 协议 */
export type NodeToHubMsg =
  | {
      type: 'node.hello';
      protocolVersion: 1;
      nodeId: string;
      label: string;
      os: 'win11' | 'win2019' | 'linux' | 'macos';
      instanceId: string;
      tags: string[];
      profiles: HarnessProfile[];
      workspaces: WorkspaceRecord[];
      metrics: NodeMetrics;
      pendingCommands: Array<{ commandId: string; runId?: string; state: string }>;
      activeRuns: Array<{ runId: string; taskId: string; lastSourceSeq: number; status: string }>;
      heldLeases: Array<{ leaseId: string; leaseEpoch: number; frozen: boolean }>;
    }
  | { type: 'node.heartbeat'; metrics: NodeMetrics; ts: number }
  | {
      type: 'receipt';
      commandId: string;
      runId?: string;
      state: 'received' | 'executing' | 'succeeded' | 'failed' | 'outcome_unknown';
      resultRef?: string;
      data?: Record<string, unknown>;
      error?: string;
    }
  | {
      type: 'event.batch';
      runId: string;
      taskId: string;
      firstSourceSeq: number;
      events: Array<{
        sourceSeq: number;
        kind: EventRecord['kind'];
        body: Record<string, unknown>;
        causedBy?: string;
        ts: number;
      }>;
    }
  | {
      type: 'output.gap';
      runId: string;
      taskId: string;
      fromSourceSeq: number;
      throughSourceSeq: number;
      kind: 'text_only';
      reason: string;
    }
  | {
      type: 'node.rpc.res';
      reqId: string;
      ok: boolean;
      data?: unknown;
      error?: string;
    }
  | {
      type: 'node.rpc.progress';
      reqId: string;
      nativeRequestId?: string;
      targetSessionId?: string;
      roomId?: string;
      speakerLabel?: string;
      phase: string;
      sandboxRestoreStatus?: 'restored' | 'failed';
      detail?: string;
      ts: number;
    };

export type HubToNodeMsg =
  | {
      type: 'hub.welcome';
      protocolVersion: 1;
      connectionEpoch: number;
      ackCursors: Record<string, number>;
      reconcileRequest?: { commandIds: string[]; frozenLeases: Array<{ leaseId: string; leaseEpoch: number }> };
    }
  | {
      type: 'command';
      commandId: string;
      kind:
        | 'run.start'
        | 'run.steer'
        | 'run.approval'
        | 'run.cancel'
        | 'lease.freeze'
        | 'lease.checkpoint'
        | 'lease.prepare_handoff'
        | 'lease.verify'
        | 'lease.merge'
        | 'lease.discard'
        | 'profile.probe';
      runId?: string;
      taskId?: string;
      leaseId?: string;
      leaseEpoch?: number;
      expiresAt: number;
      payloadDigest: string;
      payload: Record<string, unknown>;
    }
  | { type: 'event.ack'; runId: string; throughSourceSeq: number }
  | { type: 'gap.request'; runId: string; fromSourceSeq: number; throughSourceSeq: number }
  | {
      type: 'node.rpc.req';
      reqId: string;
      method:
        | 'sessions.list'
        | 'sessions.read'
        | 'sessions.artifact'
        | 'sessions.image'
        | 'sessions.send'
        | 'sessions.reconcile'
        | 'codex.restartDesktop'
        | 'worktree.prepare'
        | 'worktree.inspect'
        | 'worktree.verifyPrimary'
        | 'worktree.mergeCandidate'
        | 'worktree.cleanup';
      params: Record<string, unknown>;
    };

/** ToolCore 10 个核心业务动作清单（绝不包含审批决策工具） */
export const TOOL_CORE_DEFINITIONS = [
  {
    name: 'list_nodes_and_engines',
    description: '查询所有在线节点、资源准入水位、已实测引擎档位及预算余量',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'propose_plan',
    description: '提交结构化派单提案（生成新 planRevision，待操作者勾选确认，不直接启动执行）',
    parameters: {
      type: 'object',
      required: ['title', 'steps'],
      properties: {
        title: { type: 'string' },
        steps: { type: 'array', items: { type: 'object' } },
      },
    },
  },
  {
    name: 'spawn_task',
    description: '领取已确认计划中的单一步骤并派发执行（同一 stepId 幂等不重复起跑）',
    parameters: {
      type: 'object',
      required: ['planId', 'planRevision', 'stepId'],
      properties: {
        planId: { type: 'string' },
        planRevision: { type: 'integer' },
        stepId: { type: 'string' },
      },
    },
  },
  {
    name: 'send_or_steer',
    description: '向指定 Run 发送插话或下一轮指令（按档位能力自动降级）',
    parameters: {
      type: 'object',
      required: ['taskId', 'runId', 'instruction'],
      properties: {
        taskId: { type: 'string' },
        runId: { type: 'string' },
        instruction: { type: 'string' },
      },
    },
  },
  {
    name: 'open_dialogue_room',
    description: '针对具体分歧开启 2-4 位参与者的受控联调对话房（含轮次硬上限与预算边界）',
    parameters: {
      type: 'object',
      required: ['topic', 'question', 'playbook', 'participantRunIds'],
      properties: {
        topic: { type: 'string' },
        question: { type: 'string' },
        playbook: { type: 'string', enum: ['api_contract', 'coder_reviewer', 'roundtable'] },
        participantRunIds: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 4 },
        maxRounds: { type: 'integer', minimum: 1, maximum: 6 },
        artifactRevision: { type: 'string' },
      },
    },
  },
  {
    name: 'room_intervene',
    description: '在联调对话房中插话定调、暂停下一轮或提请收敛结案',
    parameters: {
      type: 'object',
      required: ['roomId', 'action'],
      properties: {
        roomId: { type: 'string' },
        action: { type: 'string', enum: ['pause', 'resume', 'intervene', 'converge'] },
        text: { type: 'string' },
      },
    },
  },
  {
    name: 'read_worker_summary',
    description: '按需拉取指定任务/Run 的规则浓缩摘要、改动文件列表与最新门禁尾部（不灌全量日志）',
    parameters: {
      type: 'object',
      required: ['taskId'],
      properties: { taskId: { type: 'string' } },
    },
  },
  {
    name: 'read_diff_hunk',
    description: '按产物 ID、文件路径和行范围精准切片读取 Diff 或日志（受项目数据范围约束）',
    parameters: {
      type: 'object',
      required: ['artifactId', 'startLine', 'endLine'],
      properties: {
        artifactId: { type: 'string' },
        startLine: { type: 'integer', minimum: 1 },
        endLine: { type: 'integer', minimum: 1 },
      },
    },
  },
  {
    name: 'handoff_task',
    description: '触发同机或跨机热交接：冻结旧租约代次、校验产物并切写权给新 Run',
    parameters: {
      type: 'object',
      required: ['taskId', 'toNodeId', 'toProfileId', 'reason'],
      properties: {
        taskId: { type: 'string' },
        toNodeId: { type: 'string' },
        toProfileId: { type: 'string' },
        reason: { type: 'string' },
      },
    },
  },
  {
    name: 'start_ai_dialogue',
    description: '一键让两个（跨电脑或本机）AI 围绕指定议题自动你一句我一句直接互聊（支持 Codex/Antigravity/WorkBuddy/Claude/OpenCode/DeepSeek API，达共识或满轮自动停止省 Token）',
    parameters: {
      type: 'object',
      required: ['topic', 'agentA', 'agentB'],
      properties: {
        topic: { type: 'string', description: '两个 AI 要讨论或联调的议题与问题' },
        agentA: {
          type: 'object',
          required: ['nodeId', 'profileId'],
          properties: { nodeId: { type: 'string' }, profileId: { type: 'string' }, roleLabel: { type: 'string' } },
        },
        agentB: {
          type: 'object',
          required: ['nodeId', 'profileId'],
          properties: { nodeId: { type: 'string' }, profileId: { type: 'string' }, roleLabel: { type: 'string' } },
        },
        maxRounds: { type: 'integer', minimum: 1, maximum: 6, description: '最多互聊几轮（默认 3 轮）' },
        playbook: { type: 'string', enum: ['api_contract', 'coder_reviewer', 'roundtable'] },
      },
    },
  },
  {
    name: 'get_dialogue_transcript',
    description: '查看指定联调对话房的当前状态、每轮真实发言记录与收敛结论（支持直接传入会议号 roomId 或消息引用 roomId#turnId 精准定位原话）',
    parameters: {
      type: 'object',
      required: ['roomId'],
      properties: { roomId: { type: 'string', description: '讨论组会议号 roomId，或 roomId#turnId 精准消息引用' } },
    },
  },
  {
    name: 'propose_room_transfer',
    description: '从单聊或其他会话引用会议号/消息引用（roomId#turnId）向讨论组回传结构化分级转交卡：已批准工作室分工内自动路由至目标任务收件箱；新建或超范围任务自动进入审批等待人类一键批准',
    parameters: {
      type: 'object',
      required: ['roomId', 'toRunId', 'summary', 'instruction'],
      properties: {
        roomId: { type: 'string', description: '目标讨论组会议号（支持直接传 roomId#turnId，自动拆分）' },
        refTurnId: { type: 'string', description: '可选，引用的 turnId 或 roomId#turnId' },
        refShortId: { type: 'string', description: '可选，引用的短编号如 M5' },
        fromRunId: { type: 'string', description: '可选，发起方会话/成员标识' },
        fromLabel: { type: 'string', description: '可选，发起方显示名' },
        toRunId: { type: 'string', description: '接收该转交的目标群成员 runId' },
        targetTaskId: { type: 'string', description: '可选，已批准工作室任务卡 taskId（仅在已有批准任务内才允许自动路由）' },
        summary: { type: 'string', description: '一句话摘要' },
        instruction: { type: 'string', description: '具体交办内容或补充变更说明' },
        isNewTask: { type: 'boolean', description: '是否为新建任务（新建或超范围均强制走人类审批）' },
      },
    },
  },
  {
    name: 'stop_or_verify',
    description: '停止指定 Run，或触发预登记门禁 gateId 校验指定候选版本',
    parameters: {
      type: 'object',
      required: ['taskId', 'action'],
      properties: {
        taskId: { type: 'string' },
        action: { type: 'string', enum: ['stop', 'verify'] },
        gateId: { type: 'string' },
      },
    },
  },
  {
    name: 'list_all_sessions',
    description: '列出在线电脑上最近活跃和归属项目的真实 AI 会话（支持 Codex / Antigravity / WorkBuddy / Grok Build / DSH / Claude / OpenCode，0 Token；默认返回最核心的 12 条及项目汇总，避免刷屏）',
    parameters: {
      type: 'object',
      properties: {
        nodeId: { type: 'string', description: '可选，只看某台电脑' },
        tool: { type: 'string', enum: ['dsh', 'codex', 'antigravity', 'workbuddy', 'grok', 'claude', 'opencode'], description: '可选，按工具筛选' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '可选，返回条数上限（默认 12）' },
        includeAll: { type: 'boolean', description: '可选，设为 true 才包含更早历史和测试记录（默认 false）' },
      },
    },
  },
  {
    name: 'create_group_chat',
    description: '拉一个 2-5 位 AI 的讨论组（群聊）：既可直接把左侧已有真实会话（传 sessionId）拉进群带着原上下文讨论，也可留空 sessionId 临时拉一位新 AI 成员；成员按轮自动发言，达成一致自动停机省 Token',
    parameters: {
      type: 'object',
      required: ['topic', 'members'],
      properties: {
        topic: { type: 'string', description: '讨论组名称与要讨论的核心议题' },
        question: { type: 'string', description: '可选，希望群成员重点回答或拍板的具体问题' },
        members: {
          type: 'array',
          minItems: 2,
          maxItems: 5,
          description: '群成员列表（2~5 位，可混合已有真实会话和临时新角色）',
          items: {
            type: 'object',
            required: ['nodeId', 'tool'],
            properties: {
              nodeId: { type: 'string', description: '所在电脑节点 ID（如 local-win11）' },
              tool: { type: 'string', enum: ['codex', 'antigravity', 'workbuddy', 'grok', 'claude', 'opencode', 'dsh'], description: 'AI 工具类型' },
              sessionId: { type: 'string', description: '可选，传入已有真实会话 ID 即可带原上下文进群；留空则新开临时会话' },
              cwd: { type: 'string', description: '可选，工作目录' },
              roleLabel: { type: 'string', description: '群内昵称/角色名，如「示例项目·Codex」「联调·Antigravity」「文档·WorkBuddy」' },
            },
          },
        },
        maxRounds: { type: 'integer', minimum: 1, maximum: 6, description: '最多讨论几轮（默认 3 轮，达共识自动提前结束）' },
      },
    },
  },
  {
    name: 'list_group_chats',
    description: '列出当前所有 AI 讨论组（群聊）的状态、成员与最新结论（0 Token）',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'read_session_messages',
    description: '读取指定电脑、指定工具会话的真实对话记录与生成/修改过的产物文件列表（0 Token）',
    parameters: {
      type: 'object',
      required: ['nodeId', 'tool', 'sessionId'],
      properties: {
        nodeId: { type: 'string' },
        tool: { type: 'string', enum: ['dsh', 'codex', 'antigravity', 'workbuddy', 'grok', 'claude', 'opencode'] },
        sessionId: { type: 'string' },
        limit: { type: 'integer', minimum: 5, maximum: 100, description: '返回最近多少条消息（默认 30）' },
      },
    },
  },
  {
    name: 'send_message_to_session',
    description: '向指定电脑上的任意 AI 会话（Codex / Antigravity / WorkBuddy / Grok Build / Claude Code / OpenCode / DeepSeek Harness）发送消息继续对话或新建会话，并返回 AI 回复',
    parameters: {
      type: 'object',
      required: ['nodeId', 'tool', 'message'],
      properties: {
        nodeId: { type: 'string' },
        tool: { type: 'string', enum: ['dsh', 'codex', 'antigravity', 'workbuddy', 'grok', 'claude', 'opencode'] },
        sessionId: { type: 'string', description: '留空则新建一个该工具的新会话' },
        cwd: { type: 'string', description: '可选，工作目录路径' },
        message: { type: 'string', description: '要发送给该 AI 的具体指令或消息' },
      },
    },
  },
  {
    name: 'forward_session_message',
    description: '把源会话的最新结论或指定内容一键转发到目标会话（支持跨工具、跨电脑）继续处理',
    parameters: {
      type: 'object',
      required: ['fromNodeId', 'fromTool', 'fromSessionId', 'toNodeId', 'toTool'],
      properties: {
        fromNodeId: { type: 'string' },
        fromTool: { type: 'string', enum: ['dsh', 'codex', 'antigravity', 'workbuddy', 'grok', 'claude', 'opencode'] },
        fromSessionId: { type: 'string' },
        toNodeId: { type: 'string' },
        toTool: { type: 'string', enum: ['dsh', 'codex', 'antigravity', 'workbuddy', 'grok', 'claude', 'opencode'] },
        toSessionId: { type: 'string', description: '留空则在目标工具新建会话接收' },
        instruction: { type: 'string', description: '可选，附带给目标 AI 的处理要求' },
      },
    },
  },
] as const;

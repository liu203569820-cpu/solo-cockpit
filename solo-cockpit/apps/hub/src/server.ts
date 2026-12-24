import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, extname, resolve as resolvePath } from 'node:path';
import { z } from 'zod';
import { WebSocketServer, WebSocket } from 'ws';

/** 进程启动时锁定的编译时间戳快照（含 hub 与 node-runner），避免 /api/health 实时读盘导致桌面插件永远检测不到新版构建 */
function computeBootBuildMtime(): number {
  const candidates = [
    import.meta.filename,
    resolvePath(import.meta.dirname, '..', '..', 'node-runner', 'dist', 'session-scanner.js'),
    resolvePath(import.meta.dirname, '..', '..', 'node-runner', 'dist', 'index.js'),
  ];
  let maxMs = 0;
  for (const p of candidates) {
    try {
      if (existsSync(p)) {
        const ms = Math.floor(statSync(p).mtimeMs);
        if (ms > maxMs) maxMs = ms;
      }
    } catch {
      // ignore
    }
  }
  return maxMs;
}
const BOOT_BUILD_MTIME = computeBootBuildMtime();

const freshRevision = z.number().int().positive().safe();
const decisionInput = z.object({
  action: z.enum(['opinion', 'discuss', 'decide', 'execute', 'dismiss']),
  expectedVersion: freshRevision, confirmed: z.boolean().optional(),
  optionId: z.string().trim().min(1).max(12).optional(),
  customDecisionText: z.string().trim().max(2000).optional(),
}).strict();
const interjectionInput = z.object({ expectedRevision: freshRevision, text: z.string().trim().min(1).max(2000) }).strict();
const dispatchConfirmation = z.object({
  draftId: z.string().min(1).max(128), expectedDraftDigest: z.string().min(1).max(128),
  expectedHostTerm: freshRevision, expectedProposalVersion: freshRevision,
  expectedRevision: freshRevision, confirmed: z.literal(true),
}).strict();

import {
  CommandRequestSchema,
  type ApprovedCodexTaskScope,
  type EventRecord,
  type ExternalChatToolItem,
  type ExternalToolKind,
  type HubToNodeMsg,
  type NodeToHubMsg,
  type PrimaryRepoBaseline,
  type PrimaryRepoVerifyResult,
  type RoomParticipant,
  type RoomPlaybook,
  type RoomSquadPresetId,
  type RoomTacticalRoleId,
  isValidSquadPreset,
  isValidTacticalRole,
  type RoomRecord,
  type RoomBrainActionReceipt,
  type RoomBrainRequestRecord,
  type RoomBrainTriggerKind,
  type RoomRelayKind,
  type RoomRelayRecord,
  type RoomRelayStatus,
  type RoomRequestUsageItem,
  type RoomTurnMeta,
  type RoomSummaryWatermark,
  type UiWsClientMsg,
  type UiWsServerMsg,
  type WorkBuddyAccessStage,
  type WorktreeInspectResult,
  digestObject,
  randomId,
  redactText,
  codexTaskScopeBlockReason,
} from '@cockpit/contracts';
import { HubDatabase } from './db.js';
import { AuthService, type AuthConfig, type AuthContext } from './auth.js';
import { ArtifactStore } from './artifacts.js';
import {
  DecisionConflict,
  InvalidDecision,
  DialogueRoomEngine,
  buildAutoDialoguePrompt,
  buildExecutionDispatchPrompt,
  classifyChannelFailure,
  isRoomDiscussionFrozen,
  parseAllMembersMention,
  parseDialogueSignalFromReply,
  parseHumanDispatchIntent,
  parseMasterBrainMention,
  parseMentionRelayIntent,
  resolveMemberDefaults,
  resolveProviderGroup,
} from './rooms.js';
import {
  DEFAULT_WATCHDOG_COOLDOWN_MS,
  DEFAULT_WATCHDOG_STALL_MS,
  MAX_CONSECUTIVE_WATCHDOG_INTERVENTIONS,
  buildRoomBrainPrompt,
  evaluateRoomStallWatchdog,
  mapBrainRequestRow,
  parseBrainReplyAndActions,
  type RoomBrainAction,
} from './room-brain.js';
import { MasterBrainService } from './brain.js';
import { QuotaPoolLedger } from './quota-ledger.js';
import { SettingsStore } from './settings.js';
import { StudioEngine, classifyDshPermissionError } from './studio.js';
import { parseStudioPlan } from './plan-synthesis.js';
import { buildHostSummaryPrompt, parseHostSummary, reportedTurnModel } from './discussion-summary.js';
import { buildRoomWorkflowGraph, buildThreeScenarioWorkflowShowcase } from './workflow-graph.js';
import { CHATGPT_DEFAULT_EFFORT, CHATGPT_DEFAULT_MODEL, ChatGptRemoteMcpService } from './chatgpt-mcp.js';
import { CommandHttpError, ToolCore } from './tool-core.js';
import { WorkBuddyTurns } from './wb-turns.js';
import { RelayLedger, mapRelayRow, normalizeCodexSessionId, waitsForSandboxRestoration, type RelayRow } from './relay-ledger.js';
import { readAntiRelayReceipt, readLocalOriginalSessionTail, reconcileLocalRelayReceipt } from './relay-native-receipt.js';
import { formatStudioTaskOwnerOverride, studioTaskDefinitionDigest, type StudioPlanDispatchItem } from './plan-dispatch.js';

export interface HubServerOptions {
  antigravityReceiptsDir?: string;
  codexSessionsDir?: string;
  wbConfigDir?: string;
  autoDispatchWorkBuddy?: boolean;
  host?: string;
  port?: number;
  dataDir: string;
  webDistDir?: string;
  publicOrigins?: string[];
  publicHosts?: string[];
  secureCookie?: boolean;
}

interface UiClient {
  ws: WebSocket;
  subscribed: boolean;
  lastSentSeq: number;
}

interface SseClient {
  res: ServerResponse;
  lastSentSeq: number;
  heartbeat: ReturnType<typeof setInterval>;
}

interface ConnectedNode {
  nodeId: string;
  connectionEpoch: number;
  ws: WebSocket;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

interface DshSummaryRequest {
  request_id: string;
  watermark_json: string;
  trigger_reason: 'consensus' | 'capped' | 'closed';
  status: string;
  raw_hash?: string;
  target_session_id?: string;
}

interface RoomBrainCompletionResult {
  ok: boolean;
  statusCode: number;
  duplicate?: boolean;
  request?: RoomBrainRequestRecord;
  actions?: RoomBrainActionReceipt[];
  error?: string;
}

function isRelayTransportFailure(message: string): boolean {
  return /\bHTTP\s*400\b|\b(?:502|503|504)\b|transport error|InvalidArgument|User location is not supported/i.test(message);
}

function relayRetryLimit(message: string): number {
  if (/^\[SESSION_LOCKED\]/.test(message)) return 1;
  if (/^\[(?:NEEDS_REVIEW|PERMISSION_DENIED|CODEX_SCOPE_NOT_STARTED)\]/.test(message)) return 0;
  return isRelayTransportFailure(message) ? 2 : 0;
}

export class HubServer {
  public readonly db: HubDatabase;
  public readonly auth: AuthService;
  public readonly artifacts: ArtifactStore;
  public readonly rooms: DialogueRoomEngine;
  public readonly quotaLedger: QuotaPoolLedger;
  public readonly studio: StudioEngine;
  public readonly brain: MasterBrainService;
  public readonly settings: SettingsStore;
  public readonly toolCore: ToolCore;
  public readonly httpServer: Server;
  private readonly workBuddy: WorkBuddyTurns;
  private readonly chatGptMcp: ChatGptRemoteMcpService;
  private readonly relays: RelayLedger;
  private readonly antigravityReceiptsDir?: string;
  private readonly codexSessionsDir?: string;

  private readonly host: string;
  private port: number;
  private readonly webDistDir?: string;
  private readonly uiWss = new WebSocketServer({ noServer: true });
  private readonly nodeWss = new WebSocketServer({ noServer: true });
  private readonly uiClients = new Set<UiClient>();
  private readonly sseClients = new Set<SseClient>();
  private readonly connectedNodes = new Map<string, ConnectedNode>();
  private readonly pendingNodeRpcs = new Map<
    string,
    { nodeId: string; resolve: (data: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout>;
      onProgress?: (msg: Extract<NodeToHubMsg, { type: 'node.rpc.progress' }>) => void }
  >();
  private readonly drivingGroupRooms = new Set<string>();
  private readonly activeDispatches = new Set<string>();
  private readonly completingBrainRequests = new Map<string, Promise<RoomBrainCompletionResult>>();
  private summaryQueueReady = false;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private externalSyncTimer: ReturnType<typeof setInterval> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private readonly watchdogEscalatedProgressAt = new Map<string, number>();
  private lastKnownGlobalSeq = 0;
  private stopping = false;
  /** 讨论组 429/断网退避重试间隔（默认 1500ms，自动化测试可覆写加快验证） */
  public transientRetryDelayMs = 1500;
  /** 0-Token 停滞看门狗静默阈值（默认 90 秒）、冷却窗（5 分钟）与连续介入上限（2 次） */
  public watchdogStallMs = DEFAULT_WATCHDOG_STALL_MS;
  public watchdogCooldownMs = DEFAULT_WATCHDOG_COOLDOWN_MS;
  public watchdogMaxConsecutive = MAX_CONSECUTIVE_WATCHDOG_INTERVENTIONS;
  private readonly authConfig: AuthConfig;

  constructor(opts: HubServerOptions) {
    this.host = opts.host ?? '127.0.0.1';
    this.port = opts.port ?? 3721;
    this.webDistDir = opts.webDistDir ? resolvePath(opts.webDistDir) : undefined;
    this.antigravityReceiptsDir = opts.antigravityReceiptsDir;
    this.codexSessionsDir = opts.codexSessionsDir;

    this.db = new HubDatabase(opts.dataDir);
    const allowedHosts = new Set<string>([
      `127.0.0.1:${this.port}`,
      `localhost:${this.port}`,
      ...(opts.publicHosts ?? []).map((h) => h.toLowerCase()),
    ]);
    const allowedOrigins = new Set<string>([
      `http://127.0.0.1:${this.port}`,
      `http://localhost:${this.port}`,
      'http://127.0.0.1:5173',
      'http://localhost:5173',
      ...(opts.publicOrigins ?? []).map((o) => o.toLowerCase()),
    ]);
    this.authConfig = {
      allowedHosts,
      allowedOrigins,
      secureCookie: opts.secureCookie ?? false,
    };

    this.auth = new AuthService(this.db, this.authConfig);
    this.artifacts = new ArtifactStore(this.db);
    this.settings = new SettingsStore(opts.dataDir);
    this.rooms = new DialogueRoomEngine(this.db, (evs) => this.broadcastEvents(evs), opts.autoDispatchWorkBuddy);
    this.relays = new RelayLedger(this.db, this.rooms, evs => this.broadcastEvents(evs), (row, events) => {
      if (row.task_id && this.studio.getTask(String(row.task_id))) {
        this.studio.recordDispatchReceiptInTx({ roomId: String(row.room_id), taskId: String(row.task_id),
          requestId: String(row.idempotency_key), handoffRev: Number(row.task_handoff_rev ?? 0),
          status: 'completed', summary: '原请求回复已核对并回群' }, events);
      }
    }, row => row.spec_digest && row.task_id
      ? this.studio.canSendPlanDispatchInTx({ roomId: String(row.room_id), taskId: String(row.task_id),
        idempotencyKey: String(row.idempotency_key), relayId: String(row.relay_id),
        onlineNodeIds: new Set(this.connectedNodes.keys()) })
      : { allowed: true });
    this.workBuddy = new WorkBuddyTurns(this.db, this.rooms,
      process.env.COCKPIT_LOCAL_NODE_ID ?? 'local-win11', opts.wbConfigDir,
      nodeId => this.connectedNodes.has(nodeId),
      (seat, request, prompt) => this.callNodeRpc(seat.nodeId, 'sessions.send', {
        tool: 'workbuddy', workBuddyFullCli: true, sessionId: request.targetSessionId, message: prompt, cwd: seat.cwd,
        allowFallback: false, roomId: request.roomId, speakerLabel: seat.roleLabel,
        preferredModel: seat.model, preferredEffort: seat.reasoningEffort,
      }, 615_000) as Promise<{ sessionId?: string; resumedOriginal?: boolean; reply?: string }>,
      (roomId, result) => {
        if (result.readyForHostSummary) void this.runHostAutoSummary(roomId, result.readyForHostSummary);
        else if (result.room?.status === 'active') void this.driveGroupChatNextSpeaker(roomId);
      });
    this.quotaLedger = new QuotaPoolLedger(this.db);
    this.chatGptMcp = new ChatGptRemoteMcpService(opts.dataDir, this.db, this.rooms, {
      onEvents: (evs) => this.broadcastEvents(evs),
      onTurnRecorded: (roomId, result) => {
        if (result.readyForHostSummary) {
          void this.runHostAutoSummary(roomId, result.readyForHostSummary as 'consensus' | 'capped' | 'closed');
        } else if (result.room?.status === 'active') {
          void this.driveGroupChatNextSpeaker(roomId);
        }
      },
    });
    this.studio = new StudioEngine(this.db, this.rooms, (evs) => this.broadcastEvents(evs), this.quotaLedger);
    this.brain = new MasterBrainService(this.db, (evs) => this.broadcastEvents(evs), {
      getDynamicConfig: () => {
        const s = this.settings.getInternal();
        return { baseUrl: s.apiBaseUrl, apiKey: s.apiKey, model: s.brainModel };
      },
    });
    this.toolCore = new ToolCore(this.db, this.rooms, this.brain, {
      onEvents: (evs) => this.broadcastEvents(evs),
      flushNodeOutbox: (nid) => this.flushNodeOutbox(nid),
      revokeNodeConnection: (nid) => this.disconnectNode(nid, 4003, '节点凭据已吊销'),
    });

    this.httpServer = createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    this.httpServer.on('upgrade', (req, socket, head) => {
      this.handleUpgrade(req, socket, head);
    });
  }

  public async start(): Promise<{ host: string; port: number; url: string }> {
    // 启动瞬间尚无任何活跃节点 WebSocket，重置上次异常退出残留的“假在线”状态，等各节点真实重连上报最新引擎档位
    this.db.db.prepare(`UPDATE nodes SET status = 'offline' WHERE status IN ('online', 'reconciling')`).run();

    await new Promise<void>((resolve, reject) => {
      this.httpServer.once('error', reject);
      this.httpServer.listen(this.port, this.host, () => {
        const addr = this.httpServer.address();
        if (addr && typeof addr === 'object') {
          this.port = addr.port;
          this.authConfig.allowedHosts.add(`127.0.0.1:${this.port}`);
          this.authConfig.allowedHosts.add(`localhost:${this.port}`);
          this.authConfig.allowedOrigins.add(`http://127.0.0.1:${this.port}`);
          this.authConfig.allowedOrigins.add(`http://localhost:${this.port}`);
        }
        resolve();
      });
    });

    // 每 10 秒检查心跳超时（连续 3 次缺失即 30 秒无心跳标记离线，保留租约不重派）
    this.heartbeatTimer = setInterval(() => this.checkStaleNodesAndApprovals(), 10_000);
    // 每 2 秒轻量同步外部双桌面直连 MCP (agent-room-mcp) 直接写入 SQLite 的新房间与新发言，让网页大屏秒级实时围观！
    this.lastKnownGlobalSeq = this.db.getLatestGlobalSeq();
    this.workBuddy.recover();
    this.relays.recover();
    this.externalSyncTimer = setInterval(() => {
      this.pollExternalMcpEvents();
      try { this.workBuddy.poll(); }
      catch (err) { console.warn('WB 待办轮询暂缓', redactText(String(err))); }
      this.reconcileNativeRelayReceipts();
      void this.resumeRelayQueues();
      this.resumePlanDispatches();
    }, 2000);
    // 每 15 秒执行一次 0-Token 停滞看门狗扫描（仅在全场彻底空闲且仍有未结工作静默满 90 秒时唤醒 DSH Flash 主脑一次）
    this.watchdogTimer = setInterval(() => {
      try {
        this.runStallWatchdog();
      } catch (err) {
        console.warn('停滞看门狗扫描暂缓', redactText(String(err)));
      }
    }, 15_000);
    return { host: this.host, port: this.port, url: `http://${this.host}:${this.port}` };
  }

  public async stop(): Promise<void> {
    this.stopping = true;
    this.workBuddy.stop();
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.externalSyncTimer) clearInterval(this.externalSyncTimer);
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    for (const c of this.uiClients) c.ws.close(1001, 'Hub 正在停止');
    for (const s of this.sseClients) {
      clearInterval(s.heartbeat);
      try {
        s.res.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();
    for (const [reqId, pending] of this.pendingNodeRpcs.entries()) {
      clearTimeout(pending.timer);
      this.pendingNodeRpcs.delete(reqId);
      pending.reject(new Error('Hub 正在停止'));
    }
    for (const n of this.connectedNodes.values()) n.ws.close(1001, 'Hub 正在停止');
    this.connectedNodes.clear();
    await new Promise<void>((resolve) => this.httpServer.close(() => resolve()));
    this.db.close();
  }

  public getPort(): number {
    return this.port;
  }

  private checkStaleNodesAndApprovals(): void {
    const now = Date.now();
    const events: EventRecord[] = [];
    this.db.transaction(() => {
      // 1. 节点失联检测
      const staleNodes = this.db.db
        .prepare(`SELECT node_id FROM nodes WHERE status = 'online' AND last_heartbeat_at < ?`)
        .all(now - 30_000) as Array<{ node_id: string }>;
      for (const n of staleNodes) {
        this.db.db.prepare(`UPDATE nodes SET status = 'offline' WHERE node_id = ?`).run(n.node_id);
        events.push(
          this.db.appendEvent({
            nodeId: n.node_id,
            kind: 'node.status',
            body: { nodeId: n.node_id, status: 'offline', reason: '连续 3 次未收到心跳，保留当前租约等待重连核对' },
            ts: now,
          })
        );
      }

      // 2. 审批超时默认拒绝
      const expiredApprovals = this.db.db
        .prepare(`SELECT approval_id, task_id, run_id, node_id FROM approvals WHERE status = 'pending' AND expires_at < ?`)
        .all(now) as Array<{ approval_id: string; task_id: string; run_id: string; node_id: string }>;
      for (const a of expiredApprovals) {
        this.db.db.prepare(`UPDATE approvals SET status = 'expired', revision = revision + 1 WHERE approval_id = ?`).run(a.approval_id);
        events.push(
          this.db.appendEvent({
            taskId: a.task_id,
            runId: a.run_id,
            nodeId: a.node_id,
            kind: 'approval.decided',
            body: { approvalId: a.approval_id, decision: 'deny', decidedBy: 'system:timeout', reason: '审批超时自动拒绝' },
            ts: now,
          })
        );
      }
    });
    if (events.length > 0) this.broadcastEvents(events);
  }

  private handleUpgrade(req: IncomingMessage, socket: import('node:stream').Duplex, head: Buffer): void {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    const hostCheck = this.auth.validateHostAndOrigin(req, url.pathname === '/ws');
    if (!hostCheck.ok) {
      socket.write(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\n${hostCheck.error}`);
      socket.destroy();
      return;
    }

    if (url.pathname === '/ws') {
      const actor = this.auth.verifyHumanRequest(req, false);
      if (!actor) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n需要已配对的人类会话 Cookie');
        socket.destroy();
        return;
      }
      this.uiWss.handleUpgrade(req, socket, head, (ws) => this.onUiConnection(ws));
      return;
    }

    if (url.pathname === '/node-ws') {
      const nodeActor = this.auth.verifyNodeBearer(req);
      if (!nodeActor || !nodeActor.nodeId) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n无效或已吊销的 Node 凭据');
        socket.destroy();
        return;
      }
      this.nodeWss.handleUpgrade(req, socket, head, (ws) => this.onNodeConnection(ws, nodeActor.nodeId!));
      return;
    }

    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
  }

  private onUiConnection(ws: WebSocket): void {
    const client: UiClient = { ws, subscribed: false, lastSentSeq: 0 };
    this.uiClients.add(client);

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as UiWsClientMsg;
        if (msg.type === 'ping') {
          this.sendUi(ws, { type: 'pong', ts: msg.ts });
          return;
        }
        if (msg.type === 'subscribe') {
          const currentStreamId = this.db.getStreamId();
          if (msg.streamId !== currentStreamId) {
            this.sendUi(ws, {
              type: 'resync_required',
              reason: '流标识 streamId 已变更（可能经历备份恢复），请重新获取一致快照',
              currentStreamId,
              oldestAvailableSeq: 1,
            });
            return;
          }
          client.subscribed = true;
          let cursor = Math.max(0, Number(msg.afterSeq) || 0);
          while (true) {
            const batch = this.db.getEventsAfter(cursor, 200);
            if (batch.length === 0) break;
            const throughSeq = batch[batch.length - 1]!.globalSeq;
            this.sendUi(ws, {
              type: 'event.batch',
              streamId: currentStreamId,
              fromExclusive: cursor,
              throughSeq,
              events: batch,
            });
            cursor = throughSeq;
            if (batch.length < 200) break;
          }
          client.lastSentSeq = Math.max(cursor, this.db.getLatestGlobalSeq());
        }
      } catch {
        // 忽略非法客户端帧
      }
    });

    ws.on('close', () => {
      this.uiClients.delete(client);
    });
  }

  private sendUi(ws: WebSocket, msg: UiWsServerMsg): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  private pollExternalMcpEvents(): void {
    if (this.stopping || (this.uiClients.size === 0 && this.sseClients.size === 0)) {
      this.lastKnownGlobalSeq = this.db.getLatestGlobalSeq();
      return;
    }
    try {
      const latest = this.db.getLatestGlobalSeq();
      if (latest > this.lastKnownGlobalSeq) {
        const fresh = this.db.getEventsAfter(this.lastKnownGlobalSeq, 100);
        this.lastKnownGlobalSeq = latest;
        if (fresh.length > 0) this.broadcastEvents(fresh);
      }
    } catch {
      // 忽略偶发并发读竞争，下一轮继续同步
    }
  }

  public broadcastEvents(events: EventRecord[]): void {
    if (events.length === 0) return;
    const sorted = [...events].sort((a, b) => a.globalSeq - b.globalSeq);
    const streamId = this.db.getStreamId();
    const throughSeq = sorted[sorted.length - 1]!.globalSeq;
    if (throughSeq > this.lastKnownGlobalSeq) this.lastKnownGlobalSeq = throughSeq;
    for (const client of this.uiClients) {
      if (!client.subscribed || client.ws.readyState !== WebSocket.OPEN) continue;
      const fresh = sorted.filter((e) => e.globalSeq > client.lastSentSeq);
      if (fresh.length === 0) continue;
      const fromExclusive = client.lastSentSeq;
      this.sendUi(client.ws, { type: 'event.batch', streamId, fromExclusive, throughSeq, events: fresh });
      client.lastSentSeq = throughSeq;
    }
    for (const sse of this.sseClients) {
      if (sse.res.writableEnded || sse.res.destroyed) continue;
      const fresh = sorted.filter((e) => e.globalSeq > sse.lastSentSeq);
      if (fresh.length === 0) continue;
      const fromExclusive = sse.lastSentSeq;
      const payload: UiWsServerMsg = { type: 'event.batch', streamId, fromExclusive, throughSeq, events: fresh };
      try {
        sse.res.write(`data: ${JSON.stringify(payload)}\n\n`);
        sse.lastSentSeq = throughSeq;
      } catch {
        // ignore broken pipe; close handler will clean up
      }
    }
  }

  private onNodeConnection(ws: WebSocket, nodeId: string): void {
    // 递增 connectionEpoch 并踢掉同 nodeId 的旧连接，旧连接绝不再接收新命令
    let epoch = 1;
    this.db.transaction(() => {
      const row = this.db.db.prepare('SELECT connection_epoch FROM nodes WHERE node_id = ?').get(nodeId) as
        | { connection_epoch: number }
        | undefined;
      epoch = (row?.connection_epoch ?? 0) + 1;
      if (row) {
        this.db.db.prepare(`UPDATE nodes SET connection_epoch = ?, status = 'reconciling' WHERE node_id = ?`).run(epoch, nodeId);
      }
    });

    const prev = this.connectedNodes.get(nodeId);
    if (prev && prev.ws !== ws) {
      try {
        prev.ws.close(4001, '已被更新的节点连接取代');
      } catch {
        // 忽略
      }
    }
    const conn: ConnectedNode = { nodeId, connectionEpoch: epoch, ws };
    this.connectedNodes.set(nodeId, conn);

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as NodeToHubMsg;
        this.handleNodeMessage(conn, msg);
      } catch (err) {
        console.error(`[hub] 解析节点 ${nodeId} 消息失败:`, err);
      }
    });

    ws.on('close', () => {
      if (this.stopping) return;
      const current = this.connectedNodes.get(nodeId);
      if (current && current.connectionEpoch === epoch) {
        this.connectedNodes.delete(nodeId);
        const now = Date.now();
        const ev = this.db.transaction(() => {
          this.db.db.prepare(`UPDATE nodes SET status = CASE WHEN status = 'revoked' THEN 'revoked' ELSE 'offline' END WHERE node_id = ?`).run(nodeId);
          return this.db.appendEvent({
            nodeId,
            kind: 'node.status',
            body: { nodeId, status: 'offline', reason: '节点 WebSocket 连接已断开，租约保持挂起待重连对账' },
            ts: now,
          });
        });
        this.broadcastEvents([ev]);
      }
    });
  }

  private disconnectNode(nodeId: string, code: number, reason: string): void {
    const conn = this.connectedNodes.get(nodeId);
    if (conn) {
      this.connectedNodes.delete(nodeId);
      conn.ws.close(code, reason);
    }
  }

  private sendNode(conn: ConnectedNode, msg: HubToNodeMsg): void {
    if (conn.ws.readyState === WebSocket.OPEN) {
      conn.ws.send(JSON.stringify(msg));
    }
  }

  private handleNodeMessage(conn: ConnectedNode, msg: NodeToHubMsg): void {
    const current = this.connectedNodes.get(conn.nodeId);
    if (!current || current.connectionEpoch !== conn.connectionEpoch) return; // 拒绝旧连接干扰

    const now = Date.now();
    switch (msg.type) {
      case 'node.hello': {
        const result = this.db.transaction(() => {
          const savedWorkspaces = this.settings.getInternal().workspaces.filter((w) => w.nodeId === conn.nodeId);
          const mergedWorkspaces = [...msg.workspaces, ...savedWorkspaces.filter((sw) => !msg.workspaces.some((mw) => mw.workspaceId === sw.workspaceId))];

          this.db.db
            .prepare(
              `INSERT INTO nodes (node_id, label, os, status, instance_id, connection_epoch, tags_json, profiles_json, workspaces_json, metrics_json, last_heartbeat_at, created_at)
               VALUES (?, ?, ?, 'online', ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(node_id) DO UPDATE SET
                 label = excluded.label,
                 os = excluded.os,
                 status = CASE WHEN nodes.status = 'revoked' THEN 'revoked' ELSE 'online' END,
                 instance_id = excluded.instance_id,
                 connection_epoch = excluded.connection_epoch,
                 tags_json = excluded.tags_json,
                 profiles_json = excluded.profiles_json,
                 workspaces_json = excluded.workspaces_json,
                 metrics_json = excluded.metrics_json,
                 last_heartbeat_at = excluded.last_heartbeat_at`
            )
            .run(
              conn.nodeId,
              msg.label,
              msg.os,
              msg.instanceId,
              conn.connectionEpoch,
              JSON.stringify(msg.tags),
              JSON.stringify(msg.profiles),
              JSON.stringify(mergedWorkspaces),
              JSON.stringify(msg.metrics),
              now,
              now
            );

          // 收集该节点所有活跃 Run 的已确认连续游标
          const runs = this.db.db
            .prepare('SELECT run_id, last_source_seq FROM runs WHERE node_id = ?')
            .all(conn.nodeId) as Array<{ run_id: string; last_source_seq: number }>;
          const ackCursors: Record<string, number> = {};
          for (const r of runs) ackCursors[r.run_id] = Number(r.last_source_seq);

          // 收集该节点所有已冻结的 Lease，重连后强制同步冻结代次
          const frozenLeases = (
            this.db.db
              .prepare(`SELECT lease_id, lease_epoch FROM leases WHERE node_id = ? AND status IN ('frozen', 'handed_off', 'discarded')`)
              .all(conn.nodeId) as Array<{ lease_id: string; lease_epoch: number }>
          ).map((l) => ({ leaseId: l.lease_id, leaseEpoch: Number(l.lease_epoch) }));

          const ev = this.db.appendEvent({
            nodeId: conn.nodeId,
            kind: 'node.status',
            body: {
              nodeId: conn.nodeId,
              label: msg.label,
              status: 'online',
              connectionEpoch: conn.connectionEpoch,
              metrics: msg.metrics,
              profileCount: msg.profiles.length,
            },
            ts: now,
          });
          return { ackCursors, frozenLeases, ev };
        });

        this.sendNode(conn, {
          type: 'hub.welcome',
          protocolVersion: 1,
          connectionEpoch: conn.connectionEpoch,
          ackCursors: result.ackCursors,
          reconcileRequest: { commandIds: [], frozenLeases: result.frozenLeases },
        });
        this.broadcastEvents([result.ev]);
        this.flushNodeOutbox(conn.nodeId);
        break;
      }

      case 'node.heartbeat': {
        this.db.db
          .prepare(`UPDATE nodes SET metrics_json = ?, last_heartbeat_at = ?, status = CASE WHEN status = 'revoked' THEN 'revoked' ELSE 'online' END WHERE node_id = ?`)
          .run(JSON.stringify(msg.metrics), now, conn.nodeId);
        break;
      }

      case 'receipt': {
        const emitted = this.db.transaction(() => {
          const evs: EventRecord[] = [];
          const outboxStatus = msg.state === 'received' || msg.state === 'executing' ? 'sent' : 'acked';
          this.db.db.prepare('UPDATE outbox SET delivery_status = ?, updated_at = ? WHERE command_id = ?').run(outboxStatus, now, msg.commandId);
          this.db.db
            .prepare('UPDATE commands SET status = ?, result_ref = COALESCE(?, result_ref), error = COALESCE(?, error), updated_at = ? WHERE command_id = ?')
            .run(msg.state, msg.resultRef ?? null, msg.error ?? null, now, msg.commandId);

          // 同步更新 Run / Task / Approval / Handoff / Budget
          const outboxRow = this.db.db.prepare('SELECT * FROM outbox WHERE command_id = ?').get(msg.commandId) as
            | Record<string, unknown>
            | undefined;
          const kind = outboxRow ? String(outboxRow.kind) : '';
          const runId = msg.runId ?? (outboxRow?.run_id ? String(outboxRow.run_id) : undefined);
          const taskId = outboxRow?.task_id ? String(outboxRow.task_id) : undefined;

          if (kind === 'run.start' && runId) {
            if (msg.state === 'executing') {
              this.db.db.prepare(`UPDATE runs SET status = 'running' WHERE run_id = ?`).run(runId);
            } else if (msg.state === 'failed') {
              this.db.db.prepare(`UPDATE runs SET status = 'failed', ended_at = ?, stop_reason = ? WHERE run_id = ?`).run(now, msg.error ?? '启动失败', runId);
              if (taskId) this.db.db.prepare(`UPDATE tasks SET status = 'failed', revision = revision + 1, updated_at = ? WHERE task_id = ?`).run(now, taskId);
              this.db.settleBudget(`call_${runId}`, { status: 'released' });
            } else if (msg.state === 'outcome_unknown') {
              this.db.db.prepare(`UPDATE runs SET status = 'outcome_unknown', stop_reason = ? WHERE run_id = ?`).run(msg.error ?? '结果未知，待人工核对', runId);
              if (taskId) this.db.db.prepare(`UPDATE tasks SET status = 'outcome_unknown', revision = revision + 1, updated_at = ? WHERE task_id = ?`).run(now, taskId);
              this.db.settleBudget(`call_${runId}`, { status: 'unknown_held' });
            }
          } else if (kind === 'run.approval' && outboxRow) {
            const payload = JSON.parse(String(outboxRow.payload_json)) as { approvalId?: string };
            if (payload.approvalId && msg.state === 'succeeded') {
              this.db.db.prepare(`UPDATE approvals SET status = 'applied', applied_at = ?, revision = revision + 1 WHERE approval_id = ?`).run(now, payload.approvalId);
              if (runId) this.db.db.prepare(`UPDATE runs SET status = 'running' WHERE run_id = ? AND status = 'awaiting_approval'`).run(runId);
              if (taskId) this.db.db.prepare(`UPDATE tasks SET status = 'running', updated_at = ? WHERE task_id = ? AND status = 'awaiting_approval'`).run(now, taskId);
              evs.push(
                this.db.appendEvent({
                  taskId,
                  runId,
                  nodeId: conn.nodeId,
                  kind: 'approval.applied',
                  body: { approvalId: payload.approvalId, commandId: msg.commandId },
                  causedBy: msg.commandId,
                  ts: now,
                })
              );
            }
          } else if (kind === 'run.cancel' && runId) {
            if (msg.state === 'succeeded') {
              this.db.db.prepare(`UPDATE runs SET status = 'cancelled', stop_reason = 'cancelled', ended_at = ? WHERE run_id = ?`).run(now, runId);
              if (taskId) this.db.db.prepare(`UPDATE tasks SET status = 'cancelled', revision = revision + 1, updated_at = ? WHERE task_id = ?`).run(now, taskId);
              this.db.settleBudget(`call_${runId}`, { status: 'released' });
              evs.push(
                this.db.appendEvent({
                  taskId,
                  runId,
                  nodeId: conn.nodeId,
                  kind: 'run.status',
                  body: { status: 'cancelled', reason: '节点已确认取消' },
                  causedBy: msg.commandId,
                  ts: now,
                })
              );
            } else if (msg.state === 'outcome_unknown') {
              this.db.db.prepare(`UPDATE runs SET status = 'outcome_unknown', stop_reason = '取消超时待核对' WHERE run_id = ?`).run(runId);
              if (taskId) this.db.db.prepare(`UPDATE tasks SET status = 'outcome_unknown', updated_at = ? WHERE task_id = ?`).run(now, taskId);
            }
          } else if (kind === 'run.steer' && runId && msg.state === 'succeeded') {
            evs.push(
              this.db.appendEvent({
                taskId,
                runId,
                nodeId: conn.nodeId,
                kind: 'steer.delivered',
                body: { commandId: msg.commandId, mode: msg.data?.mode ?? 'delivered' },
                causedBy: msg.commandId,
                ts: now,
              })
            );
          } else if (kind === 'lease.freeze' && taskId && msg.state === 'succeeded') {
            // 源端已持久冻结旧代次并停写，通知结果更新状态
            const handoffPayload = JSON.parse(String(outboxRow?.payload_json ?? '{}')) as { handoffId?: string; toNodeId?: string; toProfileId?: string };
            if (handoffPayload.handoffId) {
              this.db.db
                .prepare(`UPDATE handoffs SET state = 'source_frozen', updated_at = ? WHERE handoff_id = ?`)
                .run(now, handoffPayload.handoffId);
              evs.push(
                this.db.appendEvent({
                  taskId,
                  runId,
                  nodeId: conn.nodeId,
                  kind: 'handoff.updated',
                  body: {
                    handoffId: handoffPayload.handoffId,
                    stage: 'source_frozen',
                    headSha: msg.data?.headSha ?? null,
                    bundleArtifactId: msg.data?.bundleArtifactId ?? null,
                  },
                  causedBy: msg.commandId,
                  ts: now,
                })
              );
            }
          } else if (kind === 'lease.merge' && taskId) {
            if (msg.state === 'succeeded') {
              this.db.db.prepare(`UPDATE tasks SET status = 'completed', revision = revision + 1, updated_at = ? WHERE task_id = ?`).run(now, taskId);
              if (outboxRow?.lease_id) {
                this.db.db.prepare(`UPDATE leases SET status = 'merged', updated_at = ? WHERE lease_id = ?`).run(now, String(outboxRow.lease_id));
              }
              evs.push(
                this.db.appendEvent({
                  taskId,
                  nodeId: conn.nodeId,
                  kind: 'system.notice',
                  body: { notice: '候选提交已合入本地目标分支', mergedSha: msg.data?.mergedSha ?? null },
                  causedBy: msg.commandId,
                  ts: now,
                })
              );
            } else if (msg.state === 'failed') {
              evs.push(
                this.db.appendEvent({
                  taskId,
                  nodeId: conn.nodeId,
                  kind: 'system.notice',
                  body: { notice: `合并中止：${msg.error ?? '目标分支已移动或存在冲突'}`, conflict: true },
                  causedBy: msg.commandId,
                  ts: now,
                })
              );
            }
          } else if (kind === 'profile.probe' && msg.state === 'succeeded' && msg.data?.profile) {
            // 将节点实测的档位能力证据写回 nodes 表
            const nodeRow = this.db.db.prepare('SELECT profiles_json FROM nodes WHERE node_id = ?').get(conn.nodeId) as
              | { profiles_json: string }
              | undefined;
            if (nodeRow) {
              const profiles = JSON.parse(nodeRow.profiles_json) as Array<Record<string, unknown>>;
              const updated = msg.data.profile as Record<string, unknown>;
              const idx = profiles.findIndex((p) => p.profileId === updated.profileId);
              if (idx >= 0) profiles[idx] = updated;
              else profiles.push(updated);
              this.db.db.prepare('UPDATE nodes SET profiles_json = ? WHERE node_id = ?').run(JSON.stringify(profiles), conn.nodeId);
            }
          }
          return evs;
        });
        if (emitted.length > 0) this.broadcastEvents(emitted);
        break;
      }

      case 'event.batch': {
        const res = this.db.transaction(() => {
          const runRow = this.db.db.prepare('SELECT * FROM runs WHERE run_id = ?').get(msg.runId) as Record<string, unknown> | undefined;
          if (!runRow) return { ackSeq: 0, emitted: [] as EventRecord[], gapNeeded: undefined as { from: number; to: number } | undefined };

          let continuousSeq = Number(runRow.last_source_seq);
          const emitted: EventRecord[] = [];
          const sorted = [...msg.events].sort((a, b) => a.sourceSeq - b.sourceSeq);

          for (const item of sorted) {
            // 去重检查：已落库的 (runId, sourceSeq) 跳过重复
            const dup = this.db.db
              .prepare('SELECT event_id, kind FROM events WHERE run_id = ? AND source_seq = ?')
              .get(msg.runId, item.sourceSeq) as { event_id: string; kind: string } | undefined;
            if (dup) continue;

            const ev = this.db.appendEvent({
              taskId: msg.taskId,
              runId: msg.runId,
              nodeId: conn.nodeId,
              sourceSeq: item.sourceSeq,
              kind: item.kind,
              body: item.body,
              causedBy: item.causedBy,
              ts: item.ts || now,
            });
            emitted.push(ev);

            // 投影核心状态表（审批 / 门禁 / 用量 / 终态）
            this.projectNodeEventInTx(conn.nodeId, msg.taskId, msg.runId, runRow, item, now);
          }

          // 计算从 continuousSeq 往后的严格连续前缀（支持已落库的 output.gap 桥接）
          while (true) {
            const nextSeq = continuousSeq + 1;
            const hasEvent = this.db.db.prepare('SELECT 1 FROM events WHERE run_id = ? AND source_seq = ?').get(msg.runId, nextSeq);
            if (hasEvent) {
              continuousSeq = nextSeq;
              continue;
            }
            const gap = this.db.db
              .prepare('SELECT through_source_seq FROM event_gaps WHERE run_id = ? AND from_source_seq = ?')
              .get(msg.runId, nextSeq) as { through_source_seq: number } | undefined;
            if (gap) {
              continuousSeq = Number(gap.through_source_seq);
              continue;
            }
            break;
          }

          if (continuousSeq > Number(runRow.last_source_seq)) {
            this.db.db.prepare('UPDATE runs SET last_source_seq = ? WHERE run_id = ?').run(continuousSeq, msg.runId);
          }

          // 若收到更高序号但存在缺口，通知 Runner 补传缺段
          const maxReceived = sorted.length > 0 ? sorted[sorted.length - 1]!.sourceSeq : continuousSeq;
          const gapNeeded = maxReceived > continuousSeq ? { from: continuousSeq + 1, to: maxReceived - 1 } : undefined;
          const completedRun = sorted.some((e) => e.kind === 'run.completed');
          const failedRunEv = sorted.find((e) => e.kind === 'run.failed');
          const failedRunMsg = failedRunEv ? String(failedRunEv.body?.message ?? '执行失败') : undefined;
          return { ackSeq: continuousSeq, emitted, gapNeeded, completedRun, failedRunMsg };
        });

        this.sendNode(conn, { type: 'event.ack', runId: msg.runId, throughSourceSeq: res.ackSeq });
        if (res.gapNeeded && res.gapNeeded.from <= res.gapNeeded.to) {
          this.sendNode(conn, { type: 'gap.request', runId: msg.runId, fromSourceSeq: res.gapNeeded.from, throughSourceSeq: res.gapNeeded.to });
        }
        if (res.emitted.length > 0) this.broadcastEvents(res.emitted);

        // 若该 Run 属于“AI 自动互聊房间”，自动收集其真实回复并传球给下一位 AI；若失败则记录错误并升级人工，防止房间永久卡死
        if (res.completedRun) {
          this.advanceAutoDialogueAfterRun(msg.runId);
        } else if (res.failedRunMsg) {
          this.advanceAutoDialogueAfterRun(msg.runId, res.failedRunMsg);
        }
        break;
      }

      case 'output.gap': {
        // 仅允许 text_only 连续缺段在事务中落盘并推进 ACK
        if (msg.kind !== 'text_only' || msg.throughSourceSeq < msg.fromSourceSeq) return;
        const res = this.db.transaction(() => {
          const runRow = this.db.db.prepare('SELECT last_source_seq FROM runs WHERE run_id = ? AND node_id = ?').get(msg.runId, conn.nodeId) as
            | { last_source_seq: number }
            | undefined;
          if (!runRow) return { ackSeq: 0, ev: undefined as EventRecord | undefined };

          this.db.db
            .prepare(
              `INSERT OR IGNORE INTO event_gaps (run_id, from_source_seq, through_source_seq, kind, reason, ts)
               VALUES (?, ?, ?, 'text_only', ?, ?)`
            )
            .run(msg.runId, msg.fromSourceSeq, msg.throughSourceSeq, redactText(msg.reason), now);

          let continuousSeq = Number(runRow.last_source_seq);
          while (true) {
            const nextSeq = continuousSeq + 1;
            const hasEvent = this.db.db.prepare('SELECT 1 FROM events WHERE run_id = ? AND source_seq = ?').get(msg.runId, nextSeq);
            if (hasEvent) {
              continuousSeq = nextSeq;
              continue;
            }
            const gap = this.db.db
              .prepare('SELECT through_source_seq FROM event_gaps WHERE run_id = ? AND from_source_seq = ?')
              .get(msg.runId, nextSeq) as { through_source_seq: number } | undefined;
            if (gap) {
              continuousSeq = Number(gap.through_source_seq);
              continue;
            }
            break;
          }
          if (continuousSeq > Number(runRow.last_source_seq)) {
            this.db.db.prepare('UPDATE runs SET last_source_seq = ? WHERE run_id = ?').run(continuousSeq, msg.runId);
          }
          const ev = this.db.appendEvent({
            taskId: msg.taskId,
            runId: msg.runId,
            nodeId: conn.nodeId,
            kind: 'output.gap',
            body: {
              fromSourceSeq: msg.fromSourceSeq,
              throughSourceSeq: msg.throughSourceSeq,
              kind: 'text_only',
              reason: redactText(msg.reason),
            },
            ts: now,
          });
          return { ackSeq: continuousSeq, ev };
        });
        this.sendNode(conn, { type: 'event.ack', runId: msg.runId, throughSourceSeq: res.ackSeq });
        if (res.ev) this.broadcastEvents([res.ev]);
        break;
      }

      case 'node.rpc.res': {
        const p = this.pendingNodeRpcs.get(msg.reqId);
        if (p && p.nodeId === conn.nodeId) {
          clearTimeout(p.timer);
          this.pendingNodeRpcs.delete(msg.reqId);
          if (msg.ok) p.resolve(msg.data);
          else p.reject(new Error(msg.error ?? '节点 RPC 调用失败'));
        }
        break;
      }

      case 'node.rpc.progress': {
        const pending = this.pendingNodeRpcs.get(msg.reqId);
        if (pending?.nodeId === conn.nodeId) {
          pending.onProgress?.(msg);
          if (msg.phase === 'accepted') this.relays.accept(conn.nodeId, msg.reqId, msg.nativeRequestId, msg.targetSessionId);
          if (msg.phase === 'sandbox_restore' && (msg.sandboxRestoreStatus === 'restored' || msg.sandboxRestoreStatus === 'failed')) {
            this.relays.recordSandboxRestore(conn.nodeId, msg.reqId, msg.sandboxRestoreStatus, msg.targetSessionId, msg.nativeRequestId);
          }
        }
        if (msg.roomId && pending?.nodeId === conn.nodeId) {
          const ev = this.db.appendEvent({
            roomId: msg.roomId,
            nodeId: conn.nodeId,
            kind: 'system.notice',
            body: {
              liveTrace: true,
              speakerLabel: msg.speakerLabel ?? '',
              phase: msg.phase,
              reqId: msg.reqId,
              nativeRequestId: msg.nativeRequestId,
              targetSessionId: msg.targetSessionId,
              detail: msg.detail ? redactText(msg.detail) : undefined,
              notice: msg.detail
                ? `${msg.speakerLabel ? `「${msg.speakerLabel}」` : ''}${redactText(msg.detail)}`
                : `${msg.speakerLabel ? `「${msg.speakerLabel}」` : ''}${msg.phase}`,
            },
            ts: msg.ts || now,
          });
          this.broadcastEvents([ev]);
        }
        break;
      }
    }
  }

  public callNodeRpc(
    nodeId: string,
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
      | 'worktree.cleanup',
    params: Record<string, unknown>,
    timeoutMs = 15_000,
    binding?: {
      reqId?: string;
      sandboxRestoreRelayId?: string;
      onProgress?: (msg: Extract<NodeToHubMsg, { type: 'node.rpc.progress' }>) => void;
    }
  ): Promise<unknown> {
    if (method === 'sessions.send' && params.tool === 'codex' && typeof params.sessionId === 'string') {
      const ownGrant = binding?.sandboxRestoreRelayId ? this.relays.row(binding.sandboxRestoreRelayId) : undefined;
      const exemptRelayId = ownGrant && params.approvedCodexTaskScope &&
        ownGrant.relay_id === params.relayId && ownGrant.rpc_req_id === binding?.reqId &&
        ownGrant.target_node_id === nodeId && ownGrant.target_tool === 'codex' &&
        typeof ownGrant.target_session_id === 'string' &&
        normalizeCodexSessionId(ownGrant.target_session_id) === normalizeCodexSessionId(params.sessionId) &&
        ownGrant.status === 'dispatched' && ownGrant.sandbox_restore_status === 'pending'
        ? String(ownGrant.relay_id)
        : undefined;
      if (this.relays.findSandboxRestoreBlocker(nodeId, params.sessionId, exemptRelayId)) {
        return Promise.reject(new CommandHttpError(409, '[CODEX_SCOPE_NOT_STARTED] 原生会话权限恢复尚未核实'));
      }
    }
    const conn = this.connectedNodes.get(nodeId);
    if (!conn || conn.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`电脑节点 ${nodeId} 当前不在线`));
    }
    const reqId = binding?.reqId ?? randomId('rpc', 8);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingNodeRpcs.delete(reqId);
        reject(new Error(`节点 ${nodeId} 执行 ${method} 超时 (${Math.round(timeoutMs / 1000)}s)`));
      }, timeoutMs);
      this.pendingNodeRpcs.set(reqId, { nodeId, resolve, reject, timer, onProgress: binding?.onProgress });
      this.sendNode(conn, { type: 'node.rpc.req', reqId, method, params });
    });
  }

  private projectNodeEventInTx(
    nodeId: string,
    taskId: string,
    runId: string,
    runRow: Record<string, unknown>,
    item: { kind: EventRecord['kind']; body: Record<string, unknown> },
    now: number
  ): void {
    switch (item.kind) {
      case 'approval.required': {
        const approvalId = String(item.body.approvalId ?? randomId('appr', 6));
        const actionSummary = redactText(String(item.body.actionSummary ?? '请求执行操作'));
        const actionDetail = redactText(String(item.body.actionDetail ?? actionSummary));
        const nativeRequestId = String(item.body.nativeRequestId ?? approvalId);
        const actionDigest = String(
          item.body.actionDigest ?? digestObject({ runId, nativeRequestId, actionSummary, actionDetail, workingDir: item.body.workingDir ?? null })
        );
        const expiresAt = Number(item.body.expiresAt ?? now + 10 * 60_000);
        this.db.db
          .prepare(
            `INSERT OR IGNORE INTO approvals (approval_id, task_id, run_id, node_id, native_request_id, lease_epoch, action_category, action_summary, action_detail, working_dir, reason, action_digest, scope, supports_task_rule, status, revision, expires_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'once', ?, 'pending', 1, ?, ?)`
          )
          .run(
            approvalId,
            taskId,
            runId,
            nodeId,
            nativeRequestId,
            runRow.lease_epoch !== null && runRow.lease_epoch !== undefined ? Number(runRow.lease_epoch) : null,
            String(item.body.actionCategory ?? 'command'),
            actionSummary,
            actionDetail,
            item.body.workingDir ? String(item.body.workingDir) : null,
            item.body.reason ? redactText(String(item.body.reason)) : null,
            actionDigest,
            item.body.supportsTaskRule ? 1 : 0,
            expiresAt,
            now
          );
        this.db.db.prepare(`UPDATE runs SET status = 'awaiting_approval' WHERE run_id = ?`).run(runId);
        this.db.db.prepare(`UPDATE tasks SET status = 'awaiting_approval', updated_at = ? WHERE task_id = ?`).run(now, taskId);
        break;
      }

      case 'usage.reported': {
        const inTok = Number(item.body.inputTokens ?? 0);
        const outTok = Number(item.body.outputTokens ?? 0);
        const cachedTok = Number(item.body.cachedTokens ?? 0);
        const costUsd = item.body.costUsd !== undefined && item.body.costUsd !== null ? Number(item.body.costUsd) : null;
        const usageStatus = String(item.body.usageStatus ?? (costUsd !== null ? 'reported' : 'unknown'));
        this.db.db
          .prepare(
            `UPDATE runs SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ?, cached_tokens = cached_tokens + ?, cost_usd = COALESCE(cost_usd, 0) + COALESCE(?, 0), usage_status = ? WHERE run_id = ?`
          )
          .run(inTok, outTok, cachedTok, costUsd, usageStatus, runId);
        if (costUsd === null) {
          this.db.db.prepare('UPDATE tasks SET usage_known = 0 WHERE task_id = ?').run(taskId);
        }
        break;
      }

      case 'gate.completed': {
        const gateResultId = String(item.body.gateResultId ?? randomId('gate', 6));
        const candidateSha = String(item.body.candidateSha ?? 'HEAD');
        const targetOldSha = String(item.body.targetOldSha ?? 'HEAD');
        const passed = Boolean(item.body.passed);
        this.db.db
          .prepare(
            `INSERT OR IGNORE INTO gate_results (gate_result_id, task_id, run_id, gate_id, gate_digest, candidate_sha, target_old_sha, exit_code, passed, protected_changes_json, test_files_changed_json, artifact_id, stale, duration_ms, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
          )
          .run(
            gateResultId,
            taskId,
            runId,
            String(item.body.gateId ?? 'default-gate'),
            String(item.body.gateDigest ?? 'v1'),
            candidateSha,
            targetOldSha,
            Number(item.body.exitCode ?? (passed ? 0 : 1)),
            passed ? 1 : 0,
            JSON.stringify(item.body.protectedChanges ?? []),
            JSON.stringify(item.body.testFilesChanged ?? []),
            item.body.artifactId ? String(item.body.artifactId) : null,
            Number(item.body.durationMs ?? 0),
            now
          );
        this.db.db
          .prepare(`UPDATE tasks SET candidate_sha = ?, target_old_sha = ?, status = ?, revision = revision + 1, updated_at = ? WHERE task_id = ?`)
          .run(candidateSha, targetOldSha, passed ? 'ready_for_review' : 'failed', now, taskId);
        break;
      }

      case 'run.completed': {
        const stopReason = String(item.body.stopReason ?? 'completed');
        const candidateSha = item.body.candidateSha ? String(item.body.candidateSha) : undefined;
        if (item.body.nativeSessionId) {
          this.db.db.prepare('UPDATE runs SET native_session_id = ? WHERE run_id = ?').run(String(item.body.nativeSessionId), runId);
        }
        this.db.db
          .prepare(`UPDATE runs SET status = 'completed', stop_reason = ?, ended_at = ? WHERE run_id = ?`)
          .run(stopReason, now, runId);
        const nextTaskStatus = stopReason === 'question' ? 'awaiting_input' : 'ready_for_review';
        this.db.db
          .prepare(`UPDATE tasks SET status = ?, candidate_sha = COALESCE(?, candidate_sha), revision = revision + 1, updated_at = ? WHERE task_id = ?`)
          .run(nextTaskStatus, candidateSha ?? null, now, taskId);
        const settledCost = item.body.costUsd !== undefined && item.body.costUsd !== null ? Number(item.body.costUsd) : 0;
        this.db.settleBudget(`call_${runId}`, { status: 'settled', actualCost: settledCost });
        // 触发可选防抖主脑通知（默认手动唤醒时不打扰）
        this.brain.notifyMilestoneEvent(this.db.getLatestGlobalSeq(), `任务 ${taskId} 已完成回合 (${stopReason})`);
        break;
      }

      case 'run.failed': {
        const msg = redactText(String(item.body.message ?? '执行失败'));
        this.db.db.prepare(`UPDATE runs SET status = 'failed', stop_reason = ?, ended_at = ? WHERE run_id = ?`).run(msg, now, runId);
        this.db.db.prepare(`UPDATE tasks SET status = 'failed', revision = revision + 1, updated_at = ? WHERE task_id = ?`).run(now, taskId);
        this.db.settleBudget(`call_${runId}`, { status: 'released' });
        this.brain.notifyMilestoneEvent(this.db.getLatestGlobalSeq(), `任务 ${taskId} 失败：${msg.slice(0, 80)}`);
        break;
      }

      case 'file.edited': {
        // 若文件发生新变更，将此前未合并的旧门禁记录标记为 stale（过期）
        this.db.db.prepare('UPDATE gate_results SET stale = 1 WHERE task_id = ?').run(taskId);
        break;
      }
    }
  }

  /** 当自动互聊房间中某位 AI 完成本轮发言后，自动提取真实回复、更新收敛状态并传球给下一位 AI */
  private advanceAutoDialogueAfterRun(completedRunId: string, failedError?: string): void {
    const binding = this.db.db
      .prepare('SELECT * FROM room_run_bindings WHERE run_id = ?')
      .get(completedRunId) as Record<string, unknown> | undefined;
    if (!binding) return;

    const roomId = String(binding.room_id);
    const room = this.rooms.getRoom(roomId);
    if (!room) return;

    let rawReply = '';
    if (failedError) {
      rawReply = `（本轮执行异常：${redactText(failedError).slice(0, 300)}）[SIGNAL: ESCALATE]`;
    } else {
      // 优先取 message.completed；若只有流式 message.delta 则拼接完整文本
      const msgEvents = this.db.db
        .prepare(`SELECT kind, body_json FROM events WHERE run_id = ? AND kind IN ('message.completed', 'message.delta') ORDER BY global_seq ASC`)
        .all(completedRunId) as Array<{ kind: string; body_json: string }>;

      const completedEv = [...msgEvents].reverse().find((e) => e.kind === 'message.completed');
      if (completedEv) {
        rawReply = String((JSON.parse(completedEv.body_json) as { text?: string }).text ?? '');
      } else {
        rawReply = msgEvents.map((e) => String((JSON.parse(e.body_json) as { text?: string }).text ?? '')).join('');
      }
      if (!rawReply.trim()) rawReply = '（本轮未返回正文输出）[SIGNAL: ESCALATE]';
    }

    const { signal, cleanText } = parseDialogueSignalFromReply(rawReply);
    const recorded = this.rooms.recordTurn({
      roomId,
      speakerRunId: String(binding.participant_slot_id),
      speakerLabel: String(binding.speaker_label),
      nodeId: String(binding.node_id),
      artifactRevision: room.artifactRevision,
      content: cleanText,
      signal,
      causedBy: completedRunId,
    });

    // 若尚未达成共识、未被暂停、未满轮次，则自动把接力棒传给下一位 AI（支持跨电脑！）
    if (recorded.room.status === 'active' && recorded.room.activeSpeakerRunId) {
      const next = this.db.transaction(() => this.rooms.dispatchAutoSpeakerInTx({ room: recorded.room, causedBy: recorded.turn.turnId }));
      if (next) {
        this.broadcastEvents([next.event]);
        this.flushNodeOutbox(next.nodeId);
      }
    }
  }

  /**
   * 人类触发的群内执行派单（仅限 human，服务端硬拦 AI 互 @；带防重与五态回执回填）：
   * - 上下文只携带「三行结论卡 + 人类本次指令」，转走可执行原通道（Anti 走 Sidecar+Stop，Codex 走 thread/resume）。
   */
  private startRoomDispatch(params: {
    roomId: string; targetRunId: string; instruction: string; dispatchId?: string;
    allowFallback?: boolean; actor: AuthContext; recordHumanLine?: string;
  }): { ok: true; duplicate?: boolean; turn: import('@cockpit/contracts').RoomTurnRecord }
    | { ok: false; statusCode: number; error: string; turn?: import('@cockpit/contracts').RoomTurnRecord } {
    if (params.actor.actorKind !== 'human') return { ok: false, statusCode: 403, error: '群内执行派单仅限操作者确认' };
    const room = this.rooms.getRoom(params.roomId);
    const target = room?.participants.find(p => p.runId === params.targetRunId);
    if (!room || !target?.tool) return { ok: false, statusCode: 404, error: '目标群或成员通道不存在' };
    if (target.tool === 'dsh') return { ok: false, statusCode: 400, error: 'DSH 请在内置工作台接力' };
    if (target.tool === 'chatgpt') return { ok: false, statusCode: 400, error: 'ChatGPT 聊天模式仅参与讨论与评审，不支持本地代码执行派单' };
    const id = params.dispatchId || randomId('disp', 6);
    const duplicate = this.db.db.prepare('SELECT * FROM room_relay_queue WHERE room_id=? AND idempotency_key=?')
      .get(room.roomId, id) as RelayRow | undefined;
    if (duplicate) {
      const turn = this.rooms.getTurns(room.roomId).find(t => t.turnId === duplicate.relay_turn_id);
      if (duplicate.to_run_id !== target.runId ||
        turn?.meta?.dispatchReceipt?.instruction !== params.instruction) {
        return { ok: false, statusCode: 409, error: '派单 ID 已用于不同的指令或成员，保留原请求' };
      }
      if (turn) return { ok: true, duplicate: true, turn };
    }
    const now = Date.now();
    const result = this.enqueueRoomRelay({
      roomId: room.roomId, fromRunId: params.actor.actorId, fromLabel: '你（操作者）',
      toRunId: target.runId, kind: 'mention_handoff', actorKind: 'human', idempotencyKey: id,
      allowFallback: params.allowFallback, recordHumanLine: params.recordHumanLine,
      content: buildExecutionDispatchPrompt({ roomTopic: room.topic, card: this.rooms.getLatestConclusionCard(room.roomId),
        instruction: params.instruction, dispatchId: id }),
      receipt: { dispatchId: id, targetRunId: target.runId, targetRoleLabel: target.roleLabel,
        targetNodeId: target.nodeId, targetTool: target.tool,
        targetSessionId: target.sourceSessionId || target.actualSessionId || target.sessionId,
        channelLabel: target.tool + ' 原会话', instruction: params.instruction, status: 'dispatched',
        dispatchedBy: params.actor.actorId, dispatchedAt: now, updatedAt: now },
    });
    return result.ok && result.turn ? { ok: true, duplicate: result.duplicate, turn: result.turn } :
      { ok: false, statusCode: result.statusCode, error: result.error ?? '派单入队失败', turn: result.turn };
  }

  private mapRelayRow(r: Record<string, unknown>, toTool?: ExternalToolKind): RoomRelayRecord {
    return mapRelayRow(r, toTool);
  }

  public listRoomRelays(roomId: string): RoomRelayRecord[] {
    const room = this.rooms.getRoom(roomId);
    const toolByRun = new Map((room?.participants ?? []).map((p) => [p.runId, p.tool]));
    const rows = this.db.db
      .prepare('SELECT * FROM room_relay_queue WHERE room_id = ? ORDER BY created_at ASC LIMIT 200')
      .all(roomId) as Array<Record<string, unknown>>;
    return rows.map((r) => {
      const rec = this.mapRelayRow(r, toolByRun.get(String(r.to_run_id)));
      if (rec.status === 'queued') {
        rec.seatBlocker = this.relays.findSeatBlockerInTx(r);
      }
      return rec;
    });
  }

  /**
   * 群内成员互 @ / 一键派发持久化接力入队（SQLite room_relay_queue + 群主时间线可见）：
   * - 按 (room_id, idempotency_key) 严格去重，防重发双派；
   * - 越权/改范围或超过单链互 @ 轮次上限（默认 3 轮）硬拦为 blocked_approval 并 @人类拍板；
   * - 立即在 room_turns 写入 cardType='exec_relay' 卡片（严格不计入讨论投票），B 忙显「排队中」，B 闲立即单席串行投递。
   */
  public enqueueRoomRelay(params: {
    roomId: string; groupId?: string; taskId?: string; fromRunId: string; fromLabel: string;
    toRunId: string; kind: RoomRelayKind; content: string; threadRootTurnId?: string;
    idempotencyKey?: string; maxDepth?: number; requiresScopeChange?: boolean; specDigest?: string;
    handoffRev?: number;
    receipt?: import('@cockpit/contracts').RoomDispatchReceipt;
    allowFallback?: boolean;
    recordHumanLine?: string;
    actorKind: AuthContext['actorKind'];
  }): {
    ok: boolean; statusCode: number; duplicate?: boolean; relay?: RoomRelayRecord;
    turn?: import('@cockpit/contracts').RoomTurnRecord; replyTurn?: import('@cockpit/contracts').RoomTurnRecord; error?: string;
  } {
    const events: EventRecord[] = [];
    const out = this.db.transaction(() => this.enqueueRoomRelayInTx(params, events));
    this.broadcastEvents(events);
    if (out.ok && out.relay) void this.drainSeatRelayQueue(params.roomId, out.relay.toRunId);
    return out;
  }

  /** 同事务入队群内协作/计划任务，严禁在事务内执行任何网络 I/O */
  private enqueueRoomRelayInTx(
    params: {
      roomId: string; groupId?: string; taskId?: string; fromRunId: string; fromLabel: string;
      toRunId: string; kind: RoomRelayKind; content: string; threadRootTurnId?: string;
      idempotencyKey?: string; maxDepth?: number; requiresScopeChange?: boolean; specDigest?: string;
      handoffRev?: number;
      receipt?: import('@cockpit/contracts').RoomDispatchReceipt;
      allowFallback?: boolean;
      recordHumanLine?: string;
      actorKind: AuthContext['actorKind'];
    },
    events: EventRecord[]
  ): {
    ok: boolean; statusCode: number; duplicate?: boolean; relay?: RoomRelayRecord;
    turn?: import('@cockpit/contracts').RoomTurnRecord; replyTurn?: import('@cockpit/contracts').RoomTurnRecord; error?: string;
  } {
    const room = this.rooms.getRoom(params.roomId);
    if (!room) return { ok: false, statusCode: 404, error: '讨论组不存在' };
    const target = room.participants.find(p => p.runId === params.toRunId);
    if (!target) return { ok: false, statusCode: 404, error: '目标成员不存在' };
    const content = redactText(params.content.trim());
    if (!content) return { ok: false, statusCode: 400, error: '消息内容不能为空' };
    const groups = this.studio.listGroups(params.roomId);
    const group = params.groupId ? groups.find(g => g.groupId === params.groupId) : groups.find(g => g.status === 'active');
    if (params.actorKind !== 'human' && group?.status !== 'active') {
      return { ok: false, statusCode: 403, error: '当前群无已批准的活跃工作室计划' };
    }
    const key = params.idempotencyKey?.trim() || randomId('rk', 8);
    if (key.length > 240) return { ok: false, statusCode: 400, error: '幂等键过长' };

    const old = this.db.db.prepare('SELECT * FROM room_relay_queue WHERE room_id=? AND idempotency_key=?')
      .get(params.roomId, key) as RelayRow | undefined;
    if (old) {
      if (old.content !== content || old.to_run_id !== params.toRunId || old.kind !== params.kind ||
        old.from_run_id !== params.fromRunId || (old.task_id ?? undefined) !== params.taskId) {
        return { ok: false, statusCode: 409, error: '同一请求号的任务内容或归属不一致，保留原结果' };
      }
      const turns = this.rooms.getTurns(params.roomId);
      return { ok: true, statusCode: 200, duplicate: true, relay: mapRelayRow(old),
        turn: turns.find(t => t.turnId === old.relay_turn_id), replyTurn: turns.find(t => t.turnId === old.reply_turn_id) };
    }
    if (params.specDigest && params.taskId && !this.studio.getQueuedPlanDispatchInTx({
      roomId: params.roomId, taskId: params.taskId, idempotencyKey: key, onlineNodeIds: new Set(this.connectedNodes.keys()),
    })) return { ok: false, statusCode: 409, error: '批准版本、依赖或任务定义已变更，保持待调度' };
    const count = params.threadRootTurnId
      ? this.db.db.prepare('SELECT COUNT(*) AS n FROM room_relay_queue WHERE room_id=? AND thread_root_turn_id=?')
        .get(params.roomId, params.threadRootTurnId) as { n: number } : { n: 0 };
    const depth = Number(count.n) + 1;
    const max = Math.min(8, Math.max(1, Number(params.maxDepth ?? 3) || 3));
    const scope = params.actorKind !== 'human' && (params.requiresScopeChange ||
      /越目录|修改权限|授权命令|danger-full-access|新增范围|改契约|绕过审批/i.test(content));
    const blocked = scope || depth > max;
    const reason = depth > max ? '互 @ 链达到轮次上限，等待操作者确认' :
      scope ? '执行范围变更，等待操作者确认' : undefined;
    const status: RoomRelayStatus = blocked ? 'blocked_approval' : 'queued';
    const id = randomId('relay', 6);
    const now = Date.now();
    const from = room.participants.find(p => p.runId === params.fromRunId);
    if (params.recordHumanLine) {
      const humanTurn = { turnId: randomId('turn', 6), roomId: room.roomId, round: room.currentRound,
        speakerRunId: params.fromRunId, speakerLabel: '你（操作者）', nodeId: 'hub',
        artifactRevision: room.artifactRevision, content: redactText(params.recordHumanLine),
        evidenceRefs: [], signal: 'ASK_PEER' as const, ts: now };
      this.db.db.prepare(`INSERT INTO room_turns
        (turn_id,room_id,round,speaker_run_id,speaker_label,node_id,artifact_revision,content,evidence_refs_json,signal,sealed,ts)
        VALUES (?,?,?,?,?,?,?,?, '[]','ASK_PEER',0,?)`).run(humanTurn.turnId, room.roomId, room.currentRound,
          params.fromRunId, humanTurn.speakerLabel, 'hub', room.artifactRevision, humanTurn.content, now);
      events.push(this.db.appendEvent({ roomId: room.roomId, kind: 'room.turn', body: { turn: humanTurn },
        causedBy: id, ts: now }));
    }
    const targetSessionId = target.sourceSessionId || target.actualSessionId || target.sessionId || null;
    const initialBlocker = !blocked
      ? this.relays.findSeatBlockerForTarget({
          excludeRelayId: id,
          nodeId: target.nodeId,
          tool: target.tool ?? null,
          sessionId: targetSessionId,
          roomId: params.roomId,
          runId: target.runId,
        })
      : undefined;
    const turn = params.receipt
      ? this.rooms.createDispatchReceiptTurn(
          {
            roomId: params.roomId,
            receipt: {
              ...params.receipt,
              relayId: id,
              status: initialBlocker ? 'queued' : params.receipt.status,
              seatBlocker: initialBlocker,
            },
            causedBy: id,
          },
          events
        )
      : this.rooms.createExecRelayTurn({ roomId: params.roomId, speakerRunId: params.fromRunId,
      speakerLabel: params.fromLabel, nodeId: from?.nodeId ?? 'hub', tool: from?.tool, content,
      replyToTurnId: params.threadRootTurnId, causedBy: id,
      execRelay: { relayId: id, kind: params.kind, fromRunId: params.fromRunId, fromLabel: params.fromLabel,
        toRunId: target.runId, toLabel: target.roleLabel, toTool: target.tool, taskId: params.taskId,
        status, roundDepth: depth, maxDepth: max, errorReason: reason, seatBlocker: initialBlocker, updatedAt: now },
    }, events);
    this.db.db.prepare('INSERT INTO room_relay_queue (' +
      'relay_id,room_id,group_id,task_id,from_run_id,from_label,to_run_id,to_label,kind,content,' +
      'thread_root_turn_id,relay_turn_id,round_depth,max_depth,idempotency_key,status,error_reason,created_at,updated_at,' +
      'target_node_id,target_tool,target_session_id,target_snapshot_json,spec_digest,task_handoff_rev) VALUES (' +
      Array(25).fill('?').join(',') + ')')
      .run(id, params.roomId, group?.groupId ?? params.groupId ?? null, params.taskId ?? null,
        params.fromRunId, params.fromLabel, target.runId, target.roleLabel, params.kind, content,
        params.threadRootTurnId ?? turn.turnId, turn.turnId, depth, max, key, status, reason ?? null, now, now,
        target.nodeId, target.tool ?? null, targetSessionId,
        JSON.stringify({ ...target, allowFallback: params.allowFallback ?? target.allowFallback }), params.specDigest ?? null, params.handoffRev ?? null);
    if (params.specDigest && params.taskId) this.studio.recordPlanDispatchRelayInTx({
      roomId: params.roomId, taskId: params.taskId, idempotencyKey: key, relayId: id,
    });
    const createdRelay = mapRelayRow(this.relays.row(id)!);
    if (createdRelay.status === 'queued' && initialBlocker) {
      createdRelay.seatBlocker = initialBlocker;
    }
    return { ok: !blocked, statusCode: blocked ? (scope ? 403 : 400) : 200, duplicate: false,
      relay: createdRelay, turn, error: reason };
  }

  /**
   * 单席串行持久化接力消费器：
   * - 若目标席位忙碌（activeDispatches 持有锁），保留队列项为 queued（群内显示「排队中」）；
   * - 目标席位空闲后，在单事务 CAS 认领队首 queued 项，仅向 B 原会话投递一次；
   * - 严禁假接单定时器，仅在收到 B 原通道真实进度/回执时标为 accepted；
   * - 收到 B 回复后，直接挂回原消息（replyToTurnId = relayTurnId，cardType='exec_relay' 不计讨论投票）并继续排下一项。
   */
  public async drainSeatRelayQueue(roomId: string, targetRunId: string): Promise<void> {
    if (this.stopping) return;
    const lock = roomId + ':' + targetRunId;
    if (this.activeDispatches.has(lock)) return;
    const room = this.rooms.getRoom(roomId);
    if (!room || room.topicPaused || room.topicWithdrawn) return;
    const seat = room.participants.find(p => p.runId === targetRunId);
    if (!seat || !this.connectedNodes.has(seat.nodeId)) return;
    const claimed = this.relays.claim(roomId, targetRunId);
    if (!claimed) return;
    const { relay, target } = claimed;
    this.activeDispatches.add(lock);
    try {
      if (!target.tool || target.tool === 'workbuddy' || target.tool === 'dsh' || target.tool === 'chatgpt') {
        this.relays.fail(relay.relayId, target.tool === 'workbuddy'
          ? 'WB 桌面自动唤醒尚待资格验证，请使用原会话取件流程'
          : target.tool === 'chatgpt'
            ? 'ChatGPT 聊天模式需通过远程 MCP 或讨论室手动回填参与，不支持后台自动推单'
            : '该席位未配置主动投递通道', true);
        return;
      }
      const prompt = [
        '【群内协作消息 · ' + (relay.kind === 'plan_task' ? '计划派发' : '同事 @接力') + ' (' + relay.relayId + ')】',
        '来自：' + relay.fromLabel + ' → @' + relay.toLabel,
        relay.taskId ? '关联任务卡：' + relay.taskId : '',
        '消息内容：', relay.content, '',
        '请直接结合你当前原会话上下文处理或简明回复，结果将自动挂回原群该消息下方供人类与同事查看（执行期问答不计入讨论投票）。',
      ].filter(Boolean).join('\n');
      const approvedCodexTaskScope = target.tool === 'codex' ? this.getApprovedCodexTaskScope(relay) : undefined;
      if (approvedCodexTaskScope) this.relays.requireSandboxRestore(relay.relayId);
      const sendParams = {
        tool: target.tool, sessionId: relay.targetSessionId, targetSessionId: relay.targetSessionId,
        relayId: relay.relayId, nativeRequestId: relay.relayId, cwd: target.cwd, message: prompt,
        allowFallback: relay.targetSessionId ? false : target.allowFallback !== false,
        preferredModel: target.model, preferredEffort: target.reasoningEffort, roomId, speakerLabel: target.roleLabel,
        ...(approvedCodexTaskScope ? { approvedCodexTaskScope } : {}),
      };
      let reply: {
        reply?: string; sessionId?: string; resumedOriginal?: boolean; model?: string; reasoningEffort?: string;
      };
      let rpcReqId = relay.rpcReqId!;
      let retryBudget = 2;
      for (let attempt = 0; ; attempt++) {
        try {
          reply = await this.callNodeRpc(target.nodeId, 'sessions.send', sendParams, 1_830_000, {
            reqId: rpcReqId, sandboxRestoreRelayId: approvedCodexTaskScope ? relay.relayId : undefined,
          }) as typeof reply;
          break;
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          retryBudget = Math.min(retryBudget, relayRetryLimit(error));
          const current = this.relays.row(relay.relayId);
          if (this.stopping || attempt >= retryBudget || current?.status !== 'dispatched' || current.native_request_id
              || (approvedCodexTaskScope && !error.startsWith('[SESSION_LOCKED]'))) throw err;
          await new Promise(resolve => setTimeout(resolve, this.transientRetryDelayMs * (attempt + 1)));
          const latestRoom = this.rooms.getRoom(roomId);
          if (this.stopping || !latestRoom || latestRoom.topicPaused || latestRoom.topicWithdrawn
              || !this.connectedNodes.has(target.nodeId)) throw err;
          if (approvedCodexTaskScope) {
            try { this.getApprovedCodexTaskScope(relay); }
            catch { throw new Error('[CODEX_SCOPE_NOT_STARTED] 退避期间已批准任务发生变更'); }
          }
          const nextRpcReqId = this.relays.rotateUnacceptedRpc(relay.relayId, rpcReqId);
          if (!nextRpcReqId) throw err;
          rpcReqId = nextRpcReqId;
        }
      }
      if (this.stopping) return;
      const completedReplyText = redactText(String(reply.reply ?? ''));
      const completedRelay = this.relays.complete(relay.relayId, {
        reply: completedReplyText, sessionId: reply.sessionId ?? '',
        resumedOriginal: reply.resumedOriginal,
      });
      if (reply.sessionId) this.rooms.updateParticipantDelivery(roomId, target.runId, {
        actualSessionId: reply.sessionId, resumedOriginal: reply.resumedOriginal,
        model: reply.model, reasoningEffort: reply.reasoningEffort,
      });
      this.inspectCompletedRelayForInformalHandoff(completedRelay, completedReplyText);
    } catch (err) {
      if (!this.stopping) {
        const message = redactText(err instanceof Error ? err.message : String(err)).slice(0, 400);
        const provenPreStart = /^\[(?:WB_NOT_STARTED|CODEX_SCOPE_NOT_STARTED|SESSION_LOCKED)\]/.test(message);
        this.relays.fail(relay.relayId, message, provenPreStart);
      }
    } finally {
      this.activeDispatches.delete(lock);
      if (!this.stopping) void this.resumeRelayQueues();
    }
  }

  private getApprovedCodexTaskScope(relay: RoomRelayRecord): ApprovedCodexTaskScope | undefined {
    if (relay.kind !== 'plan_task' || !relay.taskId || !relay.specDigest) return;
    const task = this.studio.getTask(relay.taskId);
    const approval = task?.planDispatches?.find(record => record.idempotencyKey === task.activePlanDispatchKey);
    if (!task || task.roomId !== relay.roomId || task.groupId !== relay.groupId || task.ownerRunId !== relay.toRunId
      || approval?.idempotencyKey !== relay.idempotencyKey || approval.relayId !== relay.relayId
      || approval.specDigest !== relay.specDigest || this.studio.getGroup(task.groupId)?.status !== 'active') {
      throw new Error('[PERMISSION_DENIED] 原生投递与当前已批准任务不一致');
    }
    const reason = codexTaskScopeBlockReason(task.authScope, relay.targetSessionId);
    if (reason) throw new Error(`[CODEX_SCOPE_NOT_STARTED] ${reason}`);
    return { taskId: task.taskId, writableRoots: [...task.authScope.allowWrite], allowSandboxedCommands: true,
      ...(task.authScope.worktreePath ? { worktreePath: task.authScope.worktreePath } : {}) };
  }

  private async resumeRelayQueues(): Promise<void> {
    if (this.stopping) return;
    try {
      const rows = this.db.db.prepare("SELECT DISTINCT room_id, to_run_id FROM room_relay_queue WHERE status='queued'")
        .all() as { room_id: string; to_run_id: string }[];
      await Promise.all(rows.map(r => this.drainSeatRelayQueue(r.room_id, r.to_run_id)));
    } catch (err) {
      console.warn('接力队列暂缓，保留原状态', redactText(String(err)));
    }
  }

  private reconcileNativeRelayReceipts(): void {
    if (this.stopping) return;
    const localNode = process.env.COCKPIT_LOCAL_NODE_ID ?? 'local-win11';
    const rows = this.db.db.prepare(`SELECT * FROM room_relay_queue
      WHERE status='timeout_needs_review' AND target_node_id=? AND target_tool IN ('antigravity','codex')
      AND native_request_id IS NOT NULL`).all(localNode) as RelayRow[];
    for (const row of rows) {
      const relay = mapRelayRow(row);
      const probe = reconcileLocalRelayReceipt(relay, {
        antigravityReceiptsDir: this.antigravityReceiptsDir,
        codexSessionsDir: this.codexSessionsDir,
      });
      const waitingForRestore = waitsForSandboxRestoration(relay.sandboxRestoreStatus);
      if (relay.toTool === 'antigravity' && !waitingForRestore && probe.probeStatus === 'aborted'
          && isRelayTransportFailure(probe.abortedReason ?? '')) {
        try {
          const settled = this.relays.resolve({
            roomId: relay.roomId, relayId: relay.relayId, action: 'mark_failed',
            actorId: 'system:reconcile', actorLabel: '原会话只读对账', reason: probe.reason, probe,
          });
          if (settled.ok && settled.releasedToRunId) void this.resumeRelayQueues();
        } catch (err) {
          console.warn('传输失败对账暂缓', relay.relayId, redactText(String(err)));
        }
      } else if (!waitingForRestore && probe.probeStatus === 'completed' && probe.reply && relay.targetSessionId) {
        try {
          const completedRelay = this.relays.complete(relay.relayId, {
            reply: probe.reply,
            sessionId: relay.targetSessionId,
            resumedOriginal: true,
            reconciliation: probe,
            audit: {
              action: 'auto_reconcile',
              resolvedBy: 'system:reconcile',
              resolvedLabel: '原会话只读对账',
              resolvedAt: Date.now(),
              reason: probe.reason,
              previousStatus: 'timeout_needs_review',
              previousErrorReason: relay.errorReason,
              probeStatus: probe.probeStatus,
              probeReason: probe.reason,
            },
          });
          this.inspectCompletedRelayForInformalHandoff(completedRelay, probe.reply);
          void this.drainSeatRelayQueue(relay.roomId, relay.toRunId);
        } catch (err) {
          console.warn('原请求对账暂缓', relay.relayId, redactText(String(err)));
        }
      } else if (
        probe.probeStatus === 'aborted' ||
        probe.probeStatus === 'running' ||
        (waitingForRestore && probe.probeStatus === 'completed' && relay.reconciliation?.probeStatus !== 'completed') ||
        (probe.probeStatus === 'unknown' && !relay.reconciliation)
      ) {
        try {
          this.relays.recordReconciliation(relay.relayId, probe);
        } catch (err) {
          console.warn('记录原会话对账结论暂缓', relay.relayId, redactText(String(err)));
        }
      }
    }
  }

  public async reconcileRelay(
    roomId: string,
    relayId: string,
    autoComplete = true
  ): Promise<{
    ok: boolean;
    statusCode: number;
    probe?: import('@cockpit/contracts').RoomRelayReconciliationResult;
    autoCompleted?: boolean;
    relay?: RoomRelayRecord;
    error?: string;
  }> {
    const row = this.relays.row(relayId);
    if (!row || String(row.room_id) !== roomId) {
      return { ok: false, statusCode: 404, error: '派发请求不存在' };
    }
    const relay = mapRelayRow(row);
    const localNode = process.env.COCKPIT_LOCAL_NODE_ID ?? 'local-win11';
    let probe: import('@cockpit/contracts').RoomRelayReconciliationResult;
    if (!relay.targetNodeId || relay.targetNodeId === localNode) {
      probe = reconcileLocalRelayReceipt(relay, {
        antigravityReceiptsDir: this.antigravityReceiptsDir,
        codexSessionsDir: this.codexSessionsDir,
      });
    } else if (this.connectedNodes.has(relay.targetNodeId) && relay.toTool) {
      try {
        probe = (await this.callNodeRpc(
          relay.targetNodeId,
          'sessions.reconcile',
          {
            relayId: relay.relayId,
            tool: relay.toTool,
            targetSessionId: relay.targetSessionId,
            nativeRequestId: relay.nativeRequestId,
            createdAt: relay.createdAt,
          },
          10_000
        )) as import('@cockpit/contracts').RoomRelayReconciliationResult;
        if (probe.relayId !== relayId || probe.tool !== relay.toTool
            || probe.nativeRequestId !== relay.nativeRequestId || probe.targetSessionId !== relay.targetSessionId) {
          throw new Error('远程回执与原请求绑定不一致');
        }
        probe = { ...probe, reason: redactText(String(probe.reason ?? '')),
          reply: typeof probe.reply === 'string' ? redactText(probe.reply) : undefined,
          abortedReason: typeof probe.abortedReason === 'string' ? redactText(probe.abortedReason) : undefined };
      } catch (err) {
        probe = {
          relayId: relay.relayId,
          tool: relay.toTool,
          targetSessionId: relay.targetSessionId,
          nativeRequestId: relay.nativeRequestId,
          probeStatus: 'unknown',
          reason: `远程节点对账失败：${redactText(err instanceof Error ? err.message : String(err))}`,
          checkedAt: Date.now(),
        };
      }
    } else {
      probe = {
        relayId: relay.relayId,
        tool: relay.toTool,
        targetSessionId: relay.targetSessionId,
        nativeRequestId: relay.nativeRequestId,
        probeStatus: 'unknown',
        reason: `目标节点 ${relay.targetNodeId} 当前离线，无法远程只读对账（禁止自动重发）`,
        checkedAt: Date.now(),
      };
    }

    let autoCompleted = false;
    // The native/remote probe may have yielded while another caller settled the relay.
    let latestRelay = mapRelayRow(this.relays.row(relayId) ?? row);
    if (latestRelay.status === 'timeout_needs_review') {
      if (autoComplete && !waitsForSandboxRestoration(latestRelay.sandboxRestoreStatus)
        && probe.probeStatus === 'completed' && probe.reply && relay.targetSessionId) {
        latestRelay = this.relays.complete(relay.relayId, {
          reply: probe.reply,
          sessionId: relay.targetSessionId,
          resumedOriginal: true,
          reconciliation: probe,
          audit: {
            action: 'auto_reconcile',
            resolvedBy: 'system:reconcile',
            resolvedLabel: '原会话只读对账',
            resolvedAt: Date.now(),
            reason: probe.reason,
            previousStatus: 'timeout_needs_review',
            previousErrorReason: relay.errorReason,
            probeStatus: probe.probeStatus,
            probeReason: probe.reason,
          },
        });
        autoCompleted = true;
        this.inspectCompletedRelayForInformalHandoff(latestRelay, probe.reply);
        void this.drainSeatRelayQueue(relay.roomId, relay.toRunId);
        void this.resumeRelayQueues();
      } else {
        latestRelay = this.relays.recordReconciliation(relay.relayId, probe) ?? latestRelay;
      }
    }
    return { ok: true, statusCode: 200, probe, autoCompleted, relay: latestRelay };
  }

  private retryFailedPlanRelay(oldRelay: RoomRelayRecord, actorId: string, actorLabel: string, scopeApproval?: Record<string, unknown>) {
    const rid = oldRelay.roomId;
    const relayId = oldRelay.relayId;
    const events: EventRecord[] = [];
    const onlineNodeIds = new Set(this.connectedNodes.keys());
    const txOut = this.db.transaction(() => {
      const task = this.studio.getTask(oldRelay.taskId!);
      const active = task?.planDispatches?.find(record => record.idempotencyKey === task.activePlanDispatchKey);
      const room = this.rooms.getRoom(rid);
      const owner = room?.participants.find(member => member.runId === task?.ownerRunId);
      if (!task || task.roomId !== rid || active?.relayId !== relayId || task.ownerRunId !== oldRelay.toRunId) {
        throw new CommandHttpError(409, '任务已有更新的派发批次或负责人，请刷新后核对；未创建新批次');
      }
      if (!room || !owner || room.topicPaused || room.topicWithdrawn || room.topicStage === 'delivered'
        || room.activeGroupId !== task.groupId || this.rooms.isPreviousStudioProposal(room, task.groupId)
        || studioTaskDefinitionDigest(task, owner) !== active.definitionDigest
        || ['cancelled', 'completed'].includes(active.status)) {
        throw new CommandHttpError(409, '当前话题、任务定义或原会话已变更，请刷新后重新核对；未创建新批次');
      }
      if (scopeApproval) {
        if (oldRelay.status !== 'failed' || !oldRelay.errorReason?.startsWith('[CODEX_SCOPE_NOT_STARTED]')
          || oldRelay.nativeRequestId || waitsForSandboxRestoration(oldRelay.sandboxRestoreStatus)) {
          throw new CommandHttpError(409, '仅已确认未启动的 Codex 权限失败单可在此确认授权，其他请求须先核清');
        }
        this.studio.approveTaskSandboxedCommandsInTx({ roomId: rid, taskId: task.taskId, actorId,
          sourceRelayId: relayId, expectedTaskRevision: Number(scopeApproval.expectedTaskRevision),
          expectedActivePlanDispatchKey: String(scopeApproval.expectedActivePlanDispatchKey) }, events);
      }
      const item = this.studio.retryFailedPlanTaskInTx({
        roomId: rid,
        taskId: oldRelay.taskId!,
        actorId,
        onlineNodeIds,
      });
      if (!item || item.status !== 'queued' || item.mode !== 'direct_exec') {
        throw new CommandHttpError(409, item?.reason ?? '当前任务暂不满足直接派发条件（请检查前置依赖或节点在线状态）');
      }
      const enq = this.enqueueRoomRelayInTx(
        {
          roomId: rid,
          groupId: item.groupId,
          taskId: item.taskId,
          fromRunId: actorId,
          fromLabel: actorLabel,
          toRunId: item.ownerRunId,
          kind: 'plan_task',
          content: item.instruction,
          idempotencyKey: item.idempotencyKey,
          specDigest: item.specDigest,
          handoffRev: item.handoffRev,
          actorKind: 'human',
        },
        events
      );
      if (!enq.ok || !enq.relay) throw new CommandHttpError(enq.statusCode, enq.error ?? '新批次入队失败');
      return { ok: enq.ok, statusCode: enq.statusCode, relay: enq.relay, turn: enq.turn, error: enq.error, toRunId: item.ownerRunId };
    });
    this.broadcastEvents(events);
    return txOut;
  }

  private dispatchPlanItems(items: StudioPlanDispatchItem[]) {
    const dispatched: { taskId: string; relayId?: string; status: string; duplicate?: boolean }[] = [];
    for (const item of items) {
      if (item.status !== 'queued' || item.mode !== 'direct_exec') continue;
      const result = this.enqueueRoomRelay({ roomId: item.roomId, groupId: item.groupId, taskId: item.taskId,
        fromRunId: item.approvedBy, fromLabel: '你（一键派发计划）', toRunId: item.ownerRunId,
        kind: 'plan_task', content: item.instruction, idempotencyKey: item.idempotencyKey,
        specDigest: item.specDigest, handoffRev: item.handoffRev, actorKind: 'human' });
      if (result.ok && result.relay) dispatched.push({ taskId: item.taskId, relayId: result.relay.relayId,
        status: result.relay.status, duplicate: result.duplicate });
    }
    return dispatched;
  }

  private resumePlanDispatches(): void {
    if (this.stopping) return;
    try {
      this.dispatchPlanItems(this.studio.reconcileDispatchPlan({ onlineNodeIds: new Set(this.connectedNodes.keys()) }));
    } catch (err) {
      console.warn('计划调度暂缓，保留批准记录', redactText(String(err)));
    }
  }

  /**
   * 兜底识别工兵在普通回复正文里口头 `@同事` 交件/求助却漏调 MCP 工具的情形：
   * - 若工兵宣布任务交付并 `@验收人` 但未调 `studio_deliver_task`（任务仍为 developing），立刻 1 次性提醒负责人补调交件工具；
   * - 若是普通 `@同事` 提问/交接且未发过结构化 relay，自动补发一次接力（受 maxDepth=3 护栏保护，绝不互刷）。
   */
  private inspectCompletedRelayForInformalHandoff(relay: RoomRelayRecord, replyText: string): void {
    if (this.stopping || !replyText.trim()) return;
    if (relay.fromRunId === 'system:auto_deliver_nudge') return;
    const room = this.rooms.getRoom(relay.roomId);
    if (!room || room.status !== 'executing' || room.topicPaused || room.topicWithdrawn) return;

    const mention = parseMentionRelayIntent(replyText, room.participants, room.hostRunId);
    if (!mention || mention.participant.runId === relay.toRunId) return;

    // 若本轮执行期间已经通过工具发出了给该同事的正式接力，跳过兜底避免重复
    const newerFormalRelay = this.db.db
      .prepare(
        `SELECT 1 FROM room_relay_queue
         WHERE room_id = ? AND from_run_id = ? AND to_run_id = ? AND created_at >= ? AND relay_id <> ?
         LIMIT 1`
      )
      .get(relay.roomId, relay.toRunId, mention.participant.runId, relay.createdAt, relay.relayId);
    if (newerFormalRelay) return;

    const tasks = this.studio.listTasks(relay.roomId);
    const activeGroupTasks = room.activeGroupId ? tasks.filter((t) => t.groupId === room.activeGroupId) : tasks;
    const ownedDevelopingTasks = activeGroupTasks.filter(
      (t) => t.ownerRunId === relay.toRunId && t.currentStep === 'developing' && t.stopLoss?.status !== 'internal_paused'
    );
    const targetTask =
      (relay.taskId ? ownedDevelopingTasks.find((t) => t.taskId === relay.taskId) : undefined) ??
      ownedDevelopingTasks.find((t) => replyText.includes(t.taskId)) ??
      (ownedDevelopingTasks.length === 1 ? ownedDevelopingTasks[0] : undefined);

    const mentionsDeliveryOrReview =
      mention.kind === 'mention_handoff' ||
      mention.kind === 'mention_review' ||
      /交付|交件|已就绪|待.*验收|待.*复核|已完成|已落盘|可验收/.test(replyText);

    if (targetTask && mentionsDeliveryOrReview && targetTask.reviewerRunId === mention.participant.runId) {
      const ownerSeat = room.participants.find((p) => p.runId === relay.toRunId);
      if (ownerSeat && ownerSeat.tool && ownerSeat.tool !== 'dsh' && ownerSeat.tool !== 'workbuddy' && ownerSeat.tool !== 'chatgpt') {
        this.enqueueRoomRelay({
          roomId: relay.roomId,
          groupId: targetTask.groupId,
          taskId: targetTask.taskId,
          fromRunId: 'system:auto_deliver_nudge',
          fromLabel: '系统自动接力提醒',
          toRunId: ownerSeat.runId,
          kind: 'mention_handoff',
          idempotencyKey: `auto_deliver_nudge:${relay.relayId}`,
          maxDepth: 2,
          content: [
            `检测到你在回复中口头通知 ${mention.participant.roleLabel} 复核任务卡 ${targetTask.taskId}「${targetTask.title}」，但尚未调用 studio_deliver_task 登记交付物（当前仍处于 developing / V${targetTask.handoffRev}）。`,
            `请立即补调 studio_deliver_task(roomName="${relay.roomId}", agentName="${ownerSeat.roleLabel}", taskId="${targetTask.taskId}", cwd=..., relPath=...) 登记交付，系统随后将自动唤醒 ${mention.participant.roleLabel} 开展独立验收。`,
          ].join('\n'),
          actorKind: 'human',
        });
      }
      return;
    }

    if (
      mention.participant.tool &&
      mention.participant.tool !== 'dsh' &&
      mention.participant.tool !== 'workbuddy' &&
      mention.participant.tool !== 'chatgpt' &&
      relay.roundDepth < relay.maxDepth
    ) {
      this.enqueueRoomRelay({
        roomId: relay.roomId,
        groupId: relay.groupId ?? room.activeGroupId,
        taskId: relay.taskId ?? targetTask?.taskId,
        fromRunId: relay.toRunId,
        fromLabel: relay.toLabel,
        toRunId: mention.participant.runId,
        kind: mention.kind,
        threadRootTurnId: relay.threadRootTurnId,
        idempotencyKey: `auto_mention:${relay.relayId}:${mention.participant.runId}`,
        maxDepth: 3,
        content: mention.content.slice(0, 1200),
        actorKind: 'human',
      });
    }
  }

  // ==================== DSH Flash 主脑总管（全阶段统一路由 + 事件触发调解 + 90s 0-Token 停滞看门狗） ====================

  public listPendingBrainRequests(roomId?: string): RoomBrainRequestRecord[] {
    const rows = (roomId
      ? this.db.db
          .prepare(
            `SELECT * FROM room_brain_requests WHERE room_id = ? AND status IN ('pending', 'claimed') ORDER BY created_at ASC LIMIT 50`
          )
          .all(roomId)
      : this.db.db
          .prepare(
            `SELECT * FROM room_brain_requests WHERE status IN ('pending', 'claimed') ORDER BY created_at ASC LIMIT 50`
          )
          .all()) as Array<Record<string, unknown>>;
    return rows.map(mapBrainRequestRow);
  }

  public listRoomBrainRequests(roomId: string): RoomBrainRequestRecord[] {
    const rows = this.db.db
      .prepare('SELECT * FROM room_brain_requests WHERE room_id = ? ORDER BY created_at DESC LIMIT 40')
      .all(roomId) as Array<Record<string, unknown>>;
    return rows.map(mapBrainRequestRow);
  }

  public enqueueRoomBrainRequest(params: {
    roomId: string;
    triggerKind: RoomBrainTriggerKind;
    taskId?: string;
    userMessage?: string;
    actorId?: string;
    replyToTurnId?: string;
    causedBy?: string;
    stallIdleSec?: number;
    consecutiveWatchdogs?: number;
    requestId?: string;
  }, inTxEvents?: EventRecord[]): {
    request: RoomBrainRequestRecord;
    humanTurn?: import('@cockpit/contracts').RoomTurnRecord;
    brainTurn: import('@cockpit/contracts').RoomTurnRecord;
  } {
    const room = this.rooms.getRoom(params.roomId);
    if (!room) throw new CommandHttpError(404, `讨论组 ${params.roomId} 不存在`);
    const groups = this.studio.listGroups(params.roomId);
    const activeGroup =
      (room.activeGroupId ? groups.find((g) => g.groupId === room.activeGroupId) : undefined) ??
      groups.find((g) => g.status === 'active') ??
      groups[0];
    const tasks = this.studio.listTasks(params.roomId);
    const relays = this.listRoomRelays(params.roomId);
    const turns = this.rooms.getTurns(params.roomId);
    const hasPendingDraft = this.studio.getRoomDrafts(params.roomId).some((d) => d.status === 'pending_review');
    const localNode = process.env.COCKPIT_LOCAL_NODE_ID ?? 'local-win11';
    // 决策事务内只读数据库，不扫描本机对话文件。
    const memberSessionTails = inTxEvents ? [] : room.participants
      .filter(member => member.nodeId === localNode && (member.tool === 'codex' || member.tool === 'antigravity'))
      .map(member => {
        const sessionId = member.sourceSessionId || member.actualSessionId || member.sessionId;
        return {
          runId: member.runId, roleLabel: member.roleLabel, tool: member.tool, sessionId,
          ...readLocalOriginalSessionTail({ tool: member.tool, sessionId, codexSessionsDir: this.codexSessionsDir }),
        };
      });

    const now = Date.now();
    const requestId = params.requestId ?? randomId('br', 6);
    const baseSessionId = `session-cockpit-brain-${params.roomId}`;
    const lastBrainSessionId = turns.findLast(turn => turn.meta?.brainMeta?.status === 'completed')?.meta?.brainMeta?.sessionId;
    const sessionSuffix = lastBrainSessionId?.startsWith(baseSessionId) ? lastBrainSessionId.slice(baseSessionId.length) : undefined;
    // Reuse the workbench's room-local capability-snapshot continuation, never a session from another room.
    const targetSessionId = sessionSuffix && /^(?:-r[a-z0-9]+)+$/.test(sessionSuffix) ? lastBrainSessionId! : baseSessionId;
    const anchor = `[ROOM_BRAIN:${requestId}]`;
    const promptBody = buildRoomBrainPrompt({
      room,
      triggerKind: params.triggerKind,
      userMessage: params.userMessage,
      focusTaskId: params.taskId,
      activeGroup,
      tasks,
      relays,
      turns,
      hasPendingDraft,
      stallIdleSec: params.stallIdleSec,
      consecutiveWatchdogs: params.consecutiveWatchdogs,
      memberSessionTails,
    });
    const fullPrompt = `${anchor}\n${promptBody}`;
    const placeholderText =
      (params.triggerKind === 'human_chat' || params.triggerKind.startsWith('decision_'))
        ? '🧠 主脑（DSH Flash）正在查看当前房间状态并回复…'
        : params.triggerKind === 'stop_loss_mediate'
          ? '🧠 触发第 2 次退回止损，主脑（DSH Flash）正在自动分析分歧并拟定调解方案…'
          : `🧠 90 秒停滞看门狗已唤醒主脑（DSH Flash）巡检现场（静默约 ${params.stallIdleSec ?? 90} 秒）…`;

    const events: EventRecord[] = inTxEvents ?? [];
    const write = () => {
      let humanTurn: import('@cockpit/contracts').RoomTurnRecord | undefined;
      if ((params.triggerKind === 'human_chat' || params.triggerKind.startsWith('decision_')) && params.userMessage?.trim()) {
        humanTurn = this.rooms.createHumanBrainTurn(
          {
            roomId: params.roomId,
            actorId: params.actorId ?? 'human:owner',
            actorLabel: '你（操作者）',
            content: params.userMessage.trim(),
            replyToTurnId: params.replyToTurnId,
            causedBy: params.causedBy ?? requestId,
          },
          events
        );
      }
      const brainTurn = this.rooms.createBrainReplyTurn(
        {
          roomId: params.roomId,
          content: placeholderText,
          replyToTurnId: humanTurn?.turnId ?? params.replyToTurnId,
          causedBy: params.causedBy ?? requestId,
          brainMeta: {
            requestId,
            triggerKind: params.triggerKind,
            status: 'pending',
            model: 'deepseek-flash',
            sessionId: targetSessionId,
            updatedAt: now,
          },
        },
        events
      );
      this.db.db
        .prepare(
          `INSERT INTO room_brain_requests (
            request_id, room_id, trigger_kind, task_id, user_message, prompt, target_session_id, anchor,
            status, human_turn_id, reply_turn_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`
        )
        .run(
          requestId,
          params.roomId,
          params.triggerKind,
          params.taskId ?? null,
          params.userMessage ? redactText(params.userMessage.trim()) : null,
          fullPrompt,
          targetSessionId,
          anchor,
          humanTurn?.turnId ?? null,
          brainTurn.turnId,
          now,
          now
        );
      events.push(
        this.db.appendEvent({
          roomId: params.roomId,
          kind: 'system.notice',
          body: {
            brainRequestPending: true,
            requestId,
            triggerKind: params.triggerKind,
            taskId: params.taskId,
          },
          causedBy: params.causedBy ?? requestId,
          ts: now,
        })
      );
      const row = this.db.db.prepare('SELECT * FROM room_brain_requests WHERE request_id = ?').get(requestId) as Record<
        string,
        unknown
      >;
      return { request: mapBrainRequestRow(row), humanTurn, brainTurn };
    };
    const out = inTxEvents ? write() : this.db.transaction(write);
    if (!inTxEvents) this.broadcastEvents(events);
    return out;
  }

  public claimRoomBrainRequest(
    roomId: string,
    requestId: string,
    claimedBy: string
  ): { ok: boolean; statusCode: number; claimed: boolean; resumeOnly: boolean; request?: RoomBrainRequestRecord; error?: string } {
    const events: EventRecord[] = [];
    const now = Date.now();
    const out = this.db.transaction(() => {
      const existing = this.db.db
        .prepare('SELECT * FROM room_brain_requests WHERE request_id = ? AND room_id = ?')
        .get(requestId, roomId) as Record<string, unknown> | undefined;
      if (!existing) return { ok: false, statusCode: 404, claimed: false, resumeOnly: false, error: '主脑请求不存在' };
      const st = String(existing.status);
      if (st === 'completed' || st === 'failed' || st === 'cancelled') {
        return { ok: true, statusCode: 200, claimed: false, resumeOnly: false, request: mapBrainRequestRow(existing) };
      }
      if (st === 'claimed') {
        return { ok: true, statusCode: 200, claimed: false, resumeOnly: true, request: mapBrainRequestRow(existing) };
      }
      const cas = this.db.db
        .prepare(
          `UPDATE room_brain_requests SET status = 'claimed', claimed_by = ?, updated_at = ?
           WHERE request_id = ? AND room_id = ? AND status = 'pending'`
        )
        .run(claimedBy, now, requestId, roomId);
      if (Number(cas.changes) !== 1) {
        const refreshed = this.db.db
          .prepare('SELECT * FROM room_brain_requests WHERE request_id = ?')
          .get(requestId) as Record<string, unknown>;
        return {
          ok: true,
          statusCode: 200,
          claimed: false,
          resumeOnly: String(refreshed.status) === 'claimed',
          request: mapBrainRequestRow(refreshed),
        };
      }
      if (existing.reply_turn_id) {
        this.rooms.updateBrainReplyTurn(
          roomId,
          String(existing.reply_turn_id),
          { brainMeta: { status: 'claimed' } },
          events
        );
      }
      const updated = this.db.db
        .prepare('SELECT * FROM room_brain_requests WHERE request_id = ?')
        .get(requestId) as Record<string, unknown>;
      return { ok: true, statusCode: 200, claimed: true, resumeOnly: false, request: mapBrainRequestRow(updated) };
    });
    if (events.length > 0) this.broadcastEvents(events);
    return out;
  }

  public failRoomBrainRequest(
    roomId: string,
    requestId: string,
    errorReason: string,
    actorClaimedBy?: string
  ): { ok: boolean; statusCode: number; ignored?: boolean; request?: RoomBrainRequestRecord; error?: string } {
    const cleanErr = redactText(String(errorReason || '主脑调用失败')).slice(0, 400);
    const now = Date.now();
    const events: EventRecord[] = [];
    const out = this.db.transaction(() => {
      const existing = this.db.db
        .prepare('SELECT * FROM room_brain_requests WHERE request_id = ? AND room_id = ?')
        .get(requestId, roomId) as Record<string, unknown> | undefined;
      if (!existing) return { ok: false, statusCode: 404, error: '主脑请求不存在' };
      if (String(existing.status) === 'completed' || this.completingBrainRequests.has(requestId)) {
        return { ok: true, statusCode: 200, ignored: true, request: mapBrainRequestRow(existing) };
      }
      // 防止前端标签页刷新/重渲染误杀正在由另一消费端（例如后端 dsh-host）执行中的健康请求
      const currentOwner = existing.claimed_by ? String(existing.claimed_by) : '';
      if (
        String(existing.status) === 'claimed' &&
        currentOwner &&
        actorClaimedBy &&
        currentOwner !== actorClaimedBy &&
        now - Number(existing.updated_at) < 150_000
      ) {
        return { ok: true, statusCode: 200, ignored: true, request: mapBrainRequestRow(existing) };
      }
      this.db.db
        .prepare(`UPDATE room_brain_requests SET status = 'failed', error_reason = ?, updated_at = ? WHERE request_id = ?`)
        .run(cleanErr, now, requestId);
      if (existing.reply_turn_id) {
        this.rooms.updateBrainReplyTurn(
          roomId,
          String(existing.reply_turn_id),
          {
            content: `主脑（DSH Flash）本次未能完成响应：${cleanErr}`,
            brainMeta: { status: 'failed', errorReason: cleanErr },
          },
          events
        );
      }
      const updated = this.db.db
        .prepare('SELECT * FROM room_brain_requests WHERE request_id = ?')
        .get(requestId) as Record<string, unknown>;
      return { ok: true, statusCode: 200, request: mapBrainRequestRow(updated) };
    });
    if (events.length > 0) this.broadcastEvents(events);
    return out;
  }

  public async completeRoomBrainRequest(params: {
    roomId: string;
    requestId: string;
    rawReply: string;
    model?: string;
    sessionId?: string;
  }): Promise<RoomBrainCompletionResult> {
    const inFlight = this.completingBrainRequests.get(params.requestId);
    if (inFlight) {
      const result = await inFlight;
      if (result.request?.roomId !== params.roomId) return { ok: false, statusCode: 404, error: '主脑请求不存在' };
      return { ...result, duplicate: result.ok };
    }
    // Register before any action can start. Desktop and embedded consumers can both report completion.
    const completion = Promise.resolve().then(() => this.finishRoomBrainRequest(params));
    this.completingBrainRequests.set(params.requestId, completion);
    try {
      return await completion;
    } finally {
      this.completingBrainRequests.delete(params.requestId);
    }
  }

  private async finishRoomBrainRequest(params: Parameters<HubServer['completeRoomBrainRequest']>[0]): Promise<RoomBrainCompletionResult> {
    const existingRow = this.db.db
      .prepare('SELECT * FROM room_brain_requests WHERE request_id = ? AND room_id = ?')
      .get(params.requestId, params.roomId) as Record<string, unknown> | undefined;
    if (!existingRow) return { ok: false, statusCode: 404, error: '主脑请求不存在' };
    const existing = mapBrainRequestRow(existingRow);
    if (existing.status === 'completed') {
      return { ok: true, statusCode: 200, duplicate: true, request: existing, actions: existing.actions ?? [] };
    }
    if (existing.status === 'cancelled') {
      return { ok: false, statusCode: 409, request: existing, error: '主脑请求已撤销' };
    }

    const parsed = parseBrainReplyAndActions(params.rawReply);
    const room = this.rooms.getRoom(params.roomId);
    const receipts: RoomBrainActionReceipt[] = [];
    if (parsed.parseWarning) {
      receipts.push({ type: 'parse', ok: false, summary: parsed.parseWarning, error: parsed.parseWarning });
    }
    if (room && !this.stopping) {
      for (const action of parsed.actions) {
        if (this.stopping) break;
        receipts.push(await this.executeBrainAction(room, existing, action));
      }
    }

    const now = Date.now();
    const finalText = redactText(parsed.replyText);
    const events: EventRecord[] = [];
    const saved = this.db.transaction(() => {
      this.db.db
        .prepare(
          `UPDATE room_brain_requests
           SET status = 'completed', reply_text = ?, actions_json = ?, error_reason = NULL, updated_at = ?
           WHERE request_id = ? AND room_id = ?`
        )
        .run(finalText, JSON.stringify(receipts), now, params.requestId, params.roomId);
      if (existing.replyTurnId) {
        this.rooms.updateBrainReplyTurn(
          params.roomId,
          existing.replyTurnId,
          {
            content: finalText,
            model: params.model || 'deepseek-flash',
            sessionId: params.sessionId || existing.targetSessionId,
            brainMeta: {
              status: 'completed',
              model: params.model || 'deepseek-flash',
              sessionId: params.sessionId || existing.targetSessionId,
              actions: receipts,
            },
          },
          events
        );
      }
      const row = this.db.db
        .prepare('SELECT * FROM room_brain_requests WHERE request_id = ?')
        .get(params.requestId) as Record<string, unknown>;
      return mapBrainRequestRow(row);
    });
    if (events.length > 0) this.broadcastEvents(events);
    return { ok: true, statusCode: 200, request: saved, actions: receipts };
  }

  private retryBrainRelay(oldRelay: RoomRelayRecord): RoomBrainActionReceipt {
    const room = this.rooms.getRoom(oldRelay.roomId);
    const target = room?.participants.find(member => member.runId === oldRelay.toRunId);
    const sessionId = target?.sourceSessionId || target?.actualSessionId || target?.sessionId;
    if (!room || room.topicPaused || room.topicWithdrawn || room.topicStage === 'delivered'
        || !target || target.nodeId !== oldRelay.targetNodeId || target.tool !== oldRelay.toTool
        || !sessionId || sessionId !== oldRelay.targetSessionId) {
      return { type: 'retry_relay', ok: false, summary: '当前话题或原会话绑定已变更，未创建新批次', error: 'target_changed' };
    }
    if (oldRelay.kind === 'plan_task') {
      const out = this.retryFailedPlanRelay(oldRelay, 'brain', '🧠 主脑（核清后重派）');
      if (out.toRunId) void this.drainSeatRelayQueue(oldRelay.roomId, out.toRunId);
      return { type: 'retry_relay', ok: true, targetId: out.relay.relayId, summary: `已为 ${oldRelay.toLabel} 创建新派发批次` };
    }
    const out = this.enqueueRoomRelay({
      roomId: oldRelay.roomId, groupId: oldRelay.groupId, taskId: oldRelay.taskId,
      fromRunId: 'brain', fromLabel: '🧠 主脑（核清后重派）', toRunId: oldRelay.toRunId,
      kind: oldRelay.kind, content: oldRelay.content, threadRootTurnId: oldRelay.threadRootTurnId,
      idempotencyKey: `brain_retry:${oldRelay.relayId}`, actorKind: 'human',
    });
    return out.ok
      ? { type: 'retry_relay', ok: true, targetId: out.relay?.relayId, summary: `已为 ${oldRelay.toLabel} 登记新批次` }
      : { type: 'retry_relay', ok: false, summary: `重派失败：${out.error}`, error: out.error };
  }

  private async resolveBrainRelay(
    room: RoomRecord,
    req: RoomBrainRequestRecord,
    action: Extract<RoomBrainAction, { type: 'reconcile_relay' | 'resolve_and_retry_relay' | 'cancel_relay' }>,
  ): Promise<RoomBrainActionReceipt> {
    const { type, relayId } = action;
    const row = typeof relayId === 'string' ? this.relays.row(relayId) : undefined;
    const failure = (summary: string, error: string): RoomBrainActionReceipt => ({ type, ok: false, targetId: relayId, summary, error });
    const success = (summary: string, targetId = relayId): RoomBrainActionReceipt => ({ type, ok: true, targetId, summary });
    if (!row || row.room_id !== room.roomId) return failure('当前房间没有这条接力记录', 'not_found');
    let relay = mapRelayRow(row);
    const cancel = type === 'cancel_relay';
    const pendingCancel = cancel && (relay.status === 'queued' || relay.status === 'blocked_approval');
    if (!pendingCancel) {
      if (relay.status === 'completed') return success('原接力已入账');
      if (relay.status !== 'timeout_needs_review') return failure(`当前状态为 ${relay.status}，保留原记录`, 'not_reviewable');
    }
    if (cancel && (typeof action.reason !== 'string' || !action.reason.trim())) {
      return failure('撤销需填写已有的核对依据或操作者指令', 'reason_required');
    }
    const operatorConfirmed = req.triggerKind === 'human_chat'
      && (req.userMessage ?? '').includes(relayId)
      && /已核实|已确认|确认.{0,18}(中断|未启动|未送达|未投递|无在途)/u.test(req.userMessage ?? '');
    const operatorCancelled = req.triggerKind === 'human_chat'
      && (req.userMessage ?? '').includes(relayId) && /撤销|取消/u.test(req.userMessage ?? '');
    // Unsent work may be cancelled for a direct operator request. Cancelled native work is never interrupted here.
    if (pendingCancel && !operatorCancelled) return failure('撤销未发送任务需操作者明确指定请求号', 'forbidden');
    const result = pendingCancel ? undefined : await this.reconcileRelay(room.roomId, relayId);
    if (result && (!result.ok || !result.relay)) return failure(result.error ?? '对账未完成', 'reconcile_failed');
    relay = result?.relay ?? relay;
    const probe = result?.probe;
    if (relay.status === 'completed') return success('已核实原会话完成并补录回帖，后续队列已放行');
    if (type === 'reconcile_relay') {
      return probe ? success(`原会话对账：${redactText(probe.reason).slice(0, 240)}`) : failure('缺少对账结果', 'unknown');
    }
    if (this.stopping) return failure('Hub 正在停止，保留接力状态', 'stopping');
    if (probe?.probeStatus === 'running') return failure('原请求仍在执行，保留席位锁', 'still_running');
    if (waitsForSandboxRestoration(relay.sandboxRestoreStatus)) {
      return failure('待确认原生会话权限恢复后再核清', 'sandbox_restore_pending');
    }
    if (probe?.probeStatus === 'completed') return failure('已见完成记录但缺少可补录回帖，保留原请求', 'reply_unverified');
    if (!pendingCancel && relay.status !== 'timeout_needs_review') return failure(`原请求状态已变更为 ${relay.status}`, 'not_reviewable');
    const preStart = this.relays.findPreStartSessionLock(relay);
    const verifiedAbort = probe?.probeStatus === 'aborted' && (relay.toTool !== 'antigravity'
      || !relay.targetNodeId || relay.targetNodeId === (process.env.COCKPIT_LOCAL_NODE_ID ?? 'local-win11'));
    if (!pendingCancel && !verifiedAbort && !preStart && !operatorConfirmed) {
      return failure('原请求终态证据不足，保留待核对', 'unconfirmed');
    }
    const hasSuccessor = this.relays.hasQueuedSuccessor(relay);
    const resolved = this.relays.resolve({
      roomId: room.roomId, relayId, action: cancel ? 'mark_cancelled' : 'mark_failed',
      reason: [typeof action.reason === 'string' ? action.reason : '', probe?.reason, preStart]
        .filter(Boolean).join('。'),
      actorId: 'brain', actorLabel: '🧠 主脑（原会话核清）', probe,
    });
    if (!resolved.ok || !resolved.relay) return failure(resolved.error ?? '核清失败', 'resolve_failed');
    try {
      if (cancel || resolved.duplicate) return success(cancel ? '撤销已登记，保留旧记录' : '旧接力已经核清');
      // A new batch must be backed by native outcome evidence, even if the operator asked to unlock an ambiguous old batch.
      if (hasSuccessor || action.retry === false || (!preStart && !verifiedAbort)) {
        return success(hasSuccessor ? '旧接力已核清，续跑现有排队单' : '旧接力已核清，保留失败记录');
      }
      try {
        const retried = this.retryBrainRelay(resolved.relay);
        return retried.ok ? success(`旧接力已核清，${retried.summary}`, retried.targetId)
          : { ...failure(`旧接力已核清，${retried.summary}`, retried.error ?? 'retry_failed'), targetId: relayId };
      } catch (err) {
        return failure(`旧接力已核清，新批次未登记：${redactText(String(err)).slice(0, 180)}`, 'retry_failed');
      }
    } finally {
      void this.resumeRelayQueues();
    }
  }

  private async releaseCodexDesktopLocksForRoom(opts: {
    roomId: string;
    nodeId?: string;
    targetSessionId?: string;
    relayId?: string;
    relaunch?: boolean;
    actorLabel: string;
  }): Promise<{
    ok: boolean;
    summary: string;
    error?: string;
    retriedRelayId?: string;
    result?: {
      ok: boolean;
      error?: string;
      activeThreads?: Array<{ sessionId: string; title: string }>;
      lockedBefore: number;
      lockedAfter: number;
      releasedLockCount: number;
      targetUnlocked: boolean;
      stoppedPids: number[];
      relaunched: boolean;
      relaunchScheduled: boolean;
      appId?: string;
    };
  }> {
    const room = this.rooms.getRoom(opts.roomId);
    if (!room) {
      return { ok: false, summary: '讨论组不存在', error: 'not_found' };
    }
    const relayRow = opts.relayId ? this.relays.row(opts.relayId) : undefined;
    const matchedRelayRow = relayRow && String(relayRow.room_id) === opts.roomId ? relayRow : undefined;
    const requestedSessionId =
      opts.targetSessionId ||
      (matchedRelayRow?.target_session_id ? String(matchedRelayRow.target_session_id) : undefined);

    const codexSeat =
      (requestedSessionId
        ? room.participants.find(
            (p) =>
              p.tool === 'codex' &&
              (p.actualSessionId === requestedSessionId ||
                p.sourceSessionId === requestedSessionId ||
                p.sessionId === requestedSessionId)
          )
        : undefined) ?? room.participants.find((p) => p.tool === 'codex');

    const nodeId =
      opts.nodeId ||
      (matchedRelayRow?.target_node_id ? String(matchedRelayRow.target_node_id) : undefined) ||
      codexSeat?.nodeId ||
      (process.env.COCKPIT_LOCAL_NODE_ID ?? 'local-win11');
    const targetSessionId =
      requestedSessionId || codexSeat?.actualSessionId || codexSeat?.sourceSessionId || codexSeat?.sessionId;

    const pendingCodexRows = this.db.db
      .prepare(
        `SELECT * FROM room_relay_queue
         WHERE room_id = ? AND target_tool = 'codex' AND status IN ('queued', 'timeout_needs_review')
         ORDER BY created_at ASC`
      )
      .all(opts.roomId) as Array<Record<string, unknown>>;

    const hasRetryWork =
      Boolean(matchedRelayRow) ||
      pendingCodexRows.length > 0 ||
      Boolean(
        room.status === 'active' &&
          !room.topicPaused &&
          codexSeat &&
          room.activeSpeakerRunId === codexSeat.runId
      );

    type RestartRpcResult = {
      ok: boolean;
      error?: string;
      activeThreads?: Array<{ sessionId: string; title: string }>;
      lockedBefore: number;
      lockedAfter: number;
      releasedLockCount: number;
      targetUnlocked: boolean;
      stoppedPids: number[];
      relaunched: boolean;
      relaunchScheduled: boolean;
      appId?: string;
    };

    let rpcRes: RestartRpcResult;
    try {
      rpcRes = (await this.callNodeRpc(
        nodeId,
        'codex.restartDesktop',
        {
          targetSessionId,
          relaunch: opts.relaunch !== false,
          relaunchDelayMs: hasRetryWork ? 2200 : 0,
        },
        25_000
      )) as RestartRpcResult;
    } catch (err) {
      const msg = redactText(err instanceof Error ? err.message : String(err)).slice(0, 220);
      return {
        ok: false,
        summary: `调用节点 ${nodeId} 释放 Codex 缓存锁失败：${msg}`,
        error: 'rpc_failed',
      };
    }

    if (!rpcRes || !rpcRes.ok) {
      const errText = rpcRes?.error || '未能安全释放 Codex 桌面端缓存锁';
      return {
        ok: false,
        summary: errText,
        error: errText,
        result: rpcRes,
      };
    }

    let retriedRelayId: string | undefined;
    const retryNotes: string[] = [];

    const handleLockedRelay = (rawRow: Record<string, unknown>): void => {
      const oldRelay = mapRelayRow(rawRow as Parameters<typeof mapRelayRow>[0]);
      if (waitsForSandboxRestoration(oldRelay.sandboxRestoreStatus)) return;
      const preStart = this.relays.findPreStartSessionLock(oldRelay);
      if (oldRelay.status === 'timeout_needs_review' && preStart) {
        const hasSuccessor = this.relays.hasQueuedSuccessor(oldRelay);
        const resolved = this.relays.resolve({
          roomId: opts.roomId,
          relayId: oldRelay.relayId,
          action: 'mark_failed',
          reason: '已安全重启 Codex 桌面端释放静态缓存锁，核清预检写锁旧单并重试',
          actorId: 'human',
          actorLabel: opts.actorLabel,
        });
        if (resolved.ok && resolved.relay && !resolved.duplicate && !hasSuccessor) {
          try {
            const retried = this.retryBrainRelay(resolved.relay);
            if (retried.ok && retried.targetId) {
              retriedRelayId = retried.targetId;
              retryNotes.push(`已核清预检锁旧单 ${oldRelay.relayId} 并自动重派（新单 ${retried.targetId}）`);
            } else if (retried.summary) {
              retryNotes.push(`已核清旧单 ${oldRelay.relayId}（${retried.summary}）`);
            }
          } catch (err) {
            retryNotes.push(
              `已核清旧单 ${oldRelay.relayId}，重派未登记：${redactText(String(err)).slice(0, 120)}`
            );
          }
        } else if (resolved.ok && hasSuccessor) {
          retryNotes.push(`已核清旧单 ${oldRelay.relayId} 并放行现有排队单`);
        }
        return;
      }
      if (
        oldRelay.status === 'failed' &&
        !oldRelay.nativeRequestId &&
        /(?:^|\[CODEX_SCOPE_NOT_STARTED\]\s*)\[SESSION_LOCKED\]/.test(oldRelay.errorReason ?? '') &&
        !this.relays.hasQueuedSuccessor(oldRelay)
      ) {
        try {
          const retried = this.retryBrainRelay(oldRelay);
          if (retried.ok && retried.targetId) {
            retriedRelayId = retried.targetId;
            retryNotes.push(`已重派预检被锁旧单 ${oldRelay.relayId}（新单 ${retried.targetId}）`);
          }
        } catch (err) {
          retryNotes.push(`旧单 ${oldRelay.relayId} 重派未登记：${redactText(String(err)).slice(0, 120)}`);
        }
      }
    };

    if (matchedRelayRow) {
      handleLockedRelay(matchedRelayRow);
    } else {
      // 未指定具体旧单时，自动核清本群中因 [SESSION_LOCKED] 预检停滞的 Codex 旧单
      for (const row of pendingCodexRows) {
        if (String(row.status) !== 'timeout_needs_review') continue;
        handleLockedRelay(row);
      }
    }

    // 抢在 Codex 桌面端重开前的空锁窗口立即拉起排队单与讨论续发
    void this.resumeRelayQueues();
    const latestRoom = this.rooms.getRoom(opts.roomId);
    if (
      latestRoom &&
      latestRoom.status === 'active' &&
      !latestRoom.topicPaused &&
      codexSeat &&
      latestRoom.activeSpeakerRunId === codexSeat.runId
    ) {
      void this.driveGroupChatNextSpeaker(opts.roomId);
    }

    const parts: string[] = [
      `已安全释放 Codex 桌面端缓存锁（释放 ${rpcRes.releasedLockCount} 个，剩余 ${rpcRes.lockedAfter} 个）`,
    ];
    if (rpcRes.relaunchScheduled) {
      parts.push('已预约约 2.2 秒后重开 Codex 桌面端，先由联调台抢占发单');
    } else if (rpcRes.relaunched) {
      parts.push('已重新启动 Codex 桌面端');
    } else if (opts.relaunch === false) {
      parts.push('按要求暂不重开 Codex 桌面端');
    }
    if (retryNotes.length > 0) {
      parts.push(retryNotes.join('；'));
    }
    const summary = parts.join('；');

    // 在群聊时间线记录一条透明系统通知，不占用轮次也不变更发言权
    const now = Date.now();
    const sysTurn = {
      turnId: randomId('turn', 6),
      roomId: room.roomId,
      round: latestRoom?.currentRound ?? room.currentRound,
      speakerRunId: 'system:codex_unlock',
      speakerLabel: '系统（Codex 释放锁）',
      nodeId: 'hub',
      artifactRevision: latestRoom?.artifactRevision ?? room.artifactRevision,
      content: `${opts.actorLabel}：${summary}`,
      evidenceRefs: [],
      signal: 'AGREE' as const,
      ts: now,
    };
    const ev = this.db.transaction(() => {
      this.db.db
        .prepare(
          `INSERT INTO room_turns
           (turn_id,room_id,round,speaker_run_id,speaker_label,node_id,artifact_revision,content,evidence_refs_json,signal,sealed,ts)
           VALUES (?,?,?,?,?,?,?,?, '[]','AGREE',0,?)`
        )
        .run(
          sysTurn.turnId,
          sysTurn.roomId,
          sysTurn.round,
          sysTurn.speakerRunId,
          sysTurn.speakerLabel,
          sysTurn.nodeId,
          sysTurn.artifactRevision,
          sysTurn.content,
          now
        );
      return this.db.appendEvent({
        roomId: room.roomId,
        kind: 'room.turn',
        body: { turn: sysTurn },
        causedBy: opts.actorLabel,
        ts: now,
      });
    });
    this.broadcastEvents([ev]);

    return {
      ok: true,
      summary,
      retriedRelayId,
      result: rpcRes,
    };
  }

  private async executeBrainAction(
    room: RoomRecord,
    req: RoomBrainRequestRecord,
    action: RoomBrainAction
  ): Promise<RoomBrainActionReceipt> {
    const isHumanTriggered = req.triggerKind === 'human_chat';
    // 卡片只授权本次所选方案。模型不能把提炼、意见或选项文本升级成新的派单/改权/验收授权。
    if (req.triggerKind === 'decision_summary' && action.type !== 'escalate_human') {
      return { type: action.type, ok: false, summary: '提炼取舍只允许写卡片', error: 'forbidden' };
    }
    if (req.triggerKind === 'decision_execute') {
      const current = this.rooms.getRoom(room.roomId);
      const card = current?.decisions?.find(d => d.status === 'decided' && d.brainRequestId === req.requestId);
      const task = req.taskId ? this.studio.getTask(req.taskId) : undefined;
      const inScope = current && card && !current.topicPaused && !current.topicWithdrawn &&
        !['pause_pending', 'paused', 'closed'].includes(current.status) && current.topicStage !== 'delivered' &&
        (card.proposalVersion === undefined || card.proposalVersion === current.proposalVersion) &&
        (card.taskId === req.taskId && (!req.taskId || (task && task.roomId === room.roomId &&
          task.revision === card.taskRevision && task.groupId === current.activeGroupId &&
          this.studio.getGroup(task.groupId)?.status === 'active' && task.currentStep !== 'done')));
      const allowed = action.type === 'escalate_human' || (!task && action.type === 'resume_discussion') ||
        (task && action.type === 'relay_member' && action.taskId === task.taskId &&
          action.toRunId === task.ownerRunId && !task.blocked && action.kind !== 'mention_review' &&
          task.activePlanDispatchKey && task.planDispatches?.some(p => p.idempotencyKey === task.activePlanDispatchKey &&
            !['cancelled', 'completed', 'blocked', 'waiting_dependency'].includes(p.status))) ||
        (task && action.type === 'resolve_stop_loss' && action.taskId === task.taskId && task.stopLoss?.status === 'internal_paused');
      if (!inScope || !allowed) {
        return { type: action.type, ok: false, summary: '已超出当前取舍的授权或任务已变更，请重新核对', error: 'forbidden' };
      }
    }
    try {
      switch (action.type) {
        case 'relay_member': {
          const target = room.participants.find(
            (p) =>
              p.runId === action.toRunId ||
              p.roleLabel.trim().toLowerCase() === String(action.toRunId || '').trim().toLowerCase()
          );
          if (!target) {
            return { type: 'relay_member', ok: false, summary: `未找到目标成员 ${action.toRunId}`, error: '成员不存在' };
          }
          if (!target.tool || target.tool === 'dsh' || target.tool === 'workbuddy' || target.tool === 'chatgpt') {
            return {
              type: 'relay_member',
              ok: false,
              targetId: target.runId,
              summary: `成员 ${target.roleLabel}（${target.tool || 'unknown'}）不支持主动接力投递`,
              error: '非主动投递通道',
            };
          }
          // 自主触发（非人类直接发话）受同任务/同成员 5 分钟冷却保护，防死循环互刷
          if (!isHumanTriggered) {
            const cooldownSince = Date.now() - this.watchdogCooldownMs;
            const recentSame = this.db.db
              .prepare(
                `SELECT 1 FROM room_relay_queue
                 WHERE room_id = ? AND from_run_id = 'brain' AND to_run_id = ? AND COALESCE(task_id, '') = COALESCE(?, '') AND created_at > ?
                 LIMIT 1`
              )
              .get(room.roomId, target.runId, action.taskId ?? null, cooldownSince);
            if (recentSame) {
              return {
                type: 'relay_member',
                ok: false,
                targetId: target.runId,
                summary: `已跳过对 ${target.roleLabel} 的重复自动催办（5 分钟冷却保护）`,
                error: 'cooldown',
              };
            }
          }
          const kind: RoomRelayKind =
            action.kind === 'mention_handoff' || action.kind === 'mention_review' ? action.kind : 'mention_qa';
          const res = this.enqueueRoomRelay({
            roomId: room.roomId,
            groupId: room.activeGroupId,
            taskId: action.taskId,
            fromRunId: 'brain',
            fromLabel: '🧠 主脑 · DSH Flash',
            toRunId: target.runId,
            kind,
            content: String(action.content || '').trim(),
            idempotencyKey: `brain_act:${req.requestId}:relay:${target.runId}:${action.taskId || 'none'}`,
            actorKind: 'human',
          });
          return res.ok
            ? {
                type: 'relay_member',
                ok: true,
                targetId: target.runId,
                summary: `已通知 ${target.roleLabel}${action.taskId ? `（${action.taskId}）` : ''}`,
              }
            : {
                type: 'relay_member',
                ok: false,
                targetId: target.runId,
                summary: `通知 ${target.roleLabel} 失败：${res.error || '入队失败'}`,
                error: res.error,
              };
        }

        case 'broadcast_members': {
          if (!isHumanTriggered) {
            return { type: 'broadcast_members', ok: false, summary: '自动巡检禁止广播全员（仅限人类指令）', error: 'forbidden' };
          }
          const content = String(action.content || '').trim();
          if (!content) return { type: 'broadcast_members', ok: false, summary: '广播内容为空', error: 'empty' };
          const latestRoom = this.rooms.getRoom(room.roomId) ?? room;
          if (latestRoom.status !== 'executing') {
            const applied = this.db.transaction(() =>
              this.rooms.applyRoomActionInTx({
                roomId: room.roomId,
                action: 'intervene',
                actorId: 'human:owner',
                actorLabel: '🧠 主脑转达操作者指引',
                text: content,
                causedBy: req.requestId,
              })
            );
            this.broadcastEvents(applied.events);
            if (applied.room.status === 'active') void this.driveGroupChatNextSpeaker(room.roomId);
            return { type: 'broadcast_members', ok: true, summary: '已将指引注入全员讨论并唤醒下一位成员发言' };
          }
          const targets = latestRoom.participants.filter(
            (p) => p.online !== false && p.tool && p.tool !== 'dsh' && p.tool !== 'workbuddy' && p.tool !== 'chatgpt'
          );
          let sent = 0;
          for (const t of targets) {
            const res = this.enqueueRoomRelay({
              roomId: room.roomId,
              groupId: latestRoom.activeGroupId,
              fromRunId: 'brain',
              fromLabel: '🧠 主脑 · DSH Flash',
              toRunId: t.runId,
              kind: 'mention_qa',
              content,
              idempotencyKey: `brain_act:${req.requestId}:bcast:${t.runId}`,
              actorKind: 'human',
            });
            if (res.ok) sent += 1;
          }
          return { type: 'broadcast_members', ok: sent > 0, summary: `已向 ${sent} 位在线工兵下发通知` };
        }

        case 'resume_discussion': {
          const latestRoom = this.rooms.getRoom(room.roomId);
          if (!latestRoom || latestRoom.topicWithdrawn) {
            return { type: 'resume_discussion', ok: false, summary: '房间已撤回或不存在', error: 'invalid_state' };
          }
          if (latestRoom.status === 'executing') {
            return { type: 'resume_discussion', ok: false, summary: '房间已在执行态，无需恢复讨论轮转', error: 'executing' };
          }
          const events: EventRecord[] = [];
          const nextRoom = this.db.transaction(() => {
            let cur = latestRoom;
            const steerText = action.steerText?.trim() || undefined;
            let steerConsumedByExtend = false;
            if (['capped', 'consensus', 'escalated', 'closed'].includes(cur.status)) {
              const ext = this.rooms.applyRoomActionInTx({
                roomId: room.roomId,
                action: 'extend',
                actorId: 'human:owner',
                actorLabel: '🧠 主脑 · DSH Flash',
                addRounds: Math.min(5, Math.max(1, Number(action.addRounds ?? 2) || 2)),
                text: steerText,
                causedBy: req.requestId,
              });
              events.push(...ext.events);
              cur = ext.room;
              steerConsumedByExtend = Boolean(steerText);
            } else if (cur.status === 'paused' || cur.topicPaused) {
              const res = this.rooms.applyRoomActionInTx({
                roomId: room.roomId,
                action: 'resume',
                actorId: 'human:owner',
                actorLabel: '🧠 主脑 · DSH Flash',
                causedBy: req.requestId,
              });
              events.push(...res.events);
              cur = res.room;
            }
            if (steerText && !steerConsumedByExtend) {
              const iv = this.rooms.applyRoomActionInTx({
                roomId: room.roomId,
                action: 'intervene',
                actorId: 'human:owner',
                actorLabel: '🧠 主脑 · DSH Flash',
                text: steerText,
                causedBy: req.requestId,
              });
              events.push(...iv.events);
              cur = iv.room;
            }
            return cur;
          });
          this.broadcastEvents(events);
          if (nextRoom.status === 'active') void this.driveGroupChatNextSpeaker(room.roomId);
          return { type: 'resume_discussion', ok: true, summary: `已唤醒讨论继续（当前第 ${nextRoom.currentRound}/${nextRoom.maxRounds} 轮）` };
        }

        case 'resolve_stop_loss': {
          const task = this.studio.getTask(action.taskId);
          if (!task || task.roomId !== room.roomId) {
            return { type: 'resolve_stop_loss', ok: false, summary: `任务卡 ${action.taskId} 不存在`, error: 'not_found' };
          }
          const resolved = this.studio.resolveTaskStopLoss({
            roomId: room.roomId,
            taskId: task.taskId,
            action: action.action === 'escalate_human' ? 'escalate_human' : 'internal_resume',
            actorRunId: 'brain',
            actorLabel: '🧠 主脑 · DSH Flash',
            isMasterBrain: true,
            resolutionNote: action.resolutionNote || '主脑已综合双方评审与交付意见给出折中落地路径并解除止损',
            escalationCategory: action.escalationCategory ?? 'acceptance_criteria',
            escalationReason: action.escalationReason || '需人类操作者拍板决定最终验收取舍',
          });
          let notifiedText = '';
          if (action.action !== 'escalate_human' && action.notifyOwner !== false) {
            const ownerSeat = room.participants.find((p) => p.runId === resolved.ownerRunId);
            if (ownerSeat && ownerSeat.tool && ownerSeat.tool !== 'dsh' && ownerSeat.tool !== 'workbuddy' && ownerSeat.tool !== 'chatgpt') {
              const ownerRelay = this.enqueueRoomRelay({
                roomId: room.roomId,
                groupId: resolved.groupId,
                taskId: resolved.taskId,
                fromRunId: 'brain',
                fromLabel: '🧠 主脑 · DSH Flash',
                toRunId: ownerSeat.runId,
                kind: 'mention_review',
                idempotencyKey: `brain_stoploss_resume:${req.requestId}:${resolved.taskId}`,
                content: [
                  `【主脑已调解并解除任务卡 ${resolved.taskId}「${resolved.title}」的内部止损】`,
                  `调解结论：${action.resolutionNote || '按双方核心要求收敛返工'}`,
                  action.ownerInstruction ? `具体行动指令：${action.ownerInstruction}` : '',
                  `请立即按此方案完成修正，并调用 studio_deliver_task 提交 V${resolved.handoffRev + 1} 交付物。`,
                ]
                  .filter(Boolean)
                  .join('\n'),
                actorKind: 'human',
              });
              if (ownerRelay.ok) notifiedText = `，并已唤醒 ${ownerSeat.roleLabel} 立即返工`;
            }
          }
          if (action.action === 'escalate_human') {
            this.rooms.upsertDecisionCard({
              roomId: room.roomId,
              taskId: resolved.taskId,
              source: 'stop_loss',
              title: `任务卡「${resolved.title}」验收标准/返工取舍`,
              summary: redactText(
                action.escalationReason || `任务卡 ${resolved.taskId} 多次退回，需你拍板最终验收口径或改派方案`
              ),
              options: [
                {
                  id: 'A',
                  label: '按当前交付物放宽口径直接通过',
                  summary: '认可当前交付物并解除止损进入整合',
                  pros: '最快推进，不再耗费返工轮次',
                  cons: '部分评审细节延后处理',
                },
                {
                  id: 'B',
                  label: '坚持原验收标准继续返工修正',
                  summary: '按最新评审意见再做一轮定向修改并复核',
                  pros: '严格守住质量底线',
                  cons: '需要额外一轮执行与验收耗时',
                  recommended: true,
                },
                {
                  id: 'C',
                  label: '改派其他在线成员接手或更换验收人',
                  summary: '由主脑联动改派负责人/独立验收人并同步写目录',
                  pros: '打破当前僵局或绕开离线席位',
                  cons: '存在少量上下文交接成本',
                },
              ],
              createdBy: '🧠 主脑 · DSH Flash',
              sourceRequestId: req.requestId,
            });
          }
          return {
            type: 'resolve_stop_loss',
            ok: true,
            targetId: resolved.taskId,
            summary:
              action.action === 'escalate_human'
                ? `已将任务卡 ${resolved.taskId} 升级至「待你取舍」板块等待拍板`
                : `已解除任务卡 ${resolved.taskId} 止损并恢复执行${notifiedText}`,
          };
        }

        case 'reconcile_relay':
        case 'resolve_and_retry_relay':
        case 'cancel_relay':
          return await this.resolveBrainRelay(room, req, action);

        case 'set_member_online': {
          const member = this.rooms.getRoom(room.roomId)?.participants.find(p => p.runId === action.runId);
          if (!member || typeof action.online !== 'boolean') {
            return { type: action.type, ok: false, summary: '成员或在线状态无效', error: 'invalid_member' };
          }
          const explicitlyRequested = isHumanTriggered && (req.userMessage ?? '').includes(member.runId)
            && /上线|下线|在线|离线/u.test(req.userMessage ?? '');
          if ((!action.online || member.offlineReason === 'manual') && !explicitlyRequested) {
            return { type: action.type, ok: false, targetId: member.runId, summary: '手动上下线需操作者明确指示', error: 'forbidden' };
          }
          if (action.online && (!this.connectedNodes.has(member.nodeId) || (member.retryAfterAt ?? 0) > Date.now())) {
            return { type: action.type, ok: false, targetId: member.runId, summary: '节点未连接或仍处于冷却期', error: 'node_unavailable' };
          }
          if ((member.online !== false) === action.online) {
            return { type: action.type, ok: true, targetId: member.runId, summary: '成员已处于请求状态' };
          }
          const updated = this.rooms.setParticipantOnline({
            roomId: room.roomId, runId: member.runId, online: action.online, causedBy: req.requestId,
          });
          if (action.online) {
            if (updated.room.status === 'active') void this.driveGroupChatNextSpeaker(room.roomId);
            else void this.resumeRelayQueues();
          }
          return { type: action.type, ok: true, targetId: member.runId, summary: `已将 ${member.roleLabel} 标为${action.online ? '在线' : '离线'}` };
        }

        case 'retry_relay': {
          const oldRow = this.relays.row(action.relayId);
          if (!oldRow || String(oldRow.room_id) !== room.roomId) {
            return { type: 'retry_relay', ok: false, summary: `未找到接力记录 ${action.relayId}`, error: 'not_found' };
          }
          const oldRelay = mapRelayRow(oldRow);
          if (oldRelay.status !== 'failed' && oldRelay.status !== 'cancelled') {
            return {
              type: 'retry_relay',
              ok: false,
              targetId: action.relayId,
              summary: `接力 ${action.relayId} 状态为 ${oldRelay.status}，无需重派`,
              error: 'not_retryable',
            };
          }
          const verifiedFailure = oldRelay.status === 'failed'
            && (oldRelay.reconciliation?.probeStatus === 'aborted' ||
              (!oldRelay.nativeRequestId && /^\[SESSION_LOCKED\]/.test(oldRelay.errorReason ?? '')));
          if (!verifiedFailure || this.relays.hasQueuedSuccessor(oldRelay)) {
            return { type: action.type, ok: false, targetId: oldRelay.relayId,
              summary: '旧请求缺少可重派证据或已有后续排队单', error: 'not_retryable' };
          }
          return this.retryBrainRelay(oldRelay);
        }

        case 'reassign_task': {
          if (!isHumanTriggered) {
            return { type: 'reassign_task', ok: false, summary: '改派任务负责人或验收人仅限人类明确指示', error: 'forbidden' };
          }
          const beforeTask = this.studio.getTask(action.taskId);
          const reassigned = this.studio.reassignTask({
            roomId: room.roomId,
            taskId: action.taskId,
            ownerRunId: action.ownerRunId,
            reviewerRunId: action.reviewerRunId,
            actorLabel: '🧠 主脑（按操作者指令）',
          });
          const ownerChanged = !beforeTask || beforeTask.ownerRunId !== reassigned.ownerRunId;
          const reviewerChanged = Boolean(
            reassigned.reviewerRunId && (!beforeTask || beforeTask.reviewerRunId !== reassigned.reviewerRunId)
          );
          if (action.notify !== false) {
            if (ownerChanged) {
              const newOwner = room.participants.find((p) => p.runId === reassigned.ownerRunId);
              if (newOwner && newOwner.tool && newOwner.tool !== 'dsh' && newOwner.tool !== 'workbuddy') {
                const allowWriteText =
                  reassigned.authScope.allowWrite.length > 0
                    ? reassigned.authScope.allowWrite.join('、')
                    : '只读（无写目录）';
                this.enqueueRoomRelay({
                  roomId: room.roomId,
                  groupId: reassigned.groupId,
                  taskId: reassigned.taskId,
                  fromRunId: 'brain',
                  fromLabel: '🧠 主脑 · DSH Flash',
                  toRunId: newOwner.runId,
                  kind: 'mention_handoff',
                  idempotencyKey: `brain_reassign:${req.requestId}:${reassigned.taskId}`,
                  content: `操作者已将任务卡 ${reassigned.taskId}「${reassigned.title}」改派给你接手。${action.instruction ? `\n要求：${action.instruction}` : ''}\n独立验收人：${reassigned.reviewerLabel ?? '待指定'}（严禁自审）\n授权写目录：${allowWriteText}\n交付物：${reassigned.deliverable}`,
                  actorKind: 'human',
                });
              }
            }
            if (reviewerChanged && reassigned.currentStep === 'integration_review' && reassigned.latestHandoff) {
              const newReviewer = room.participants.find((p) => p.runId === reassigned.reviewerRunId);
              if (newReviewer && newReviewer.tool && newReviewer.tool !== 'dsh' && newReviewer.tool !== 'workbuddy') {
                const h = reassigned.latestHandoff;
                this.enqueueRoomRelay({
                  roomId: room.roomId,
                  groupId: reassigned.groupId,
                  taskId: reassigned.taskId,
                  fromRunId: 'brain',
                  fromLabel: '🧠 主脑 · DSH Flash',
                  toRunId: newReviewer.runId,
                  kind: 'mention_review',
                  idempotencyKey: `brain_reassign_review:${req.requestId}:${reassigned.taskId}:v${h.handoffRev}`,
                  content: `操作者已将任务卡 ${reassigned.taskId}「${reassigned.title}」独立验收人调整为你，请复核 V${h.handoffRev} 交付物（严禁自审）：\n- 相对路径：${h.relPath}\n- SHA-256：${h.contentHash}\n- 摘要：${h.summary ?? '见交付文档'}\n核验后请调用 studio_review_task 或在群内提交评审结论。`,
                  actorKind: 'human',
                });
              }
            }
          }
          const writeSummary =
            reassigned.authScope.allowWrite.length > 0
              ? `授权写目录：${reassigned.authScope.allowWrite.join('、')}`
              : '授权写目录：无（只读）';
          return {
            type: 'reassign_task',
            ok: true,
            targetId: reassigned.taskId,
            summary: `已联动更新 ${reassigned.taskId}：负责人 ${reassigned.ownerLabel} · 独立验收人 ${reassigned.reviewerLabel ?? '未指定'} · ${writeSummary}`,
          };
        }

        case 'dispatch_plan': {
          if (!isHumanTriggered) {
            return { type: 'dispatch_plan', ok: false, summary: '下发执行计划仅限人类明确指示', error: 'forbidden' };
          }
          const onlineNodeIds = new Set(this.connectedNodes.keys());
          const events: EventRecord[] = [];
          const txRes = this.db.transaction(() => {
            const latestRoom = this.rooms.getRoom(room.roomId);
            if (!latestRoom) return { ok: false as const, error: '讨论组不存在', dispatchedSeats: [] as string[] };
            let groupId = this.studio.listGroups(room.roomId).find((g) => g.status === 'active')?.groupId;
            if (!groupId) {
              const pendingDraft = this.studio.getRoomDrafts(room.roomId).find((d) => d.status === 'pending_review');
              if (pendingDraft) {
                const approved = this.studio.approveDivisionDraftInTx(
                  { roomId: room.roomId, draftId: pendingDraft.draftId, approvedBy: 'human:owner' },
                  events
                );
                if (!approved.ok || !approved.group) {
                  return { ok: false as const, error: approved.reason || '批准分工草案失败', dispatchedSeats: [] as string[] };
                }
                groupId = approved.group.groupId;
              } else {
                const started = this.studio.startStudioGroupInTx({ roomId: room.roomId, actorId: 'human:owner' }, events);
                if (!started.group) {
                  return { ok: false as const, error: started.draft?.blockedReason || '尚无可执行任务分工', dispatchedSeats: [] as string[] };
                }
                groupId = started.group.groupId;
              }
            }
            const approvedPlan = this.studio.approveDispatchPlanInTx({
              roomId: room.roomId,
              groupId,
              actorId: 'human:owner',
              onlineNodeIds,
            });
            this.rooms.enterExecutionModeInTx({ roomId: room.roomId, groupId, actorId: 'human:owner', events });
            const seats: string[] = [];
            for (const item of approvedPlan.items) {
              if (item.status !== 'queued' || item.mode !== 'direct_exec') continue;
              const enq = this.enqueueRoomRelayInTx(
                {
                  roomId: room.roomId,
                  groupId: item.groupId,
                  taskId: item.taskId,
                  fromRunId: 'brain',
                  fromLabel: '🧠 主脑（按操作者指令下发计划）',
                  toRunId: item.ownerRunId,
                  kind: 'plan_task',
                  content: item.instruction,
                  idempotencyKey: item.idempotencyKey,
                  specDigest: item.specDigest,
                  handoffRev: item.handoffRev,
                  actorKind: 'human',
                },
                events
              );
              if (enq.ok) seats.push(item.ownerRunId);
            }
            return { ok: true as const, dispatchedSeats: seats };
          });
          this.broadcastEvents(events);
          for (const seat of new Set(txRes.dispatchedSeats)) {
            void this.drainSeatRelayQueue(room.roomId, seat);
          }
          return txRes.ok
            ? { type: 'dispatch_plan', ok: true, summary: `已下发计划并派单给 ${txRes.dispatchedSeats.length} 项就绪任务` }
            : { type: 'dispatch_plan', ok: false, summary: `下发计划失败：${txRes.error}`, error: txRes.error };
        }

        case 'quick_complete': {
          if (!isHumanTriggered) {
            return { type: 'quick_complete', ok: false, summary: '直接结案仅限人类明确指示', error: 'forbidden' };
          }
          this.studio.quickCompleteGroup({
            roomId: room.roomId,
            actorId: 'human:owner',
            actorLabel: '🧠 主脑（按操作者指令结案）',
            summary: action.summary || '操作者已通过主脑确认完成交付',
          });
          return { type: 'quick_complete', ok: true, summary: '已按操作者指令完成交付并结案' };
        }

        case 'restart_codex_desktop': {
          const userMsg = req.userMessage ?? '';
          const explicitCodexRestart =
            isHumanTriggered &&
            /(重启|重开|关掉重开|清.*锁|释放.*锁|解除.*占用|解卡)/i.test(userMsg) &&
            /(codex|chatgpt|占用|锁)/i.test(userMsg);
          if (!explicitCodexRestart) {
            return {
              type: 'restart_codex_desktop',
              ok: false,
              summary: '安全重启 Codex 桌面端释放缓存锁仅限操作者明确指令触发（绝不自动强杀桌面窗口）',
              error: 'forbidden',
            };
          }
          const out = await this.releaseCodexDesktopLocksForRoom({
            roomId: room.roomId,
            nodeId: action.nodeId,
            targetSessionId: action.targetSessionId,
            relayId: action.relayId,
            relaunch: action.relaunch !== false,
            actorLabel: '🧠 主脑（按操作者指令释放 Codex 锁）',
          });
          return {
            type: 'restart_codex_desktop',
            ok: out.ok,
            targetId: out.retriedRelayId ?? action.relayId,
            summary: out.summary,
            error: out.ok ? undefined : out.error,
          };
        }

        case 'escalate_human': {
          const { decision } = this.rooms.upsertDecisionCard({
            roomId: room.roomId,
            taskId: action.taskId,
            source: 'dsh_brain',
            doorType: action.doorType,
            irreversibleNote: action.irreversibleNote,
            title: action.title,
            summary: action.reason || '存在关键取舍待确认',
            options: action.options,
            recommendedOptionId: action.recommendedOptionId,
            recommendationReason: action.recommendationReason,
            netOutcome: action.netOutcome,
            createdBy: '🧠 主脑 · DSH Flash',
            sourceRequestId: req.requestId,
          });
          const doorTag =
            decision.doorType === 'one_way' ? '🔴 单向门·不可逆' : decision.doorType === 'two_way' ? '🟢 双向门·可回滚' : '';
          return {
            type: 'escalate_human',
            ok: true,
            targetId: decision.decisionId,
            summary: `已写入「待你取舍」板块${doorTag ? ` [${doorTag}]` : ''}：${decision.title}（${decision.options.length} 个选项）`,
          };
        }

        default:
          return { type: String((action as { type?: unknown }).type ?? 'unknown'), ok: false, summary: '忽略未支持的主脑动作类型', error: 'unsupported' };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { type: action.type, ok: false, summary: `动作 ${action.type} 执行失败：${redactText(msg).slice(0, 140)}`, error: msg };
    }
  }

  /**
   * 0-Token 停滞看门狗（默认 90 秒）：
   * 纯只读扫描 SQLite 活跃房间；绝不在工兵干活时打扰；仅在全场彻底空闲且仍有未结任务静默满阈值时，
   * 事件触发唤醒一次 DSH Flash 主脑诊断与推进（带 5 分钟冷却与连续 2 次上限护栏）。
   */
  public runStallWatchdog(now = Date.now()): RoomBrainRequestRecord[] {
    if (this.stopping) return [];
    const triggered: RoomBrainRequestRecord[] = [];
    const rooms = this.rooms.listRooms();
    for (const room of rooms) {
      if (room.status !== 'executing' && room.status !== 'active') continue;
      const groups = this.studio.listGroups(room.roomId);
      const activeGroup =
        (room.activeGroupId ? groups.find((g) => g.groupId === room.activeGroupId) : undefined) ??
        groups.find((g) => g.status === 'active');
      const tasks = activeGroup ? this.studio.listTasks(room.roomId).filter((t) => t.groupId === activeGroup.groupId) : [];
      const closureReady = activeGroup ? this.studio.evaluateGroupClosure(activeGroup.groupId).ready : false;

      const roomRelayRows = this.db.db
        .prepare(
          `SELECT * FROM room_relay_queue WHERE room_id = ? AND status IN ('queued', 'dispatched', 'accepted')`
        )
        .all(room.roomId) as RelayRow[];
      const activeRelay = roomRelayRows.some(row =>
        row.status !== 'queued' || this.relays.findSeatBlockerInTx(row)?.status !== 'timeout_needs_review');
      const pendingTurnReq = this.db.db
        .prepare(`SELECT 1 FROM room_turn_requests WHERE room_id = ? AND status IN ('pending', 'pending_verify') LIMIT 1`)
        .get(room.roomId);
      const pendingBrainReq = this.db.db
        .prepare(`SELECT 1 FROM room_brain_requests WHERE room_id = ? AND status IN ('pending', 'claimed') LIMIT 1`)
        .get(room.roomId);
      const pendingApprovalRow =
        tasks.length > 0
          ? this.db.db
              .prepare(
                `SELECT 1 FROM approvals WHERE status = 'pending' AND task_id IN (${tasks.map(() => '?').join(',')}) LIMIT 1`
              )
              .get(...tasks.map((t) => t.taskId))
          : undefined;

      const lastTurnTs = Number(
        (
          this.db.db.prepare('SELECT COALESCE(MAX(ts), 0) AS ts FROM room_turns WHERE room_id = ?').get(room.roomId) as
            | { ts?: number }
            | undefined
        )?.ts ?? 0
      );
      const lastWorkerTurnTs = Number(
        (
          this.db.db
            .prepare(
              `SELECT COALESCE(MAX(ts), 0) AS ts FROM room_turns WHERE room_id = ? AND speaker_run_id <> 'brain' AND speaker_run_id NOT LIKE 'system:%'`
            )
            .get(room.roomId) as { ts?: number } | undefined
        )?.ts ?? 0
      );
      const lastRelayTs = Number(
        (
          this.db.db
            .prepare('SELECT COALESCE(MAX(updated_at), 0) AS ts FROM room_relay_queue WHERE room_id = ?')
            .get(room.roomId) as { ts?: number } | undefined
        )?.ts ?? 0
      );
      const lastCompletedRelayTs = Number(
        (
          this.db.db
            .prepare(
              `SELECT COALESCE(MAX(updated_at), 0) AS ts FROM room_relay_queue WHERE room_id = ? AND status = 'completed'`
            )
            .get(room.roomId) as { ts?: number } | undefined
        )?.ts ?? 0
      );
      const lastTaskTs = tasks.reduce((acc, t) => Math.max(acc, t.updatedAt), 0);
      const lastBrainTs = Number(
        (
          this.db.db
            .prepare('SELECT COALESCE(MAX(updated_at), 0) AS ts FROM room_brain_requests WHERE room_id = ?')
            .get(room.roomId) as { ts?: number } | undefined
        )?.ts ?? 0
      );

      const lastActivityAt = Math.max(room.updatedAt, lastTurnTs, lastRelayTs, lastTaskTs, lastBrainTs);
      const lastWorkerProgressAt = Math.max(room.executionStartedAt ?? 0, lastWorkerTurnTs, lastCompletedRelayTs, lastTaskTs);

      const watchdogRows = this.db.db
        .prepare(
          `SELECT created_at, status FROM room_brain_requests WHERE room_id = ? AND trigger_kind = 'watchdog_stall' ORDER BY created_at ASC`
        )
        .all(room.roomId) as Array<{ created_at: number; status: string }>;

      const decision = evaluateRoomStallWatchdog({
        room,
        now,
        thresholdMs: this.watchdogStallMs,
        cooldownMs: this.watchdogCooldownMs,
        maxConsecutive: this.watchdogMaxConsecutive,
        isDrivingDiscussion: this.drivingGroupRooms.has(room.roomId),
        hasInFlightOrQueuedRelay: activeRelay,
        hasPendingTurnRequest: Boolean(pendingTurnReq),
        hasPendingBrainRequest: Boolean(pendingBrainReq),
        hasPendingHumanApproval: Boolean(pendingApprovalRow),
        activeGroup,
        tasks,
        closureReady,
        lastActivityAt,
        lastWorkerProgressAt,
        recentWatchdogRequests: watchdogRows.map((w) => ({ createdAt: Number(w.created_at), status: String(w.status) })),
        alreadyEscalatedAfterProgress: this.watchdogEscalatedProgressAt.get(room.roomId) === lastWorkerProgressAt,
      });

      if (decision.shouldTrigger) {
        const enq = this.enqueueRoomBrainRequest({
          roomId: room.roomId,
          triggerKind: 'watchdog_stall',
          stallIdleSec: decision.stallIdleSec,
          consecutiveWatchdogs: decision.consecutiveWatchdogs,
          causedBy: 'system:watchdog_90s',
        });
        triggered.push(enq.request);
      } else if (decision.shouldEmitEscalationPause) {
        this.watchdogEscalatedProgressAt.set(room.roomId, lastWorkerProgressAt);
        const turn = this.rooms.createBrainReplyTurn({
          roomId: room.roomId,
          content: `已自动巡检介入 ${this.watchdogMaxConsecutive} 次但仍未检测到工兵新进展，为避免空转消耗已暂停自动催办。你可以直接在这里发话告诉我下一步（如催办指定成员、改派或直接结案）。`,
          causedBy: 'system:watchdog_pause',
          brainMeta: {
            requestId: randomId('wdp', 5),
            triggerKind: 'watchdog_stall',
            status: 'completed',
            model: '0-token-watchdog',
            updatedAt: now,
          },
        });
        void turn;
      }
    }
    return triggered;
  }


  /**
   * 讨论组（群聊）真实会话自动轮转驱动器：
   * - 直接在群成员对应的真实工具会话（Codex / Claude / OpenCode）上续聊（保留原有上下文）或新建会话；
   * - 若当前发言成员是本机 DeepSeek Harness (dsh)，交由 DSH 内置工作台接力发言并通过 /turns 回传后自动继续。
   */
  private async driveGroupChatNextSpeaker(roomId: string): Promise<void> {
    if (this.stopping || this.drivingGroupRooms.has(roomId)) return;
    this.drivingGroupRooms.add(roomId);
    try {
      while (!this.stopping) {
        const room = this.rooms.getRoom(roomId);
        if (!room || room.status !== 'active' || !room.activeSpeakerRunId) break;
        const speaker = room.participants.find((p) => p.runId === room.activeSpeakerRunId);
        if (!speaker || !speaker.tool) break; // 老版 run.start 互聊房不走这里
        if (speaker.online === false) {
          const ev = this.db.appendEvent({
            roomId,
            kind: 'system.notice',
            body: { notice: `当前轮到的成员「${speaker.roleLabel}」处于离线状态，等待其恢复在线后自动继续` },
            ts: Date.now(),
          });
          this.broadcastEvents([ev]);
          break;
        }

        // DSH 成员由 DeepSeek Harness 内置工作台同源驱动，等待前端提交 turn 后自动再次唤醒
        if (speaker.tool === 'dsh') {
          const ev = this.db.appendEvent({
            roomId,
            kind: 'system.notice',
            body: { notice: `轮到 DeepSeek Harness 成员「${speaker.roleLabel}」发言（DSH 工作台自动接力）` },
            ts: Date.now(),
          });
          this.broadcastEvents([ev]);
          break;
        }

        // WorkBuddy 桌面端无受支持的外部主动唤醒入口（NOT_RUN）：挂起等待桌面原会话手动取件并两段核验入账，绝不盲调无鉴权 CLI
        if (speaker.tool === 'workbuddy') {
          const legacy = this.rooms.inspectLegacyTurnRequestState(roomId, speaker.runId);
          const req = legacy.activeRequest;
          const noticeText =
            legacy.status === 'needs_review'
              ? `轮到 WorkBuddy 成员「${speaker.roleLabel}」，旧房间无待办请求记录，已按 M35 标为 needs_review（禁止自动补单，待人工确认签发新请求）`
              : req?.deliveryStatus === 'queued'
                ? `WorkBuddy 原会话请求已排队（${req.requestId}）`
                : `轮到 WorkBuddy 成员「${speaker.roleLabel}」发言：请在桌面原会话手动取件（请求 ${req?.requestId ?? '?'} · 公开核对码 ${req?.verifyCode ?? '?'}），提交后自动核验原日志入账`;
          const ev = this.db.appendEvent({
            roomId,
            kind: 'system.notice',
            body: {
              notice: noticeText,
              workbuddyManualPickup: req?.deliveryStatus === 'manual' || req?.deliveryStatus === 'not_started',
              deliveryStatus: req?.deliveryStatus,
              requestId: req?.requestId,
              verifyCode: req?.verifyCode,
              needsReview: legacy.status === 'needs_review',
            },
            ts: Date.now(),
          });
          this.broadcastEvents([ev]);
          break;
        }

        // ChatGPT 聊天模式（GPT-6.2 · Extra High · 不计 Codex/Work 共享额度）：无本地 CLI 推送口，等待远程 MCP 回帖或工作台一键回填
        if (speaker.tool === 'chatgpt') {
          const ev = this.db.appendEvent({
            roomId,
            kind: 'system.notice',
            body: {
              notice: `轮到 ChatGPT 聊天成员「${speaker.roleLabel}」(${speaker.model || CHATGPT_DEFAULT_MODEL} · ${speaker.reasoningEffort || CHATGPT_DEFAULT_EFFORT}) 发言：点击横幅「复制本轮提示词」贴给 ChatGPT（确认选用 GPT-6.2 · Extra High），再点「回填回复并继续」自动推进下一棒`,
              chatgptManualPickup: true,
              expectedModel: speaker.model || CHATGPT_DEFAULT_MODEL,
              expectedReasoningEffort: speaker.reasoningEffort || CHATGPT_DEFAULT_EFFORT,
            },
            ts: Date.now(),
          });
          this.broadcastEvents([ev]);
          break;
        }

        const peerLabels = room.participants
          .filter((p) => p.runId !== speaker.runId)
          .map((p) => p.roleLabel)
          .join('、');
        const historyTurns = this.rooms.getTurns(roomId);
        const prompt = buildAutoDialoguePrompt({
          room,
          speakerLabel: speaker.roleLabel,
          peerLabel: peerLabels || speaker.roleLabel,
          historyTurns,
        });

        const noticeEv = this.db.appendEvent({
          roomId,
          nodeId: speaker.nodeId,
          kind: 'system.notice',
          body: {
            liveTrace: true,
            speakerLabel: speaker.roleLabel,
            phase: 'starting',
            detail: `第 ${room.currentRound}/${room.maxRounds} 轮发言中（${speaker.tool}${speaker.model ? ` · ${speaker.model}` : ''}）`,
            notice: `正在请「${speaker.roleLabel}」(${speaker.tool}${speaker.sessionId ? ' · 续接会话' : ' · 新会话'}) 进行第 ${room.currentRound}/${room.maxRounds} 轮发言…`,
          },
          ts: Date.now(),
        });
        this.broadcastEvents([noticeEv]);

        let rawReply = '';
        let sendRes: {
          reply?: string;
          sessionId?: string;
          sourceSessionId?: string;
          resumedOriginal?: boolean;
          fallbackReason?: string;
          thoughts?: string;
          tools?: ExternalChatToolItem[];
          model?: string;
          rawModel?: string;
          reasoningEffort?: string;
          durationMs?: number;
        } = {};
        const turnStartTs = Date.now();
        const sentProposalVersion = room.proposalVersion ?? 1;
        let transientFailure: ReturnType<typeof classifyChannelFailure> | null = null;
        let lastErrMessage = '';
        let attempt = 0;
        while (!this.stopping) {
          try {
            sendRes = (await this.callNodeRpc(
              speaker.nodeId,
              'sessions.send',
              {
                tool: speaker.tool,
                sessionId: speaker.sessionId,
                cwd: speaker.cwd,
                message: prompt,
                preferredModel: speaker.model,
                preferredEffort: speaker.reasoningEffort,
                allowFallback: speaker.allowFallback !== false,
                readOnlyMode: !resolveMemberDefaults(speaker).allowWriteDefault,
                roomId,
                speakerLabel: speaker.roleLabel,
              },
              615_000
            )) as typeof sendRes;
            rawReply = String(sendRes.reply ?? '').trim();
            transientFailure = null;
            break;
          } catch (err) {
            lastErrMessage = err instanceof Error ? err.message : String(err);
            const classified = classifyChannelFailure(lastErrMessage);
            if (classified.reason !== 'unknown' && attempt < classified.maxRetries) {
              attempt += 1;
              if (this.transientRetryDelayMs > 0) {
                await new Promise((r) => setTimeout(r, this.transientRetryDelayMs * attempt));
              }
              continue;
            }
            if (classified.reason !== 'unknown') {
              transientFailure = classified;
              break;
            }
            rawReply = `（本轮调用失败：${redactText(lastErrMessage).slice(0, 320)}）\n[SIGNAL: ESCALATE]`;
            break;
          }
        }

        // 暂态限流 / 额度用尽 / 断连：绝不直接炸掉讨论组！标为暂态离线、跨服务商选副主持接棒并跳过继续（不足2人则暂停保态）
        if (transientFailure && transientFailure.reason !== 'unknown') {
          if (transientFailure.reason === 'rate_limited' || transientFailure.reason === 'quota_exhausted') {
            const cooldownMs = Math.max(
              15_000,
              (transientFailure.retryAfterAt ?? Date.now() + 60_000) - Date.now()
            );
            this.quotaLedger.markPoolCooldown({
              participant: speaker,
              durationMs: cooldownMs,
              reason: transientFailure.label,
            });
          }
          const failover = this.rooms.markParticipantTransientOffline({
            roomId,
            runId: speaker.runId,
            reason: transientFailure.reason,
            label: transientFailure.label,
            retryAfterAt: transientFailure.retryAfterAt,
            detail: redactText(lastErrMessage).slice(0, 240),
            causedBy: 'system:channel_failover',
          });
          const notice = this.db.appendEvent({
            roomId,
            kind: 'system.notice',
            body: {
              notice: failover.pausedDueToLowOnline
                ? `「${speaker.roleLabel}」${transientFailure.label}（已重试 ${attempt} 次），在线成员不足 2 人，讨论已暂停并保留原状态`
                : `「${speaker.roleLabel}」${transientFailure.label}（已重试 ${attempt} 次），已标为暂态离线并跳过本轮${failover.hostHandedOverTo ? `，由 ${failover.hostHandedOverTo.roleLabel} 跨商接棒主持` : ''}`,
            },
            ts: Date.now(),
          });
          this.broadcastEvents([notice]);
          if (failover.pausedDueToLowOnline || failover.room.status !== 'active') {
            break;
          }
          continue;
        }

        // 防止在等待回复期间房间已被人类删除或暂停
        const latestRoom = this.rooms.getRoom(roomId);
        if (!latestRoom) break;

        const returnedSessionId = String(sendRes.sessionId ?? '').trim();
        const originSessionId = speaker.sourceSessionId ?? speaker.sessionId;
        const effectiveSessionId = returnedSessionId || speaker.sessionId;

        // 诚实判定本轮是否直接写回了用户最初选中的源对话（若第 1 轮发生了热交接，第 2 轮虽然在承载会话内直连，仍需诚实标注未写回源对话）
        let effectiveResumedOriginal = sendRes.resumedOriginal;
        let effectiveFallbackReason = sendRes.fallbackReason;
        if (originSessionId && effectiveSessionId && effectiveSessionId !== originSessionId) {
          effectiveResumedOriginal = false;
          if (!effectiveFallbackReason) {
            effectiveFallbackReason =
              speaker.fallbackReason || '当前在工作台同模型热交接会话中延续对话（原会话存在写锁冲突或官方存储隔离）';
          }
        } else if (originSessionId && effectiveSessionId && effectiveSessionId === originSessionId && sendRes.resumedOriginal !== false) {
          effectiveResumedOriginal = true;
        }

        this.rooms.updateParticipantDelivery(roomId, speaker.runId, {
          actualSessionId: effectiveSessionId,
          resumedOriginal: effectiveResumedOriginal,
          fallbackReason: effectiveFallbackReason,
          // Keep participant settings separate from actual execution receipts.

        });

        const turnMeta: RoomTurnMeta = {
          tool: speaker.tool,
          sessionId: effectiveSessionId,
          sourceSessionId: originSessionId,
          resumedOriginal: effectiveResumedOriginal,
          fallbackReason: effectiveFallbackReason,
          ...reportedTurnModel(speaker, sendRes),
          thoughts: sendRes.thoughts,
          tools: sendRes.tools,
          durationMs: sendRes.durationMs ?? Date.now() - turnStartTs,
        };

        const { signal, cleanText } = parseDialogueSignalFromReply(rawReply || '（未返回正文）\n[SIGNAL: ESCALATE]');
        const recorded = this.rooms.recordTurn({
          roomId,
          speakerRunId: speaker.runId,
          speakerLabel: speaker.roleLabel,
          nodeId: speaker.nodeId,
          artifactRevision: latestRoom.artifactRevision,
          proposalVersion: sentProposalVersion,
          deferCloseForHostSummary: true,
          content: cleanText,
          signal,
          meta: turnMeta,
        });

        if (recorded.readyForHostSummary) {
          void this.runHostAutoSummary(roomId, recorded.readyForHostSummary);
          break;
        }

        if (recorded.room.status !== 'active' || !recorded.room.activeSpeakerRunId) {
          break;
        }
      }
    } finally {
      this.drivingGroupRooms.delete(roomId);
    }
  }

  /**
   * 主持收尾三行汇报自动生成（受服务端正交双锁 + 共识水位线权威校验保护）：
   * - 主持仅产出建议标题与三行汇报（已决定 / 分歧 / 下一步），绝不允许模型回执直接关群；
   * - 超时或主持不可达时先展示已录要点并标「主持总结待补」；
   * - 最终由 commitHostSummary 在单事务内核对 (stage, V, hostTerm, memberVer, 水位线) 与标题锁后决定置顶关群还是折叠入历史。
   */
  private ensureSummaryQueue(): void {
    if (this.summaryQueueReady) return;
    this.db.db.exec(`CREATE TABLE IF NOT EXISTS room_summary_requests (
      request_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, watermark_json TEXT NOT NULL,
      trigger_reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL,
      raw_hash TEXT, completed_at INTEGER, target_session_id TEXT
    )`);
    const columns = this.db.db.prepare('PRAGMA table_info(room_summary_requests)').all();
    if (!columns.some(column => column.name === 'target_session_id')) {
      this.db.db.exec('ALTER TABLE room_summary_requests ADD COLUMN target_session_id TEXT');
    }
    this.db.db.exec(`CREATE TABLE IF NOT EXISTS room_dialogue_claims (
      claim_key TEXT PRIMARY KEY, room_id TEXT NOT NULL, revision INTEGER NOT NULL, speaker_run_id TEXT NOT NULL,
      target_session_id TEXT, status TEXT NOT NULL DEFAULT 'claimed', reply_hash TEXT, turn_id TEXT, created_at INTEGER NOT NULL
    )`);
    this.summaryQueueReady = true;
  }

  private readDshSummaryRequest(roomId: string, requestId?: string): DshSummaryRequest | undefined {
    this.ensureSummaryQueue();
    return (requestId === undefined
      ? this.db.db.prepare('SELECT * FROM room_summary_requests WHERE room_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(roomId)
      : this.db.db.prepare('SELECT * FROM room_summary_requests WHERE room_id = ? AND request_id = ?').get(roomId, requestId)
    ) as DshSummaryRequest | undefined;
  }

  private currentDshSummaryWatermark(room: RoomRecord, request?: DshSummaryRequest): RoomSummaryWatermark | undefined {
    if (isRoomDiscussionFrozen(room)) return;
    const pin = room.pinnedSummary;
    const host = room.participants.find(p => p.runId === room.hostRunId);
    if (host?.tool !== 'dsh' || pin?.status !== 'host_timeout_fallback' || pin.triggerReason !== 'host_timeout'
      || pin.stage !== room.stage || pin.proposalVersion !== (room.proposalVersion ?? 1)
      || pin.hostTerm !== (room.hostTerm ?? 1) || pin.memberVer !== (room.memberVer ?? 1)) return;
    const row = request ?? this.readDshSummaryRequest(room.roomId);
    if (!row || (row.status !== 'pending' && row.status !== 'claimed')) return;
    const watermark = JSON.parse(row.watermark_json) as RoomSummaryWatermark;
    if (pin.stage !== watermark.stage || pin.proposalVersion !== watermark.proposalVersion
      || pin.hostTerm !== watermark.hostTerm || pin.memberVer !== watermark.memberVer
      || pin.watermarkShortId !== watermark.watermarkShortId) return;
    const newerEvidence = this.rooms.getTurns(room.roomId).some(turn => (turn.turnSeq ?? 0) > watermark.watermarkTurnSeq
      && !['host_timeout_fallback', 'stale_summary', 'dispatch_receipt'].includes(turn.meta?.cardType ?? ''));
    return newerEvidence ? undefined : watermark;
  }

  private finishHostSummaryInTx(roomId: string, watermark: RoomSummaryWatermark, triggerReason: 'consensus' | 'capped' | 'closed', rawSummary: string, causedBy: string, events: EventRecord[]) {
    const room = this.rooms.getRoom(roomId);
    if (!room || isRoomDiscussionFrozen(room)) return { ok: false as const, error: '讨论已停止，不能覆盖主持总结' };
    const parsed = parseHostSummary(rawSummary);
    if (!parsed.ok) return { ok: false as const, error: parsed.error };
    const committed = this.rooms.commitHostSummary({ roomId, watermark, triggerReason, ...parsed, causedBy }, events);
    if (!committed.committed) return { ok: false as const, error: committed.staleReason ?? '总结证据已过期' };
    if (triggerReason === 'consensus') {
      const room = committed.room;
      const plan = parseStudioPlan(rawSummary);
      const draft = this.studio.proposeDivisionDraftInTx({
        roomId, proposedByRunId: room.hostRunId ?? room.participants[0]!.runId,
        hostTerm: watermark.hostTerm, proposalVersion: watermark.proposalVersion,
        tasks: plan.tasks, blockedReason: plan.error ?? (!plan.tasks?.length ? '主持尚未提供可核对的任务分工，请补充分工依据' : undefined),
      }, events);
      if (!draft.draft) throw new Error(draft.reason ?? '未能写入分工草案');
    }
    return { ok: true as const, committed: true, room: committed.room };
  }

  private async runHostAutoSummary(roomId: string, triggerReason: 'consensus' | 'capped' | 'closed'): Promise<void> {
    const room = this.rooms.getRoom(roomId);
    if (!room || isRoomDiscussionFrozen(room)) return;
    const watermark = this.rooms.beginHostSummary(roomId);
    const host = room.participants.find((p) => p.runId === room.hostRunId) ?? room.participants[0];
    const markPending = () => {
      try { this.rooms.recordHostSummaryTimeout({ roomId, watermark, triggerReason }); } catch { /* a newer watermark already won */ }
    };
    if (host?.tool === 'dsh') {
      try {
        this.ensureSummaryQueue();
        const events: EventRecord[] = [];
        this.db.transaction(() => {
          this.rooms.recordHostSummaryTimeout({ roomId, watermark, triggerReason }, events);
          if (this.currentDshSummaryWatermark(this.rooms.getRoom(roomId)!)) return;
          const requestId = 'summary_' + digestObject({ roomId, watermark });
          this.db.db.prepare(`INSERT OR IGNORE INTO room_summary_requests (request_id, room_id, watermark_json, trigger_reason, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)`)
            .run(requestId, roomId, JSON.stringify(watermark), triggerReason, Date.now());
        });
        this.broadcastEvents(events);
      } catch { /* a newer watermark already won, or the pending transaction rolled back */ }
      return;
    }
    if (!host?.tool || host.tool === 'chatgpt' || !this.connectedNodes.has(host.nodeId)) {
      markPending();
      return;
    }
    const prompt = buildHostSummaryPrompt(room, watermark, triggerReason, this.rooms.getTurns(roomId));
    try {
      const result = await this.callNodeRpc(host.nodeId, 'sessions.send', {
        tool: host.tool, sessionId: host.actualSessionId || host.sessionId, cwd: host.cwd,
        message: prompt, preferredModel: host.model, preferredEffort: host.reasoningEffort,
        allowFallback: host.allowFallback !== false, roomId, speakerLabel: host.roleLabel + '（主持总结）',
      }, 615_000) as { reply?: string };
      const events: EventRecord[] = [];
      const out = this.db.transaction(() => this.finishHostSummaryInTx(roomId, watermark, triggerReason, String(result?.reply ?? ''), 'host:' + host.runId, events));
      this.broadcastEvents(events);
      if (!out.ok) markPending();
    } catch { markPending(); }
  }

  public flushNodeOutbox(nodeId: string): void {
    const conn = this.connectedNodes.get(nodeId);
    if (!conn || conn.ws.readyState !== WebSocket.OPEN) return;
    const rows = this.db.getPendingOutboxForNode(nodeId);
    const now = Date.now();
    for (const r of rows) {
      if (r.expiresAt < now) {
        this.db.db.prepare(`UPDATE outbox SET delivery_status = 'expired', updated_at = ? WHERE command_id = ?`).run(now, r.commandId);
        continue;
      }
      this.sendNode(conn, {
        type: 'command',
        commandId: r.commandId,
        kind: r.kind as Extract<HubToNodeMsg, { type: 'command' }>['kind'],
        runId: r.runId,
        taskId: r.taskId,
        leaseId: r.leaseId,
        leaseEpoch: r.leaseEpoch,
        expiresAt: r.expiresAt,
        payloadDigest: r.payloadDigest,
        payload: r.payload,
      });
      this.db.db.prepare(`UPDATE outbox SET delivery_status = 'sent', updated_at = ? WHERE command_id = ?`).run(now, r.commandId);
    }
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      const method = req.method ?? 'GET';

      // 健康探针（返回启动时锁定的构建时间戳快照，供桌面插件准确检测版本过期并平滑热更新）
      if (method === 'GET' && url.pathname === '/api/health') {
        return this.sendJson(res, 200, { ok: true, service: 'solo-cockpit-hub', buildMtime: BOOT_BUILD_MTIME, time: Date.now() });
      }

      // 受限远程 Streamable HTTP MCP 端点（专供 ChatGPT 聊天模式读写讨论室，路径令牌常数时间校验，严禁暴露审批/写文件/命令执行）
      const chatGptMcpMatch = url.pathname.match(/^\/mcp\/chatgpt\/([a-f0-9]{32,96})\/?$/i);
      if (chatGptMcpMatch) {
        await this.chatGptMcp.handleHttp(req, res, chatGptMcpMatch[1]!);
        return;
      }

      // 仅供本机受信任桌面插件在检测到新版构建时触发优雅停机重启
      if (method === 'POST' && url.pathname === '/api/admin/shutdown') {
        const actor = this.auth.verifyHumanRequest(req, true);
        if (!actor) return this.sendJson(res, 403, { error: '无权执行停机操作' });
        this.sendJson(res, 200, { ok: true, shuttingDown: true });
        setTimeout(() => {
          void this.stop().finally(() => process.exit(0));
        }, 120);
        return;
      }

      // 校验 Host 与 Origin（防 DNS Rebinding 与跨站攻击）
      if (url.pathname.startsWith('/api/')) {
        const isBrowserWrite = method !== 'GET' && method !== 'HEAD' && !req.headers.authorization;
        const hostCheck = this.auth.validateHostAndOrigin(req, isBrowserWrite && Boolean(req.headers.origin));
        if (!hostCheck.ok) {
          return this.sendJson(res, 403, { error: hostCheck.error });
        }
      }

      // 1. 配对码换会话 Cookie（首次访问人类登录）
      if (method === 'POST' && url.pathname === '/api/auth/pair') {
        if (!String(req.headers['content-type'] ?? '').includes('application/json')) {
          return this.sendJson(res, 415, { error: '写接口仅接受 application/json' });
        }
        const body = await this.readJsonBody(req);
        const exchanged = this.auth.exchangeHumanPairingCode(String(body.pairingCode ?? ''));
        if (!exchanged.ok) return this.sendJson(res, 401, { error: exchanged.error });
        this.auth.setSessionCookie(res, exchanged.sessionToken);
        return this.sendJson(res, 200, { ok: true, csrfToken: exchanged.csrfToken, expiresAt: exchanged.expiresAt });
      }

      // 2. 一次性节点配对码换取 NodeToken（跨机加第二台电脑 / 云电脑）
      if (method === 'POST' && url.pathname === '/api/auth/pair-node') {
        const body = await this.readJsonBody(req);
        const exchanged = this.auth.exchangeNodePairingCode(
          String(body.pairingCode ?? ''),
          body.nodeId ? String(body.nodeId) : undefined,
          body.label ? String(body.label) : undefined
        );
        if (!exchanged.ok) return this.sendJson(res, 401, { error: exchanged.error });
        return this.sendJson(res, 200, exchanged);
      }

      // 3. 查询当前人类会话状态
      if (method === 'GET' && url.pathname === '/api/auth/session') {
        const actor = this.auth.verifyHumanRequest(req, false);
        if (!actor) return this.sendJson(res, 200, { authenticated: false });
        return this.sendJson(res, 200, { authenticated: true, actorId: actor.actorId, csrfToken: actor.csrfToken });
      }

      // 3b. HTTP SSE 实时事件流（供 DeepSeek Harness 内置工作台同源代理复用，零 WebSocket 升级障碍）
      if (method === 'GET' && url.pathname === '/api/events/stream') {
        const actor = this.auth.verifyHumanRequest(req, false);
        if (!actor) return this.sendJson(res, 401, { error: '需要已认证的人类会话' });
        const requestedStreamId = url.searchParams.get('streamId') ?? '';
        const afterSeq = Math.max(0, Number(url.searchParams.get('afterSeq') ?? '0') || 0);
        const currentStreamId = this.db.getStreamId();

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.flushHeaders?.();

        if (requestedStreamId && requestedStreamId !== currentStreamId) {
          const msg: UiWsServerMsg = {
            type: 'resync_required',
            reason: '流标识 streamId 已变更（可能经历备份恢复），请重新获取一致快照',
            currentStreamId,
            oldestAvailableSeq: 1,
          };
          res.write(`data: ${JSON.stringify(msg)}\n\n`);
          res.end();
          return;
        }

        let cursor = afterSeq;
        while (true) {
          const batch = this.db.getEventsAfter(cursor, 200);
          if (batch.length === 0) break;
          const throughSeq = batch[batch.length - 1]!.globalSeq;
          const msg: UiWsServerMsg = {
            type: 'event.batch',
            streamId: currentStreamId,
            fromExclusive: cursor,
            throughSeq,
            events: batch,
          };
          res.write(`data: ${JSON.stringify(msg)}\n\n`);
          cursor = throughSeq;
        }

        const heartbeat = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) {
            try {
              res.write(': keepalive\n\n');
            } catch {
              // ignore
            }
          }
        }, 20_000);
        const client: SseClient = { res, lastSentSeq: cursor, heartbeat };
        this.sseClients.add(client);
        res.write(': connected\n\n');
        res.on('close', () => {
          clearInterval(heartbeat);
          this.sseClients.delete(client);
        });
        return;
      }

      // 4. 签发新节点配对码（仅人类 + CSRF）
      if (method === 'POST' && url.pathname === '/api/auth/issue-node-pairing') {
        const actor = this.auth.verifyHumanRequest(req, true);
        if (!actor) return this.sendJson(res, 401, { error: '需要有效人类会话与 CSRF 令牌' });
        const body = await this.readJsonBody(req);
        const pairingCode = this.auth.issuePairingCode('node', {
          targetId: body.nodeId ? String(body.nodeId) : undefined,
          label: body.label ? String(body.label) : undefined,
        });
        return this.sendJson(res, 200, { pairingCode, expiresInSec: 900 });
      }

      // 5. 签发外部 MCP 主脑受限凭据（仅人类 + CSRF）
      if (method === 'POST' && url.pathname === '/api/auth/issue-mcp-token') {
        const actor = this.auth.verifyHumanRequest(req, true);
        if (!actor) return this.sendJson(res, 401, { error: '需要有效人类会话与 CSRF 令牌' });
        const body = await this.readJsonBody(req);
        const mcpToken = this.auth.issueMcpToken(String(body.actorId ?? 'mcp:external-brain'), ['read', 'propose', 'dispatch_confirmed']);
        return this.sendJson(res, 200, { mcpToken, note: '该凭据与人类会话不可互换，绝无审批/合并/调预算权' });
      }

      // 5b. 跨电脑真实 AI 工具会话聚合接口（支持人类界面与主脑 MCP，0 Token 读、直接续聊、一键转发）
      if (method === 'GET' && url.pathname === '/api/sessions') {
        const actor = this.auth.verifyHumanRequest(req, false) ?? this.auth.verifyMcpBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const filterNode = url.searchParams.get('nodeId') || undefined;
        const filterTool = url.searchParams.get('tool') || undefined;
        const forceRefresh = url.searchParams.get('refresh') === '1';
        const targetNodeIds = filterNode ? [filterNode] : [...this.connectedNodes.keys()];
        const results = await Promise.all(
          targetNodeIds.map(async (nid) => {
            try {
              const r = (await this.callNodeRpc(
                nid,
                'sessions.list',
                { tool: filterTool, forceRefresh, maxPerTool: 20 },
                8_000
              )) as { items?: unknown[] };
              return Array.isArray(r?.items) ? r.items : [];
            } catch {
              return [];
            }
          })
        );
        const flat = results.flat() as Array<{ updatedAt?: number }>;
        flat.sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0));
        return this.sendJson(res, 200, { items: flat, onlineNodeIds: [...this.connectedNodes.keys()] });
      }

      const sessionDetailMatch = method === 'GET' ? url.pathname.match(/^\/api\/sessions\/([^/]+)\/([^/]+)\/([^/]+)$/) : null;
      if (sessionDetailMatch) {
        const actor = this.auth.verifyHumanRequest(req, false) ?? this.auth.verifyMcpBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const [, rawNodeId, rawTool, rawSessionId] = sessionDetailMatch;
        const limit = Math.min(120, Math.max(5, Number(url.searchParams.get('limit') ?? '60') || 60));
        try {
          const detail = await this.callNodeRpc(
            decodeURIComponent(rawNodeId!),
            'sessions.read',
            { tool: decodeURIComponent(rawTool!), sessionId: decodeURIComponent(rawSessionId!), limit },
            12_000
          );
          return this.sendJson(res, 200, detail);
        } catch (err) {
          return this.sendJson(res, 404, { error: err instanceof Error ? err.message : '读取会话失败' });
        }
      }

      if (method === 'POST' && url.pathname === '/api/sessions/artifact') {
        const body = await this.readJsonBody(req);
        const mode = String(body.mode ?? 'content');
        const actor =
          mode === 'open_folder'
            ? this.auth.verifyHumanRequest(req, true)
            : this.auth.verifyHumanRequest(req, true) ?? this.auth.verifyMcpBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证或无权执行该产物操作' });
        try {
          const data = await this.callNodeRpc(
            String(body.nodeId ?? 'local-win11'),
            'sessions.artifact',
            { filePath: String(body.filePath ?? ''), cwd: body.cwd ? String(body.cwd) : undefined, mode },
            10_000
          );
          return this.sendJson(res, 200, data);
        } catch (err) {
          return this.sendJson(res, 500, { error: err instanceof Error ? err.message : '读取产物失败' });
        }
      }

      if (method === 'GET' && url.pathname === '/api/sessions/image') {
        const actor = this.auth.verifyHumanRequest(req, false);
        if (!actor) return this.sendJson(res, 401, { error: '未认证，无法预览本地图片' });
        const rawPath = (url.searchParams.get('path') ?? '').trim();
        const nodeId = (url.searchParams.get('nodeId') ?? 'local-win11').trim() || 'local-win11';
        const cwd = (url.searchParams.get('cwd') ?? '').trim() || undefined;
        const download = url.searchParams.get('download') === '1';
        if (!rawPath) return this.sendJson(res, 400, { error: '缺少 path 参数' });
        const strippedForExt = rawPath.replace(/^[<"']+|[>"']+$/g, '').split(/[?#]/)[0] ?? '';
        if (!/\.(png|jpe?g|webp|gif|bmp|ico|avif|svg)$/i.test(strippedForExt)) {
          return this.sendJson(res, 400, { error: '仅允许预览常见图片格式（png/jpg/webp/gif/bmp/ico/avif/svg）' });
        }
        try {
          const img = (await this.callNodeRpc(
            nodeId,
            'sessions.image',
            { filePath: rawPath, cwd },
            15_000
          )) as {
            ok: boolean;
            statusCode?: number;
            error?: string;
            name?: string;
            mime?: string;
            sizeBytes?: number;
            mtimeMs?: number;
            base64?: string;
          };
          if (!img || !img.ok || !img.base64 || !img.mime) {
            return this.sendJson(res, img?.statusCode ?? 404, { error: img?.error ?? '图片不存在或不可读' });
          }
          const etag = `"img-${Math.floor(img.mtimeMs ?? 0)}-${img.sizeBytes ?? 0}"`;
          if (!download && req.headers['if-none-match'] === etag) {
            res.writeHead(304, { ETag: etag, 'Cache-Control': 'private, max-age=60' });
            res.end();
            return;
          }
          const buf = Buffer.from(img.base64, 'base64');
          const headers: Record<string, string | number> = {
            'Content-Type': img.mime,
            'Content-Length': buf.length,
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'private, max-age=60',
            ETag: etag,
          };
          if (img.mime === 'image/svg+xml') {
            headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
          }
          if (download && img.name) {
            headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(img.name)}`;
          }
          res.writeHead(200, headers);
          res.end(buf);
          return;
        } catch (err) {
          return this.sendJson(res, 502, { error: err instanceof Error ? err.message : '读取节点图片失败' });
        }
      }

      if (method === 'POST' && url.pathname === '/api/sessions/send') {
        const actor = this.auth.verifyHumanRequest(req, true) ?? this.auth.verifyMcpBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const body = await this.readJsonBody(req);
        const nodeId = String(body.nodeId ?? 'local-win11');
        const tool = String(body.tool ?? '');
        const message = String(body.message ?? '').trim();
        if (!tool || !message) return this.sendJson(res, 400, { error: '缺少 tool 或 message' });
        try {
          const data = await this.callNodeRpc(
            nodeId,
            'sessions.send',
            {
              tool,
              sessionId: body.sessionId ? String(body.sessionId) : undefined,
              cwd: body.cwd ? String(body.cwd) : undefined,
              message,
              allowFallback: body.allowFallback === undefined ? true : Boolean(body.allowFallback),
              preferredModel: body.preferredModel ? String(body.preferredModel) : undefined,
              preferredEffort: body.preferredEffort ? String(body.preferredEffort) : undefined,
            },
            615_000
          );
          return this.sendJson(res, 200, data);
        } catch (err) {
          return this.sendJson(res, err instanceof CommandHttpError ? err.statusCode : 500, { error: err instanceof Error ? err.message : '发送消息失败' });
        }
      }

      if (method === 'POST' && url.pathname === '/api/sessions/forward') {
        const actor = this.auth.verifyHumanRequest(req, true) ?? this.auth.verifyMcpBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const body = await this.readJsonBody(req);
        try {
          let forwardedText = typeof body.explicitText === 'string' ? body.explicitText.trim() : '';
          let sourceTitle = `${String(body.fromTool ?? '')}/${String(body.fromSessionId ?? '')}`;
          const rawAttachments = Array.isArray(body.attachments)
            ? (body.attachments as Array<Record<string, unknown>>)
                .slice(0, 8)
                .map((item) => ({
                  name: String(item.name ?? '').trim() || '未命名文件',
                  path: typeof item.path === 'string' && item.path.trim() ? item.path.trim() : undefined,
                  content:
                    typeof item.content === 'string' && item.content.length > 0
                      ? item.content.slice(0, 24_000)
                      : undefined,
                  sizeBytes: typeof item.sizeBytes === 'number' && Number.isFinite(item.sizeBytes) ? item.sizeBytes : undefined,
                  note: typeof item.note === 'string' && item.note.trim() ? item.note.trim() : undefined,
                }))
                .filter((a) => Boolean(a.path || a.content || a.name))
            : [];

          if (!forwardedText && rawAttachments.length === 0) {
            const srcDetail = (await this.callNodeRpc(
              String(body.fromNodeId ?? 'local-win11'),
              'sessions.read',
              { tool: String(body.fromTool), sessionId: String(body.fromSessionId), limit: 10 },
              12_000
            )) as { session?: { title?: string }; messages?: Array<{ role: string; text: string }> };
            if (srcDetail.session?.title) sourceTitle = `${String(body.fromTool)}「${srcDetail.session.title}」`;
            const msgs = srcDetail.messages ?? [];
            const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant');
            forwardedText = (lastAssistant?.text ?? msgs[msgs.length - 1]?.text ?? '').slice(0, 3000);
          }
          if (!forwardedText && rawAttachments.length === 0) {
            return this.sendJson(res, 400, { error: '源会话暂无可转发内容或附带文件' });
          }

          const attachmentSections: string[] = [];
          const pathItems = rawAttachments.filter((a) => Boolean(a.path && !a.content));
          const inlineItems = rawAttachments.filter((a) => Boolean(a.content));
          const metaOnlyItems = rawAttachments.filter((a) => !a.path && !a.content);
          if (pathItems.length > 0) {
            attachmentSections.push(
              `【附带文件（同机可直接读取）】\n${pathItems.map((a) => `- \`${a.name}\`：\`${a.path}\``).join('\n')}`
            );
          }
          for (const item of inlineItems) {
            const extMatch = item.name.match(/\.([a-zA-Z0-9]+)$/);
            const ext = extMatch ? extMatch[1]!.toLowerCase() : '';
            const fence = item.content!.includes('```') ? '~~~~' : '```';
            const header = item.path
              ? `【附带文件内容：${item.name}（路径：${item.path}）】`
              : `【附带文件内容：${item.name}】`;
            attachmentSections.push(`${header}\n${fence}${ext}\n${item.content}\n${fence}`);
          }
          if (metaOnlyItems.length > 0) {
            attachmentSections.push(
              `【附带文件说明】\n${metaOnlyItems.map((a) => `- ${a.name}${a.note ? `：${a.note}` : ''}`).join('\n')}`
            );
          }
          const attachmentBlock = attachmentSections.join('\n\n');

          const instruction =
            typeof body.instruction === 'string' && body.instruction.trim()
              ? body.instruction.trim()
              : '请基于以下来自另一个 AI 会话的结论继续处理：';
          const parts = [instruction];
          if (forwardedText) {
            parts.push(`【转发自 ${String(body.fromNodeId ?? 'local')} · ${sourceTitle}】\n${forwardedText}`);
          } else {
            parts.push(`【转发自 ${String(body.fromNodeId ?? 'local')} · ${sourceTitle}】`);
          }
          if (attachmentBlock) {
            parts.push(attachmentBlock);
          }
          const combined = parts.join('\n\n');
          const sendRes = await this.callNodeRpc(
            String(body.toNodeId ?? 'local-win11'),
            'sessions.send',
            {
              tool: String(body.toTool),
              sessionId: body.toSessionId ? String(body.toSessionId) : undefined,
              cwd: body.toCwd ? String(body.toCwd) : undefined,
              message: combined,
            },
            615_000
          );
          return this.sendJson(res, 200, {
            forwardedFrom: sourceTitle,
            attachmentCount: rawAttachments.length,
            ...(sendRes as Record<string, unknown>),
          });
        } catch (err) {
          return this.sendJson(res, err instanceof CommandHttpError ? err.statusCode : 500, { error: err instanceof Error ? err.message : '转发失败' });
        }
      }

      // 6a-2. ChatGPT 聊天模式远程 MCP 端点查询与令牌轮换（仅限已登录人类操作者）
      if (url.pathname === '/api/settings/chatgpt-mcp') {
        if (method === 'GET') {
          const actor = this.auth.verifyHumanRequest(req, false);
          if (!actor) return this.sendJson(res, 401, { error: '未认证' });
          return this.sendJson(res, 200, this.chatGptMcp.getPublicConfig(`http://127.0.0.1:${this.port}`));
        }
        if (method === 'POST') {
          const actor = this.auth.verifyHumanRequest(req, true);
          if (!actor) return this.sendJson(res, 401, { error: '需要人类会话与 CSRF' });
          this.chatGptMcp.rotateSecret();
          return this.sendJson(res, 200, this.chatGptMcp.getPublicConfig(`http://127.0.0.1:${this.port}`));
        }
      }

      // 6a. 快捷设置查询与更新（模型 API Key 脱敏保存 + 本机项目文件夹 + Hermes 状态）
      if (url.pathname === '/api/settings') {
        if (method === 'GET') {
          const actor = this.auth.verifyHumanRequest(req, false);
          if (!actor) return this.sendJson(res, 401, { error: '未认证' });
          return this.sendJson(res, 200, this.settings.getPublic());
        }
        if (method === 'POST') {
          const actor = this.auth.verifyHumanRequest(req, true);
          if (!actor) return this.sendJson(res, 401, { error: '需要人类会话与 CSRF' });
          const body = await this.readJsonBody(req);
          const updated = this.settings.update({
            apiBaseUrl: typeof body.apiBaseUrl === 'string' ? body.apiBaseUrl : undefined,
            brainModel: typeof body.brainModel === 'string' ? body.brainModel : undefined,
            workerApiModel: typeof body.workerApiModel === 'string' ? body.workerApiModel : undefined,
            apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
            clearApiKey: Boolean(body.clearApiKey),
            addWorkspace: body.addWorkspace as { name: string; repoPath: string; defaultBranch?: string; gateCommand?: string; nodeId?: string } | undefined,
            removeWorkspaceId: typeof body.removeWorkspaceId === 'string' ? body.removeWorkspaceId : undefined,
          });
          // 同步更新各节点的受管项目列表，让前端下拉框立即可选
          const byNode = new Map<string, typeof updated.workspaces>();
          for (const ws of updated.workspaces) {
            const arr = byNode.get(ws.nodeId) ?? [];
            arr.push(ws);
            byNode.set(ws.nodeId, arr);
          }
          const allNodes = this.db.db.prepare('SELECT node_id FROM nodes').all() as Array<{ node_id: string }>;
          for (const n of allNodes) {
            this.db.db.prepare('UPDATE nodes SET workspaces_json = ? WHERE node_id = ?').run(JSON.stringify(byNode.get(n.node_id) ?? []), n.node_id);
          }
          return this.sendJson(res, 200, updated);
        }
      }

      // 6. 一致性快照
      if (method === 'GET' && url.pathname === '/api/snapshot') {
        const actor = this.resolveReadActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证，请先使用一次性配对码登录' });
        const snapshot = this.db.getSnapshot();
        const rooms = snapshot.rooms.map(room => this.rooms.getRoom(room.roomId) ?? room);
        return this.sendJson(res, 200, { ...snapshot, rooms });
      }

      // 7. 统一写命令入口 POST /api/commands
      if (method === 'POST' && url.pathname === '/api/commands') {
        if (!String(req.headers['content-type'] ?? '').includes('application/json')) {
          return this.sendJson(res, 415, { error: '写接口仅接受 application/json' });
        }
        const actor = this.resolveWriteActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '认证失败或缺少 CSRF 令牌' });
        const rawBody = await this.readJsonBody(req);
        const parsed = CommandRequestSchema.safeParse(rawBody);
        if (!parsed.success) {
          return this.sendJson(res, 400, { error: '命令参数校验失败', issues: parsed.error.issues });
        }

        // 全阶段统一群聊路由（选项 A）：
        // 1) 显式 @all / @所有人 -> 执行态广播全部在线工兵；讨论态注入全员讨论并驱动下一位发言；
        // 2) 显式 @成员 -> 直通指定重型工兵（执行态走 relay，讨论态有执行动词走派单否则直通提问）；
        // 3) 显式 @主脑/@Flash 或【未 @ 任何人】-> 全阶段统一路由给 DSH Flash 主脑总管（绝不把旗舰工兵当客服，主脑读库秒回并按需执行受控动作）！
        if (
          actor.actorKind === 'human' &&
          (parsed.data.kind === 'room.action' || parsed.data.kind === 'room.intervene') &&
          String(parsed.data.payload.action ?? 'intervene') === 'intervene'
        ) {
          const text = String(parsed.data.payload.text ?? '').trim();
          const roomBefore = this.rooms.getRoom(parsed.data.targetId);
          if (roomBefore && text) {
            const allMention = parseAllMembersMention(text);
            if (allMention) {
              if (roomBefore.status === 'executing') {
                const targets = roomBefore.participants.filter(
                  (p) => p.online !== false && p.tool && p.tool !== 'dsh' && p.tool !== 'workbuddy' && p.tool !== 'chatgpt'
                );
                if (targets.length === 0) {
                  return this.sendJson(res, 409, { error: '当前没有可主动投递的在线工兵席位' });
                }
                const relaysOut: RoomRelayRecord[] = [];
                let firstTurn: import('@cockpit/contracts').RoomTurnRecord | undefined;
                for (let idx = 0; idx < targets.length; idx++) {
                  const seat = targets[idx]!;
                  const relayed = this.enqueueRoomRelay({
                    roomId: roomBefore.roomId,
                    groupId: roomBefore.activeGroupId,
                    fromRunId: actor.actorId,
                    fromLabel: '你（操作者）',
                    toRunId: seat.runId,
                    kind: 'mention_qa',
                    content: allMention.content,
                    idempotencyKey: `${parsed.data.commandId}:all:${seat.runId}`,
                    actorKind: 'human',
                    recordHumanLine: idx === 0 ? text : undefined,
                  });
                  if (relayed.ok && relayed.relay) relaysOut.push(relayed.relay);
                  if (!firstTurn && relayed.turn) firstTurn = relayed.turn;
                }
                return this.sendJson(res, 200, {
                  ok: true,
                  relayed: true,
                  broadcastAll: true,
                  relays: relaysOut,
                  turn: firstTurn,
                  command: { commandId: parsed.data.commandId, status: 'succeeded' },
                });
              }
              // 讨论态下 @所有人 -> 透传给下方 toolCore.executeCommand 注入全员讨论并唤醒下一位成员发言
              parsed.data.payload.text = allMention.content;
            } else {
              const brainMention = parseMasterBrainMention(text);
              const memberMention = brainMention
                ? null
                : parseMentionRelayIntent(text, roomBefore.participants, roomBefore.hostRunId);
              const dispatchIntent = brainMention ? null : parseHumanDispatchIntent(text, roomBefore.participants);

              if (roomBefore.status === 'executing' && memberMention) {
                const relayed = this.enqueueRoomRelay({
                  roomId: roomBefore.roomId,
                  groupId: roomBefore.activeGroupId,
                  fromRunId: actor.actorId,
                  fromLabel: '你（操作者）',
                  toRunId: memberMention.participant.runId,
                  kind: memberMention.kind,
                  content: memberMention.content,
                  idempotencyKey: parsed.data.commandId,
                  actorKind: 'human',
                  recordHumanLine: text,
                });
                if (!relayed.ok) {
                  return this.sendJson(res, relayed.statusCode, { error: relayed.error, relay: relayed.relay, turn: relayed.turn });
                }
                return this.sendJson(res, 200, {
                  ok: true,
                  relayed: true,
                  duplicate: relayed.duplicate ?? false,
                  relay: relayed.relay,
                  turn: relayed.turn,
                  command: { commandId: parsed.data.commandId, status: 'succeeded' },
                });
              }

              if (dispatchIntent) {
                const dispatched = this.startRoomDispatch({
                  roomId: roomBefore.roomId,
                  targetRunId: dispatchIntent.participant.runId,
                  instruction: dispatchIntent.instruction,
                  dispatchId: parsed.data.commandId,
                  actor,
                  recordHumanLine: text,
                });
                if (!dispatched.ok) {
                  return this.sendJson(res, dispatched.statusCode, { error: dispatched.error, turn: dispatched.turn });
                }
                return this.sendJson(res, 200, {
                  dispatched: true,
                  duplicate: dispatched.duplicate ?? false,
                  turn: dispatched.turn,
                  command: { commandId: parsed.data.commandId, status: 'succeeded' },
                });
              }

              // 非执行态显式 @某位重型工兵（如 "@Codex 这个字段你怎么看？"）-> 直通该成员不惊动其他人
              if (
                memberMention &&
                memberMention.participant.tool &&
                memberMention.participant.tool !== 'dsh' &&
                memberMention.participant.tool !== 'workbuddy' &&
                memberMention.participant.tool !== 'chatgpt'
              ) {
                const relayed = this.enqueueRoomRelay({
                  roomId: roomBefore.roomId,
                  groupId: roomBefore.activeGroupId,
                  fromRunId: actor.actorId,
                  fromLabel: '你（操作者）',
                  toRunId: memberMention.participant.runId,
                  kind: memberMention.kind,
                  content: memberMention.content,
                  idempotencyKey: parsed.data.commandId,
                  actorKind: 'human',
                  recordHumanLine: text,
                });
                if (!relayed.ok) {
                  return this.sendJson(res, relayed.statusCode, { error: relayed.error, relay: relayed.relay, turn: relayed.turn });
                }
                return this.sendJson(res, 200, {
                  ok: true,
                  relayed: true,
                  duplicate: relayed.duplicate ?? false,
                  relay: relayed.relay,
                  turn: relayed.turn,
                  command: { commandId: parsed.data.commandId, status: 'succeeded' },
                });
              }

              // 未 @ 任何人，或显式 @主脑/@Flash -> 全阶段统一路由给 DSH Flash 主脑总管！
              const shouldRouteToBrain =
                Boolean(brainMention) ||
                (!roomBefore.topicWithdrawn &&
                  parsed.data.payload.routeToBrain !== false &&
                  roomBefore.participants.some((p) => Boolean(p.tool)));
              if (shouldRouteToBrain) {
                const enq = this.enqueueRoomBrainRequest({
                  roomId: roomBefore.roomId,
                  triggerKind: 'human_chat',
                  userMessage: brainMention ? brainMention.content : text,
                  actorId: actor.actorId,
                  replyToTurnId: parsed.data.payload.replyToTurnId ? String(parsed.data.payload.replyToTurnId) : undefined,
                  causedBy: parsed.data.commandId,
                });
                return this.sendJson(res, 200, {
                  ok: true,
                  routedToMasterBrain: true,
                  brainRequest: enq.request,
                  humanTurn: enq.humanTurn,
                  brainTurn: enq.brainTurn,
                  command: { commandId: parsed.data.commandId, status: 'succeeded' },
                });
              }
            }
          }
        }

        const out = await this.toolCore.executeCommand(actor, parsed.data);
        // 若人类/主脑在讨论组插话或点击继续，且该讨论组采用真实会话直连模式，立即唤醒下一位 AI 成员回应
        if (
          out.status < 300 &&
          (parsed.data.kind === 'room.action' || parsed.data.kind === 'room.intervene') &&
          ['intervene', 'resume', 'extend'].includes(String(parsed.data.payload.action ?? 'intervene'))
        ) {
          const roomAfter = this.rooms.getRoom(parsed.data.targetId);
          if (roomAfter && roomAfter.status === 'active' && roomAfter.participants.some((p) => Boolean(p.tool))) {
            void this.driveGroupChatNextSpeaker(roomAfter.roomId);
          } else if (
            roomAfter &&
            roomAfter.status === 'executing' &&
            !roomAfter.topicPaused &&
            !roomAfter.topicWithdrawn &&
            String(parsed.data.payload.action ?? '') === 'resume'
          ) {
            void this.resumeRelayQueues();
          }
        }
        return this.sendJson(res, out.status, { command: out.command, data: out.data });
      }

      // 8. 幂等命令回执查询 GET /api/commands/:id
      const cmdMatch = url.pathname.match(/^\/api\/commands\/([^/]+)$/);
      if (method === 'GET' && cmdMatch) {
        const actor = this.resolveReadActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const cmd = this.db.getCommand(decodeURIComponent(cmdMatch[1]!));
        if (!cmd) return this.sendJson(res, 404, { error: '命令不存在' });
        return this.sendJson(res, 200, { command: cmd });
      }

      // 9. 任务压缩摘要 Pull 接口（供主脑 / MCP 按需读取）
      const sumMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/summary$/);
      if (method === 'GET' && sumMatch) {
        const actor = this.resolveReadActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        return this.sendJson(res, 200, this.toolCore.getTaskSummary(decodeURIComponent(sumMatch[1]!)));
      }

      // 10a. 讨论组列表 / 创建真实会话讨论组（群聊） / 查询与删除讨论组
      if (method === 'GET' && url.pathname === '/api/rooms') {
        const actor = this.resolveReadActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        return this.sendJson(res, 200, { rooms: this.rooms.listRooms() });
      }

      if (method === 'POST' && url.pathname === '/api/rooms/group') {
        const actor = this.resolveWriteActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证或缺少 CSRF 令牌' });
        const body = await this.readJsonBody(req);
        const topic = redactText(String(body.topic ?? '').trim());
        const question = redactText(String(body.question ?? topic).trim());
        const maxRounds = Math.min(20, Math.max(1, Number(body.maxRounds ?? 10) || 10));
        const playbook = (String(body.playbook ?? 'roundtable') as RoomPlaybook) || 'roundtable';
        const sourceRoomId = body.sourceRoomId ? String(body.sourceRoomId).trim() : undefined;
        const sourceRoom = sourceRoomId ? this.rooms.getRoom(sourceRoomId) : undefined;
        if (sourceRoomId && !sourceRoom) {
          return this.sendJson(res, 404, { error: `来源讨论组不存在: ${sourceRoomId}` });
        }
        const squadPreset: RoomSquadPresetId | undefined = isValidSquadPreset(body.squadPreset)
          ? body.squadPreset
          : sourceRoom?.squadPreset;
        let rawMembers = Array.isArray(body.members) ? (body.members as Array<Record<string, unknown>>) : [];
        if (rawMembers.length === 0 && sourceRoom) {
          rawMembers = sourceRoom.participants.map((p) => ({
            tool: p.tool ?? 'codex',
            nodeId: p.nodeId,
            sessionId: p.sourceSessionId || p.actualSessionId || p.sessionId,
            cwd: p.cwd,
            sessionTitle: p.sessionTitle,
            model: p.model,
            reasoningEffort: p.reasoningEffort,
            allowFallback: p.allowFallback,
            roleLabel: p.roleLabel,
            tacticalRole: p.tacticalRole,
            roleBrief: p.roleBrief,
          }));
        }
        if (!topic || rawMembers.length < 2 || rawMembers.length > 6) {
          return this.sendJson(res, 400, { error: '创建讨论组需提供议题(topic)与 2~6 位成员(members)' });
        }

        const roomId = randomId('room', 6);
        const explicitTeamGroupId = body.teamGroupId ? String(body.teamGroupId).trim() : '';
        const teamGroupId =
          explicitTeamGroupId ||
          sourceRoom?.teamGroupId ||
          (sourceRoom ? `tg_${sourceRoom.roomId}` : randomId('tg', 6));
        const explicitTeamGroupName = body.teamGroupName ? String(body.teamGroupName).trim() : '';
        const teamGroupName =
          explicitTeamGroupName ||
          sourceRoom?.teamGroupName ||
          sourceRoom?.topic ||
          topic;

        const toolToProfile: Record<string, string> = {
          codex: 'codex-app-server',
          chatgpt: 'chatgpt-web-mcp',
          antigravity: 'antigravity-acp',
          workbuddy: 'workbuddy-headless',
          grok: 'grok-build-acp',
          claude: 'claude-headless',
          opencode: 'opencode-acp',
          dsh: 'dsh-deepseek-flash',
        };
        const roomAllowFallback = body.allowFallback === undefined ? true : Boolean(body.allowFallback);
        const participants: RoomParticipant[] = rawMembers.map((m, idx) => {
          const tool = String(m.tool ?? 'codex') as ExternalToolKind;
          const nodeId = String(m.nodeId ?? 'local-win11');
          const sessionId = m.sessionId ? String(m.sessionId).trim() : undefined;
          const cwd = m.cwd ? String(m.cwd).trim() : undefined;
          const sessionTitle = m.sessionTitle ? String(m.sessionTitle).trim() : undefined;
          const model = m.model ? String(m.model).trim() : tool === 'chatgpt' ? CHATGPT_DEFAULT_MODEL : undefined;
          const reasoningEffort = m.reasoningEffort
            ? String(m.reasoningEffort).trim()
            : tool === 'chatgpt'
              ? CHATGPT_DEFAULT_EFFORT
              : undefined;
          const allowFallback = m.allowFallback === undefined ? roomAllowFallback : Boolean(m.allowFallback);
          const tacticalRole: RoomTacticalRoleId | undefined = isValidTacticalRole(m.tacticalRole)
            ? m.tacticalRole
            : tool === 'grok'
              ? 'red_team'
              : undefined;
          const roleBrief = m.roleBrief ? redactText(String(m.roleBrief).trim()).slice(0, 140) : undefined;
          const roleLabel = redactText(
            String(m.roleLabel ?? '').trim() ||
              (sessionTitle ? `${sessionTitle.slice(0, 18)} (${tool.toUpperCase()})` : `${tool.toUpperCase()} 成员 ${idx + 1}`)
          );
          return {
            runId: `grp_${roomId}_${idx + 1}`,
            taskId: `group_${roomId}`,
            nodeId,
            profileId: toolToProfile[tool] ?? tool,
            roleLabel,
            tacticalRole,
            roleBrief,
            tool,
            sessionId,
            sourceSessionId: sessionId,
            allowFallback,
            model,
            reasoningEffort,
            cwd,
            sessionTitle,
          };
        });

        const opened = this.db.transaction(() => {
          if (sourceRoom && !sourceRoom.teamGroupId) {
            this.rooms.ensureTeamGroupInTx(sourceRoom.roomId, teamGroupId, teamGroupName);
          }
          return this.rooms.openRoomInTx({
            roomId,
            topic,
            question,
            playbook,
            squadPreset,
            participants,
            maxRounds,
            unsealed: true,
            teamGroupId,
            teamGroupName,
            sourceRoomId: sourceRoom?.roomId,
            causedBy: actor.actorId,
          });
        });
        this.broadcastEvents([opened.event]);
        void this.driveGroupChatNextSpeaker(opened.room.roomId);
        return this.sendJson(res, 200, { room: opened.room });
      }

      if (method === 'GET' && url.pathname === '/api/workflow-scenarios') {
        const actor = this.resolveReadActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        return this.sendJson(res, 200, { ok: true, scenarios: buildThreeScenarioWorkflowShowcase() });
      }

      const roomWorkflowGraphMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/workflow-graph$/);
      if (method === 'GET' && roomWorkflowGraphMatch) {
        const actor = this.resolveReadActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(roomWorkflowGraphMatch[1]!);
        const room = this.rooms.getRoom(rid);
        if (!room) return this.sendJson(res, 404, { error: '讨论组不存在' });
        const groups = this.studio.listGroups(rid);
        const tasks = this.studio.listTasks(rid);
        const drafts = this.studio.getRoomDrafts(rid);
        const relays = this.listRoomRelays(rid);
        const activeGroup =
          (room.activeGroupId ? groups.find((g) => g.groupId === room.activeGroupId) : undefined) ??
          groups.find((g) => g.status === 'active') ??
          groups[0];
        const closure = activeGroup ? this.studio.evaluateGroupClosure(activeGroup.groupId) : undefined;
        const graph = buildRoomWorkflowGraph({
          room,
          groups,
          tasks,
          relays,
          closure,
          hasPendingDraft: drafts.some((d) => d.status === 'pending_review'),
        });
        return this.sendJson(res, 200, { ok: true, graph });
      }

      const roomTaskStopLossMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/tasks\/([^/]+)\/stop-loss$/);
      if (method === 'POST' && roomTaskStopLossMatch) {
        const actor = this.resolveWriteActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证或缺少 CSRF 令牌' });
        const rid = decodeURIComponent(roomTaskStopLossMatch[1]!);
        const tid = decodeURIComponent(roomTaskStopLossMatch[2]!);
        const body = await this.readJsonBody(req);
        const actionRaw = String(body.action ?? 'internal_resume');
        const action = actionRaw === 'escalate_human' ? 'escalate_human' : 'internal_resume';
        try {
          const task = this.studio.resolveTaskStopLoss({
            roomId: rid,
            taskId: tid,
            action,
            actorRunId: body.actorRunId ? String(body.actorRunId) : undefined,
            actorLabel: body.actorLabel ? String(body.actorLabel) : actor.actorKind === 'human' ? '你（操作者）' : actor.actorId,
            isHuman: actor.actorKind === 'human',
            resolutionNote: typeof body.resolutionNote === 'string' ? body.resolutionNote : undefined,
            escalationCategory: body.escalationCategory as import('@cockpit/contracts').WorkflowEscalationCategory | undefined,
            escalationReason: typeof body.escalationReason === 'string' ? body.escalationReason : undefined,
          });
          const room = this.rooms.getRoom(rid)!;
          const groups = this.studio.listGroups(rid);
          const tasks = this.studio.listTasks(rid);
          const relays = this.listRoomRelays(rid);
          const activeGroup = groups.find((g) => g.groupId === task.groupId) ?? groups[0];
          const closure = activeGroup ? this.studio.evaluateGroupClosure(activeGroup.groupId) : undefined;
          const graph = buildRoomWorkflowGraph({ room, groups, tasks, relays, closure });
          return this.sendJson(res, 200, { ok: true, task, graph });
        } catch (err) {
          return this.sendJson(res, 400, { error: err instanceof Error ? err.message : '处置止损失败' });
        }
      }

      const roomTopicsMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/topics$/);
      if (method === 'GET' && roomTopicsMatch) {
        const actor = this.resolveReadActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(roomTopicsMatch[1]!);
        const out = this.rooms.listTopicsByTeamGroup(rid);
        if (out.topics.length === 0) return this.sendJson(res, 404, { error: '讨论组不存在' });
        return this.sendJson(res, 200, { ok: true, ...out });
      }

      const roomGetMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)$/);
      if (method === 'GET' && roomGetMatch) {
        const actor = this.resolveReadActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(roomGetMatch[1]!);
        const room = this.rooms.getRoom(rid);
        if (!room) return this.sendJson(res, 404, { error: '讨论组不存在' });
        const turns = this.rooms.getTurns(rid);
        const turnIdQuery = url.searchParams.get('turnId')?.trim();
        const focusedTurn = turnIdQuery
          ? turns.find((t) => t.turnId === turnIdQuery || t.shortId === turnIdQuery) ?? null
          : undefined;
        return this.sendJson(res, 200, {
          room,
          turns,
          transfers: this.studio.listTransferCards(rid),
          ...(turnIdQuery ? { focusedTurn } : {}),
        });
      }

      const roomCodexReleaseMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/codex\/release-locks$/);
      if (method === 'POST' && roomCodexReleaseMatch) {
        const actor = this.auth.verifyHumanRequest(req, true);
        if (!actor) return this.sendJson(res, 403, { error: '仅人工操作者可触发重启 Codex 桌面端释放缓存锁' });
        const rid = decodeURIComponent(roomCodexReleaseMatch[1]!);
        const body = await this.readJsonBody(req);
        const out = await this.releaseCodexDesktopLocksForRoom({
          roomId: rid,
          nodeId: body.nodeId ? String(body.nodeId) : undefined,
          targetSessionId: body.targetSessionId ? String(body.targetSessionId) : undefined,
          relayId: body.relayId ? String(body.relayId) : undefined,
          relaunch: body.relaunch === undefined ? true : Boolean(body.relaunch),
          actorLabel: '你（操作者）',
        });
        return this.sendJson(res, out.ok ? 200 : 409, out);
      }

      // 独立「待你取舍 / 拍板」板块：一键请 DSH 总结当前所有分歧与取舍项
      const roomDecisionsSummarizeMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/decisions\/summarize$/);
      if (method === 'POST' && roomDecisionsSummarizeMatch) {
        const actor = this.auth.verifyHumanRequest(req, true);
        if (!actor) return this.sendJson(res, 403, { error: '仅人工操作者可召唤 DSH 总结取舍项' });
        const rid = decodeURIComponent(roomDecisionsSummarizeMatch[1]!);
        const roomObj = this.rooms.getRoom(rid);
        if (!roomObj) return this.sendJson(res, 404, { error: '讨论组不存在' });
        const body = await this.readJsonBody(req);
        const focusHint = body.focus ? `（操作者重点关注：${redactText(String(body.focus).trim()).slice(0, 120)}）` : '';
        const enq = this.enqueueRoomBrainRequest({
          roomId: rid,
          triggerKind: 'decision_summary',
          userMessage: `只允许提炼卡片。先给一句话结论，按 A/B 逐项说明成本和可逆性（reversibility）。请按 BLUF 结论先行规范梳理本讨论组当前所有需要我取舍或拍板的分歧、路线选择、验收或卡点问题${focusHint}：每个待取舍点须先判别单向门（one_way，不可逆高后果，附 irreversibleNote）还是双向门（two_way，可回滚低代价），用大白话(ELI10)说清背景，为每个选项写明方案说明、核心收益、代价风险、代价档位(effort)、完整度(completeness)与群内支持方(supporters)，给明推荐项与一句话净结果(netOutcome)，并务必通过 \`escalate_human\` 动作写入独立的「待你取舍」板块让我直接点选。`,
          actorId: actor.actorId,
          causedBy: 'human:summarize_decisions',
        });
        return this.sendJson(res, 200, { ok: true, request: enq.request });
      }

      // 独立 V2 路径使新版手机和桌面在旧 Hub 上安全失败。旧路径同样要求显式动作与版本。
      const roomDecisionDecideMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/decisions\/([^/]+)\/(?:decide|respond-v2)$/);
      if (method === 'POST' && roomDecisionDecideMatch) {
        const actor = this.auth.verifyHumanRequest(req, true);
        if (!actor) return this.sendJson(res, 403, { error: '仅人工操作者可拍板取舍' });
        const roomId = decodeURIComponent(roomDecisionDecideMatch[1]!);
        const decisionId = decodeURIComponent(roomDecisionDecideMatch[2]!);
        const parsed = decisionInput.safeParse(await this.readJsonBody(req));
        if (!parsed.success) return this.sendJson(res, 400, { error: '请明确动作和卡片版本，不接受隐式执行' });
        const input = parsed.data;
        if ((input.action === 'discuss' || input.action === 'dismiss') && (input.optionId || input.customDecisionText)) {
          return this.sendJson(res, 400, { error: '讨论或关闭不能同时指定选择' });
        }
        const events: EventRecord[] = [];
        const out = this.db.transaction(() => {
          const brainRequestId = input.action === 'execute' ? randomId('br', 6) : undefined;
          const decision = this.rooms.resolveDecisionCardInTx({
            ...input, roomId, decisionId, decidedBy: actor.actorId, brainRequestId,
          }, events);
          let brainRequest: RoomBrainRequestRecord | undefined;
          const causedBy = 'decision:' + decisionId + ':v' + input.expectedVersion;
          if (input.action === 'execute') {
            const choice = decision.options.find(o => o.id === decision.chosenOptionId)!;
            const userMessage = [
              '【已确认执行】' + decision.title + ' · V' + input.expectedVersion,
              '选定方案 ' + decision.chosenLabel + (choice.summary ? '（' + choice.summary + '）' : ''),
              decision.customDecisionText ? '补充要求 ' + decision.customDecisionText : '',
              '限当前选项与已授权任务范围。禁止审批、扩权、派新单、外发或代替验收，需另行授权时明确报告。',
            ].filter(Boolean).join('\n');
            brainRequest = this.enqueueRoomBrainRequest({
              roomId, requestId: brainRequestId, triggerKind: 'decision_execute', taskId: decision.taskId,
              userMessage, actorId: actor.actorId, causedBy,
            }, events).request;
          } else if (input.action === 'discuss') {
            // 直接恢复原讨论轮转，绝不经过自由文本派单/主脑执行路径。
            const result = this.rooms.applyRoomActionInTx({
              roomId, action: 'intervene', actorId: actor.actorId, actorLabel: '你（操作者）', causedBy,
              text: '仅继续辩论，暂不执行。请双方围绕「' + decision.title + '」各给出成本、可逆性和一个反例，保留分歧。',
            });
            events.push(...result.events);
          }
          return { decision, brainRequest, room: this.rooms.getRoom(roomId)! };
        });
        this.broadcastEvents(events);
        if (input.action === 'discuss' && out.room.status === 'active' && out.room.participants.some(p => p.tool)) {
          void this.driveGroupChatNextSpeaker(roomId);
        }
        const brainRequest = out.brainRequest ? { requestId: out.brainRequest.requestId, status: out.brainRequest.status } : undefined;
        return this.sendJson(res, 200, { ok: true, decision: out.decision, brainRequest });
      }

      // 不通过 /commands 识别 @成员、@全员、派单动词或主脑指令。
      const interjectionMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/interjections$/);
      if (method === 'POST' && interjectionMatch) {
        const actor = this.auth.verifyHumanRequest(req, true);
        if (!actor) return this.sendJson(res, 403, { error: '仅人工操作者可插话' });
        const roomId = decodeURIComponent(interjectionMatch[1]!);
        const parsed = interjectionInput.safeParse(await this.readJsonBody(req));
        if (!parsed.success) return this.sendJson(res, 400, { error: '缺少房间版本或插话内容' });
        const result = this.db.transaction(() => {
          const current = this.rooms.getRoom(roomId);
          if (!current || parsed.data.expectedRevision !== current.revision || current.topicWithdrawn || current.topicPaused ||
              current.topicStage === 'delivered' || !['active', 'executing'].includes(current.status)) {
            throw new DecisionConflict('讨论组状态已变，请刷新后重试');
          }
          return this.rooms.applyRoomActionInTx({
            roomId, action: 'intervene', actorId: actor.actorId, actorLabel: '你（操作者）',
            text: '【插话，仅讨论，不授权执行】' + parsed.data.text, causedBy: 'interjection:v' + current.revision,
          });
        });
        this.broadcastEvents(result.events);
        const turn = result.events.find(e => e.kind === 'room.turn')?.body.turn as { turnId?: string } | undefined;
        return this.sendJson(res, 200, { ok: true, revision: result.room.revision, turnId: turn?.turnId });
      }

      if (method === 'DELETE' && roomGetMatch) {
        const actor = this.auth.verifyHumanRequest(req, true);
        if (!actor) return this.sendJson(res, 401, { error: '仅人工操作者可删除讨论组' });
        const rid = decodeURIComponent(roomGetMatch[1]!);
        const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
        const resDel = this.rooms.deleteRoom(rid, { force });
        if (resDel.blocked) {
          return this.sendJson(res, 409, {
            error: resDel.reason ?? '仍有在途或待核对请求，保留群与执行记录',
            blocked: true,
            canForceDelete: Boolean(resDel.canForceDelete),
            inFlightCount: resDel.inFlightCount ?? 0,
            needsReviewCount: resDel.needsReviewCount ?? 0,
          });
        }
        if (!resDel.deleted) return this.sendJson(res, 404, { error: '讨论组不存在' });
        return this.sendJson(res, 200, { ok: true, deletedRoomId: rid, forced: force });
      }

      // 10c. 群聊权威双锁控制接口（手改群名/恢复自动命名、编辑提案、换主持、增删成员、撤票、DSH防双开领单）
      const roomTitleMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/title$/);
      if (method === 'POST' && roomTitleMatch) {
        const actor = this.resolveWriteActor(req);
        if (!actor || actor.actorKind !== 'human') return this.sendJson(res, 403, { error: '仅人工操作者可修改群名' });
        const body = await this.readJsonBody(req);
        const rid = decodeURIComponent(roomTitleMatch[1]!);
        const mode = body.mode === 'auto_restore' ? 'auto_restore' : 'manual';
        const out = this.rooms.renameRoomTitle({ roomId: rid, title: body.title ? String(body.title) : undefined, mode, causedBy: actor.actorId });
        return this.sendJson(res, 200, { ok: true, room: out.room });
      }

      const roomProposalMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/proposal$/);
      if (method === 'POST' && roomProposalMatch) {
        const actor = this.resolveWriteActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const body = await this.readJsonBody(req);
        const rid = decodeURIComponent(roomProposalMatch[1]!);
        try {
          const out = this.rooms.updateProposal({
            roomId: rid,
            proposalText: String(body.proposalText ?? ''),
            baseVersion: Number(body.baseVersion ?? 0),
            actorKind: actor.actorKind === 'human' ? 'human' : 'host',
            actorRunId: body.actorRunId ? String(body.actorRunId) : undefined,
            actorLabel: actor.actorKind === 'human' ? '你（操作者）' : String(body.actorLabel ?? actor.actorId),
            causedBy: actor.actorId,
          });
          return this.sendJson(res, 200, { ok: true, changed: out.changed, room: out.room });
        } catch (err) {
          const code = (err as Error & { statusCode?: number }).statusCode ?? 400;
          return this.sendJson(res, code, { error: err instanceof Error ? err.message : String(err) });
        }
      }

      const roomHostMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/host$/);
      if (method === 'POST' && roomHostMatch) {
        const actor = this.resolveWriteActor(req);
        if (!actor || actor.actorKind !== 'human') return this.sendJson(res, 403, { error: '仅人工操作者可更换主持' });
        const body = await this.readJsonBody(req);
        const rid = decodeURIComponent(roomHostMatch[1]!);
        const out = this.rooms.changeHost({ roomId: rid, newHostRunId: String(body.newHostRunId ?? ''), causedBy: actor.actorId });
        return this.sendJson(res, 200, { ok: true, room: out.room });
      }

      const roomWithdrawMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/withdraw$/);
      if (method === 'POST' && roomWithdrawMatch) {
        const actor = this.resolveWriteActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const body = await this.readJsonBody(req);
        const rid = decodeURIComponent(roomWithdrawMatch[1]!);
        const out = this.rooms.withdrawAgreement({
          roomId: rid,
          speakerRunId: String(body.speakerRunId ?? ''),
          reason: String(body.reason ?? '撤回同意，需重新核对'),
          causedBy: actor.actorId,
        });
        return this.sendJson(res, 200, { ok: true, turn: out.turn, room: out.room });
      }

      const roomMembersMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/members$/);
      if (method === 'POST' && roomMembersMatch) {
        const actor = this.resolveWriteActor(req);
        if (!actor || actor.actorKind !== 'human') return this.sendJson(res, 403, { error: '仅人工操作者可增删群成员' });
        const body = await this.readJsonBody(req);
        const rid = decodeURIComponent(roomMembersMatch[1]!);
        if (body.action === 'remove') {
          const out = this.rooms.removeParticipant({
            roomId: rid,
            runId: String(body.runId ?? ''),
            causedBy: actor.actorId,
          });
          return this.sendJson(res, 200, { ok: true, room: out.room });
        }
        const m = (body.member ?? body) as Record<string, unknown>;
        const tool = String(m.tool ?? 'codex') as ExternalToolKind;
        const sessionId = m.sessionId ? String(m.sessionId).trim() : undefined;
        const out = this.rooms.addParticipant({
          roomId: rid,
          participant: {
            runId: String(m.runId ?? `grp_${rid}_${randomId('m', 3)}`),
            taskId: `group_${rid}`,
            nodeId: String(m.nodeId ?? 'local-win11'),
            profileId: String(m.profileId ?? tool),
            roleLabel: redactText(String(m.roleLabel ?? `${tool.toUpperCase()} 新成员`)),
            tool,
            sessionId,
            sourceSessionId: sessionId,
            cwd: m.cwd ? String(m.cwd) : undefined,
            sessionTitle: m.sessionTitle ? String(m.sessionTitle) : undefined,
            model: m.model ? String(m.model) : tool === 'chatgpt' ? CHATGPT_DEFAULT_MODEL : undefined,
            reasoningEffort: m.reasoningEffort
              ? String(m.reasoningEffort)
              : tool === 'chatgpt'
                ? CHATGPT_DEFAULT_EFFORT
                : undefined,
            allowFallback: m.allowFallback === undefined ? true : Boolean(m.allowFallback),
          },
          causedBy: actor.actorId,
        });
        return this.sendJson(res, 200, { ok: true, room: out.room });
      }

      const roomOnlineMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/online$/);
      if (method === 'POST' && roomOnlineMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const body = await this.readJsonBody(req);
        const rid = decodeURIComponent(roomOnlineMatch[1]!);
        const nextOnline = Boolean(body.online);
        const out = this.rooms.setParticipantOnline({
          roomId: rid,
          runId: String(body.runId ?? ''),
          online: nextOnline,
          causedBy: actor.actorId,
        });
        // 成员恢复在线且讨论仍在进行时，立即重新尝试唤醒当前发言人
        if (nextOnline && out.room.status === 'active' && out.room.participants.some((p) => Boolean(p.tool))) {
          void this.driveGroupChatNextSpeaker(rid);
        }
        return this.sendJson(res, 200, { ok: true, room: out.room });
      }

      const promptMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/dialogue-prompt$/);
      if (method === 'GET' && promptMatch) {
        if (!this.resolveReadActor(req)) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(promptMatch[1]!);
        const room = this.rooms.getRoom(rid);
        const speakerId = url.searchParams.get('speakerRunId');
        const speaker = room?.participants.find(p => p.runId === speakerId);
        if (!room || !speaker || room.status !== 'active' || room.activeSpeakerRunId !== speakerId || Number(url.searchParams.get('revision')) !== room.revision) return this.sendJson(res, 409, { error: '讨论快照已过期' });
        if (speaker.tool === 'dsh' && this.currentDshSummaryWatermark(room)) return this.sendJson(res, 409, { error: '主持总结待补' });
        return this.sendJson(res, 200, { prompt: buildAutoDialoguePrompt({ room, speakerLabel: speaker.roleLabel, peerLabel: '同组成员', historyTurns: this.rooms.getTurns(rid) }) });
      }

      const summaryMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/host-summary(?:\/(claim|target|complete))?$/);
      if (summaryMatch && (method === 'GET' || method === 'POST')) {
        const actor = method === 'GET' ? this.resolveReadActor(req) : this.resolveWriteActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        if (method === 'POST' && !this.auth.isDesktopBridgeRequest(req)) return this.sendJson(res, 403, { error: '主持摘要回传仅限已鉴权桌面桥接' });
        const rid = decodeURIComponent(summaryMatch[1]!);
        const action = summaryMatch[2];
        const body = method === 'POST' ? await this.readJsonBody(req) : {};
        const row = this.readDshSummaryRequest(rid, method === 'POST' ? String(body.requestId ?? '') : undefined);
        const room = this.rooms.getRoom(rid);
        if (!row || !room) return this.sendJson(res, method === 'GET' ? 200 : 404, { pending: false, error: '无待补总结' });
        if (method === 'POST' && action === 'complete' && row.status === 'complete') {
          if (row.raw_hash !== digestObject(String(body.rawSummary ?? ''))) return this.sendJson(res, 409, { error: '同请求回执内容冲突' });
          return this.sendJson(res, 200, { ok: true, duplicate: true });
        }
        const host = room.participants.find(p => p.runId === room.hostRunId);
        const watermark = this.currentDshSummaryWatermark(room, row);
        if (!watermark || !host) return this.sendJson(res, method === 'GET' ? 200 : 409, { pending: false, error: '总结请求已过期' });
        if (method === 'GET') return this.sendJson(res, 200, { pending: true, requestId: row.request_id, claimed: row.status === 'claimed', hostRunId: host.runId, host, watermark, triggerReason: row.trigger_reason,
          targetSessionId: row.target_session_id,
          prompt: buildHostSummaryPrompt(room, watermark, row.trigger_reason, this.rooms.getTurns(rid)) });
        if (action === 'claim') {
          const updated = this.db.db.prepare("UPDATE room_summary_requests SET status = 'claimed' WHERE request_id = ? AND status = 'pending'").run(row.request_id);
          return this.sendJson(res, 200, { ok: true, claimed: Number(updated.changes) === 1, resumeOnly: Number(updated.changes) === 0, requestId: row.request_id, targetSessionId: row.target_session_id });
        }
        if (action === 'target') {
          const sid = typeof body.targetSessionId === 'string' ? body.targetSessionId.trim() : '';
          if (!sid || sid.length > 512 || sid !== (host.sourceSessionId || host.sessionId)) return this.sendJson(res, 400, { error: '主持原会话无效' });
          const updated = this.db.db.prepare("UPDATE room_summary_requests SET target_session_id = ? WHERE request_id = ? AND status = 'claimed' AND target_session_id IS NULL").run(sid, row.request_id);
          return this.sendJson(res, Number(updated.changes) === 1 ? 200 : 409, { ok: Number(updated.changes) === 1 });
        }
        if (action === 'complete') {
          if (row.status !== 'claimed') return this.sendJson(res, 409, { error: '须先认领总结请求' });
          const raw = String(body.rawSummary ?? '');
          if (raw.length > 100_000 || !parseHostSummary(raw).ok) return this.sendJson(res, 400, { error: '主持总结格式不完整' });
          if (!row.target_session_id) return this.sendJson(res, 409, { error: '主持原会话尚未绑定' });
          const events: EventRecord[] = [];
          const out = this.db.transaction(() => {
            const result = this.finishHostSummaryInTx(rid, watermark, row.trigger_reason, raw, 'host:' + host.runId, events);
            if (result.ok) {
              const updated = this.db.db.prepare("UPDATE room_summary_requests SET status = 'complete', raw_hash = ?, completed_at = ? WHERE request_id = ? AND status = 'claimed'").run(digestObject(raw), Date.now(), row.request_id);
              if (Number(updated.changes) !== 1) throw new Error('总结请求未写入回执');
            }
            return result;
          });
          this.broadcastEvents(events);
          if (!out.ok) return this.sendJson(res, 409, out);
          return this.sendJson(res, 200, out);
        }
        return this.sendJson(res, 405, { error: '不支持的总结操作' });
      }

      const dshTargetMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/claim-dsh-turn\/target$/);
      if (method === 'POST' && dshTargetMatch) {
        const actor = this.resolveWriteActor(req);
        if (!actor || actor.actorKind !== 'human') return this.sendJson(res, 403, { error: '桌面投递绑定需要已鉴权操作者通道' });
        const body = await this.readJsonBody(req);
        const rid = decodeURIComponent(dshTargetMatch[1]!);
        const sid = typeof body.targetSessionId === 'string' ? body.targetSessionId.trim() : '';
        const previous = typeof body.previousTargetSessionId === 'string' ? body.previousTargetSessionId.trim() : null;
        if (!sid || sid.length > 512 || previous === sid) return this.sendJson(res, 400, { error: '目标会话无效' });
        this.ensureSummaryQueue();
        const current = this.rooms.getRoom(rid);
        if (!current || current.status !== 'active' || !current.activeSpeakerRunId || this.currentDshSummaryWatermark(current)) {
          return this.sendJson(res, 409, { error: '目标会话快照已过期' });
        }
        const out = this.db.db.prepare("UPDATE room_dialogue_claims SET target_session_id = ? WHERE claim_key = ? AND room_id = ? AND status = 'claimed' AND revision = ? AND speaker_run_id = ? AND target_session_id IS ?")
          .run(sid, String(body.claimKey ?? ''), rid, current.revision, current.activeSpeakerRunId, previous);
        return this.sendJson(res, Number(out.changes) ? 200 : 409, { ok: Boolean(out.changes) });
      }

      // 服务端原子领单接口：彻底防止双开 DSH 工作台同一轮重复发送！
      const roomClaimDshMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/claim-dsh-turn$/);
      if (method === 'POST' && roomClaimDshMatch) {
        const actor = this.resolveWriteActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const body = await this.readJsonBody(req);
        const rid = decodeURIComponent(roomClaimDshMatch[1]!);
        const rev = Number(body.revision ?? 0);
        const speakerRunId = String(body.speakerRunId ?? '').trim();
        const claimKey = `${rid}:${rev}:${speakerRunId}`;
        const now = Date.now();
        this.ensureSummaryQueue();
        const savedClaim = this.db.db.prepare('SELECT target_session_id, status, turn_id FROM room_dialogue_claims WHERE claim_key = ?').get(claimKey) as { target_session_id?: string; status: string; turn_id?: string } | undefined;
        if (savedClaim?.status === 'complete') return this.sendJson(res, 200, { ok: true, claimed: false, resumeOnly: false, claimKey, turnId: savedClaim.turn_id });
        const current = this.rooms.getRoom(rid);
        if (!current || current.revision !== rev || current.status !== 'active' || current.activeSpeakerRunId !== speakerRunId
          || !current.participants.some(p => p.runId === speakerRunId && p.tool === 'dsh')) return this.sendJson(res, 409, { claimed: false, error: '领单快照已过期' });
        if (this.currentDshSummaryWatermark(current)) return this.sendJson(res, 409, { claimed: false, error: '主持总结待补' });
        if (savedClaim) return this.sendJson(res, 200, { ok: true, claimed: false, resumeOnly: true, claimKey, targetSessionId: savedClaim.target_session_id });
        this.db.db.prepare("INSERT INTO room_dialogue_claims (claim_key, room_id, revision, speaker_run_id, status, created_at) VALUES (?, ?, ?, ?, 'claimed', ?)").run(claimKey, rid, rev, speakerRunId, now);
        return this.sendJson(res, 200, { ok: true, claimed: true, claimKey });
      }

      // 10c. 工作室协同 API（复用讨论组、极简一屏任务板、阶段派生阻塞、无环替换、依赖闭包机判与唯一终报）
      const studioGetMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio$/);
      if (method === 'GET' && studioGetMatch) {
        const actor = this.resolveReadActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioGetMatch[1]!);
        try {
          this.studio.ensureConsensusDivisionDraft(rid);
        } catch {
          // 忽略只读读取时的自动草案兜底异常
        }
        return this.sendJson(res, 200, this.studio.getRoomStudio(rid));
      }

      const studioQuickCompleteMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/quick-complete$/);
      if (method === 'POST' && studioQuickCompleteMatch) {
        const actor = this.resolveWriteActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '认证失败或缺少 CSRF 令牌' });
        const rid = decodeURIComponent(studioQuickCompleteMatch[1]!);
        const body = await this.readJsonBody(req);
        try {
          const out = this.studio.quickCompleteGroup({
            roomId: rid,
            groupId: body.groupId ? String(body.groupId) : undefined,
            actorId: actor.actorId,
            actorLabel: body.actorLabel ? String(body.actorLabel) : actor.actorKind === 'human' ? '你（操作者）' : actor.actorId,
            summary: typeof body.summary === 'string' ? body.summary : undefined,
          });
          return this.sendJson(res, 200, out);
        } catch (err) {
          return this.sendJson(res, 400, { error: err instanceof Error ? err.message : '确认完成交付失败' });
        }
      }

      const studioStartMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/start$/);
      if (method === 'POST' && studioStartMatch) {
        const actor = this.resolveWriteActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '认证失败或缺少 CSRF 令牌' });
        const rid = decodeURIComponent(studioStartMatch[1]!);
        const body = await this.readJsonBody(req);
        if (actor.actorKind !== 'human') return this.sendJson(res, 403, { error: '直接开工仅限人类批准任务' });
        const room = this.rooms.getRoom(rid);
        if (room && isRoomDiscussionFrozen(room)) return this.sendJson(res, 409, { error: '讨论已停止，不能新建工作室执行组' });
        const out = this.studio.startStudioGroup({
          roomId: rid,
          title: body.title ? String(body.title) : undefined,
          integratorRunId: body.integratorRunId ? String(body.integratorRunId) : undefined,
          actorId: actor.actorId,
          tasks: Array.isArray(body.tasks) ? (body.tasks as Parameters<StudioEngine['startStudioGroup']>[0]['tasks']) : undefined,
        });
        return this.sendJson(res, out.group ? 200 : 409, { ok: Boolean(out.group), ...out });
      }

      const studioTasksMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/tasks$/);
      if (method === 'POST' && studioTasksMatch) {
        const actor = this.resolveWriteActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '认证失败或缺少 CSRF 令牌' });
        const rid = decodeURIComponent(studioTasksMatch[1]!);
        const body = await this.readJsonBody(req);
        const task = this.studio.addTask({
          roomId: rid,
          groupId: String(body.groupId ?? ''),
          title: String(body.title ?? ''),
          deliverable: String(body.deliverable ?? ''),
          ownerRunId: String(body.ownerRunId ?? ''),
          reviewerRunId: body.reviewerRunId ? String(body.reviewerRunId) : undefined,
          taskKind: body.taskKind === 'data_audit' ? 'data_audit' : 'code',
          executionInstruction: typeof body.executionInstruction === 'string' ? body.executionInstruction : undefined,
          inputVersion: typeof body.inputVersion === 'string' ? body.inputVersion : undefined,
          acceptanceCriteria: typeof body.acceptanceCriteria === 'string' ? body.acceptanceCriteria : undefined,
          dependsOn: Array.isArray(body.dependsOn) ? (body.dependsOn as Parameters<StudioEngine['addTask']>[0]['dependsOn']) : undefined,
          authScope: body.authScope && typeof body.authScope === 'object' ? (body.authScope as Parameters<StudioEngine['addTask']>[0]['authScope']) : undefined,
          actorLabel: actor.actorKind === 'human' ? '你（操作者）' : actor.actorId,
        });
        return this.sendJson(res, 200, { ok: true, task });
      }

      const planCancelMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/tasks\/([^/]+)\/dispatch\/cancel$/);
      if (method === 'POST' && planCancelMatch) {
        const actor = this.resolveWriteActor(req);
        if (actor?.actorKind !== 'human') return this.sendJson(res, 403, { error: '仅限操作者撤销计划任务' });
        const rid = decodeURIComponent(planCancelMatch[1]!);
        const tid = decodeURIComponent(planCancelMatch[2]!);
        const body = await this.readJsonBody(req);
        const task = this.studio.cancelPlanDispatch({ roomId: rid, taskId: tid, actorId: actor.actorId,
          reason: body.reason ? String(body.reason) : undefined });
        this.db.db.prepare(`UPDATE room_relay_queue SET status='cancelled', error_reason='计划任务已撤销', updated_at=?
          WHERE room_id=? AND task_id=? AND status='queued'`).run(Date.now(), rid, tid);
        return this.sendJson(res, 200, { ok: true, task });
      }

      const planDefinitionMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/tasks\/([^/]+)\/definition$/);
      if (method === 'PATCH' && planDefinitionMatch) {
        const actor = this.resolveWriteActor(req);
        if (actor?.actorKind !== 'human') return this.sendJson(res, 403, { error: '仅限操作者修改任务定义' });
        const body = await this.readJsonBody(req);
        const fields = Object.fromEntries(['title','executionInstruction','inputVersion','deliverable','acceptanceCriteria']
          .filter(key => typeof body[key] === 'string').map(key => [key, body[key]]));
        const task = this.studio.updateDispatchTaskDefinition({
          ...fields, roomId: decodeURIComponent(planDefinitionMatch[1]!), taskId: decodeURIComponent(planDefinitionMatch[2]!),
          actorId: actor.actorId, dependsOn: Array.isArray(body.dependsOn) ? body.dependsOn as import('@cockpit/contracts').StudioTaskRecord['dependsOn'] : undefined,
        });
        return this.sendJson(res, 200, { ok: true, task });
      }

      const studioTaskReassignMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/tasks\/([^/]+)\/reassign$/);
      if (method === 'POST' && studioTaskReassignMatch) {
        const actor = this.resolveWriteActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '认证失败或缺少 CSRF 令牌' });
        const rid = decodeURIComponent(studioTaskReassignMatch[1]!);
        const tid = decodeURIComponent(studioTaskReassignMatch[2]!);
        const body = await this.readJsonBody(req);
        if (actor.actorKind !== 'human') {
          return this.sendJson(res, 403, { error: '只有操作者可以改派任务或更新写目录' });
        }
        if (body.allowWrite !== undefined &&
            (!Array.isArray(body.allowWrite) || !body.allowWrite.every((dir: unknown) => typeof dir === 'string' && dir.trim()))) {
          return this.sendJson(res, 400, { error: '授权写目录必须是一组非空路径' });
        }
        const beforeTask = this.studio.getTask(tid);
        const task = this.studio.reassignTask({
          roomId: rid,
          taskId: tid,
          ownerRunId: body.ownerRunId ? String(body.ownerRunId) : undefined,
          reviewerRunId: body.reviewerRunId ? String(body.reviewerRunId) : undefined,
          allowWrite: Array.isArray(body.allowWrite) ? body.allowWrite.map((d: unknown) => String(d)) : undefined,
          actorLabel: actor.actorKind === 'human' ? '你（操作者）' : actor.actorId,
        });
        // 若任务已在待独立验收阶段且更换了验收人，自动补发复核接力给新验收人
        if (
          task.currentStep === 'integration_review' &&
          task.latestHandoff &&
          task.reviewerRunId &&
          task.reviewerRunId !== beforeTask?.reviewerRunId
        ) {
          const roomObj = this.rooms.getRoom(rid);
          const newReviewer = roomObj?.participants.find((p) => p.runId === task.reviewerRunId);
          if (newReviewer && newReviewer.tool && newReviewer.tool !== 'dsh' && newReviewer.tool !== 'workbuddy') {
            const h = task.latestHandoff;
            this.enqueueRoomRelay({
              roomId: rid,
              groupId: task.groupId,
              taskId: task.taskId,
              fromRunId: 'human',
              fromLabel: actor.actorKind === 'human' ? '你（操作者）' : actor.actorId,
              toRunId: newReviewer.runId,
              kind: 'mention_review',
              idempotencyKey: `human_reassign_review:${task.taskId}:${task.revision}:v${h.handoffRev}`,
              content: `操作者已将任务卡 ${task.taskId}「${task.title}」独立验收人调整为你，请复核 V${h.handoffRev} 交付物（严禁自审）：\n- 相对路径：${h.relPath}\n- SHA-256：${h.contentHash}\n- 摘要：${h.summary ?? '见交付文档'}\n核验后请调用 studio_review_task 或在群内提交评审结论。`,
              actorKind: 'human',
            });
          }
        }
        return this.sendJson(res, 200, { ok: true, task });
      }

      const studioTaskWorkBuddyStageMatch = url.pathname.match(
        /^\/api\/rooms\/([^/]+)\/studio\/tasks\/([^/]+)\/workbuddy-stage$/
      );
      if (method === 'POST' && studioTaskWorkBuddyStageMatch) {
        const actor = this.resolveWriteActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证或缺少 CSRF 令牌' });
        if (actor.actorKind !== 'human') {
          return this.sendJson(res, 403, { error: '仅人类操作者可切换 WorkBuddy 能力阶段' });
        }
        const rid = decodeURIComponent(studioTaskWorkBuddyStageMatch[1]!);
        const tid = decodeURIComponent(studioTaskWorkBuddyStageMatch[2]!);
        const body = await this.readJsonBody(req);
        const stageRaw = String(body.stage ?? 'readonly_review');
        const stage: WorkBuddyAccessStage =
          stageRaw === 'semi_auto_manual_cwd' || stageRaw === 'isolated_auto' ? stageRaw : 'readonly_review';
        const verifiedEvidence =
          body.verifiedIsolationEvidence && typeof body.verifiedIsolationEvidence === 'object'
            ? (body.verifiedIsolationEvidence as {
                cliAuthPassed?: boolean;
                cwdEnforced?: boolean;
                primaryUntouchedVerified?: boolean;
                workspaceWriteVerified?: boolean;
              })
            : undefined;
        const task = this.studio.setWorkBuddyTaskStage({
          roomId: rid,
          taskId: tid,
          stage,
          actorLabel: String(body.actorLabel ?? '你（操作者）'),
          isHuman: true,
          verifiedIsolationEvidence: verifiedEvidence,
        });
        return this.sendJson(res, 200, { ok: true, task });
      }

      const studioTaskWorktreePrepareMatch = url.pathname.match(
        /^\/api\/rooms\/([^/]+)\/studio\/tasks\/([^/]+)\/worktree\/prepare$/
      );
      if (method === 'POST' && studioTaskWorktreePrepareMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioTaskWorktreePrepareMatch[1]!);
        const tid = decodeURIComponent(studioTaskWorktreePrepareMatch[2]!);
        const body = await this.readJsonBody(req);
        const task = this.studio.getTask(tid);
        if (!task || task.roomId !== rid) return this.sendJson(res, 404, { error: `任务卡 ${tid} 不存在` });
        if (task.ownerTool === 'workbuddy' && (task.authScope.workbuddyStage ?? 'readonly_review') === 'readonly_review') {
          return this.sendJson(res, 400, {
            error: 'WorkBuddy 当前处于阶段 1（只读评审），禁止创建或绑定可写 Worktree；请先由人工切至阶段 2（半自动切目录）',
          });
        }
        const room = this.rooms.getRoom(rid);
        const owner = room?.participants.find((p) => p.runId === task.ownerRunId);
        const nodeId = String(body.nodeId ?? task.ownerNodeId ?? owner?.nodeId ?? '').trim();
        const repoPath = String(body.repoPath ?? task.worktree?.repoPath ?? owner?.cwd ?? '').trim();
        if (!nodeId) return this.sendJson(res, 400, { error: '缺少执行节点 ID，无法创建 Worktree' });
        if (!repoPath) return this.sendJson(res, 400, { error: '缺少 Git 仓库目录 (repoPath)，无法创建 Worktree' });

        // 返工/已有绑定 Worktree 自动走 reuse 模式，严禁用 -B 冲掉原分支
        const shouldReuse =
          body.mode === 'reuse' ||
          Boolean(
            task.worktree &&
              (task.worktree.state === 'rework_reused' ||
                task.rejectCount > 0 ||
                (task.worktree.state === 'active' && existsSync(task.worktree.worktreePath)))
          );
        const mode: 'create' | 'reuse' = shouldReuse ? 'reuse' : 'create';
        const slug = `wt-${task.groupId}-${task.taskId.slice(-6)}`;
        const worktreePath = shouldReuse && task.worktree?.worktreePath
          ? task.worktree.worktreePath
          : String(body.worktreePath ?? task.authScope.worktreePath ?? join(repoPath, '.worktrees', slug)).trim();
        const branch = shouldReuse && task.worktree?.branch
          ? task.worktree.branch
          : String(body.branch ?? task.authScope.branch ?? `studio/${slug}`).trim();
        const baseRef = String(body.baseRef ?? 'HEAD').trim() || 'HEAD';

        const rpcRes = (await this.callNodeRpc(
          nodeId,
          'worktree.prepare',
          {
            repoPath,
            worktreePath,
            branch,
            baseRef,
            mode,
            expectedBaseSha: task.worktree?.baseSha,
            taskId: task.taskId,
            leaseKey: task.taskId,
          },
          30_000
        )) as {
          baseSha: string;
          headSha?: string;
          worktreePath: string;
          branch: string;
          portBase: number;
          reused?: boolean;
          primaryBaseline?: PrimaryRepoBaseline;
        };

        const updated = this.studio.bindTaskWorktree({
          roomId: rid,
          taskId: tid,
          repoPath,
          worktreePath: rpcRes.worktreePath,
          branch: rpcRes.branch,
          baseSha: rpcRes.baseSha,
          headSha: rpcRes.headSha ?? rpcRes.baseSha,
          portBase: rpcRes.portBase,
          reused: Boolean(rpcRes.reused),
          primaryBaseline: rpcRes.primaryBaseline,
          actorLabel: String(body.actorLabel ?? (actor.actorKind === 'human' ? '你（操作者）' : actor.actorId)),
        });
        return this.sendJson(res, 200, { ok: true, task: updated, worktree: rpcRes });
      }

      const studioTaskWorktreeDiffMatch = url.pathname.match(
        /^\/api\/rooms\/([^/]+)\/studio\/tasks\/([^/]+)\/worktree\/diff$/
      );
      if (method === 'GET' && studioTaskWorktreeDiffMatch) {
        const actor = this.resolveReadActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioTaskWorktreeDiffMatch[1]!);
        const tid = decodeURIComponent(studioTaskWorktreeDiffMatch[2]!);
        const task = this.studio.getTask(tid);
        if (!task || task.roomId !== rid) return this.sendJson(res, 404, { error: `任务卡 ${tid} 不存在` });
        if (!task.worktree) return this.sendJson(res, 400, { error: '该任务尚未绑定独立 Worktree，请先点击「准备 Worktree」' });
        const room = this.rooms.getRoom(rid);
        const owner = room?.participants.find((p) => p.runId === task.ownerRunId);
        const nodeId = task.ownerNodeId || owner?.nodeId || '';
        const maxDiffChars = Number(url.searchParams.get('maxChars') ?? 24_000);
        const inspection = (await this.callNodeRpc(
          nodeId,
          'worktree.inspect',
          {
            worktreePath: task.worktree.worktreePath,
            baseSha: task.worktree.baseSha,
            maxDiffChars: Number.isFinite(maxDiffChars) ? maxDiffChars : 24_000,
          },
          20_000
        )) as WorktreeInspectResult;
        const updated = this.studio.recordTaskWorktreeInspection({
          roomId: rid,
          taskId: tid,
          inspection,
        });
        const conflicts = this.studio.computeGroupFileConflicts(rid, task.groupId).get(task.taskId) ?? [];
        return this.sendJson(res, 200, { ok: true, inspection, conflicts, task: updated });
      }

      const studioTaskWorktreeVerifyPrimaryMatch = url.pathname.match(
        /^\/api\/rooms\/([^/]+)\/studio\/tasks\/([^/]+)\/worktree\/verify-primary$/
      );
      if (method === 'POST' && studioTaskWorktreeVerifyPrimaryMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioTaskWorktreeVerifyPrimaryMatch[1]!);
        const tid = decodeURIComponent(studioTaskWorktreeVerifyPrimaryMatch[2]!);
        const body = await this.readJsonBody(req);
        const task = this.studio.getTask(tid);
        if (!task || task.roomId !== rid) return this.sendJson(res, 404, { error: `任务卡 ${tid} 不存在` });
        if (!task.worktree?.primaryBaseline) {
          return this.sendJson(res, 400, { error: '该任务尚未采集主仓 SHA-256 基线，请先准备独立 Worktree' });
        }
        const room = this.rooms.getRoom(rid);
        const owner = room?.participants.find((p) => p.runId === task.ownerRunId);
        const nodeId = task.ownerNodeId || owner?.nodeId || '';
        const check = (await this.callNodeRpc(
          nodeId,
          'worktree.verifyPrimary',
          {
            repoPath: task.worktree.repoPath,
            baseline: task.worktree.primaryBaseline,
          },
          20_000
        )) as PrimaryRepoVerifyResult;
        const updated = this.studio.recordTaskPrimaryCheck({
          roomId: rid,
          taskId: tid,
          check,
          actorLabel: String(body.actorLabel ?? (actor.actorKind === 'human' ? '你（操作者）' : actor.actorId)),
        });
        return this.sendJson(res, 200, { ok: check.ok, check, task: updated });
      }

      const studioTaskWorktreeMergeMatch = url.pathname.match(
        /^\/api\/rooms\/([^/]+)\/studio\/tasks\/([^/]+)\/worktree\/merge$/
      );
      if (method === 'POST' && studioTaskWorktreeMergeMatch) {
        const actor = this.resolveWriteActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证或缺少 CSRF 令牌' });
        if (actor.actorKind !== 'human') {
          return this.sendJson(res, 403, { error: '仅人类操作者可触发可信串行安全合并出口' });
        }
        const rid = decodeURIComponent(studioTaskWorktreeMergeMatch[1]!);
        const tid = decodeURIComponent(studioTaskWorktreeMergeMatch[2]!);
        const body = await this.readJsonBody(req);
        const task = this.studio.getTask(tid);
        if (!task || task.roomId !== rid) return this.sendJson(res, 404, { error: `任务卡 ${tid} 不存在` });
        if (!task.worktree) return this.sendJson(res, 400, { error: '该任务尚未绑定独立 Worktree，无法执行合并' });
        const room = this.rooms.getRoom(rid);
        const owner = room?.participants.find((p) => p.runId === task.ownerRunId);
        const nodeId = task.ownerNodeId || owner?.nodeId || '';
        // 合并前先做一次主仓 SHA-256 防串写核查（fail-closed，绝不覆盖人工现场）
        if (body.skipPrimaryCheck !== true && task.worktree.primaryBaseline) {
          const check = (await this.callNodeRpc(
            nodeId,
            'worktree.verifyPrimary',
            { repoPath: task.worktree.repoPath, baseline: task.worktree.primaryBaseline },
            20_000
          )) as PrimaryRepoVerifyResult;
          this.studio.recordTaskPrimaryCheck({
            roomId: rid,
            taskId: tid,
            check,
            actorLabel: String(body.actorLabel ?? '你（操作者）'),
          });
          if (!check.ok) {
            return this.sendJson(res, 409, {
              ok: false,
              error: `合并已中止：主仓相对开工基线存在未授权变动（${check.reason ?? '请先人工核查主仓'}）`,
              check,
            });
          }
        }
        const targetBranch = String(body.targetBranch ?? task.worktree.primaryBaseline?.branch ?? 'main').trim();
        const targetOldSha = String(body.targetOldSha ?? task.worktree.primaryBaseline?.headSha ?? task.worktree.baseSha).trim();
        const candidateSha = body.candidateSha ? String(body.candidateSha).trim() : '';
        const merged = (await this.callNodeRpc(
          nodeId,
          'worktree.mergeCandidate',
          {
            repoPath: task.worktree.repoPath,
            worktreePath: task.worktree.worktreePath,
            branch: task.worktree.branch,
            targetBranch,
            targetOldSha,
            candidateSha,
          },
          30_000
        )) as { ok: true; mergedSha: string; deliveryMode: 'updated_ref' | 'checked_out_handoff' } | { ok: false; error: string };
        if (!merged.ok) {
          return this.sendJson(res, 409, { ok: false, error: merged.error });
        }
        const updated = this.studio.recordTaskWorktreeMerge({
          roomId: rid,
          taskId: tid,
          mergedSha: merged.mergedSha,
          deliveryMode: merged.deliveryMode,
          targetBranch,
          actorLabel: String(body.actorLabel ?? '你（操作者）'),
        });
        return this.sendJson(res, 200, { ok: true, merged, task: updated });
      }

      const studioTaskDeliverMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/tasks\/([^/]+)\/deliver$/);
      if (method === 'POST' && studioTaskDeliverMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioTaskDeliverMatch[1]!);
        const tid = decodeURIComponent(studioTaskDeliverMatch[2]!);
        const body = await this.readJsonBody(req);
        const enforceApprovedRole = actor.actorKind !== 'human' || Boolean(body.enforceApprovedRole);

        // 若任务已绑定独立 Worktree 且执行节点在线，交付前自动调用 NodeRunner 执行 Diff/敏感文件扫描 + 主仓 SHA-256 基线复核
        let worktreeInspection: WorktreeInspectResult | undefined;
        let primaryCheck: PrimaryRepoVerifyResult | undefined;
        const existingTask = this.studio.getTask(tid);
        if (
          existingTask &&
          existingTask.roomId === rid &&
          existingTask.worktree &&
          (existingTask.worktree.state === 'active' ||
            existingTask.worktree.state === 'rework_reused' ||
            existingTask.worktree.state === 'primary_tampered')
        ) {
          const roomNow = this.rooms.getRoom(rid);
          const ownerSeat = roomNow?.participants.find((p) => p.runId === existingTask.ownerRunId);
          const nodeId = existingTask.ownerNodeId || ownerSeat?.nodeId || '';
          if (nodeId && this.connectedNodes.has(nodeId)) {
            worktreeInspection = (await this.callNodeRpc(
              nodeId,
              'worktree.inspect',
              {
                worktreePath: existingTask.worktree.worktreePath,
                baseSha: existingTask.worktree.baseSha,
              },
              20_000
            )) as WorktreeInspectResult;
            if (existingTask.worktree.primaryBaseline) {
              primaryCheck = (await this.callNodeRpc(
                nodeId,
                'worktree.verifyPrimary',
                {
                  repoPath: existingTask.worktree.repoPath,
                  baseline: existingTask.worktree.primaryBaseline,
                },
                20_000
              )) as PrimaryRepoVerifyResult;
            }
          }
        }

        const out = this.studio.deliverTask({
          roomId: rid,
          taskId: tid,
          actorRunId: body.actorRunId ? String(body.actorRunId) : actor.actorId,
          actorLabel: String(body.actorLabel ?? (actor.actorKind === 'human' ? '你（操作者）' : actor.actorId)),
          cwd: String(body.cwd ?? ''),
          relPath: String(body.relPath ?? ''),
          contentHash: body.contentHash ? String(body.contentHash) : undefined,
          gitSha: body.gitSha ? String(body.gitSha) : worktreeInspection?.headSha,
          summary: body.summary ? String(body.summary) : undefined,
          dependsOn: Array.isArray(body.dependsOn) ? (body.dependsOn as Parameters<StudioEngine['deliverTask']>[0]['dependsOn']) : undefined,
          worktreePath: body.worktreePath ? String(body.worktreePath) : undefined,
          branch: body.branch ? String(body.branch) : undefined,
          submitForReview: body.submitForReview === undefined ? true : Boolean(body.submitForReview),
          expectedHandoffRev: typeof body.expectedHandoffRev === 'number' ? body.expectedHandoffRev : undefined,
          enforceApprovedRole,
          dataCheck: body.dataCheck && typeof body.dataCheck === 'object' ? (body.dataCheck as Parameters<StudioEngine['deliverTask']>[0]['dataCheck']) : undefined,
          worktreeInspection,
          primaryCheck,
        });
        // 交件提审成功后自动在原群 @独立评审人（禁止自审、按忙闲排队、幂等防重；仅对主动投递通道入队，DSH/WB 记群提示）
        let reviewRelay: RoomRelayRecord | undefined;
        if (
          !out.approvalId &&
          out.task.currentStep === 'integration_review' &&
          out.task.reviewerRunId &&
          out.task.reviewerRunId !== out.task.ownerRunId &&
          body.autoNotifyReviewer !== false
        ) {
          const roomNow = this.rooms.getRoom(rid);
          const reviewerSeat = roomNow?.participants.find((p) => p.runId === out.task.reviewerRunId);
          if (reviewerSeat && reviewerSeat.tool && reviewerSeat.tool !== 'dsh' && reviewerSeat.tool !== 'workbuddy') {
            const art = out.task.latestHandoff;
            const relayRes = this.enqueueRoomRelay({
              roomId: rid,
              groupId: out.task.groupId,
              taskId: out.task.taskId,
              fromRunId: out.task.ownerRunId,
              fromLabel: out.task.ownerLabel,
              toRunId: reviewerSeat.runId,
              kind: 'mention_review',
              idempotencyKey: `auto_review:${out.task.groupId}:${out.task.taskId}:v${out.task.handoffRev}`,
              content: [
                `已提交任务卡 ${out.task.taskId}「${out.task.title}」V${out.task.handoffRev} 交付物，请独立复核（严禁自审）：`,
                formatStudioTaskOwnerOverride(out.task),
                art ? `- 相对路径：${art.relPath}` : '',
                art ? `- SHA-256：${art.contentHash}` : '',
                art?.summary ? `- 改动摘要：${art.summary}` : '',
                '核验后请调用 studio_review_task 或在群内提交评审结论。',
              ]
                .filter(Boolean)
                .join('\n'),
              actorKind: 'human',
            });
            if (relayRes.ok) reviewRelay = relayRes.relay;
          }
        }
        return this.sendJson(res, 200, { ok: !out.approvalId, ...out, reviewRelay });
      }

      const studioTaskReqIntMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/tasks\/([^/]+)\/request-integration$/);
      if (method === 'POST' && studioTaskReqIntMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioTaskReqIntMatch[1]!);
        const tid = decodeURIComponent(studioTaskReqIntMatch[2]!);
        const body = await this.readJsonBody(req);
        const out = this.studio.requestIntegration({
          roomId: rid,
          taskId: tid,
          actorLabel: String(body.actorLabel ?? (actor.actorKind === 'human' ? '你（操作者）' : actor.actorId)),
        });
        return this.sendJson(res, 200, { ok: true, ...out });
      }

      const studioTaskRequestsMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/tasks\/([^/]+)\/requests$/);
      if (method === 'POST' && studioTaskRequestsMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioTaskRequestsMatch[1]!);
        const tid = decodeURIComponent(studioTaskRequestsMatch[2]!);
        const body = await this.readJsonBody(req);
        const out = this.studio.createRequest({
          roomId: rid,
          taskId: tid,
          kind: body.kind === 'artifact_request' ? 'artifact_request' : 'question',
          fromRunId: String(body.fromRunId ?? actor.actorId),
          fromLabel: String(body.fromLabel ?? (actor.actorKind === 'human' ? '你（操作者）' : actor.actorId)),
          toRunId: String(body.toRunId ?? ''),
          toLabel: String(body.toLabel ?? '搭档'),
          need: String(body.need ?? ''),
          expectedForm: body.expectedForm ? String(body.expectedForm) : undefined,
          neededBy: typeof body.neededBy === 'number' ? body.neededBy : undefined,
          neededAtStep: body.neededAtStep === 'developing' ? 'developing' : 'integration_review',
          required: body.required === undefined ? true : Boolean(body.required),
          supersedesRequestId: body.supersedesRequestId ? String(body.supersedesRequestId) : undefined,
        });
        return this.sendJson(res, 200, { ok: true, ...out });
      }

      const studioTaskReqRespMatch = url.pathname.match(
        /^\/api\/rooms\/([^/]+)\/studio\/tasks\/([^/]+)\/requests\/([^/]+)\/respond$/
      );
      if (method === 'POST' && studioTaskReqRespMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioTaskReqRespMatch[1]!);
        const tid = decodeURIComponent(studioTaskReqRespMatch[2]!);
        const reqId = decodeURIComponent(studioTaskReqRespMatch[3]!);
        const body = await this.readJsonBody(req);
        const out = this.studio.respondRequest({
          roomId: rid,
          taskId: tid,
          requestId: reqId,
          actorRunId: String(body.actorRunId ?? actor.actorId),
          actorLabel: String(body.actorLabel ?? (actor.actorKind === 'human' ? '你（操作者）' : actor.actorId)),
          answerText: body.answerText ? String(body.answerText) : undefined,
          cwd: body.cwd ? String(body.cwd) : undefined,
          relPath: body.relPath ? String(body.relPath) : undefined,
          contentHash: body.contentHash ? String(body.contentHash) : undefined,
          handoffRev: typeof body.handoffRev === 'number' ? body.handoffRev : undefined,
          upstreamTaskId: body.upstreamTaskId ? String(body.upstreamTaskId) : undefined,
          reject: Boolean(body.reject),
          rejectReason: body.rejectReason ? String(body.rejectReason) : undefined,
          sensitiveData: Boolean(body.sensitiveData),
        });
        return this.sendJson(res, 200, { ok: true, ...out });
      }

      const studioTaskReviewMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/tasks\/([^/]+)\/review$/);
      if (method === 'POST' && studioTaskReviewMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioTaskReviewMatch[1]!);
        const tid = decodeURIComponent(studioTaskReviewMatch[2]!);
        const body = await this.readJsonBody(req);
        if (!body || !Number.isSafeInteger(body.handoffRev) || Number(body.handoffRev) < 1 ||
            (body.verdict !== 'approved' && body.verdict !== 'rejected')) {
          return this.sendJson(res, 400, { error: '验收必须明确提交交付版本和通过或退回的结论' });
        }
        const task = this.studio.getTask(tid);
        if (!task || task.roomId !== rid) return this.sendJson(res, 404, { error: '任务卡不存在' });
        if (task.handoffRev !== body.handoffRev) {
          return this.sendJson(res, 409, { error: '评审版本不匹配，请刷新后核对当前交付' });
        }
        if (body.expectedTaskRevision !== undefined && typeof body.expectedTaskRevision !== 'number') {
          return this.sendJson(res, 400, { error: '任务版本必须是数字' });
        }
        if (!this.studio.canReviewTaskRevision(task, body.verdict, body.expectedTaskRevision)) {
          return this.sendJson(res, 409, { error: '交付已更新或已有验收结论，请刷新核对' });
        }
        if (body.reviewerRunId === task.ownerRunId) return this.sendJson(res, 403, { error: '禁止自审' });
        const human = actor.actorKind === 'human';
        const enforceApprovedRole = !human || Boolean(body.enforceApprovedRole);
        const out = this.studio.reviewTask({
          roomId: rid,
          taskId: tid,
          handoffRev: Number(body.handoffRev),
          expectedTaskRevision: typeof body.expectedTaskRevision === 'number' ? body.expectedTaskRevision : undefined,
          reviewerRunId: human ? actor.actorId : String(body.reviewerRunId ?? actor.actorId),
          reviewerLabel: human ? '你（操作者）' : String(body.reviewerLabel ?? actor.actorId),
          verdict: body.verdict,
          reproSteps: body.reproSteps ? String(body.reproSteps) : undefined,
          comment: body.comment ? String(body.comment) : undefined,
          enforceApprovedRole,
        });
        let integrationRelay: RoomRelayRecord | undefined;
        let reworkRelay: RoomRelayRecord | undefined;
        let stopLossBrainRequest: RoomBrainRequestRecord | undefined;
        if (!out.staleArchived && out.review.verdict === 'approved') {
          this.resumePlanDispatches();
          const grp = this.studio.getGroup(out.task.groupId);
          const closure = this.studio.evaluateGroupClosure(out.task.groupId);
          if (grp && grp.status === 'active' && closure.ready && body.autoNotifyIntegration !== false) {
            const integratorTarget = this.rooms.getRoom(rid)?.participants.find((p) => p.runId === grp.integratorRunId);
            if (integratorTarget && integratorTarget.tool && integratorTarget.tool !== 'dsh' && integratorTarget.tool !== 'workbuddy') {
              const intRes = this.enqueueRoomRelay({
                roomId: rid,
                groupId: grp.groupId,
                fromRunId: out.review.reviewerRunId,
                fromLabel: out.review.reviewerLabel,
                toRunId: integratorTarget.runId,
                kind: 'mention_review',
                idempotencyKey: `auto_integrate:${grp.groupId}:${closure.comboDigest}`,
                content: `工作室「${grp.title}」全部任务卡已通过独立互审且依赖闭包一致（comboDigest=${closure.comboDigest.slice(0, 12)}），请执行组合联测并调用 studio_run_integration 完成结案。`,
                actorKind: 'human',
              });
              if (intRes.ok) integrationRelay = intRes.relay;
            }
          }
        } else if (!out.staleArchived && out.review.verdict === 'rejected' && body.autoNotifyOwner !== false) {
          // 确定性 0-Token 退回闭环 + 2 次止损触发 DSH Flash 主脑自动调解（选项 A：第 1 次自动调解复工，第 3 次仍败才升级人类）
          if (out.task.stopLoss?.status === 'internal_paused') {
            const prevMediationRow = this.db.db
              .prepare(
                `SELECT COUNT(*) AS n FROM room_brain_requests WHERE room_id = ? AND task_id = ? AND trigger_kind = 'stop_loss_mediate'`
              )
              .get(rid, out.task.taskId) as { n?: number } | undefined;
            const prevMediations = Number(prevMediationRow?.n ?? 0);
            if (prevMediations === 0) {
              const med = this.enqueueRoomBrainRequest({
                roomId: rid,
                triggerKind: 'stop_loss_mediate',
                taskId: out.task.taskId,
                causedBy: out.review.reviewId,
              });
              stopLossBrainRequest = med.request;
            } else {
              // 主脑已调解过 1 次，第 3 次仍未通过 -> 明确升级人类拍板，绝不静默干等或死循环
              out.task = this.studio.resolveTaskStopLoss({
                roomId: rid,
                taskId: out.task.taskId,
                action: 'escalate_human',
                actorRunId: 'brain',
                actorLabel: '🧠 主脑 · DSH Flash',
                isMasterBrain: true,
                escalationCategory: 'acceptance_criteria',
                escalationReason: `主脑已自动调解 1 次，但 V${out.review.handoffRev} 第 ${out.task.rejectCount} 次复核仍被退回：${out.review.reproSteps || '请拍板最终验收标准'}`,
              });
              this.rooms.upsertDecisionCard({
                roomId: rid,
                taskId: out.task.taskId,
                source: 'stop_loss',
                title: `任务卡「${out.task.title}」多次退回待拍板`,
                summary: `主脑已调解 1 次，但 V${out.review.handoffRev} 第 ${out.task.rejectCount} 次复核仍被退回：${out.review.reproSteps || '请拍板最终验收口径'}`,
                options: [
                  { id: 'A', label: '放宽口径认可当前交付物并推进整合', pros: '最快结案', cons: '部分复核项延后' },
                  { id: 'B', label: '坚持当前验收标准并指明必改项再返工', pros: '质量闭环', cons: '增加一轮返工耗时', recommended: true },
                  { id: 'C', label: '改派其他成员接手或更换独立验收人', pros: '打破僵局', cons: '需交接上下文' },
                ],
                createdBy: '🧠 主脑 · DSH Flash',
              });
            }
          } else {
            const ownerSeat = this.rooms.getRoom(rid)?.participants.find((p) => p.runId === out.task.ownerRunId);
            if (ownerSeat && ownerSeat.tool && ownerSeat.tool !== 'dsh' && ownerSeat.tool !== 'workbuddy' && ownerSeat.tool !== 'chatgpt') {
              const reworkRes = this.enqueueRoomRelay({
                roomId: rid,
                groupId: out.task.groupId,
                taskId: out.task.taskId,
                fromRunId: out.review.reviewerRunId,
                fromLabel: out.review.reviewerLabel,
                toRunId: ownerSeat.runId,
                kind: 'mention_review',
                idempotencyKey: `auto_rework:${out.task.groupId}:${out.task.taskId}:v${out.review.handoffRev}:${out.review.reviewId}`,
                content: [
                  `【评审退回自动唤醒】你的任务卡 ${out.task.taskId}「${out.task.title}」V${out.review.handoffRev} 被 ${out.review.reviewerLabel} 退回修正（累计退回 ${out.task.rejectCount}/${out.task.maxRejects} 次）：`,
                  `- 复现/阻断问题：${out.review.reproSteps || '见下方评审说明'}`,
                  out.review.comment ? `- 评审备注：${out.review.comment}` : '',
                  `请直接在你当前工作区完成修复后，调用 studio_deliver_task 提交 V${out.review.handoffRev + 1} 交付物，系统将自动再次通知 ${out.review.reviewerLabel} 复核。`,
                ]
                  .filter(Boolean)
                  .join('\n'),
                actorKind: 'human',
              });
              if (reworkRes.ok) reworkRelay = reworkRes.relay;
            }
          }
        }
        return this.sendJson(res, 200, { ok: true, ...out, integrationRelay, reworkRelay, stopLossBrainRequest });
      }

      const studioTaskGuardMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/tasks\/([^/]+)\/guard$/);
      if (method === 'POST' && studioTaskGuardMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioTaskGuardMatch[1]!);
        const tid = decodeURIComponent(studioTaskGuardMatch[2]!);
        const body = await this.readJsonBody(req);
        const out = this.studio.guardAction({
          roomId: rid,
          taskId: tid,
          actorId: actor.actorId,
          actionType: body.actionType === 'cmd' ? 'cmd' : 'write',
          targetPath: body.targetPath ? String(body.targetPath) : undefined,
          baseCwd: body.baseCwd ? String(body.baseCwd) : undefined,
          argv: Array.isArray(body.argv) ? body.argv.map(String) : undefined,
        });
        return this.sendJson(res, out.allowed ? 200 : 403, out);
      }

      const studioTaskDispatchMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/tasks\/([^/]+)\/dispatch$/);
      if (method === 'POST' && studioTaskDispatchMatch) {
        const actor = this.resolveWriteActor(req);
        if (!actor || actor.actorKind !== 'human') {
          return this.sendJson(res, 403, { error: '工作室任务卡派单仅限人工操作者触发' });
        }
        const rid = decodeURIComponent(studioTaskDispatchMatch[1]!);
        const tid = decodeURIComponent(studioTaskDispatchMatch[2]!);
        const task = this.studio.getTask(tid);
        if (!task || task.roomId !== rid) return this.sendJson(res, 404, { error: '任务卡不存在' });
        const existingReceipt = this.studio.getDispatchReceipt(task.taskId, task.handoffRev);
        if (existingReceipt && (existingReceipt.status === 'dispatched' || existingReceipt.status === 'completed')) {
          return this.sendJson(res, 200, { ok: true, duplicate: true, receipt: existingReceipt });
        }
        const body = await this.readJsonBody(req);
        const extraNote = body.instruction ? `\n补充说明：${String(body.instruction).trim()}` : '';
        const instruction = [
          `【工作室任务卡 ${task.taskId} · ${task.title}】`,
          `交付物：${task.deliverable}`,
          task.authScope.worktreePath ? `独立 Worktree：${task.authScope.worktreePath} (分支 ${task.authScope.branch ?? 'studio'})` : '',
          task.authScope.allowWrite.length > 0 ? `授权写目录：${task.authScope.allowWrite.join(', ')}` : '',
          task.dependsOn.length > 0
            ? `依赖闭包：${task.dependsOn.map((d) => `${d.label || d.taskId}(V${d.handoffRev}${d.relPath ? `, ${d.relPath}` : ''})`).join('；')}`
            : '',
          `完成后请回复相对路径、内容哈希与改动摘要。${extraNote}`,
        ]
          .filter(Boolean)
          .join('\n');
        const out = this.startRoomDispatch({
          roomId: rid,
          targetRunId: task.ownerRunId,
          instruction,
          dispatchId: `studio_${task.taskId}_v${task.handoffRev}`,
          actor,
        });
        if (!out.ok) {
          return this.sendJson(res, out.statusCode, { error: out.error, turn: out.turn });
        }
        this.studio.recordDispatchReceipt({
          roomId: rid,
          taskId: task.taskId,
          handoffRev: task.handoffRev,
          requestId: body.requestId ? String(body.requestId) : `studio_${task.taskId}_v${task.handoffRev}`,
          status: 'dispatched',
          summary: `已派单给 ${task.ownerLabel}`,
        });
        return this.sendJson(res, 200, { ok: true, duplicate: out.duplicate ?? false, turn: out.turn });
      }

      // 10c-5. 一键派发计划前置体检（组长视角：逐卡标绿/标红，不阻断其他就绪卡）
      const studioTaskCommandScopeMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/tasks\/([^/]+)\/command-scope$/);
      if (method === 'POST' && studioTaskCommandScopeMatch) {
        const actor = this.resolveWriteActor(req);
        if (!actor || actor.actorKind !== 'human') return this.sendJson(res, 403, { error: '本任务命令授权仅限人类操作者明确确认' });
        const body = await this.readJsonBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body) || body.allowSandboxedCommands !== true
          || !Number.isSafeInteger(body.expectedTaskRevision) || Number(body.expectedTaskRevision) < 0
          || typeof body.expectedActivePlanDispatchKey !== 'string' || !body.expectedActivePlanDispatchKey.trim()) {
          return this.sendJson(res, 400, { error: '命令授权确认缺少有效的任务版本或派发批次' });
        }
        const rid = decodeURIComponent(studioTaskCommandScopeMatch[1]!);
        const taskId = decodeURIComponent(studioTaskCommandScopeMatch[2]!);
        const events: EventRecord[] = [];
        try {
          const out = this.db.transaction(() => {
            const task = this.studio.getTask(taskId);
            const active = task?.planDispatches?.find(record => record.idempotencyKey === task.activePlanDispatchKey);
            if (!task || task.roomId !== rid || !active || active.relayId || !['blocked', 'waiting_dependency'].includes(active.status)) {
              throw new CommandHttpError(409, '仅尚未投递的当前受阻任务可以在此确认；已有派发请使用原失败卡核清入口');
            }
            this.studio.approveTaskSandboxedCommandsInTx({ roomId: rid, taskId, actorId: actor.actorId,
              expectedTaskRevision: Number(body.expectedTaskRevision), expectedActivePlanDispatchKey: String(body.expectedActivePlanDispatchKey) }, events);
            const item = this.studio.retryFailedPlanTaskInTx({ roomId: rid, taskId, actorId: actor.actorId,
              onlineNodeIds: new Set(this.connectedNodes.keys()), allowWaitingDependency: true });
            if (item?.status === 'waiting_dependency') return { ok: true, task: this.studio.getTask(taskId), waitingDependency: true };
            if (!item || item.status !== 'queued' || item.mode !== 'direct_exec') throw new CommandHttpError(409, item?.reason ?? '当前任务仍不能派发');
            const enq = this.enqueueRoomRelayInTx({ roomId: rid, taskId, groupId: item.groupId, fromRunId: actor.actorId,
              fromLabel: '你（确认本任务命令权限）', toRunId: item.ownerRunId, kind: 'plan_task', content: item.instruction,
              idempotencyKey: item.idempotencyKey, specDigest: item.specDigest, handoffRev: item.handoffRev, actorKind: 'human' }, events);
            if (!enq.ok || !enq.relay) throw new CommandHttpError(enq.statusCode, enq.error ?? '新批次入队失败');
            return { ok: true, task: this.studio.getTask(taskId), relay: enq.relay, waitingDependency: false };
          });
          this.broadcastEvents(events);
          if (out.relay) void this.drainSeatRelayQueue(rid, out.relay.toRunId);
          return this.sendJson(res, 200, out);
        } catch (err) {
          return this.sendJson(res, err instanceof CommandHttpError ? err.statusCode : 409,
            { error: err instanceof Error ? err.message : '命令授权确认失败' });
        }
      }
      const studioPreflightMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/preflight$/);
      if (method === 'GET' && studioPreflightMatch) {
        const actor = this.resolveReadActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioPreflightMatch[1]!);
        const groupId = url.searchParams.get('groupId') || undefined;
        try {
          const report = this.studio.preflightStudioGroup({
            roomId: rid,
            groupId,
            onlineNodeIds: new Set(this.connectedNodes.keys()),
          });
          return this.sendJson(res, 200, { ok: true, report });
        } catch (err) {
          return this.sendJson(res, 404, { error: err instanceof Error ? err.message : String(err) });
        }
      }

      // 10c-6. 人类一键「下发计划」（同事务原子审批/切执行态/入队，零网络 I/O；提交后再异步启动独立后台调度）
      const candidatesMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/dispatch-candidates$/);
      if (method === 'GET' && candidatesMatch) {
        if (!this.auth.verifyHumanRequest(req, false)) return this.sendJson(res, 403, { error: '仅人工操作者可查看待派草案' });
        const room = this.rooms.getRoom(decodeURIComponent(candidatesMatch[1]!));
        if (!room) return this.sendJson(res, 404, { error: '讨论组不存在' });
        const { roomId, hostTerm, proposalVersion, revision } = room;
        const drafts = this.dispatchCandidates(room).map(d => ({
          draftId: d.draftId, draftDigest: d.draftDigest, title: d.title, hostTerm, proposalVersion,
          tasks: d.tasks.map(({ title, deliverable, ownerLabel, reviewerLabel, acceptanceCriteria }) =>
            ({ title, deliverable, ownerLabel, reviewerLabel, acceptanceCriteria })),
        }));
        return this.sendJson(res, 200, { roomId, revision, hostTerm, proposalVersion, drafts });
      }

      const studioDispatchPlanMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/(dispatch-plan|confirm-dispatch)$/);
      if (method === 'POST' && studioDispatchPlanMatch) {
        const strictConfirmation = studioDispatchPlanMatch[2] === 'confirm-dispatch';
        const actor = strictConfirmation ? this.auth.verifyHumanRequest(req, true) : this.resolveWriteActor(req);
        if (!actor || actor.actorKind !== 'human') {
          return this.sendJson(res, 403, { error: '一键派发计划仅限人类操作者核对分工后点击触发' });
        }
        const rid = decodeURIComponent(studioDispatchPlanMatch[1]!);
        const body = await this.readJsonBody(req);
        if (strictConfirmation && !dispatchConfirmation.safeParse(body).success) {
          return this.sendJson(res, 400, { error: '仅接受本人确认的指定草案、摘要、主持任期及提案和房间版本' });
        }
        if (body.allowLocalCommands !== undefined && typeof body.allowLocalCommands !== 'boolean') return this.sendJson(res, 400, { error: '本地命令确认必须是布尔值' });
        const allowLocalCommands = strictConfirmation ? false : body.allowLocalCommands;
        if (body.taskOverrides !== undefined && (!Array.isArray(body.taskOverrides) || body.taskOverrides.some(o => !o || typeof o !== 'object' || typeof o.draftTaskKey !== 'string' || (o.ownerRunId !== undefined && typeof o.ownerRunId !== 'string')))) return this.sendJson(res, 400, { error: '改派参数不合规' });
        const onlineNodeIds = new Set(this.connectedNodes.keys());
        const events: EventRecord[] = [];
        const txResult = this.db.transaction(() => {
          const room = this.rooms.getRoom(rid);
          if (!room) return { ok: false as const, statusCode: 404, error: '讨论组不存在' };
          if (strictConfirmation && (room.revision !== body.expectedRevision || room.hostTerm !== body.expectedHostTerm ||
              room.proposalVersion !== body.expectedProposalVersion || !this.dispatchCandidates(room).some(d =>
                d.draftId === body.draftId && d.draftDigest === body.expectedDraftDigest))) {
            throw new DecisionConflict('草案或讨论组状态已变，或需在电脑单独核对权限，请重新查看');
          }
          let groupId = body.groupId ? String(body.groupId) : undefined;
          let approvedDraftId: string | undefined;

          if (!groupId) {
            const groups = body.draftId ? [] : this.studio.listGroups(rid).filter(g => !this.rooms.isPreviousStudioProposal(room, g.groupId));
            const existingGroup = groups.find(g => g.status === 'active') ?? groups[0];
            if (existingGroup && !body.draftId) {
              groupId = existingGroup.groupId;
            } else {
              const targetDraftId =
                (body.draftId ? String(body.draftId) : undefined) ??
                this.studio.getRoomDrafts(rid).find((d) => d.status === 'pending_review')?.draftId;
              if (targetDraftId) {
                const draftOut = this.studio.approveDivisionDraftInTx(
                  {
                    roomId: rid,
                    draftId: targetDraftId,
                    approvedBy: actor.actorId,
                    allowLocalCommands: body.draftId ? allowLocalCommands : undefined,
                    expectedHostTerm: typeof body.expectedHostTerm === 'number' ? body.expectedHostTerm : undefined,
                    taskOverrides: Array.isArray(body.taskOverrides)
                      ? (body.taskOverrides as Parameters<StudioEngine['approveDivisionDraft']>[0]['taskOverrides'])
                      : undefined,
                  },
                  events
                );
                if (!draftOut.ok || !draftOut.group) {
                  return { ok: false as const, statusCode: 409, error: draftOut.reason ?? '批准分工草案失败' };
                }
                if (strictConfirmation && draftOut.duplicate) throw new DecisionConflict('该草案已处理，请回读原派发记录');
                groupId = draftOut.group.groupId;
                approvedDraftId = targetDraftId;
              } else {
                const started = this.studio.startStudioGroupInTx({ roomId: rid, actorId: actor.actorId }, events);
                if (!started.group) return { ok: false as const, statusCode: 409, error: started.draft?.blockedReason ?? '请先补充真实任务分工', draft: started.draft };
                groupId = started.group.groupId;
              }
            }
          }

          const historicalReplay = this.rooms.isPreviousStudioProposal(room, groupId) ||
            (room.topicStage === 'delivered' && groupId === room.activeGroupId);
          if (!historicalReplay && isRoomDiscussionFrozen(room) &&
              (room.topicPaused || room.topicWithdrawn || room.topicStage === 'delivered' || groupId !== room.activeGroupId)) {
            return { ok: false as const, statusCode: 409, error: '当前话题状态不允许发起新的执行组' };
          }
          const report = this.studio.preflightStudioGroup({ roomId: rid, groupId, onlineNodeIds });
          if (historicalReplay) {
            return { ok: true as const, statusCode: 200, duplicate: true, groupId: report.groupId,
              roomStatus: room.status, approvedDraftId, report, dispatched: [], queuedByDep: [], manualPickup: [], blocked: [] };
          }
          const approved = this.studio.approveDispatchPlanInTx({
            roomId: rid,
            groupId: report.groupId,
            actorId: actor.actorId,
            onlineNodeIds,
          });
          const roomAfter = this.rooms.enterExecutionModeInTx({
            roomId: rid,
            groupId: report.groupId,
            actorId: actor.actorId,
            events,
          });

          const dispatched: Array<{ taskId: string; relayId?: string; status: string; duplicate?: boolean; toRunId: string }> = [];
          for (const item of approved.items) {
            if (item.status !== 'queued' || item.mode !== 'direct_exec') continue;
            const enq = this.enqueueRoomRelayInTx(
              {
                roomId: item.roomId,
                groupId: item.groupId,
                taskId: item.taskId,
                fromRunId: item.approvedBy,
                fromLabel: '你（一键派发计划）',
                toRunId: item.ownerRunId,
                kind: 'plan_task',
                content: item.instruction,
                idempotencyKey: item.idempotencyKey,
                specDigest: item.specDigest,
                handoffRev: item.handoffRev,
                actorKind: 'human',
              },
              events
            );
            if (enq.ok && enq.relay) {
              dispatched.push({
                taskId: item.taskId,
                relayId: enq.relay.relayId,
                status: enq.relay.status,
                duplicate: enq.duplicate,
                toRunId: item.ownerRunId,
              });
            }
          }

          const queuedByDep = approved.items
            .filter((item) => item.status === 'waiting_dependency')
            .map((item) => ({ taskId: item.taskId, title: item.title, reason: item.reason }));
          const blocked = approved.items
            .filter((item) => item.status === 'blocked' || item.status === 'cancelled')
            .map((item) => ({ taskId: item.taskId, title: item.title, reasons: [item.reason ?? item.status] }));
          const manualPickup = approved.items
            .filter((item) => item.mode === 'manual_pickup' || item.mode === 'dsh_relay')
            .map((item) => ({
              taskId: item.taskId,
              title: item.title,
              ownerLabel: item.ownerLabel,
              note: item.reason ?? '等待桌面原会话取件',
            }));

          events.push(
            this.db.appendEvent({
              roomId: rid,
              kind: 'system.notice',
              body: {
                notice: `已一键下发并进入执行态：${dispatched.length} 项就绪已入队调度，${queuedByDep.length} 项等依赖，${manualPickup.length} 项需手动/DSH 接力，${blocked.length} 项缺条件已标红`,
                studioGroupId: report.groupId,
                roomStatus: roomAfter.status,
              },
              causedBy: actor.actorId,
              ts: Date.now(),
            })
          );

          return {
            ok: true as const,
            statusCode: 200,
            groupId: report.groupId,
            roomStatus: roomAfter.status,
            approvedDraftId,
            report,
            dispatched,
            queuedByDep,
            manualPickup,
            blocked,
          };
        });

        this.broadcastEvents(events);
        if (!txResult.ok) {
          return this.sendJson(res, txResult.statusCode, { error: txResult.error });
        }
        // 事务外异步启动各席位后台串行调度（忙排队、闲直达、独立于员工回合）
        const targetSeats = new Set(txResult.dispatched.map((d) => d.toRunId));
        for (const seatRunId of targetSeats) {
          void this.drainSeatRelayQueue(rid, seatRunId);
        }

        return this.sendJson(res, 200, {
          ok: true,
          duplicate: txResult.duplicate,
          groupId: txResult.groupId,
          roomStatus: txResult.roomStatus,
          approvedDraftId: txResult.approvedDraftId,
          report: txResult.report,
          dispatched: txResult.dispatched.map(({ toRunId: _omit, ...rest }) => rest),
          queuedByDep: txResult.queuedByDep,
          manualPickup: txResult.manualPickup,
          blocked: txResult.blocked,
        });
      }

      // 10c-7. 群内成员互 @ 持久化接力队列（A @B 立即上群、B 忙排队、B 闲单次投递原会话并回挂原消息）
      const roomRelaysMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/relays?$/);
      if (roomRelaysMatch) {
        const rid = decodeURIComponent(roomRelaysMatch[1]!);
        if (method === 'GET') {
          const actor = this.resolveReadActor(req);
          if (!actor) return this.sendJson(res, 401, { error: '未认证' });
          return this.sendJson(res, 200, { ok: true, relays: this.listRoomRelays(rid) });
        }
        if (method === 'POST') {
          const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
          if (!actor) return this.sendJson(res, 401, { error: '未认证或缺少 CSRF 令牌' });
          const body = await this.readJsonBody(req);
          const room = this.rooms.getRoom(rid);
          if (!room) return this.sendJson(res, 404, { error: '讨论组不存在' });
          const toRunId = String(body.toRunId ?? '').trim();
          const content = String(body.content ?? '').trim();
          if (!toRunId || !content) {
            return this.sendJson(res, 400, { error: '需指定目标成员 (toRunId) 与消息内容 (content)' });
          }
          const fromRunId = String(body.fromRunId ?? actor.actorId);
          const fromParticipant = room.participants.find((p) => p.runId === fromRunId);
          const fromLabel =
            body.fromLabel
              ? String(body.fromLabel)
              : fromParticipant?.roleLabel ?? (actor.actorKind === 'human' ? '你（操作者）' : actor.actorId);
          const kindRaw = String(body.kind ?? 'mention_qa');
          const kind: RoomRelayKind =
            kindRaw === 'plan_task' || kindRaw === 'mention_handoff' || kindRaw === 'mention_review'
              ? kindRaw
              : 'mention_qa';
          const out = this.enqueueRoomRelay({
            roomId: rid,
            groupId: body.groupId ? String(body.groupId) : undefined,
            taskId: body.taskId ? String(body.taskId) : undefined,
            fromRunId,
            fromLabel,
            toRunId,
            kind,
            content,
            threadRootTurnId: body.threadRootTurnId ? String(body.threadRootTurnId) : undefined,
            idempotencyKey: body.idempotencyKey ? String(body.idempotencyKey) : undefined,
            maxDepth: typeof body.maxDepth === 'number' ? body.maxDepth : undefined,
            requiresScopeChange: Boolean(body.requiresScopeChange),
            actorKind: actor.actorKind,
          });
          return this.sendJson(res, out.statusCode, out);
        }
      }

      // 10c-7b. 超时/待核对队列只读对账与人工核清解阻（绝不重发旧单，保留审计，核清后放行后续队列）
      const roomRelayReconcileMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/relays\/([^/]+)\/reconcile$/);
      if (method === 'POST' && roomRelayReconcileMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证或缺少 CSRF 令牌' });
        const rid = decodeURIComponent(roomRelayReconcileMatch[1]!);
        const relayId = decodeURIComponent(roomRelayReconcileMatch[2]!);
        const body = await this.readJsonBody(req);
        const out = await this.reconcileRelay(rid, relayId, body.autoComplete !== false);
        return this.sendJson(res, out.statusCode, out);
      }

      const roomRelayResolveMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/relays\/([^/]+)\/resolve$/);
      if (method === 'POST' && roomRelayResolveMatch) {
        const actor = this.resolveWriteActor(req);
        if (!actor || actor.actorKind !== 'human') {
          return this.sendJson(res, 403, { error: '人工核清待核对队列仅限人类操作者确认' });
        }
        const rid = decodeURIComponent(roomRelayResolveMatch[1]!);
        const relayId = decodeURIComponent(roomRelayResolveMatch[2]!);
        const body = await this.readJsonBody(req);
        const actionRaw = String(body.action ?? 'mark_failed');
        const action =
          actionRaw === 'mark_completed' || actionRaw === 'mark_cancelled' ? actionRaw : 'mark_failed';
        // 若未附带探针结论且目标在本机，先做一次只读对账作为审计上下文（不修改状态、不重发）
        let probe: import('@cockpit/contracts').RoomRelayReconciliationResult | undefined;
        const existingRow = this.relays.row(relayId);
        if (existingRow && String(existingRow.room_id) === rid) {
          const rRec = mapRelayRow(existingRow);
          probe = rRec.reconciliation;
          if (!probe && (!rRec.targetNodeId || rRec.targetNodeId === (process.env.COCKPIT_LOCAL_NODE_ID ?? 'local-win11'))) {
            probe = reconcileLocalRelayReceipt(rRec, {
              antigravityReceiptsDir: this.antigravityReceiptsDir,
              codexSessionsDir: this.codexSessionsDir,
            });
          }
        }
        const out = this.relays.resolve({
          roomId: rid,
          relayId,
          action,
          reason: String(body.reason ?? ''),
          confirmSandboxRestored: body.confirmSandboxRestored === true,
          sandboxRestoreReason: typeof body.sandboxRestoreReason === 'string' ? body.sandboxRestoreReason : undefined,
          replyText: typeof body.replyText === 'string' ? body.replyText : undefined,
          actorId: actor.actorId,
          actorLabel: '你（操作者）',
          probe,
        });
        if (out.ok && out.releasedToRunId) {
          void this.drainSeatRelayQueue(rid, out.releasedToRunId);
          void this.resumeRelayQueues();
        }
        return this.sendJson(res, out.statusCode, { ...out, drained: Boolean(out.ok && out.releasedToRunId) });
      }

      // 10c-7c. 已失败/已撤销协作单人工显式以新批次重派（完整保留旧失败记录，签发新请求号入队）
      const roomRelayRetryMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/relays\/([^/]+)\/retry$/);
      if (method === 'POST' && roomRelayRetryMatch) {
        const actor = this.resolveWriteActor(req);
        if (!actor || actor.actorKind !== 'human') {
          return this.sendJson(res, 403, { error: '以新批次重派仅限人类操作者触发' });
        }
        const body = await this.readJsonBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) return this.sendJson(res, 400, { error: '重派参数必须是 JSON 对象' });
        const scopeApproval = body.commandScopeApproval as Record<string, unknown> | undefined;
        if (body.commandScopeApproval !== undefined && (!scopeApproval || typeof scopeApproval !== 'object'
          || Array.isArray(scopeApproval) || scopeApproval.allowSandboxedCommands !== true
          || !Number.isSafeInteger(scopeApproval.expectedTaskRevision) || Number(scopeApproval.expectedTaskRevision) < 0
          || typeof scopeApproval.expectedActivePlanDispatchKey !== 'string' || !scopeApproval.expectedActivePlanDispatchKey.trim())) {
          return this.sendJson(res, 400, { error: '本任务命令授权确认缺少有效的任务版本或派发批次' });
        }
        const rid = decodeURIComponent(roomRelayRetryMatch[1]!);
        const relayId = decodeURIComponent(roomRelayRetryMatch[2]!);
        const existingRow = this.relays.row(relayId);
        if (!existingRow || String(existingRow.room_id) !== rid) {
          return this.sendJson(res, 404, { error: '原派发请求不存在' });
        }
        const oldRelay = mapRelayRow(existingRow);
        if (oldRelay.status !== 'failed' && oldRelay.status !== 'cancelled') {
          return this.sendJson(res, 409, {
            error: `当前请求处于 ${oldRelay.status}，仅已失败或已撤销的记录可以新批次重新派发`,
          });
        }
        try {
          if (oldRelay.kind === 'plan_task' && oldRelay.taskId) {
            const txOut = this.retryFailedPlanRelay(oldRelay, actor.actorId, '????????', scopeApproval);
            if (!txOut.ok) {
              return this.sendJson(res, txOut.statusCode, { error: txOut.error });
            }
            if (txOut.toRunId) void this.drainSeatRelayQueue(rid, txOut.toRunId);
            return this.sendJson(res, 200, { ok: true, previousRelayId: relayId, relay: txOut.relay, turn: txOut.turn });
          }

          if (scopeApproval) return this.sendJson(res, 400, { error: '命令授权确认仅适用于当前已批准计划任务' });

          const out = this.enqueueRoomRelay({
            roomId: rid,
            groupId: oldRelay.groupId,
            taskId: oldRelay.taskId,
            fromRunId: actor.actorId,
            fromLabel: '你（新批次重派）',
            toRunId: oldRelay.toRunId,
            kind: oldRelay.kind,
            content: oldRelay.content,
            idempotencyKey: `retry:${oldRelay.relayId}:${Date.now()}`,
            actorKind: 'human',
          });
          if (!out.ok) {
            return this.sendJson(res, out.statusCode, { error: out.error });
          }
          return this.sendJson(res, 200, { ok: true, previousRelayId: relayId, relay: out.relay, turn: out.turn });
        } catch (err) {
          return this.sendJson(res, err instanceof CommandHttpError ? err.statusCode : 409,
            { error: err instanceof Error ? err.message : '新批次重派失败' });
        }
      }

      // 10c-8. WorkBuddy / 拉取席位待办请求：查询、显式签发、两段暂存（pending_verify）、只读核验原日志原子入账、超时单事务跳席
      const roomTurnReqsMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/turn-requests$/);
      if (method === 'GET' && roomTurnReqsMatch) {
        const actor = this.resolveReadActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(roomTurnReqsMatch[1]!);
        const speakerRunId = url.searchParams.get('speakerRunId') || undefined;
        const room = this.rooms.getRoom(rid);
        if (!room) return this.sendJson(res, 404, { error: '讨论组不存在' });
        const requests = this.rooms.listTurnRequests(rid);
        const activeRequest = this.rooms.getActiveTurnRequest(rid, speakerRunId);
        const wbSpeaker = speakerRunId
          ? room.participants.find((p) => p.runId === speakerRunId)
          : room.participants.find((p) => p.runId === room.activeSpeakerRunId && p.tool === 'workbuddy');
        const legacyState = wbSpeaker ? this.rooms.inspectLegacyTurnRequestState(rid, wbSpeaker.runId) : undefined;
        return this.sendJson(res, 200, { ok: true, requests, activeRequest: activeRequest ?? null, legacyState });
      }

      const roomTurnReqIssueMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/turn-requests\/issue$/);
      if (method === 'POST' && roomTurnReqIssueMatch) {
        const actor = this.resolveWriteActor(req);
        if (!actor || actor.actorKind !== 'human') {
          return this.sendJson(res, 403, { error: '旧房间显式签发新待办请求仅限人类操作者确认' });
        }
        const rid = decodeURIComponent(roomTurnReqIssueMatch[1]!);
        const body = await this.readJsonBody(req);
        const speakerRunId = String(body.speakerRunId ?? '').trim();
        if (!speakerRunId) return this.sendJson(res, 400, { error: '缺少 speakerRunId' });
        const reqRec = this.rooms.issueExplicitTurnRequest(rid, speakerRunId);
        return this.sendJson(res, 200, { ok: true, request: reqRec });
      }

      const roomTurnReqStageMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/turn-requests\/stage$/);
      if (method === 'POST' && roomTurnReqStageMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(roomTurnReqStageMatch[1]!);
        const body = await this.readJsonBody(req);
        const requestId = String(body.requestId ?? '').trim();
        const speakerRunId = String(body.speakerRunId ?? '').trim();
        const content = String(body.content ?? '');
        const signalRaw = String(body.signal ?? 'ASK_PEER');
        const signal = signalRaw === 'AGREE' || signalRaw === 'ESCALATE' ? signalRaw : 'ASK_PEER';
        if (!requestId || !speakerRunId || !content.trim()) {
          return this.sendJson(res, 400, { error: '缺少 requestId、speakerRunId 或 content' });
        }
        const out = this.rooms.stageTurnRequest({
          roomId: rid,
          requestId,
          speakerRunId,
          content,
          signal,
          meta: body.meta && typeof body.meta === 'object' ? (body.meta as RoomTurnMeta) : undefined,
        });
        return this.sendJson(res, out.statusCode, out);
      }

      const wbDispatchMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/turn-requests\/([^/]+)\/dispatch$/);
      if (method === 'POST' && wbDispatchMatch) {
        const actor = this.resolveWriteActor(req);
        if (actor?.actorKind !== 'human') return this.sendJson(res, 403, { error: '由操作者确认派发原请求' });
        const result = this.workBuddy.enqueue(decodeURIComponent(wbDispatchMatch[1]!), decodeURIComponent(wbDispatchMatch[2]!));
        return this.sendJson(res, result.code, result.body);
      }

      const roomTurnReqVerifyMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/turn-requests\/([^/]+)\/verify$/);
      if (method === 'POST' && roomTurnReqVerifyMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const result = this.workBuddy.verify(decodeURIComponent(roomTurnReqVerifyMatch[1]!), decodeURIComponent(roomTurnReqVerifyMatch[2]!));
        return this.sendJson(res, result.code, result.body);
      }

      const roomTurnReqExpireMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/turn-requests\/([^/]+)\/expire$/);
      if (method === 'POST' && roomTurnReqExpireMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(roomTurnReqExpireMatch[1]!);
        const reqId = decodeURIComponent(roomTurnReqExpireMatch[2]!);
        const body = await this.readJsonBody(req);
        const out = this.rooms.expireTurnRequestAndAdvance({
          roomId: rid,
          requestId: reqId,
          reason: body.reason ? String(body.reason) : undefined,
        });
        if (out.advanced && out.room?.status === 'active' && out.room.participants.some((p) => Boolean(p.tool))) {
          void this.driveGroupChatNextSpeaker(rid);
        }
        return this.sendJson(res, 200, { ok: true, ...out });
      }

      // 独立显式查回执入口（断线/超时后先查再决定是否重派）
      const studioTaskReceiptMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/tasks\/([^/]+)\/receipt$/);
      if (method === 'GET' && studioTaskReceiptMatch) {
        const actor = this.resolveReadActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioTaskReceiptMatch[1]!);
        const tid = decodeURIComponent(studioTaskReceiptMatch[2]!);
        const task = this.studio.getTask(tid);
        if (!task || task.roomId !== rid) return this.sendJson(res, 404, { error: '任务卡不存在' });
        const revParam = url.searchParams.get('handoffRev');
        const reqIdParam = url.searchParams.get('requestId') || undefined;
        const receipt = this.studio.getDispatchReceipt(
          tid,
          revParam !== null && revParam !== '' ? Number(revParam) : undefined,
          reqIdParam
        );
        return this.sendJson(res, 200, {
          ok: true,
          found: Boolean(receipt),
          receipt: receipt ?? null,
          allReceipts: task.dispatchReceipts ?? [],
        });
      }

      // 主持拟定分工草案（带 hostTerm 防旧主持迟到草案）
      const studioDraftsMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/drafts$/);
      if (method === 'POST' && studioDraftsMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioDraftsMatch[1]!);
        const body = await this.readJsonBody(req);
        const out = this.studio.proposeDivisionDraft({
          roomId: rid,
          proposedByRunId: actor.actorKind === 'human' ? 'human:owner' : actor.actorId,
          allowManualTasks: actor.actorKind === 'human',
          proposalVersion: typeof body.proposalVersion === 'number' ? body.proposalVersion : undefined,
          proposedByLabel: body.proposedByLabel ? String(body.proposedByLabel) : undefined,
          hostTerm: typeof body.hostTerm === 'number' ? body.hostTerm : undefined,
          title: body.title ? String(body.title) : undefined,
          integratorRunId: body.integratorRunId ? String(body.integratorRunId) : undefined,
          tasks: Array.isArray(body.tasks)
            ? (body.tasks as Parameters<StudioEngine['proposeDivisionDraft']>[0]['tasks'])
            : undefined,
        });
        return this.sendJson(res, out.ok ? 200 : 409, out);
      }

      // 人类审核分工草案「按此开工」（支持未全员表态开工、防双击并发与防旧主持迟到重派）
      const studioDraftApproveMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/drafts\/([^/]+)\/approve$/);
      if (method === 'POST' && studioDraftApproveMatch) {
        const actor = this.resolveWriteActor(req);
        if (!actor || actor.actorKind !== 'human') {
          return this.sendJson(res, 403, { error: '分工草案批准开工仅限人类操作者执行' });
        }
        const rid = decodeURIComponent(studioDraftApproveMatch[1]!);
        const draftId = decodeURIComponent(studioDraftApproveMatch[2]!);
        const body = await this.readJsonBody(req);
        if (body.allowLocalCommands !== undefined && typeof body.allowLocalCommands !== 'boolean') return this.sendJson(res, 400, { error: '本地命令确认必须是布尔值' });
        if (body.taskOverrides !== undefined && (!Array.isArray(body.taskOverrides) || body.taskOverrides.some(o => !o || typeof o !== 'object' || typeof o.draftTaskKey !== 'string' || (o.ownerRunId !== undefined && typeof o.ownerRunId !== 'string')))) return this.sendJson(res, 400, { error: '改派参数不合规' });
        const out = this.studio.approveDivisionDraft({
          roomId: rid,
          draftId,
          approvedBy: actor.actorId,
          allowLocalCommands: body.allowLocalCommands,
          expectedHostTerm: typeof body.expectedHostTerm === 'number' ? body.expectedHostTerm : undefined,
          taskOverrides: Array.isArray(body.taskOverrides)
            ? (body.taskOverrides as Parameters<StudioEngine['approveDivisionDraft']>[0]['taskOverrides'])
            : undefined,
        });
        return this.sendJson(res, out.ok ? 200 : 409, out);
      }

      // 运行中任务卡消息：普通排队（超时提醒） vs 紧急插话（下次相关写入前暂停）
      const studioTaskMsgsMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/tasks\/([^/]+)\/messages$/);
      if (method === 'POST' && studioTaskMsgsMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioTaskMsgsMatch[1]!);
        const tid = decodeURIComponent(studioTaskMsgsMatch[2]!);
        const body = await this.readJsonBody(req);
        const out = this.studio.postTaskMessage({
          roomId: rid,
          taskId: tid,
          fromRunId: String(body.fromRunId ?? actor.actorId),
          fromLabel: String(body.fromLabel ?? (actor.actorKind === 'human' ? '你（操作者）' : actor.actorId)),
          priority: body.priority === 'urgent' ? 'urgent' : 'normal',
          content: String(body.content ?? ''),
          affectedScope: body.affectedScope ? String(body.affectedScope) : undefined,
          remindAfterMs: typeof body.remindAfterMs === 'number' ? body.remindAfterMs : undefined,
          fromReturnedMember: Boolean(body.fromReturnedMember),
        });
        return this.sendJson(res, 200, { ok: true, ...out });
      }

      const studioTaskMsgStateMatch = url.pathname.match(
        /^\/api\/rooms\/([^/]+)\/studio\/tasks\/([^/]+)\/messages\/([^/]+)\/state$/
      );
      if (method === 'POST' && studioTaskMsgStateMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioTaskMsgStateMatch[1]!);
        const tid = decodeURIComponent(studioTaskMsgStateMatch[2]!);
        const msgId = decodeURIComponent(studioTaskMsgStateMatch[3]!);
        const body = await this.readJsonBody(req);
        const out = this.studio.updateTaskMessageState({
          roomId: rid,
          taskId: tid,
          messageId: msgId,
          action: body.action === 'process' ? 'process' : 'acknowledge',
          actorLabel: String(body.actorLabel ?? (actor.actorKind === 'human' ? '你（操作者）' : actor.actorId)),
        });
        return this.sendJson(res, 200, { ok: true, ...out });
      }

      // 返场成员提异议（未开工可改；已开工不回滚，涉契约/安全走紧急插话）
      const studioReturnedObjMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/tasks\/([^/]+)\/returned-objection$/);
      if (method === 'POST' && studioReturnedObjMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioReturnedObjMatch[1]!);
        const tid = decodeURIComponent(studioReturnedObjMatch[2]!);
        const body = await this.readJsonBody(req);
        const out = this.studio.submitReturnedMemberObjection({
          roomId: rid,
          taskId: tid,
          fromRunId: String(body.fromRunId ?? actor.actorId),
          fromLabel: String(body.fromLabel ?? actor.actorId),
          content: String(body.content ?? ''),
          isContractOrSecurity: Boolean(body.isContractOrSecurity),
          affectedScope: body.affectedScope ? String(body.affectedScope) : undefined,
          updatedTitle: body.updatedTitle ? String(body.updatedTitle) : undefined,
          updatedDeliverable: body.updatedDeliverable ? String(body.updatedDeliverable) : undefined,
        });
        return this.sendJson(res, 200, { ok: true, ...out });
      }

      // 巡检排队超时的普通消息提醒主持
      const studioOverdueMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/check-overdue$/);
      if (method === 'POST' && studioOverdueMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioOverdueMatch[1]!);
        const body = await this.readJsonBody(req);
        const out = this.studio.checkOverdueTaskMessages(rid, typeof body.nowMs === 'number' ? body.nowMs : Date.now());
        return this.sendJson(res, 200, { ok: true, ...out });
      }

      const studioIntegrateMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/integrate$/);
      if (method === 'POST' && studioIntegrateMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioIntegrateMatch[1]!);
        const body = await this.readJsonBody(req);
        const enforceApprovedRole = actor.actorKind !== 'human' || Boolean(body.enforceApprovedRole);
        const out = this.studio.runGroupIntegration({
          roomId: rid,
          groupId: String(body.groupId ?? ''),
          actorRunId: body.actorRunId ? String(body.actorRunId) : actor.actorId,
          integratorLabel: String(body.integratorLabel ?? (actor.actorKind === 'human' ? '你（操作者）' : actor.actorId)),
          testSummary: String(body.testSummary ?? '组合联测通过'),
          passed: body.passed === undefined ? true : Boolean(body.passed),
          failureDetail: body.failureDetail ? String(body.failureDetail) : undefined,
          enforceApprovedRole,
        });
        return this.sendJson(res, out.ok ? 200 : 409, out);
      }

      // 10c-2. 工作室文件锁 TTL + 写者心跳 + 超时回收
      const studioLeasesMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/leases$/);
      if (method === 'GET' && studioLeasesMatch) {
        const actor = this.resolveReadActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioLeasesMatch[1]!);
        return this.sendJson(res, 200, { leases: this.studio.listFileLeases(rid), clockNowMs: this.studio.now() });
      }

      const studioLeaseAcquireMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/leases\/acquire$/);
      if (method === 'POST' && studioLeaseAcquireMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioLeaseAcquireMatch[1]!);
        const body = await this.readJsonBody(req);
        const out = this.studio.acquireFileLease({
          roomId: rid,
          taskId: body.taskId ? String(body.taskId) : undefined,
          filePath: String(body.filePath ?? ''),
          holderRunId: String(body.holderRunId ?? actor.actorId),
          holderLabel: String(body.holderLabel ?? (actor.actorKind === 'human' ? '你（操作者）' : actor.actorId)),
          reason: body.reason ? String(body.reason) : undefined,
          ttlMs: typeof body.ttlMs === 'number' ? body.ttlMs : undefined,
        });
        return this.sendJson(res, out.ok ? 200 : 409, out);
      }

      const studioLeaseSweepMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/leases\/sweep$/);
      if (method === 'POST' && studioLeaseSweepMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioLeaseSweepMatch[1]!);
        const reclaimed = this.studio.sweepExpiredFileLeases(rid);
        return this.sendJson(res, 200, { ok: true, reclaimed, clockNowMs: this.studio.now() });
      }

      const studioLeaseHbMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/leases\/([^/]+)\/heartbeat$/);
      if (method === 'POST' && studioLeaseHbMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioLeaseHbMatch[1]!);
        const leaseId = decodeURIComponent(studioLeaseHbMatch[2]!);
        const body = await this.readJsonBody(req);
        const out = this.studio.heartbeatFileLease({
          roomId: rid,
          leaseId,
          holderRunId: String(body.holderRunId ?? actor.actorId),
          ttlMs: typeof body.ttlMs === 'number' ? body.ttlMs : undefined,
        });
        return this.sendJson(res, out.ok ? 200 : 409, out);
      }

      const studioLeaseRelMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/leases\/([^/]+)\/release$/);
      if (method === 'POST' && studioLeaseRelMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioLeaseRelMatch[1]!);
        const leaseId = decodeURIComponent(studioLeaseRelMatch[2]!);
        const body = await this.readJsonBody(req);
        const out = this.studio.releaseFileLease({
          roomId: rid,
          leaseId,
          holderRunId: String(body.holderRunId ?? actor.actorId),
        });
        return this.sendJson(res, out.ok ? 200 : 409, out);
      }

      // 10c-3. 工作室组长全局视角、结构化放行审计记录与跨商轮值
      const studioLeadMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/lead$/);
      if (method === 'GET' && studioLeadMatch) {
        const actor = this.resolveReadActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioLeadMatch[1]!);
        return this.sendJson(res, 200, this.studio.getStudioLeadOverview(rid));
      }

      const studioLeadDecMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/lead\/decisions$/);
      if (method === 'POST' && studioLeadDecMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioLeadDecMatch[1]!);
        const body = await this.readJsonBody(req);
        const out = this.studio.recordLeadDecision({
          roomId: rid,
          groupId: String(body.groupId ?? ''),
          taskId: body.taskId ? String(body.taskId) : undefined,
          actorRunId: String(body.actorRunId ?? actor.actorId),
          actorLabel: String(body.actorLabel ?? (actor.actorKind === 'human' ? '你（操作者）' : actor.actorId)),
          scope: String(body.scope ?? ''),
          decisionKind: (String(body.decisionKind ?? 'approve_minor') as 'approve_minor' | 'reorder' | 'pause' | 'resume' | 'escalate_change'),
          basisRef: body.basisRef ? String(body.basisRef) : undefined,
          summary: String(body.summary ?? ''),
        });
        return this.sendJson(res, 200, { ok: true, ...out });
      }

      const studioLeadRotateMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/lead\/rotate$/);
      if (method === 'POST' && studioLeadRotateMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioLeadRotateMatch[1]!);
        const body = await this.readJsonBody(req);
        const out = this.studio.rotateStudioLead({
          roomId: rid,
          groupId: String(body.groupId ?? ''),
          reason: String(body.reason ?? '原组长受限或离线，触发跨商轮值'),
          targetRunId: body.targetRunId ? String(body.targetRunId) : undefined,
          actorLabel: actor.actorKind === 'human' ? '你（操作者）' : actor.actorId,
        });
        return this.sendJson(res, 200, out);
      }

      // 10c-4. 工作室内 3 轮短聊子线程与变更卡审批闭环
      const studioThreadsMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/threads$/);
      if (studioThreadsMatch) {
        const rid = decodeURIComponent(studioThreadsMatch[1]!);
        if (method === 'GET') {
          const actor = this.resolveReadActor(req);
          if (!actor) return this.sendJson(res, 401, { error: '未认证' });
          return this.sendJson(res, 200, { threads: this.studio.listStudioThreads(rid) });
        }
        if (method === 'POST') {
          const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
          if (!actor) return this.sendJson(res, 401, { error: '未认证' });
          const body = await this.readJsonBody(req);
          const thread = this.studio.openStudioThread({
            roomId: rid,
            taskId: String(body.taskId ?? ''),
            topic: String(body.topic ?? ''),
            participantRunIds: Array.isArray(body.participantRunIds) ? body.participantRunIds.map(String) : [],
            openingMessage: String(body.openingMessage ?? ''),
            senderRunId: String(body.senderRunId ?? actor.actorId),
            senderLabel: String(body.senderLabel ?? (actor.actorKind === 'human' ? '你（操作者）' : actor.actorId)),
          });
          return this.sendJson(res, 200, { ok: true, thread });
        }
      }

      const studioThreadMsgMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/threads\/([^/]+)\/messages$/);
      if (method === 'POST' && studioThreadMsgMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioThreadMsgMatch[1]!);
        const threadId = decodeURIComponent(studioThreadMsgMatch[2]!);
        const body = await this.readJsonBody(req);
        const out = this.studio.postStudioThreadMessage({
          roomId: rid,
          threadId,
          senderRunId: String(body.senderRunId ?? actor.actorId),
          senderLabel: String(body.senderLabel ?? (actor.actorKind === 'human' ? '你（操作者）' : actor.actorId)),
          content: String(body.content ?? ''),
          escalateToChangeCard: Boolean(body.escalateToChangeCard),
          scopeKind: body.scopeKind as 'minor_internal' | 'contract_or_scope' | 'permission_or_budget' | undefined,
          changeTitle: body.changeTitle ? String(body.changeTitle) : undefined,
          impactedTaskIds: Array.isArray(body.impactedTaskIds) ? body.impactedTaskIds.map(String) : undefined,
          basisRef: body.basisRef ? String(body.basisRef) : undefined,
        });
        return this.sendJson(res, 200, { ok: true, ...out });
      }

      const studioThreadResolveMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/threads\/([^/]+)\/resolve-minor$/);
      if (method === 'POST' && studioThreadResolveMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(studioThreadResolveMatch[1]!);
        const threadId = decodeURIComponent(studioThreadResolveMatch[2]!);
        const body = await this.readJsonBody(req);
        const out = this.studio.resolveStudioThreadMinor({
          roomId: rid,
          threadId,
          leadRunId: String(body.leadRunId ?? actor.actorId),
          leadLabel: String(body.leadLabel ?? (actor.actorKind === 'human' ? '你（操作者）' : actor.actorId)),
          scope: String(body.scope ?? ''),
          summary: String(body.summary ?? ''),
          basisRef: body.basisRef ? String(body.basisRef) : undefined,
        });
        return this.sendJson(res, 200, { ok: true, ...out });
      }

      const studioChangesMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/change-cards$/);
      if (studioChangesMatch) {
        const rid = decodeURIComponent(studioChangesMatch[1]!);
        if (method === 'GET') {
          const actor = this.resolveReadActor(req);
          if (!actor) return this.sendJson(res, 401, { error: '未认证' });
          return this.sendJson(res, 200, { changeCards: this.studio.listChangeCards(rid) });
        }
        if (method === 'POST') {
          const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
          if (!actor) return this.sendJson(res, 401, { error: '未认证' });
          const body = await this.readJsonBody(req);
          const out = this.studio.proposeChangeCard({
            roomId: rid,
            groupId: String(body.groupId ?? ''),
            taskId: body.taskId ? String(body.taskId) : undefined,
            threadId: body.threadId ? String(body.threadId) : undefined,
            proposedByRunId: String(body.proposedByRunId ?? actor.actorId),
            proposedByLabel: String(body.proposedByLabel ?? (actor.actorKind === 'human' ? '你（操作者）' : actor.actorId)),
            scopeKind: (String(body.scopeKind ?? 'contract_or_scope') as 'minor_internal' | 'contract_or_scope' | 'permission_or_budget'),
            title: String(body.title ?? ''),
            summary: String(body.summary ?? ''),
            impactedTaskIds: Array.isArray(body.impactedTaskIds) ? body.impactedTaskIds.map(String) : undefined,
            basisRef: body.basisRef ? String(body.basisRef) : undefined,
          });
          return this.sendJson(res, 200, { ok: true, ...out });
        }
      }

      const studioChangeDecideMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/studio\/change-cards\/([^/]+)\/decide$/);
      if (method === 'POST' && studioChangeDecideMatch) {
        const actor = this.resolveWriteActor(req);
        if (!actor || actor.actorKind !== 'human') {
          return this.sendJson(res, 403, { error: '变更卡审批仅限人类操作者一键批准或拒绝' });
        }
        const rid = decodeURIComponent(studioChangeDecideMatch[1]!);
        const changeCardId = decodeURIComponent(studioChangeDecideMatch[2]!);
        const body = await this.readJsonBody(req);
        const out = this.studio.decideChangeCard({
          roomId: rid,
          changeCardId,
          decision: body.decision === 'reject' ? 'reject' : 'approve',
          decidedBy: actor.actorId,
          actorType: 'human',
          reason: body.reason ? String(body.reason) : undefined,
        });
        return this.sendJson(res, 200, out);
      }

      // 10b. 群内一键派单执行入口 POST /api/rooms/:id/dispatch（仅限人类，服务端硬拦截 AI / MCP）
      const roomDispatchMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/dispatch$/);
      if (method === 'POST' && roomDispatchMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '认证失败或缺少 CSRF 令牌' });
        if (actor.actorKind !== 'human') {
          return this.sendJson(res, 403, { error: '群内派单执行仅限人类操作者触发，服务端已硬拦截 AI/MCP 互 @ 派单' });
        }
        const body = await this.readJsonBody(req);
        const rid = decodeURIComponent(roomDispatchMatch[1]!);
        const targetRunId = String(body.targetRunId ?? '').trim();
        const instruction = String(body.instruction ?? '').trim();
        const dispatchId = body.dispatchId ? String(body.dispatchId).trim() : undefined;
        const allowFallback = body.allowFallback === undefined ? undefined : Boolean(body.allowFallback);
        if (!targetRunId || !instruction) {
          return this.sendJson(res, 400, { error: '派单需指定目标成员 (targetRunId) 与执行指令 (instruction)' });
        }
        const out = this.startRoomDispatch({
          roomId: rid,
          targetRunId,
          instruction,
          dispatchId,
          allowFallback,
          actor,
        });
        if (!out.ok) {
          return this.sendJson(res, out.statusCode, { error: out.error, turn: out.turn });
        }
        return this.sendJson(res, 200, { ok: true, duplicate: out.duplicate ?? false, turn: out.turn });
      }

      // 10d. 分级转交卡（单聊凭 roomId#turnId 查原话后回传结构化转交卡：分工内自动路由 / 新建或超范围进 approvals）
      const roomTransfersMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/transfers$/);
      if (roomTransfersMatch) {
        const rid = decodeURIComponent(roomTransfersMatch[1]!);
        if (method === 'GET') {
          const actor = this.resolveReadActor(req);
          if (!actor) return this.sendJson(res, 401, { error: '未认证' });
          return this.sendJson(res, 200, { transfers: this.studio.listTransferCards(rid) });
        }
        if (method === 'POST') {
          const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
          if (!actor) return this.sendJson(res, 401, { error: '未认证或缺少 CSRF 令牌' });
          const body = await this.readJsonBody(req);
          const out = this.studio.createTransferCard({
            roomId: rid,
            refTurnId: body.refTurnId ? String(body.refTurnId) : undefined,
            refShortId: body.refShortId ? String(body.refShortId) : undefined,
            fromRunId: String(body.fromRunId ?? actor.actorId),
            fromLabel: body.fromLabel ? String(body.fromLabel) : actor.actorKind === 'human' ? '你（操作者）' : actor.actorId,
            toRunId: String(body.toRunId ?? ''),
            targetTaskId: body.targetTaskId ? String(body.targetTaskId) : undefined,
            summary: String(body.summary ?? ''),
            instruction: String(body.instruction ?? ''),
            isNewTask: Boolean(body.isNewTask),
            priority: body.priority === 'urgent' ? 'urgent' : 'normal',
            affectedScope: body.affectedScope ? String(body.affectedScope) : undefined,
          });
          return this.sendJson(res, 200, { ok: true, ...out });
        }
      }

      const roomTransferDecideMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/transfers\/([^/]+)\/decide$/);
      if (method === 'POST' && roomTransferDecideMatch) {
        const actor = this.resolveWriteActor(req);
        if (!actor || actor.actorKind !== 'human') {
          return this.sendJson(res, 403, { error: '越权/新建转交卡审批仅限人类操作者一键批准或拒绝' });
        }
        const rid = decodeURIComponent(roomTransferDecideMatch[1]!);
        const transferId = decodeURIComponent(roomTransferDecideMatch[2]!);
        const body = await this.readJsonBody(req);
        const out = this.studio.decideTransferCard({
          roomId: rid,
          transferId,
          decision: body.decision === 'reject' ? 'reject' : 'approve',
          decidedBy: actor.actorId,
          actorType: 'human',
          reason: body.reason ? String(body.reason) : undefined,
          createTaskInGroupId: body.createTaskInGroupId ? String(body.createTaskInGroupId) : undefined,
        });
        return this.sendJson(res, 200, out);
      }

      // 10e. DSH Flash 群主脑总管请求队列（支持 DSH 插件常驻消费 + 内置工作台同源即时消费，单事务 CAS 防重）
      if (method === 'GET' && url.pathname === '/api/brain-requests/pending') {
        const actor = this.resolveReadActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = url.searchParams.get('roomId')?.trim() || undefined;
        return this.sendJson(res, 200, { ok: true, requests: this.listPendingBrainRequests(rid) });
      }

      const roomBrainReqsMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/brain-requests$/);
      if (method === 'GET' && roomBrainReqsMatch) {
        const actor = this.resolveReadActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = decodeURIComponent(roomBrainReqsMatch[1]!);
        return this.sendJson(res, 200, { ok: true, requests: this.listRoomBrainRequests(rid) });
      }

      const roomBrainClaimMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/brain-requests\/([^/]+)\/claim$/);
      if (method === 'POST' && roomBrainClaimMatch) {
        const actor = this.resolveWriteActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证或缺少 CSRF 令牌' });
        const rid = decodeURIComponent(roomBrainClaimMatch[1]!);
        const reqId = decodeURIComponent(roomBrainClaimMatch[2]!);
        const body = await this.readJsonBody(req);
        const claimedBy = body.claimedBy ? String(body.claimedBy) : actor.actorId;
        const out = this.claimRoomBrainRequest(rid, reqId, claimedBy);
        return this.sendJson(res, out.statusCode, out);
      }

      const roomBrainCompleteMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/brain-requests\/([^/]+)\/complete$/);
      if (method === 'POST' && roomBrainCompleteMatch) {
        const actor = this.resolveWriteActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证或缺少 CSRF 令牌' });
        const rid = decodeURIComponent(roomBrainCompleteMatch[1]!);
        const reqId = decodeURIComponent(roomBrainCompleteMatch[2]!);
        const body = await this.readJsonBody(req);
        const rawReply = String(body.rawReply ?? body.reply ?? '').trim();
        if (!rawReply) return this.sendJson(res, 400, { error: '主脑回复内容不能为空' });
        const out = await this.completeRoomBrainRequest({
          roomId: rid,
          requestId: reqId,
          rawReply,
          model: body.model ? String(body.model) : undefined,
          sessionId: body.sessionId ? String(body.sessionId) : undefined,
        });
        return this.sendJson(res, out.statusCode, out);
      }

      const roomBrainFailMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/brain-requests\/([^/]+)\/fail$/);
      if (method === 'POST' && roomBrainFailMatch) {
        const actor = this.resolveWriteActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证或缺少 CSRF 令牌' });
        const rid = decodeURIComponent(roomBrainFailMatch[1]!);
        const reqId = decodeURIComponent(roomBrainFailMatch[2]!);
        const body = await this.readJsonBody(req);
        const out = this.failRoomBrainRequest(
          rid,
          reqId,
          String(body.errorReason ?? body.error ?? '主脑响应失败'),
          body.claimedBy ? String(body.claimedBy) : undefined
        );
        return this.sendJson(res, out.statusCode, out);
      }

      // 10e. DSH 三层拒权分流诊断接口（绝不默认推荐 danger-full-access）
      if (method === 'POST' && url.pathname === '/api/dsh/triage-permission') {
        const actor = this.resolveReadActor(req) ?? this.resolveWriteActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const body = await this.readJsonBody(req);
        const triage = classifyDshPermissionError(String(body.errorText ?? ''));
        return this.sendJson(res, 200, { ok: true, triage });
      }

      // 10f. 共享配额池健康度、逐请求记账与冷却窗接口
      if (method === 'GET' && url.pathname === '/api/quota-pools') {
        const actor = this.resolveReadActor(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const rid = url.searchParams.get('roomId')?.trim();
        const buckets = this.quotaLedger.listBuckets();
        if (rid) {
          const room = this.rooms.getRoom(rid);
          const ranked = room ? this.quotaLedger.rankParticipantsForHeavyWork(room.participants) : [];
          return this.sendJson(res, 200, { buckets, ranked });
        }
        return this.sendJson(res, 200, { buckets });
      }

      if (method === 'POST' && url.pathname === '/api/quota-pools/usage') {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const body = await this.readJsonBody(req);
        const usages = Array.isArray(body.usages) ? (body.usages as RoomRequestUsageItem[]) : [];
        const out = this.quotaLedger.recordRequestUsages({
          providerGroup: String(body.providerGroup ?? 'default'),
          usages,
          remainingRatio: typeof body.remainingRatio === 'number' ? body.remainingRatio : undefined,
        });
        return this.sendJson(res, 200, { ok: true, ...out });
      }

      if (method === 'POST' && url.pathname === '/api/quota-pools/cooldown') {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const body = await this.readJsonBody(req);
        const bucket = this.quotaLedger.markPoolCooldown({
          poolKey: body.poolKey ? String(body.poolKey) : undefined,
          durationMs: Number(body.durationMs ?? 60_000),
          reason: String(body.reason ?? '触发 429 临时冷却'),
        });
        return this.sendJson(res, 200, { ok: true, bucket });
      }

      // 10. 讨论组提交回合接口（DSH 内置工作台接力 / 节点上报 / 人工测试记录）
      const roomTurnMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/turns$/);
      if (method === 'POST' && roomTurnMatch) {
        const actor = this.resolveWriteActor(req) ?? this.auth.verifyNodeBearer(req);
        if (!actor) return this.sendJson(res, 401, { error: '未认证' });
        const body = await this.readJsonBody(req);
        const rid = decodeURIComponent(roomTurnMatch[1]!);
        const speakerRunId = String(body.speakerRunId ?? actor.actorId);
        // 统一提交网关：若携带 requestId 且归属待办请求表，强制走两段暂存（pending_verify）+ 幂等校验，不跳过核验直接计票
        if (typeof body.requestId === 'string' && body.requestId.trim()) {
          const sigRaw = String(body.signal ?? 'ASK_PEER');
          const sig = sigRaw === 'AGREE' || sigRaw === 'ESCALATE' ? sigRaw : 'ASK_PEER';
          const staged = this.rooms.stageTurnRequest({
            roomId: rid,
            requestId: body.requestId.trim(),
            speakerRunId,
            content: String(body.content ?? ''),
            signal: sig,
            meta: body.meta && typeof body.meta === 'object' ? (body.meta as RoomTurnMeta) : undefined,
          });
          return this.sendJson(res, staged.statusCode, staged);
        }
        if (this.rooms.getRoom(rid)?.participants.some(p => p.runId === speakerRunId && p.tool === 'workbuddy')) {
          return this.sendJson(res, 409, { error: 'WorkBuddy 席位须携带原 requestId，待核对桌面回复后入账' });
        }
        const dshClaimKey = typeof body.claimKey === 'string' ? body.claimKey : undefined;
        const dshReplyHash = digestObject({ content: String(body.content ?? ''), signal: String(body.signal ?? 'ASK_PEER'), sessionId: String(body.sessionId ?? '') });
        if (dshClaimKey) {
          this.ensureSummaryQueue();
          const saved = this.db.db.prepare('SELECT * FROM room_dialogue_claims WHERE claim_key = ? AND room_id = ? AND speaker_run_id = ?').get(dshClaimKey, rid, speakerRunId) as { status: string; target_session_id?: string; reply_hash?: string; turn_id?: string } | undefined;
          if (!saved) return this.sendJson(res, 409, { error: '回执与领单目标不符' });
          if (saved.status === 'complete') {
            if (saved.reply_hash !== dshReplyHash) return this.sendJson(res, 409, { error: '同领单回执正文冲突' });
            return this.sendJson(res, 200, { duplicate: true, turn: this.rooms.getTurns(rid).find(t => t.turnId === saved.turn_id), room: this.rooms.getRoom(rid) });
          }
          if (saved.status !== 'claimed' || !saved.target_session_id || saved.target_session_id !== body.sessionId) {
            return this.sendJson(res, 409, { error: '回执与领单目标不符' });
          }
        }
        const incomingMeta =
          body.meta && typeof body.meta === 'object' ? (body.meta as RoomTurnMeta) : undefined;
        const events: EventRecord[] = [];
        const recorded = this.db.transaction(() => {
          if (dshClaimKey) {
            const room = this.rooms.getRoom(rid);
            if (!room || room.status !== 'active' || room.topicPaused || room.topicWithdrawn || this.currentDshSummaryWatermark(room)) return null;
          }
          if (typeof body.sessionId === 'string' && body.sessionId.trim()) {
            const verifiedWriteback = incomingMeta?.dshWriteback ? incomingMeta.dshWriteback.verified === true : undefined;
            this.rooms.updateParticipantDelivery(rid, speakerRunId, {
              actualSessionId: body.sessionId.trim(),
              ...(verifiedWriteback !== undefined ? { resumedOriginal: verifiedWriteback } : {}),
              ...(incomingMeta?.fallbackReason ? { fallbackReason: incomingMeta.fallbackReason } : {}),
            }, events);
          }
          if (Array.isArray(incomingMeta?.requestUsages) && incomingMeta.requestUsages.length > 0) {
            const member = this.rooms.getRoom(rid)?.participants.find(p => p.runId === speakerRunId);
            const providerGroup = resolveProviderGroup(member ?? { tool: incomingMeta.tool, profileId: incomingMeta.tool ?? 'dsh' });
            this.quotaLedger.recordRequestUsages({ providerGroup, usages: incomingMeta.requestUsages }, true);
          }
          const result = this.rooms.recordTurn({
            roomId: rid,
            speakerRunId,
            speakerLabel: String(body.speakerLabel ?? actor.actorId),
            nodeId: String(body.nodeId ?? 'hub'),
            replyToTurnId: body.replyToTurnId ? String(body.replyToTurnId) : undefined,
            artifactRevision: String(body.artifactRevision ?? 'v1'),
            proposalVersion: typeof body.proposalVersion === 'number' ? body.proposalVersion : undefined,
            content: String(body.content ?? ''),
            evidenceRefs: Array.isArray(body.evidenceRefs) ? (body.evidenceRefs as string[]) : [],
            signal: (String(body.signal ?? 'ASK_PEER') as 'AGREE' | 'ASK_PEER' | 'ESCALATE'),
            openQuestion: body.openQuestion ? String(body.openQuestion) : undefined,
            meta: incomingMeta,
            deferCloseForHostSummary: true,
          }, events);
          if (dshClaimKey) {
            if (result.turn.turnSeq === undefined) throw new Error('普通回执没有生成持久发言');
            const updated = this.db.db.prepare("UPDATE room_dialogue_claims SET status = 'complete', reply_hash = ?, turn_id = ? WHERE claim_key = ? AND status = 'claimed'").run(dshReplyHash, result.turn.turnId, dshClaimKey);
            if (Number(updated.changes) !== 1) throw new Error('领单未写入回执');
          }
          return result;
        });
        if (!recorded) return this.sendJson(res, 409, { error: '当前房间状态暂不接收普通回执' });
        this.broadcastEvents(events);
        if (recorded.readyForHostSummary) void this.runHostAutoSummary(rid, recorded.readyForHostSummary);
        if (!recorded.readyForHostSummary && recorded.room.status === 'active' && recorded.room.participants.some((p) => Boolean(p.tool))) {
          void this.driveGroupChatNextSpeaker(rid);
        }
        return this.sendJson(res, 200, { turn: recorded.turn, room: recorded.room });
      }

      // 11. 受控制品上传与切片读取 GET/PUT /api/artifacts/:id
      const artMatch = url.pathname.match(/^\/api\/artifacts\/([^/]+)$/);
      if (artMatch) {
        const artifactId = decodeURIComponent(artMatch[1]!);
        if (method === 'PUT') {
          const nodeActor = this.auth.verifyNodeBearer(req);
          if (!nodeActor) return this.sendJson(res, 401, { error: '仅已认证受管节点可上传制品' });
          const rec = await this.artifacts.saveFromRequestStream(req, {
            artifactId,
            taskId: url.searchParams.get('taskId') ?? undefined,
            runId: url.searchParams.get('runId') ?? undefined,
            kind: (url.searchParams.get('kind') as 'diff' | 'log' | 'bundle' | 'handoff' | 'gate_output' | 'text') ?? 'text',
            filename: url.searchParams.get('filename') ?? `${artifactId}.bin`,
            mimeType: String(req.headers['content-type'] ?? 'application/octet-stream'),
            version: url.searchParams.get('version') ?? 'v1',
            projectScope: url.searchParams.get('projectScope') ?? 'default',
            allowedDestinations: [nodeActor.nodeId!, 'hub'],
            expectedSha256: req.headers['x-cockpit-sha256'] ? String(req.headers['x-cockpit-sha256']) : undefined,
          });
          return this.sendJson(res, 200, { artifact: rec });
        }
        if (method === 'GET') {
          const actor = this.resolveReadActor(req) ?? this.auth.verifyNodeBearer(req);
          if (!actor) return this.sendJson(res, 401, { error: '未认证' });
          if (url.searchParams.get('raw') === '1') {
            const raw = this.artifacts.readRawBuffer(artifactId);
            if (!raw) return this.sendJson(res, 404, { error: '制品不存在' });
            res.writeHead(200, {
              'Content-Type': raw.record.mimeType,
              'X-Cockpit-Sha256': raw.record.sha256,
              'Content-Length': String(raw.data.length),
            });
            res.end(raw.data);
            return;
          }
          const startLine = Number(url.searchParams.get('startLine') ?? 1);
          const endLine = Number(url.searchParams.get('endLine') ?? 200);
          const slice = this.artifacts.readTextSlice(artifactId, startLine, endLine);
          if (!slice) return this.sendJson(res, 404, { error: '制品不存在' });
          return this.sendJson(res, 200, slice);
        }
      }

      // 12. 在线一致性备份 POST /api/backup
      if (method === 'POST' && url.pathname === '/api/backup') {
        const actor = this.auth.verifyHumanRequest(req, true);
        if (!actor) return this.sendJson(res, 401, { error: '需要人类会话与 CSRF' });
        const dest = join(this.db.dataDir, 'backups', `backup_${Date.now()}`);
        const info = this.db.createConsistentBackup(dest);
        return this.sendJson(res, 200, info);
      }

      // 13. 托管预构建前端静态资源（与 Hub 同源，避免跨域复杂性）
      if (method === 'GET' && this.webDistDir && existsSync(this.webDistDir)) {
        const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
        const candidate = join(this.webDistDir, rel);
        const safePath = candidate.startsWith(this.webDistDir) && existsSync(candidate) && statSync(candidate).isFile()
          ? candidate
          : join(this.webDistDir, 'index.html');
        if (existsSync(safePath)) {
          const content = readFileSync(safePath);
          res.writeHead(200, {
            'Content-Type': MIME_TYPES[extname(safePath)] ?? 'application/octet-stream',
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
          });
          res.end(content);
          return;
        }
      }

      this.sendJson(res, 404, { error: `未找到路径: ${url.pathname}` });
    } catch (err) {
      if (err instanceof InvalidDecision) return this.sendJson(res, 400, { error: err.message });
      if (err instanceof DecisionConflict) return this.sendJson(res, 409, { error: err.message });
      if (err instanceof CommandHttpError) {
        return this.sendJson(res, err.statusCode, { error: err.message });
      }
      const message = err instanceof Error ? err.message : String(err);
      const isStudioValidation =
        ((req.url ?? '').includes('/studio') || (req.url ?? '').includes('/transfers')) && err instanceof Error;
      this.sendJson(res, isStudioValidation ? 400 : 500, { error: redactText(message) });
    }
  }

  /** 仅读取已存在的待审草案。读卡和确认时执行同一组筛选，避免自动建单或套用历史已审草案。 */
  private dispatchCandidates(room: RoomRecord) {
    const all = this.studio.getRoomDrafts(room.roomId);
    if (isRoomDiscussionFrozen(room) || ['closed', 'paused', 'pause_pending'].includes(room.status)) return [];
    return all.filter(d => d.status === 'pending_review' && !d.blockedReason && d.tasks.length > 0 &&
      d.hostTerm === room.hostTerm && d.proposalVersion === room.proposalVersion &&
      !all.some(old => old.status === 'approved' && old.draftDigest === d.draftDigest) &&
      d.tasks.every(t => {
        const owner = room.participants.find(p => p.runId === t.ownerRunId);
        const reviewer = room.participants.find(p => p.runId === t.reviewerRunId);
        const ownerSid = owner?.sourceSessionId || owner?.actualSessionId || owner?.sessionId;
        const reviewerSid = reviewer?.sourceSessionId || reviewer?.actualSessionId || reviewer?.sessionId;
        return owner && reviewer && owner.runId !== reviewer.runId && (!ownerSid || ownerSid !== reviewerSid) &&
          !t.authScope?.allowCmdDefault && !t.authScope?.allowCmd?.length;
      }));
  }

  private resolveReadActor(req: IncomingMessage): AuthContext | null {
    return this.auth.verifyHumanRequest(req, false) ?? this.auth.verifyMcpBearer(req);
  }

  private resolveWriteActor(req: IncomingMessage): AuthContext | null {
    if (req.headers.authorization?.startsWith('Bearer cockpit_mcp_')) {
      return this.auth.verifyMcpBearer(req);
    }
    return this.auth.verifyHumanRequest(req, true);
  }

  private async readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > 2 * 1024 * 1024) throw new CommandHttpError(413, '请求体过大');
      chunks.push(buf);
    }
    if (chunks.length === 0) return {};
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    } catch {
      throw new CommandHttpError(400, '非法 JSON 请求体');
    }
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(payload.length),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(payload);
  }
}

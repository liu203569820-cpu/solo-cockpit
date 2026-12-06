import type {
  EventRecord,
  ExternalToolKind,
  RoomParticipant,
  RoomRelayReconciliationResult,
  RoomRelayRecord,
  RoomRelayResolutionAudit,
  RoomRelaySeatBlocker,
  RoomRelayStatus,
  RoomSandboxRestoreStatus,
} from '@cockpit/contracts';
import { randomId, redactText } from '@cockpit/contracts';
import type { HubDatabase } from './db.js';
import type { DialogueRoomEngine } from './rooms.js';

export type RelayRow = Record<string, unknown>;

export function waitsForSandboxRestoration(status: unknown): boolean {
  return status != null && status !== 'restored' && status !== 'restored_by_operator';
}

export function normalizeCodexSessionId(sessionId: string): string {
  const trimmed = sessionId.trim();
  // Codex ThreadId uses Uuid::parse_str, including simple, braced, and URN UUIDs.
  if (/^[0-9a-f]{32}$/i.test(trimmed)) return trimmed.toLowerCase();
  let uuid = trimmed;
  if (trimmed.startsWith('urn:uuid:')) uuid = trimmed.slice(9);
  else if (trimmed.startsWith('{') && trimmed.endsWith('}')) uuid = trimmed.slice(1, -1);
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uuid)
    ? uuid.replaceAll('-', '').toLowerCase() : trimmed;
}

function parseJsonField<T>(raw: unknown): T | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

export function mapRelayRow(r: RelayRow, fallbackTool?: ExternalToolKind): RoomRelayRecord {
  return {
    relayId: String(r.relay_id),
    roomId: String(r.room_id),
    groupId: r.group_id ? String(r.group_id) : undefined,
    taskId: r.task_id ? String(r.task_id) : undefined,
    fromRunId: String(r.from_run_id),
    fromLabel: String(r.from_label),
    toRunId: String(r.to_run_id),
    toLabel: String(r.to_label),
    toTool: r.target_tool ? (String(r.target_tool) as ExternalToolKind) : fallbackTool,
    targetNodeId: r.target_node_id ? String(r.target_node_id) : undefined,
    targetSessionId: r.target_session_id ? String(r.target_session_id) : undefined,
    rpcReqId: r.rpc_req_id ? String(r.rpc_req_id) : undefined,
    nativeRequestId: r.native_request_id ? String(r.native_request_id) : undefined,
    specDigest: r.spec_digest ? String(r.spec_digest) : undefined,
    sandboxRestoreStatus: r.sandbox_restore_status as RoomRelayRecord['sandboxRestoreStatus'] ?? undefined,
    kind: String(r.kind) as RoomRelayRecord['kind'],
    content: String(r.content),
    threadRootTurnId: r.thread_root_turn_id ? String(r.thread_root_turn_id) : undefined,
    relayTurnId: r.relay_turn_id ? String(r.relay_turn_id) : undefined,
    replyTurnId: r.reply_turn_id ? String(r.reply_turn_id) : undefined,
    roundDepth: Number(r.round_depth),
    maxDepth: Number(r.max_depth),
    idempotencyKey: String(r.idempotency_key),
    status: String(r.status) as RoomRelayStatus,
    errorReason: r.error_reason ? String(r.error_reason) : undefined,
    reconciliation: parseJsonField<RoomRelayReconciliationResult>(r.reconciliation_json),
    resolutionAudit: parseJsonField<RoomRelayResolutionAudit>(r.resolution_audit_json),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

/** Owns the durable transport state. Network calls and broadcasts occur after its transactions. */
export class RelayLedger {
  constructor(
    private readonly db: HubDatabase,
    private readonly rooms: DialogueRoomEngine,
    private readonly emit: (events: EventRecord[]) => void,
    private readonly onCompleteInTx: (row: RelayRow, events: EventRecord[]) => void,
    private readonly canSendInTx: (row: RelayRow) => { allowed: boolean; reason?: string; cancelled?: boolean }
  ) {}

  row(relayId: string): RelayRow | undefined {
    return this.db.db.prepare('SELECT * FROM room_relay_queue WHERE relay_id=?').get(relayId) as RelayRow | undefined;
  }

  findSandboxRestoreBlocker(nodeId: string, sessionId: string, excludeRelayId = ''): RelayRow | undefined {
    const normalized = normalizeCodexSessionId(sessionId);
    if (!normalized) return undefined;
    const rows = this.db.db.prepare(
      `SELECT q.*, rm.topic AS room_topic
       FROM room_relay_queue q LEFT JOIN rooms rm ON rm.room_id = q.room_id
       WHERE q.target_node_id=? AND q.target_tool='codex' AND q.target_session_id IS NOT NULL
         AND q.sandbox_restore_status IN ('pending','failed') AND q.relay_id<>?
       ORDER BY q.created_at ASC`
    ).all(nodeId, excludeRelayId) as RelayRow[];
    return rows.find((row) => normalizeCodexSessionId(String(row.target_session_id)) === normalized);
  }

  findSeatBlockerForTarget(params: {
    excludeRelayId?: string;
    nodeId?: string | null;
    tool?: string | null;
    sessionId?: string | null;
    roomId: string;
    runId: string;
  }): RoomRelaySeatBlocker | undefined {
    if (!params.nodeId || !params.tool) return undefined;
    const sandboxBlocker = params.tool === 'codex' && params.sessionId
      ? this.findSandboxRestoreBlocker(params.nodeId, params.sessionId, params.excludeRelayId)
      : undefined;
    const hit = sandboxBlocker ?? this.db.db
      .prepare(
        `SELECT q.relay_id, q.room_id, q.status, q.error_reason, q.reconciliation_json, q.updated_at,
                q.sandbox_restore_status, rm.topic AS room_topic
         FROM room_relay_queue q
         LEFT JOIN rooms rm ON rm.room_id = q.room_id
         WHERE q.relay_id <> ?
           AND q.status IN ('dispatched','accepted','timeout_needs_review')
           AND ((q.target_node_id=? AND q.target_tool=? AND
             (q.target_session_id IS ? OR (q.target_session_id IS NULL AND q.room_id=? AND q.to_run_id=?)))
             OR (q.room_id=? AND q.to_run_id=? AND (q.target_node_id IS NULL OR q.target_tool IS NULL OR q.target_snapshot_json IS NULL)))
         ORDER BY CASE q.status WHEN 'timeout_needs_review' THEN 0 ELSE 1 END, q.created_at ASC
         LIMIT 1`
      )
      .get(
        params.excludeRelayId ?? '',
        params.nodeId,
        params.tool,
        params.sessionId ?? null,
        params.roomId,
        params.runId,
        params.roomId,
        params.runId
      ) as Record<string, unknown> | undefined;
    if (!hit) return undefined;
    return {
      relayId: String(hit.relay_id),
      roomId: String(hit.room_id),
      roomTopic: hit.room_topic ? String(hit.room_topic) : undefined,
      status: String(hit.status) as RoomRelayStatus,
      sandboxRestoreStatus: (hit.sandbox_restore_status as RoomSandboxRestoreStatus | null) ?? undefined,
      errorReason: hit.error_reason ? String(hit.error_reason) : undefined,
      reconciliation: parseJsonField<RoomRelayReconciliationResult>(hit.reconciliation_json),
      updatedAt: Number(hit.updated_at),
    };
  }

  findSeatBlockerInTx(row: RelayRow): RoomRelaySeatBlocker | undefined {
    return this.findSeatBlockerForTarget({
      excludeRelayId: String(row.relay_id),
      nodeId: row.target_node_id ? String(row.target_node_id) : null,
      tool: row.target_tool ? String(row.target_tool) : null,
      sessionId: row.target_session_id ? String(row.target_session_id) : null,
      roomId: String(row.room_id),
      runId: String(row.to_run_id),
    });
  }

  claim(roomId: string, runId: string): { relay: RoomRelayRecord; target: RoomParticipant } | undefined {
    const events: EventRecord[] = [];
    const out = this.db.transaction(() => {
      const room = this.rooms.getRoom(roomId);
      if (room?.topicPaused || room?.topicWithdrawn) return undefined;
      const candidates = this.db.db
        .prepare(
          `SELECT * FROM room_relay_queue WHERE room_id=? AND to_run_id=? AND status='queued'
           ORDER BY created_at, rowid`
        )
        .all(roomId, runId) as RelayRow[];
      for (const row of candidates) {
        const allowed = this.canSendInTx(row);
        if (!allowed.allowed) {
          const next = allowed.cancelled ? 'cancelled' : 'queued';
          if (row.status !== next || row.error_reason !== allowed.reason) {
            this.setStateInTx(row, next, allowed.reason ?? '计划任务当前不可派发', events);
          }
          continue;
        }
        if (!row.target_node_id || !row.target_tool || !row.target_snapshot_json) {
          this.setStateInTx(row, 'timeout_needs_review', '旧请求缺少投递绑定，待核对原会话', events);
          return;
        }
        const target = JSON.parse(String(row.target_snapshot_json)) as RoomParticipant;
        const blocker = this.findSeatBlockerInTx(row);
        if (blocker) {
          const turn = this.rooms.getTurns(roomId).find((t) => t.turnId === String(row.relay_turn_id));
          const curBlocker = turn?.meta?.execRelay?.seatBlocker ?? turn?.meta?.dispatchReceipt?.seatBlocker;
          const blockerChanged =
            !curBlocker ||
            curBlocker.relayId !== blocker.relayId ||
            curBlocker.status !== blocker.status ||
            curBlocker.sandboxRestoreStatus !== blocker.sandboxRestoreStatus ||
            curBlocker.updatedAt !== blocker.updatedAt;
          if (blockerChanged) {
            this.updateSource(row, { status: 'queued', seatBlocker: blocker }, events);
          }
          continue;
        }
        const rpc = randomId('rpc', 8);
        this.db.db
          .prepare(
            `UPDATE room_relay_queue SET status='dispatched', rpc_req_id=?, error_reason=NULL, updated_at=?
             WHERE relay_id=? AND status='queued'`
          )
          .run(rpc, Date.now(), String(row.relay_id));
        this.updateSource(row, { status: 'dispatched', errorReason: undefined, seatBlocker: undefined }, events);
        return { relay: mapRelayRow(this.row(String(row.relay_id))!), target };
      }
    });
    this.emit(events);
    return out;
  }

  accept(nodeId: string, reqId: string, nativeId?: string, sessionId?: string): boolean {
    if (!nativeId || !sessionId) return false;
    const events: EventRecord[] = [];
    const accepted = this.db.transaction(() => {
      const row = this.db.db
        .prepare(
          `SELECT * FROM room_relay_queue WHERE rpc_req_id=? AND target_node_id=?
           AND status='dispatched'`
        )
        .get(reqId, nodeId) as RelayRow | undefined;
      if (
        !row ||
        (row.target_session_id && row.target_session_id !== sessionId) ||
        (row.native_request_id && row.native_request_id !== nativeId)
      ) {
        return false;
      }
      const update = this.db.db
        .prepare(
          `UPDATE room_relay_queue SET status='accepted', native_request_id=?,
           updated_at=? WHERE relay_id=? AND status='dispatched'`
        )
        .run(nativeId, Date.now(), String(row.relay_id));
      if (Number(update.changes) !== 1) return false;
      this.updateSource(row, { status: 'accepted' }, events);
      return true;
    });
    this.emit(events);
    return accepted;
  }

  rotateUnacceptedRpc(relayId: string, previousReqId: string): string | undefined {
    const reqId = randomId('rpc', 8);
    const update = this.db.db.prepare(`UPDATE room_relay_queue SET rpc_req_id=?, updated_at=?
      WHERE relay_id=? AND rpc_req_id=? AND status='dispatched' AND native_request_id IS NULL`)
      .run(reqId, Date.now(), relayId, previousReqId);
    return Number(update.changes) === 1 ? reqId : undefined;
  }

  hasQueuedSuccessor(relay: RoomRelayRecord): boolean {
    const rows = this.db.db.prepare(`SELECT q.* FROM room_relay_queue q
      JOIN room_relay_queue old ON old.relay_id=?
      WHERE q.status='queued' AND (q.created_at>old.created_at OR (q.created_at=old.created_at AND q.rowid>old.rowid))
      AND ((q.target_node_id=? AND q.target_tool=?) OR (q.room_id=? AND q.to_run_id=?))`)
      .all(relay.relayId, relay.targetNodeId ?? null, relay.toTool ?? null, relay.roomId, relay.toRunId) as RelayRow[];
    return rows.some(row => {
      if (!relay.targetSessionId || !row.target_session_id) {
        return row.room_id === relay.roomId && row.to_run_id === relay.toRunId;
      }
      if (row.target_node_id !== relay.targetNodeId || row.target_tool !== relay.toTool) return false;
      const sessionId = String(row.target_session_id);
      return relay.toTool === 'codex'
        ? normalizeCodexSessionId(sessionId) === normalizeCodexSessionId(relay.targetSessionId)
        : sessionId === relay.targetSessionId;
    });
  }

  findPreStartSessionLock(relay: RoomRelayRecord): string | undefined {
    if (relay.nativeRequestId) return undefined;
    const isPreStartLock = (reason?: string) =>
      /(?:^|\[CODEX_SCOPE_NOT_STARTED\]\s*)\[SESSION_LOCKED\]/.test(reason ?? '');
    if (isPreStartLock(relay.errorReason)) return relay.errorReason;
    if (!relay.relayTurnId || !relay.errorReason?.startsWith('重启后先核对原请求')) return undefined;
    // Older Hub versions overwrote the displayed error on boot. Use the last
    // bound non-restart transition from the append-only event history.
    const previous = this.db.db.prepare(`SELECT COALESCE(
        json_extract(body_json,'$.turn.meta.execRelay.errorReason'),
        json_extract(body_json,'$.turn.meta.dispatchReceipt.errorReason')) reason
      FROM events WHERE room_id=? AND kind='room.turn'
        AND json_extract(body_json,'$.turn.turnId')=?
        AND COALESCE(json_extract(body_json,'$.turn.meta.execRelay.relayId'),
          json_extract(body_json,'$.turn.meta.dispatchReceipt.relayId'))=?
        AND COALESCE(json_extract(body_json,'$.turn.meta.execRelay.status'),
          json_extract(body_json,'$.turn.meta.dispatchReceipt.status'))='timeout_needs_review'
        AND reason IS NOT NULL AND reason NOT LIKE '重启后先核对原请求%'
      ORDER BY global_seq DESC LIMIT 1`)
      .get(relay.roomId, relay.relayTurnId, relay.relayId) as { reason: string } | undefined;
    return isPreStartLock(previous?.reason) ? previous!.reason : undefined;
  }

  requireSandboxRestore(relayId: string): void {
    const events: EventRecord[] = [];
    this.db.transaction(() => {
      const row = this.db.db.prepare(`UPDATE room_relay_queue SET sandbox_restore_status='pending', updated_at=?
        WHERE relay_id=? AND status='dispatched' AND sandbox_restore_status IS NULL RETURNING *`)
        .get(Date.now(), relayId) as RelayRow | undefined;
      if (!row) throw new Error('无法登记原生会话权限恢复待确认，未启动任务回合');
      this.updateSource(row, { status: 'dispatched' }, events);
    });
    this.emit(events);
  }

  recordSandboxRestore(nodeId: string, reqId: string, status: 'restored' | 'failed', sessionId?: string, nativeId?: string): void {
    if (!sessionId) return;
    const events: EventRecord[] = [];
    this.db.transaction(() => {
      const row = this.db.db.prepare(`UPDATE room_relay_queue SET sandbox_restore_status=?, updated_at=?
        WHERE target_node_id=? AND rpc_req_id=? AND sandbox_restore_status='pending'
        AND status IN ('dispatched','accepted','timeout_needs_review')
        AND (target_session_id IS NULL OR target_session_id=?)
        AND ((?='failed' AND native_request_id IS NULL) OR native_request_id=?) RETURNING *`)
        .get(status, Date.now(), nodeId, reqId, sessionId, status, nativeId ?? null) as RelayRow | undefined;
      if (row) {
        const relay = mapRelayRow(row);
        this.updateSource(row, {
          status: relay.status, errorReason: relay.errorReason,
          reconciliation: relay.reconciliation, resolutionAudit: relay.resolutionAudit,
        }, events);
      }
    });
    this.emit(events);
  }

  complete(
    relayId: string,
    reply: { reply: string; sessionId: string; resumedOriginal?: boolean; audit?: RoomRelayResolutionAudit; reconciliation?: RoomRelayReconciliationResult }
  ): RoomRelayRecord {
    const events: EventRecord[] = [];
    const result = this.db.transaction(() => {
      const row = this.row(relayId);
      if (!row) throw new Error('派发请求不存在');
      if (row.status === 'completed') return mapRelayRow(row);
      if (waitsForSandboxRestoration(row.sandbox_restore_status)) throw new Error('原生会话权限恢复待核对');
      if (!['dispatched', 'accepted', 'timeout_needs_review'].includes(String(row.status))) {
        throw new Error('派发状态已变更，保留原结果');
      }
      if (
        !reply.reply.trim() ||
        (row.target_session_id && (reply.sessionId !== row.target_session_id || reply.resumedOriginal !== true))
      ) {
        throw new Error('回复未确认目标原会话，投递待核对');
      }
      const relay = mapRelayRow(row);
      const now = Date.now();
      const turn = this.rooms.createExecRelayTurn(
        {
          roomId: relay.roomId,
          speakerRunId: relay.toRunId,
          speakerLabel: relay.toLabel,
          nodeId: relay.targetNodeId!,
          tool: relay.toTool,
          sessionId: reply.sessionId,
          resumedOriginal: reply.resumedOriginal,
          content: reply.reply,
          replyToTurnId: relay.relayTurnId,
          causedBy: relayId,
          execRelay: {
            relayId,
            kind: relay.kind,
            isReply: true,
            fromRunId: relay.toRunId,
            fromLabel: relay.toLabel,
            toRunId: relay.fromRunId,
            toLabel: relay.fromLabel,
            toTool: relay.toTool,
            taskId: relay.taskId,
            status: 'completed',
            sandboxRestoreStatus: relay.sandboxRestoreStatus,
            roundDepth: relay.roundDepth,
            maxDepth: relay.maxDepth,
            reconciliation: reply.reconciliation,
            resolutionAudit: reply.audit,
            updatedAt: now,
          },
        },
        events
      );
      this.db.db
        .prepare(
          `UPDATE room_relay_queue
           SET status='completed', reply_turn_id=?, error_reason=NULL,
               reconciliation_json=COALESCE(?, reconciliation_json),
               resolution_audit_json=COALESCE(?, resolution_audit_json),
               updated_at=?
           WHERE relay_id=?`
        )
        .run(
          turn.turnId,
          reply.reconciliation ? JSON.stringify(reply.reconciliation) : null,
          reply.audit ? JSON.stringify(reply.audit) : null,
          now,
          relayId
        );
      this.updateSource(
        row,
        {
          status: 'completed',
          replyTurnId: turn.turnId,
          errorReason: undefined,
          reconciliation: reply.reconciliation,
          resolutionAudit: reply.audit,
        },
        events
      );
      this.onCompleteInTx(row, events);
      return mapRelayRow(this.row(relayId)!);
    });
    this.emit(events);
    return result;
  }

  /** Persist read-only reconciliation findings onto a timeout_needs_review relay without changing status or resending. */
  recordReconciliation(relayId: string, probe: RoomRelayReconciliationResult): RoomRelayRecord | undefined {
    const events: EventRecord[] = [];
    const updated = this.db.transaction(() => {
      const row = this.row(relayId);
      if (!row || row.status !== 'timeout_needs_review') return row ? mapRelayRow(row) : undefined;
      const prev = parseJsonField<RoomRelayReconciliationResult>(row.reconciliation_json);
      const unchanged =
        prev &&
        prev.probeStatus === probe.probeStatus &&
        prev.reason === probe.reason &&
        prev.abortedReason === probe.abortedReason;
      if (unchanged) return mapRelayRow(row);
      const now = Date.now();
      this.db.db
        .prepare('UPDATE room_relay_queue SET reconciliation_json=?, updated_at=? WHERE relay_id=? AND status=?')
        .run(JSON.stringify(probe), now, relayId, 'timeout_needs_review');
      this.updateSource(
        row,
        {
          status: 'timeout_needs_review',
          errorReason: row.error_reason ? String(row.error_reason) : probe.reason,
          reconciliation: probe,
        },
        events
      );
      return mapRelayRow(this.row(relayId)!);
    });
    this.emit(events);
    return updated;
  }

  /**
   * Human-confirmed resolution of a timeout_needs_review (or blocked_approval) relay:
   * - Single SQLite transaction with CAS guard;
   * - NEVER deletes old history and NEVER resends the old relay;
   * - Releases the seat lock so subsequent queued relays can be drained cleanly.
   */
  resolve(params: {
    roomId: string;
    relayId: string;
    action: 'mark_failed' | 'mark_completed' | 'mark_cancelled';
    reason: string;
    confirmSandboxRestored?: boolean;
    sandboxRestoreReason?: string;
    replyText?: string;
    actorId: string;
    actorLabel: string;
    probe?: RoomRelayReconciliationResult;
  }): {
    ok: boolean;
    statusCode: number;
    duplicate?: boolean;
    relay?: RoomRelayRecord;
    releasedToRunId?: string;
    error?: string;
  } {
    const cleanReason = redactText(params.reason.trim());
    if (!cleanReason) {
      return { ok: false, statusCode: 400, error: '核清队列必须填写核对结论与处理原因 (reason)' };
    }
    const targetStatus: RoomRelayStatus =
      params.action === 'mark_completed' ? 'completed' : params.action === 'mark_cancelled' ? 'cancelled' : 'failed';
    const events: EventRecord[] = [];
    const out = this.db.transaction(() => {
      const row = this.row(params.relayId);
      if (!row || String(row.room_id) !== params.roomId) {
        return { ok: false, statusCode: 404, error: '派发请求不存在' };
      }
      const prevStatus = String(row.status) as RoomRelayStatus;
      const existingAudit = parseJsonField<RoomRelayResolutionAudit>(row.resolution_audit_json);
      if (prevStatus === targetStatus && existingAudit?.action === params.action) {
        return { ok: true, statusCode: 200, duplicate: true, relay: mapRelayRow(row) };
      }
      if (prevStatus === 'completed' || prevStatus === 'failed' || prevStatus === 'cancelled') {
        return {
          ok: false,
          statusCode: 409,
          error: `请求 ${params.relayId} 已处于终态 (${prevStatus})，禁止覆写历史记录`,
          relay: mapRelayRow(row),
        };
      }
      const canResolve =
        prevStatus === 'timeout_needs_review' ||
        (prevStatus === 'blocked_approval' && params.action !== 'mark_completed') ||
        (prevStatus === 'queued' && params.action === 'mark_cancelled');
      if (!canResolve) {
        return {
          ok: false,
          statusCode: 409,
          error: `当前状态为 ${prevStatus}，仅待核对 (timeout_needs_review) 或排队中撤销请求可核清处理`,
          relay: mapRelayRow(row),
        };
      }

      const now = Date.now();
      const prevErrorReason = row.error_reason ? String(row.error_reason) : undefined;
      const effectiveProbe = params.probe ?? parseJsonField<RoomRelayReconciliationResult>(row.reconciliation_json);
      const previousRestoreStatus = (row.sandbox_restore_status as RoomSandboxRestoreStatus | null) ?? undefined;
      const restoreReason = redactText(params.sandboxRestoreReason?.trim() ?? '');
      const needsRestoreConfirmation = Boolean(previousRestoreStatus && waitsForSandboxRestoration(previousRestoreStatus));
      if (needsRestoreConfirmation && (params.confirmSandboxRestored !== true || !restoreReason)) {
        return { ok: false, statusCode: 409, error: '请先单独确认原生会话权限已恢复并填写核对依据', relay: mapRelayRow(row) };
      }
      const manualRestoreStatus = needsRestoreConfirmation ? 'restored_by_operator' : null;
      const audit: RoomRelayResolutionAudit = {
        action: params.action,
        resolvedBy: params.actorId,
        resolvedLabel: params.actorLabel,
        resolvedAt: now,
        reason: cleanReason,
        previousStatus: prevStatus,
        previousErrorReason: prevErrorReason,
        probeStatus: effectiveProbe?.probeStatus,
        probeReason: effectiveProbe?.reason,
        sandboxRestoreConfirmation: needsRestoreConfirmation ? {
          confirmedBy: params.actorId, confirmedAt: now, reason: restoreReason, previousStatus: previousRestoreStatus!,
        } : undefined,
      };

      if (params.action === 'mark_completed') {
        const replyBody = redactText((params.replyText ?? effectiveProbe?.reply ?? '').trim());
        if (!replyBody) {
          return { ok: false, statusCode: 400, error: '按已完成核清必须提供核实后的回复正文 (replyText)' };
        }
        const relay = mapRelayRow(row);
        const turn = this.rooms.createExecRelayTurn(
          {
            roomId: relay.roomId,
            speakerRunId: relay.toRunId,
            speakerLabel: relay.toLabel,
            nodeId: relay.targetNodeId ?? 'hub',
            tool: relay.toTool,
            sessionId: relay.targetSessionId,
            resumedOriginal: true,
            content: replyBody,
            replyToTurnId: relay.relayTurnId,
            causedBy: relay.relayId,
            execRelay: {
              relayId: relay.relayId,
              kind: relay.kind,
              isReply: true,
              fromRunId: relay.toRunId,
              fromLabel: relay.toLabel,
              toRunId: relay.fromRunId,
              toLabel: relay.fromLabel,
              toTool: relay.toTool,
              taskId: relay.taskId,
              status: 'completed',
              sandboxRestoreStatus: manualRestoreStatus ?? relay.sandboxRestoreStatus,
              roundDepth: relay.roundDepth,
              maxDepth: relay.maxDepth,
              reconciliation: effectiveProbe,
              resolutionAudit: audit,
              updatedAt: now,
            },
          },
          events
        );
        const upd = this.db.db
          .prepare(
            `UPDATE room_relay_queue
             SET status='completed', reply_turn_id=?, error_reason=NULL,
                 reconciliation_json=COALESCE(?, reconciliation_json),
                 resolution_audit_json=?, sandbox_restore_status=COALESCE(?, sandbox_restore_status), updated_at=?
             WHERE relay_id=? AND status=?`
          )
          .run(
            turn.turnId,
            effectiveProbe ? JSON.stringify(effectiveProbe) : null,
            JSON.stringify(audit),
            manualRestoreStatus,
            now,
            params.relayId,
            prevStatus
          );
        if (Number(upd.changes) !== 1) {
          return { ok: false, statusCode: 409, error: '派发状态并发变更，请刷新后核对' };
        }
        this.updateSource(
          row,
          {
            status: 'completed',
            replyTurnId: turn.turnId,
            errorReason: undefined,
            reconciliation: effectiveProbe,
            resolutionAudit: audit,
          },
          events
        );
        this.onCompleteInTx(row, events);
      } else {
        const preservedReason = prevErrorReason
          ? `[已核清·${params.action === 'mark_cancelled' ? '撤销' : '保留中断/失败记录'}] ${cleanReason}｜原现场：${prevErrorReason}`
          : `[已核清·${params.action === 'mark_cancelled' ? '撤销' : '保留中断/失败记录'}] ${cleanReason}`;
        const upd = this.db.db
          .prepare(
            `UPDATE room_relay_queue
             SET status=?, error_reason=?,
                 reconciliation_json=COALESCE(?, reconciliation_json),
                 resolution_audit_json=?, sandbox_restore_status=COALESCE(?, sandbox_restore_status), updated_at=?
             WHERE relay_id=? AND status=?`
          )
          .run(
            targetStatus,
            preservedReason,
            effectiveProbe ? JSON.stringify(effectiveProbe) : null,
            JSON.stringify(audit),
            manualRestoreStatus,
            now,
            params.relayId,
            prevStatus
          );
        if (Number(upd.changes) !== 1) {
          return { ok: false, statusCode: 409, error: '派发状态并发变更，请刷新后核对' };
        }
        this.updateSource(
          row,
          {
            status: targetStatus,
            errorReason: preservedReason,
            reconciliation: effectiveProbe,
            resolutionAudit: audit,
            seatBlocker: undefined,
          },
          events
        );
      }

      events.push(
        this.db.appendEvent({
          roomId: params.roomId,
          kind: 'system.notice',
          body: {
            notice:
              prevStatus === 'queued'
                ? `${params.actorLabel} 已撤销排队请求 ${params.relayId}（${cleanReason}）`
                : `${params.actorLabel} 已核清待核对请求 ${params.relayId}（${params.action}：${cleanReason}），保留原记录且不重发旧单，正在放行该席位后续队列`,
            relayId: params.relayId,
            resolutionAudit: audit,
          },
          causedBy: params.actorId,
          ts: now,
        })
      );
      return {
        ok: true,
        statusCode: 200,
        relay: mapRelayRow(this.row(params.relayId)!),
        releasedToRunId: prevStatus === 'queued' ? undefined : String(row.to_run_id),
      };
    });
    this.emit(events);
    return out;
  }

  fail(relayId: string, message: string, definitelyUnsent = false): void {
    const events: EventRecord[] = [];
    this.db.transaction(() => {
      const row = this.row(relayId);
      if (row && (row.status === 'dispatched' || row.status === 'accepted')) {
        const preStart = definitelyUnsent && row.status === 'dispatched' && !row.native_request_id;
        const clearPending = preStart && row.sandbox_restore_status === 'pending' &&
          /^\[(?:CODEX_SCOPE_NOT_STARTED|SESSION_LOCKED)\]/.test(message);
        if (clearPending) {
          this.db.db.prepare('UPDATE room_relay_queue SET sandbox_restore_status=NULL WHERE relay_id=?').run(relayId);
        }
        const provenUnsent = clearPending || (preStart && !waitsForSandboxRestoration(row.sandbox_restore_status));
        this.setStateInTx(row, provenUnsent ? 'failed' : 'timeout_needs_review', message, events);
      }
    });
    this.emit(events);
  }

  recover(): void {
    const events: EventRecord[] = [];
    this.db.transaction(() => {
      const rows = this.db.db
        .prepare(
          `SELECT * FROM room_relay_queue
           WHERE status IN ('queued','dispatched','accepted','timeout_needs_review')`
        )
        .all() as RelayRow[];
      for (const row of rows) {
        const matches = this.db.db
          .prepare(
            `SELECT turn_id FROM room_turns WHERE room_id=? AND reply_to_turn_id=?
             AND speaker_run_id=? AND node_id=? AND length(trim(content))>0
             AND json_extract(meta_json,'$.execRelay.relayId')=?
             AND json_extract(meta_json,'$.execRelay.isReply')=1
             AND json_extract(meta_json,'$.tool')=?
             AND json_extract(meta_json,'$.sessionId')=?
             AND json_extract(meta_json,'$.resumedOriginal')=1`
          )
          .all(
            String(row.room_id),
            row.relay_turn_id as string,
            String(row.to_run_id),
            row.target_node_id as string | null,
            String(row.relay_id),
            row.target_tool as string | null,
            row.target_session_id as string | null
          ) as { turn_id: string }[];
        if (matches.length === 1 && row.target_session_id && !waitsForSandboxRestoration(row.sandbox_restore_status)) {
          this.db.db
            .prepare(
              `UPDATE room_relay_queue SET status='completed', reply_turn_id=?, error_reason=NULL,
               updated_at=? WHERE relay_id=?`
            )
            .run(matches[0]!.turn_id, Date.now(), String(row.relay_id));
          this.updateSource(row, { status: 'completed', replyTurnId: matches[0]!.turn_id, errorReason: undefined }, events);
          this.onCompleteInTx(row, events);
        } else if (row.status === 'dispatched' || row.status === 'accepted'
          || (row.status === 'queued' && (!row.target_node_id || !row.target_tool || !row.target_snapshot_json))) {
          this.setStateInTx(row, 'timeout_needs_review', '重启后先核对原请求，保留原会话队列', events);
        }
      }
    });
    this.emit(events);
  }

  private setStateInTx(row: RelayRow, status: RoomRelayStatus, reason: string, events: EventRecord[]) {
    this.db.db
      .prepare('UPDATE room_relay_queue SET status=?, error_reason=?, updated_at=? WHERE relay_id=?')
      .run(status, reason, Date.now(), String(row.relay_id));
    this.updateSource(row, { status, errorReason: reason }, events);
  }

  private updateSource(
    row: RelayRow,
    patch: {
      status: RoomRelayStatus;
      replyTurnId?: string;
      errorReason?: string;
      reconciliation?: RoomRelayReconciliationResult;
      resolutionAudit?: RoomRelayResolutionAudit;
      seatBlocker?: RoomRelaySeatBlocker;
    },
    events: EventRecord[]
  ) {
    const roomId = String(row.room_id);
    const turnId = String(row.relay_turn_id);
    const sandboxRestoreStatus = (this.row(String(row.relay_id))?.sandbox_restore_status as RoomSandboxRestoreStatus | null) ?? undefined;
    const turn = this.rooms.getTurns(roomId).find((t) => t.turnId === turnId);
    if (turn?.meta?.dispatchReceipt) {
      const status = patch.status === 'blocked_approval' ? 'failed' : patch.status;
      this.rooms.updateDispatchReceiptTurn(
        roomId,
        turnId,
        {
          relayId: String(row.relay_id),
          status: status as import('@cockpit/contracts').RoomDispatchStatus,
          sandboxRestoreStatus,
          errorReason: patch.errorReason,
          reconciliation: patch.reconciliation,
          resolutionAudit: patch.resolutionAudit,
          seatBlocker: patch.seatBlocker,
          resultSummary: patch.replyTurnId
            ? this.rooms.getTurns(roomId).find((t) => t.turnId === patch.replyTurnId)?.content.slice(0, 800)
            : undefined,
        },
        events
      );
    } else {
      this.rooms.updateExecRelayTurn(roomId, turnId, { ...patch, sandboxRestoreStatus }, events);
    }
  }
}

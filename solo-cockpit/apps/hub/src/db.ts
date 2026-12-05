import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, existsSync, copyFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import {
  type ApprovalRecord,
  type ArtifactRecord,
  type BrainState,
  type BudgetSummary,
  type CommandRecord,
  type EventRecord,
  type GateResultRecord,
  type LeaseRecord,
  type NodeRecord,
  type PlanRecord,
  type RoomRecord,
  type RoomTurnRecord,
  type RunRecord,
  type SnapshotResponse,
  type StudioGroupRecord,
  type StudioTaskRecord,
  type TaskRecord,
  randomId,
  redactUnknown,
  sha256Hex,
} from '@cockpit/contracts';

export interface OutboxRow {
  commandId: string;
  nodeId: string;
  kind: string;
  runId?: string;
  taskId?: string;
  leaseId?: string;
  leaseEpoch?: number;
  expiresAt: number;
  payloadDigest: string;
  payload: Record<string, unknown>;
  deliveryStatus: 'pending' | 'sent' | 'acked' | 'expired';
}

export class HubDatabase {
  public readonly db: DatabaseSync;
  public readonly dbPath: string;
  public readonly dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    mkdirSync(dataDir, { recursive: true });
    this.dbPath = join(dataDir, 'cockpit-hub.sqlite');
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;
    `);
    this.initSchema();
    this.ensureDefaults();
  }

  public close(): void {
    this.db.close();
  }

  /** 原子写事务（BEGIN IMMEDIATE，确保单写者串行一致性，不在事务内做网络/模型等待） */
  public transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // 忽略回滚二次错误
      }
      throw err;
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kv_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS human_sessions (
        session_hash TEXT PRIMARY KEY,
        csrf_token TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS node_tokens (
        node_id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL,
        label TEXT NOT NULL,
        revoked_at INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pairing_codes (
        code_hash TEXT PRIMARY KEY,
        kind TEXT NOT NULL, -- human | node | mcp
        target_id TEXT,
        label TEXT,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mcp_tokens (
        token_hash TEXT PRIMARY KEY,
        actor_id TEXT NOT NULL,
        scopes_json TEXT NOT NULL,
        revoked_at INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS nodes (
        node_id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        os TEXT NOT NULL,
        status TEXT NOT NULL,
        instance_id TEXT,
        connection_epoch INTEGER NOT NULL DEFAULT 0,
        tags_json TEXT NOT NULL,
        profiles_json TEXT NOT NULL,
        workspaces_json TEXT NOT NULL,
        metrics_json TEXT NOT NULL,
        last_heartbeat_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS plans (
        plan_id TEXT NOT NULL,
        plan_revision INTEGER NOT NULL,
        title TEXT NOT NULL,
        digest TEXT NOT NULL,
        created_by TEXT NOT NULL,
        status TEXT NOT NULL,
        confirmed_by TEXT,
        confirmed_at INTEGER,
        expires_at INTEGER,
        steps_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (plan_id, plan_revision)
      );

      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        plan_id TEXT,
        step_id TEXT,
        mode TEXT NOT NULL,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL,
        node_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        workspace_id TEXT,
        gate_id TEXT,
        depends_on_json TEXT NOT NULL,
        active_run_id TEXT,
        active_lease_id TEXT,
        candidate_sha TEXT,
        target_branch TEXT,
        target_old_sha TEXT,
        budget_limit_usd REAL,
        spent_usd REAL NOT NULL DEFAULT 0,
        reserved_usd REAL NOT NULL DEFAULT 0,
        usage_known INTEGER NOT NULL DEFAULT 1,
        repair_count INTEGER NOT NULL DEFAULT 0,
        max_repairs INTEGER NOT NULL DEFAULT 2,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS leases (
        lease_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        lease_epoch INTEGER NOT NULL DEFAULT 1,
        worktree_path TEXT NOT NULL,
        branch TEXT NOT NULL,
        base_sha TEXT NOT NULL,
        head_sha TEXT,
        port_base INTEGER NOT NULL,
        holder_run_id TEXT,
        status TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        profile_version TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 1,
        lease_id TEXT,
        lease_epoch INTEGER,
        native_session_id TEXT,
        execution_identity TEXT NOT NULL,
        status TEXT NOT NULL,
        stop_reason TEXT,
        source_kind TEXT NOT NULL,
        last_source_seq INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL,
        usage_status TEXT NOT NULL DEFAULT 'unknown',
        started_at INTEGER NOT NULL,
        ended_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS commands (
        command_id TEXT PRIMARY KEY,
        actor_id TEXT NOT NULL,
        actor_kind TEXT NOT NULL,
        kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        expected_revision INTEGER,
        request_digest TEXT NOT NULL,
        status TEXT NOT NULL,
        result_ref TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        global_seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        task_id TEXT,
        run_id TEXT,
        room_id TEXT,
        node_id TEXT,
        source_seq INTEGER,
        kind TEXT NOT NULL,
        body_json TEXT NOT NULL,
        caused_by TEXT,
        ts INTEGER NOT NULL,
        UNIQUE (run_id, source_seq)
      );
      CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id, global_seq);
      CREATE INDEX IF NOT EXISTS idx_events_room ON events(room_id, global_seq);

      CREATE TABLE IF NOT EXISTS event_gaps (
        run_id TEXT NOT NULL,
        from_source_seq INTEGER NOT NULL,
        through_source_seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        reason TEXT NOT NULL,
        ts INTEGER NOT NULL,
        PRIMARY KEY (run_id, from_source_seq)
      );

      CREATE TABLE IF NOT EXISTS approvals (
        approval_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        native_request_id TEXT NOT NULL,
        lease_epoch INTEGER,
        action_category TEXT NOT NULL,
        action_summary TEXT NOT NULL,
        action_detail TEXT NOT NULL,
        working_dir TEXT,
        reason TEXT,
        action_digest TEXT NOT NULL,
        scope TEXT NOT NULL,
        supports_task_rule INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        decided_by TEXT,
        decision_reason TEXT,
        applied_at INTEGER,
        revision INTEGER NOT NULL DEFAULT 1,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS budgets (
        account_group TEXT NOT NULL,
        billing_date TEXT NOT NULL,
        timezone TEXT NOT NULL,
        currency TEXT NOT NULL,
        daily_limit REAL NOT NULL,
        spent REAL NOT NULL DEFAULT 0,
        reserved REAL NOT NULL DEFAULT 0,
        pending_unknown REAL NOT NULL DEFAULT 0,
        unknown_usage_count INTEGER NOT NULL DEFAULT 0,
        warning_ratio REAL NOT NULL DEFAULT 0.8,
        PRIMARY KEY (account_group, billing_date)
      );

      CREATE TABLE IF NOT EXISTS budget_reservations (
        call_id TEXT PRIMARY KEY,
        account_group TEXT NOT NULL,
        billing_date TEXT NOT NULL,
        task_id TEXT,
        room_id TEXT,
        reserved_amount REAL NOT NULL,
        settled_amount REAL,
        status TEXT NOT NULL, -- reserved | settled | released | unknown_held
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS outbox (
        command_id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        run_id TEXT,
        task_id TEXT,
        lease_id TEXT,
        lease_epoch INTEGER,
        expires_at INTEGER NOT NULL,
        payload_digest TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        delivery_status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS rooms (
        room_id TEXT PRIMARY KEY,
        topic TEXT NOT NULL,
        question TEXT NOT NULL,
        playbook TEXT NOT NULL,
        artifact_revision TEXT NOT NULL,
        participants_json TEXT NOT NULL,
        current_round INTEGER NOT NULL DEFAULT 1,
        max_rounds INTEGER NOT NULL DEFAULT 4,
        active_speaker_run_id TEXT,
        sealed_round_one INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        budget_limit_usd REAL,
        spent_usd REAL NOT NULL DEFAULT 0,
        reserved_usd REAL NOT NULL DEFAULT 0,
        deadline_at INTEGER NOT NULL,
        conclusion TEXT,
        dissent_notes_json TEXT NOT NULL DEFAULT '[]',
        revision INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS room_turns (
        turn_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        round INTEGER NOT NULL,
        speaker_run_id TEXT NOT NULL,
        speaker_label TEXT NOT NULL,
        node_id TEXT NOT NULL,
        reply_to_turn_id TEXT,
        artifact_revision TEXT NOT NULL,
        content TEXT NOT NULL,
        compressed_content TEXT,
        compression_source TEXT,
        evidence_refs_json TEXT NOT NULL DEFAULT '[]',
        signal TEXT NOT NULL,
        open_question TEXT,
        sealed INTEGER NOT NULL DEFAULT 0,
        meta_json TEXT,
        ts INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS artifacts (
        artifact_id TEXT PRIMARY KEY,
        task_id TEXT,
        run_id TEXT,
        kind TEXT NOT NULL,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        version TEXT NOT NULL,
        project_scope TEXT NOT NULL,
        allowed_destinations_json TEXT NOT NULL,
        truncated INTEGER NOT NULL DEFAULT 0,
        storage_path TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS gate_results (
        gate_result_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        gate_id TEXT NOT NULL,
        gate_digest TEXT NOT NULL,
        candidate_sha TEXT NOT NULL,
        target_old_sha TEXT NOT NULL,
        exit_code INTEGER NOT NULL,
        passed INTEGER NOT NULL,
        protected_changes_json TEXT NOT NULL DEFAULT '[]',
        test_files_changed_json TEXT NOT NULL DEFAULT '[]',
        artifact_id TEXT,
        stale INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS handoffs (
        handoff_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        from_run_id TEXT NOT NULL,
        from_node_id TEXT NOT NULL,
        to_node_id TEXT NOT NULL,
        old_lease_epoch INTEGER,
        new_lease_epoch INTEGER,
        state TEXT NOT NULL,
        packet_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS room_run_bindings (
        run_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        participant_slot_id TEXT NOT NULL,
        speaker_label TEXT NOT NULL,
        node_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        round INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS room_file_leases (
        file_path_norm TEXT PRIMARY KEY,
        file_path TEXT NOT NULL,
        room_id TEXT NOT NULL,
        holder_agent TEXT NOT NULL,
        reason TEXT,
        acquired_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS studio_groups (
        group_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        title TEXT NOT NULL,
        integrator_run_id TEXT NOT NULL,
        integrator_label TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        state_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_studio_groups_room ON studio_groups(room_id, updated_at);

      CREATE TABLE IF NOT EXISTS studio_tasks (
        task_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        group_id TEXT NOT NULL,
        title TEXT NOT NULL,
        owner_run_id TEXT NOT NULL,
        status TEXT NOT NULL,
        current_step TEXT NOT NULL,
        handoff_rev INTEGER NOT NULL DEFAULT 0,
        state_json TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_studio_tasks_room ON studio_tasks(room_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_studio_tasks_group ON studio_tasks(group_id, created_at);

      CREATE TABLE IF NOT EXISTS studio_drafts (
        draft_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        host_term INTEGER NOT NULL,
        draft_digest TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending_review',
        approved_group_id TEXT,
        state_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_studio_drafts_room ON studio_drafts(room_id, created_at);

      CREATE TABLE IF NOT EXISTS studio_transfers (
        transfer_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        status TEXT NOT NULL,
        state_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_studio_transfers_room ON studio_transfers(room_id, created_at);

      CREATE TABLE IF NOT EXISTS quota_pool_ledger (
        pool_key TEXT PRIMARY KEY,
        state_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS studio_file_leases (
        lease_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        file_path_norm TEXT NOT NULL,
        status TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        state_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_studio_file_leases_room ON studio_file_leases(room_id, status, expires_at);
      CREATE INDEX IF NOT EXISTS idx_studio_file_leases_path ON studio_file_leases(file_path_norm, status);

      CREATE TABLE IF NOT EXISTS studio_threads (
        thread_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        status TEXT NOT NULL,
        state_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_studio_threads_room ON studio_threads(room_id, created_at);

      CREATE TABLE IF NOT EXISTS studio_change_cards (
        change_card_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        group_id TEXT NOT NULL,
        status TEXT NOT NULL,
        state_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_studio_change_cards_room ON studio_change_cards(room_id, created_at);

      CREATE TABLE IF NOT EXISTS room_turn_requests (
        request_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        round INTEGER NOT NULL,
        proposal_version INTEGER NOT NULL DEFAULT 1,
        speaker_run_id TEXT NOT NULL,
        target_session_id TEXT,
        verify_code TEXT NOT NULL,
        status TEXT NOT NULL,
        staged_content TEXT,
        staged_signal TEXT,
        staged_content_hash TEXT,
        staged_meta_json TEXT,
        reply_turn_id TEXT,
        verification_note TEXT,
        buddy_id_corroborated INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_room_turn_req_room_seat ON room_turn_requests(room_id, speaker_run_id, status);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_room_turn_req_active_one
        ON room_turn_requests(room_id)
        WHERE status IN ('pending', 'pending_verify');

      CREATE TABLE IF NOT EXISTS room_relay_queue (
        relay_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        group_id TEXT,
        task_id TEXT,
        from_run_id TEXT NOT NULL,
        from_label TEXT NOT NULL,
        to_run_id TEXT NOT NULL,
        to_label TEXT NOT NULL,
        kind TEXT NOT NULL,
        content TEXT NOT NULL,
        thread_root_turn_id TEXT,
        relay_turn_id TEXT,
        reply_turn_id TEXT,
        round_depth INTEGER NOT NULL DEFAULT 1,
        max_depth INTEGER NOT NULL DEFAULT 3,
        idempotency_key TEXT NOT NULL,
        status TEXT NOT NULL,
        error_reason TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (room_id, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS idx_room_relay_room_to_status
        ON room_relay_queue(room_id, to_run_id, status, created_at);

      CREATE TABLE IF NOT EXISTS room_brain_requests (
        request_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        trigger_kind TEXT NOT NULL,
        task_id TEXT,
        user_message TEXT,
        prompt TEXT NOT NULL,
        target_session_id TEXT NOT NULL,
        anchor TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        claimed_by TEXT,
        human_turn_id TEXT,
        reply_turn_id TEXT,
        reply_text TEXT,
        actions_json TEXT,
        error_reason TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_room_brain_req_status
        ON room_brain_requests(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_room_brain_req_room
        ON room_brain_requests(room_id, created_at);
    `);

    // 兼容存量 SQLite 数据库的增量列迁移
    for (const ddl of [
      'ALTER TABLE room_turns ADD COLUMN meta_json TEXT',
      'ALTER TABLE room_turns ADD COLUMN short_id TEXT',
      'ALTER TABLE room_turns ADD COLUMN turn_seq INTEGER',
      'ALTER TABLE rooms ADD COLUMN room_name TEXT',
      'ALTER TABLE rooms ADD COLUMN state_json TEXT',
      'ALTER TABLE room_turn_requests ADD COLUMN delivery_status TEXT',
      'ALTER TABLE room_turn_requests ADD COLUMN delivery_note TEXT',
      'ALTER TABLE room_relay_queue ADD COLUMN target_node_id TEXT',
      'ALTER TABLE room_relay_queue ADD COLUMN target_tool TEXT',
      'ALTER TABLE room_relay_queue ADD COLUMN target_session_id TEXT',
      'ALTER TABLE room_relay_queue ADD COLUMN rpc_req_id TEXT',
      'ALTER TABLE room_relay_queue ADD COLUMN native_request_id TEXT',
      'ALTER TABLE room_relay_queue ADD COLUMN sandbox_restore_status TEXT',
      'ALTER TABLE room_relay_queue ADD COLUMN spec_digest TEXT',
      'ALTER TABLE room_relay_queue ADD COLUMN target_snapshot_json TEXT',
      'ALTER TABLE room_relay_queue ADD COLUMN task_handoff_rev INTEGER',
      'ALTER TABLE room_relay_queue ADD COLUMN reconciliation_json TEXT',
      'ALTER TABLE room_relay_queue ADD COLUMN resolution_audit_json TEXT',
    ]) {
      try {
        this.db.exec(ddl);
      } catch {
        // 列已存在时静默跳过
      }
    }
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_wb_delivery_session
      ON room_turn_requests(target_session_id, delivery_status, status)`);
    this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_relay_live_session
      ON room_relay_queue(target_node_id, target_tool, target_session_id)
      WHERE target_session_id IS NOT NULL AND status IN ('dispatched','accepted','timeout_needs_review');
      CREATE UNIQUE INDEX IF NOT EXISTS idx_relay_rpc_request
      ON room_relay_queue(rpc_req_id) WHERE rpc_req_id IS NOT NULL;`);
  }

  private ensureDefaults(): void {
    this.transaction(() => {
      const existingStream = this.getMeta('stream_id');
      if (!existingStream) {
        this.setMeta('stream_id', randomId('stream', 8));
        this.setMeta('schema_version', '1');
      }
      if (!this.getMeta('brain_state')) {
        const defaultBrain: BrainState = {
          activeProfileId: 'mock-brain',
          activeNodeId: 'local-win11',
          wakePolicy: 'manual',
          maxToolsPerWake: 8,
          messages: [
            {
              id: randomId('msg', 4),
              role: 'brain',
              text: '主脑已就绪（默认手动唤醒 + 提案确认模式，零自动烧钱）。请描述需求或点击「新建任务」直接人工派单。',
              ts: Date.now(),
            },
          ],
        };
        this.setMeta('brain_state', JSON.stringify(defaultBrain));
      }
      const today = this.getBillingDate('Asia/Shanghai');
      this.db
        .prepare(
          `INSERT OR IGNORE INTO budgets (account_group, billing_date, timezone, currency, daily_limit, spent, reserved, pending_unknown, unknown_usage_count, warning_ratio)
           VALUES (?, ?, 'Asia/Shanghai', 'USD', ?, 0, 0, 0, 0, 0.8)`
        )
        .run('default-api', today, 10.0);
    });
  }

  public getBillingDate(timezone = 'Asia/Shanghai'): string {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    return fmt.format(new Date());
  }

  public getMeta(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM kv_meta WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value;
  }

  public setMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO kv_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  public getStreamId(): string {
    return this.getMeta('stream_id')!;
  }

  public getBrainState(): BrainState {
    return JSON.parse(this.getMeta('brain_state')!) as BrainState;
  }

  public saveBrainState(state: BrainState): void {
    this.setMeta('brain_state', JSON.stringify(redactUnknown(state)));
  }

  public getLatestGlobalSeq(): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(global_seq), 0) AS seq FROM events').get() as { seq: number };
    return Number(row.seq);
  }

  /** 追加事件并返回已提交的 globalSeq（所有敏感字段强制脱敏） */
  public appendEvent(input: {
    eventId?: string;
    taskId?: string;
    runId?: string;
    roomId?: string;
    nodeId?: string;
    sourceSeq?: number;
    kind: EventRecord['kind'];
    body: Record<string, unknown>;
    causedBy?: string;
    ts?: number;
  }): EventRecord {
    const eventId = input.eventId ?? randomId('ev', 8);
    const ts = input.ts ?? Date.now();
    const safeBody = redactUnknown(input.body);
    const res = this.db
      .prepare(
        `INSERT INTO events (event_id, task_id, run_id, room_id, node_id, source_seq, kind, body_json, caused_by, ts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        eventId,
        input.taskId ?? null,
        input.runId ?? null,
        input.roomId ?? null,
        input.nodeId ?? null,
        input.sourceSeq ?? null,
        input.kind,
        JSON.stringify(safeBody),
        input.causedBy ?? null,
        ts
      );
    return {
      globalSeq: Number(res.lastInsertRowid),
      eventId,
      taskId: input.taskId,
      runId: input.runId,
      roomId: input.roomId,
      nodeId: input.nodeId,
      sourceSeq: input.sourceSeq,
      kind: input.kind,
      body: safeBody,
      causedBy: input.causedBy,
      ts,
    };
  }

  public getEventsAfter(afterSeq: number, limit = 500): EventRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM events WHERE global_seq > ? ORDER BY global_seq ASC LIMIT ?')
      .all(afterSeq, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapEventRow(r));
  }

  private mapEventRow(r: Record<string, unknown>): EventRecord {
    return {
      globalSeq: Number(r.global_seq),
      eventId: String(r.event_id),
      taskId: r.task_id ? String(r.task_id) : undefined,
      runId: r.run_id ? String(r.run_id) : undefined,
      roomId: r.room_id ? String(r.room_id) : undefined,
      nodeId: r.node_id ? String(r.node_id) : undefined,
      sourceSeq: r.source_seq !== null && r.source_seq !== undefined ? Number(r.source_seq) : undefined,
      kind: String(r.kind) as EventRecord['kind'],
      body: JSON.parse(String(r.body_json)) as Record<string, unknown>,
      causedBy: r.caused_by ? String(r.caused_by) : undefined,
      ts: Number(r.ts),
    };
  }

  public getCommand(commandId: string): CommandRecord | undefined {
    const r = this.db.prepare('SELECT * FROM commands WHERE command_id = ?').get(commandId) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return this.mapCommandRow(r);
  }

  private mapCommandRow(r: Record<string, unknown>): CommandRecord {
    return {
      commandId: String(r.command_id),
      actorId: String(r.actor_id),
      actorKind: String(r.actor_kind) as CommandRecord['actorKind'],
      kind: String(r.kind),
      targetId: String(r.target_id),
      expectedRevision: r.expected_revision !== null && r.expected_revision !== undefined ? Number(r.expected_revision) : undefined,
      requestDigest: String(r.request_digest),
      status: String(r.status) as CommandRecord['status'],
      resultRef: r.result_ref ? String(r.result_ref) : undefined,
      error: r.error ? String(r.error) : undefined,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  public enqueueOutbox(row: Omit<OutboxRow, 'deliveryStatus'>): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO outbox (command_id, node_id, kind, run_id, task_id, lease_id, lease_epoch, expires_at, payload_digest, payload_json, delivery_status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
      )
      .run(
        row.commandId,
        row.nodeId,
        row.kind,
        row.runId ?? null,
        row.taskId ?? null,
        row.leaseId ?? null,
        row.leaseEpoch ?? null,
        row.expiresAt,
        row.payloadDigest,
        JSON.stringify(row.payload),
        now,
        now
      );
  }

  public getPendingOutboxForNode(nodeId: string): OutboxRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM outbox WHERE node_id = ? AND delivery_status IN ('pending', 'sent') ORDER BY created_at ASC`)
      .all(nodeId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      commandId: String(r.command_id),
      nodeId: String(r.node_id),
      kind: String(r.kind),
      runId: r.run_id ? String(r.run_id) : undefined,
      taskId: r.task_id ? String(r.task_id) : undefined,
      leaseId: r.lease_id ? String(r.lease_id) : undefined,
      leaseEpoch: r.lease_epoch !== null && r.lease_epoch !== undefined ? Number(r.lease_epoch) : undefined,
      expiresAt: Number(r.expires_at),
      payloadDigest: String(r.payload_digest),
      payload: JSON.parse(String(r.payload_json)) as Record<string, unknown>,
      deliveryStatus: String(r.delivery_status) as OutboxRow['deliveryStatus'],
    }));
  }

  /** 原子预留预算（调用前检查日额度 + 账户组，防止并发争用突破上限） */
  public reserveBudgetAtomic(params: {
    callId: string;
    accountGroup: string;
    amount: number;
    taskId?: string;
    roomId?: string;
  }): { ok: true; alreadyReserved?: boolean } | { ok: false; reason: string } {
    if (params.amount <= 0) return { ok: true };
    const existing = this.db.prepare('SELECT * FROM budget_reservations WHERE call_id = ?').get(params.callId) as
      | Record<string, unknown>
      | undefined;
    if (existing) return { ok: true, alreadyReserved: true };

    const billingDate = this.getBillingDate('Asia/Shanghai');
    let budget = this.db
      .prepare('SELECT * FROM budgets WHERE account_group = ? AND billing_date = ?')
      .get(params.accountGroup, billingDate) as Record<string, unknown> | undefined;

    if (!budget) {
      this.db
        .prepare(
          `INSERT INTO budgets (account_group, billing_date, timezone, currency, daily_limit, spent, reserved, pending_unknown, unknown_usage_count, warning_ratio)
           VALUES (?, ?, 'Asia/Shanghai', 'USD', 10.0, 0, 0, 0, 0, 0.8)`
        )
        .run(params.accountGroup, billingDate);
      budget = this.db
        .prepare('SELECT * FROM budgets WHERE account_group = ? AND billing_date = ?')
        .get(params.accountGroup, billingDate) as Record<string, unknown>;
    }

    const dailyLimit = Number(budget.daily_limit);
    const used = Number(budget.spent) + Number(budget.reserved) + Number(budget.pending_unknown);
    if (used + params.amount > dailyLimit + 1e-9) {
      return {
        ok: false,
        reason: `预算不足：账号组 ${params.accountGroup} 今日已用/预留 $${used.toFixed(4)} + 本次 $${params.amount.toFixed(4)} 超过上限 $${dailyLimit.toFixed(2)}`,
      };
    }

    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO budget_reservations (call_id, account_group, billing_date, task_id, room_id, reserved_amount, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'reserved', ?, ?)`
      )
      .run(params.callId, params.accountGroup, billingDate, params.taskId ?? null, params.roomId ?? null, params.amount, now, now);

    this.db
      .prepare('UPDATE budgets SET reserved = reserved + ? WHERE account_group = ? AND billing_date = ?')
      .run(params.amount, params.accountGroup, billingDate);

    if (params.taskId) {
      this.db.prepare('UPDATE tasks SET reserved_usd = reserved_usd + ?, updated_at = ? WHERE task_id = ?').run(params.amount, now, params.taskId);
    }
    if (params.roomId) {
      this.db.prepare('UPDATE rooms SET reserved_usd = reserved_usd + ?, updated_at = ? WHERE room_id = ?').run(params.amount, now, params.roomId);
    }
    return { ok: true };
  }

  /** 按 callId 结算预算（释放多余预留；若结果未知则转入 pending_unknown 保留占用） */
  public settleBudget(callId: string, outcome: { status: 'settled'; actualCost: number } | { status: 'released' } | { status: 'unknown_held' }): void {
    const r = this.db.prepare('SELECT * FROM budget_reservations WHERE call_id = ?').get(callId) as Record<string, unknown> | undefined;
    if (!r || r.status !== 'reserved') return;
    const reservedAmt = Number(r.reserved_amount);
    const group = String(r.account_group);
    const bDate = String(r.billing_date);
    const taskId = r.task_id ? String(r.task_id) : undefined;
    const roomId = r.room_id ? String(r.room_id) : undefined;
    const now = Date.now();

    if (outcome.status === 'settled') {
      this.db
        .prepare(`UPDATE budget_reservations SET status = 'settled', settled_amount = ?, updated_at = ? WHERE call_id = ?`)
        .run(outcome.actualCost, now, callId);
      this.db
        .prepare('UPDATE budgets SET reserved = MAX(0, reserved - ?), spent = spent + ? WHERE account_group = ? AND billing_date = ?')
        .run(reservedAmt, outcome.actualCost, group, bDate);
      if (taskId) {
        this.db
          .prepare('UPDATE tasks SET reserved_usd = MAX(0, reserved_usd - ?), spent_usd = spent_usd + ?, updated_at = ? WHERE task_id = ?')
          .run(reservedAmt, outcome.actualCost, now, taskId);
      }
      if (roomId) {
        this.db
          .prepare('UPDATE rooms SET reserved_usd = MAX(0, reserved_usd - ?), spent_usd = spent_usd + ?, updated_at = ? WHERE room_id = ?')
          .run(reservedAmt, outcome.actualCost, now, roomId);
      }
    } else if (outcome.status === 'released') {
      this.db.prepare(`UPDATE budget_reservations SET status = 'released', settled_amount = 0, updated_at = ? WHERE call_id = ?`).run(now, callId);
      this.db.prepare('UPDATE budgets SET reserved = MAX(0, reserved - ?) WHERE account_group = ? AND billing_date = ?').run(reservedAmt, group, bDate);
      if (taskId) {
        this.db.prepare('UPDATE tasks SET reserved_usd = MAX(0, reserved_usd - ?), updated_at = ? WHERE task_id = ?').run(reservedAmt, now, taskId);
      }
      if (roomId) {
        this.db.prepare('UPDATE rooms SET reserved_usd = MAX(0, reserved_usd - ?), updated_at = ? WHERE room_id = ?').run(reservedAmt, now, roomId);
      }
    } else {
      this.db.prepare(`UPDATE budget_reservations SET status = 'unknown_held', updated_at = ? WHERE call_id = ?`).run(now, callId);
      this.db
        .prepare(
          'UPDATE budgets SET reserved = MAX(0, reserved - ?), pending_unknown = pending_unknown + ?, unknown_usage_count = unknown_usage_count + 1 WHERE account_group = ? AND billing_date = ?'
        )
        .run(reservedAmt, reservedAmt, group, bDate);
    }
  }

  /** 一致性只读快照（与 snapshotSeq 严格对齐） */
  public getSnapshot(): SnapshotResponse {
    const streamId = this.getStreamId();
    const snapshotSeq = this.getLatestGlobalSeq();
    const nodes = (this.db.prepare('SELECT * FROM nodes ORDER BY created_at ASC').all() as Array<Record<string, unknown>>).map(
      (r): NodeRecord => ({
        nodeId: String(r.node_id),
        label: String(r.label),
        os: String(r.os) as NodeRecord['os'],
        status: String(r.status) as NodeRecord['status'],
        instanceId: r.instance_id ? String(r.instance_id) : undefined,
        connectionEpoch: Number(r.connection_epoch),
        tags: JSON.parse(String(r.tags_json)),
        profiles: JSON.parse(String(r.profiles_json)),
        workspaces: JSON.parse(String(r.workspaces_json)),
        metrics: JSON.parse(String(r.metrics_json)),
        lastHeartbeatAt: Number(r.last_heartbeat_at),
        createdAt: Number(r.created_at),
      })
    );

    const plans = (this.db.prepare('SELECT * FROM plans ORDER BY created_at DESC LIMIT 50').all() as Array<Record<string, unknown>>).map(
      (r): PlanRecord => ({
        planId: String(r.plan_id),
        planRevision: Number(r.plan_revision),
        title: String(r.title),
        digest: String(r.digest),
        createdBy: String(r.created_by),
        status: String(r.status) as PlanRecord['status'],
        confirmedBy: r.confirmed_by ? String(r.confirmed_by) : undefined,
        confirmedAt: r.confirmed_at ? Number(r.confirmed_at) : undefined,
        expiresAt: r.expires_at ? Number(r.expires_at) : undefined,
        steps: JSON.parse(String(r.steps_json)),
        createdAt: Number(r.created_at),
      })
    );

    const tasks = (this.db.prepare('SELECT * FROM tasks ORDER BY created_at DESC LIMIT 100').all() as Array<Record<string, unknown>>).map(
      (r): TaskRecord => ({
        taskId: String(r.task_id),
        planId: r.plan_id ? String(r.plan_id) : undefined,
        stepId: r.step_id ? String(r.step_id) : undefined,
        mode: String(r.mode) as TaskRecord['mode'],
        title: String(r.title),
        goal: String(r.goal),
        revision: Number(r.revision),
        status: String(r.status) as TaskRecord['status'],
        nodeId: String(r.node_id),
        profileId: String(r.profile_id),
        workspaceId: r.workspace_id ? String(r.workspace_id) : undefined,
        gateId: r.gate_id ? String(r.gate_id) : undefined,
        dependsOn: JSON.parse(String(r.depends_on_json)),
        activeRunId: r.active_run_id ? String(r.active_run_id) : undefined,
        activeLeaseId: r.active_lease_id ? String(r.active_lease_id) : undefined,
        candidateSha: r.candidate_sha ? String(r.candidate_sha) : undefined,
        targetBranch: r.target_branch ? String(r.target_branch) : undefined,
        targetOldSha: r.target_old_sha ? String(r.target_old_sha) : undefined,
        budgetLimitUsd: r.budget_limit_usd !== null && r.budget_limit_usd !== undefined ? Number(r.budget_limit_usd) : undefined,
        spentUsd: Number(r.spent_usd),
        reservedUsd: Number(r.reserved_usd),
        usageKnown: Boolean(r.usage_known),
        repairCount: Number(r.repair_count),
        maxRepairs: Number(r.max_repairs),
        createdAt: Number(r.created_at),
        updatedAt: Number(r.updated_at),
      })
    );

    const leases = (this.db.prepare('SELECT * FROM leases ORDER BY updated_at DESC LIMIT 100').all() as Array<Record<string, unknown>>).map(
      (r): LeaseRecord => ({
        leaseId: String(r.lease_id),
        taskId: String(r.task_id),
        nodeId: String(r.node_id),
        workspaceId: String(r.workspace_id),
        leaseEpoch: Number(r.lease_epoch),
        worktreePath: String(r.worktree_path),
        branch: String(r.branch),
        baseSha: String(r.base_sha),
        headSha: r.head_sha ? String(r.head_sha) : undefined,
        portBase: Number(r.port_base),
        holderRunId: r.holder_run_id ? String(r.holder_run_id) : undefined,
        status: String(r.status) as LeaseRecord['status'],
        updatedAt: Number(r.updated_at),
      })
    );

    const runs = (this.db.prepare('SELECT * FROM runs ORDER BY started_at DESC LIMIT 150').all() as Array<Record<string, unknown>>).map(
      (r): RunRecord => ({
        runId: String(r.run_id),
        taskId: String(r.task_id),
        nodeId: String(r.node_id),
        profileId: String(r.profile_id),
        profileVersion: String(r.profile_version),
        attempt: Number(r.attempt),
        leaseId: r.lease_id ? String(r.lease_id) : undefined,
        leaseEpoch: r.lease_epoch !== null && r.lease_epoch !== undefined ? Number(r.lease_epoch) : undefined,
        nativeSessionId: r.native_session_id ? String(r.native_session_id) : undefined,
        executionIdentity: String(r.execution_identity),
        status: String(r.status) as RunRecord['status'],
        stopReason: r.stop_reason ? String(r.stop_reason) : undefined,
        sourceKind: String(r.source_kind) as RunRecord['sourceKind'],
        lastSourceSeq: Number(r.last_source_seq),
        inputTokens: Number(r.input_tokens),
        outputTokens: Number(r.output_tokens),
        cachedTokens: Number(r.cached_tokens),
        costUsd: r.cost_usd !== null && r.cost_usd !== undefined ? Number(r.cost_usd) : undefined,
        usageStatus: String(r.usage_status) as RunRecord['usageStatus'],
        startedAt: Number(r.started_at),
        endedAt: r.ended_at ? Number(r.ended_at) : undefined,
      })
    );

    const integratedRoomIds = new Set<string>();
    const integratedGroupIds = new Set<string>();
    for (const gRow of this.db.prepare("SELECT room_id, group_id FROM studio_groups WHERE status = 'integrated'").all() as Array<{
      room_id: string;
      group_id: string;
    }>) {
      integratedRoomIds.add(String(gRow.room_id));
      integratedGroupIds.add(String(gRow.group_id));
    }
    const verifiedReportRoomIds = new Set<string>(
      (
        this.db
          .prepare(
            "SELECT DISTINCT room_id FROM room_turns WHERE json_extract(meta_json, '$.cardType') = 'studio_report' AND json_extract(meta_json, '$.studioReport.stageLabel') = 'verified_live'"
          )
          .all() as Array<{ room_id: string }>
      ).map((r) => String(r.room_id))
    );

    const rooms = (this.db.prepare('SELECT * FROM rooms ORDER BY updated_at DESC LIMIT 50').all() as Array<Record<string, unknown>>).map(
      (r): RoomRecord => {
        const extra = r.state_json ? (JSON.parse(String(r.state_json)) as Partial<RoomRecord> & { lastTopicStage?: RoomRecord['topicStage'] }) : {};
        const roomId = String(r.room_id);
        const status = String(r.status) as RoomRecord['status'];
        const activeGroupId = typeof extra.activeGroupId === 'string' ? extra.activeGroupId : undefined;
        const hasRealDelivery =
          (activeGroupId ? integratedGroupIds.has(activeGroupId) : integratedRoomIds.has(roomId)) ||
          verifiedReportRoomIds.has(roomId);
        let topicStage: RoomRecord['topicStage'];
        if (hasRealDelivery) {
          topicStage = 'delivered';
        } else if (status === 'executing') {
          topicStage = 'executing';
        } else if (status === 'consensus') {
          topicStage = 'confirm_plan';
        } else if (status === 'closed') {
          topicStage =
            extra.lastTopicStage && extra.lastTopicStage !== 'delivered'
              ? extra.lastTopicStage
              : activeGroupId
                ? 'executing'
                : extra.pinnedSummary?.triggerReason === 'consensus'
                  ? 'confirm_plan'
                  : 'discussing';
        } else {
          topicStage = 'discussing';
        }
        return {
          roomId,
          topic: String(r.topic),
          question: String(r.question),
          playbook: String(r.playbook) as RoomRecord['playbook'],
          artifactRevision: String(r.artifact_revision),
          participants: JSON.parse(String(r.participants_json)),
          currentRound: Number(r.current_round),
          maxRounds: Number(r.max_rounds),
          activeSpeakerRunId: r.active_speaker_run_id ? String(r.active_speaker_run_id) : undefined,
          sealedRoundOne: Boolean(r.sealed_round_one),
          status,
          budgetLimitUsd: r.budget_limit_usd !== null && r.budget_limit_usd !== undefined ? Number(r.budget_limit_usd) : undefined,
          spentUsd: Number(r.spent_usd),
          reservedUsd: Number(r.reserved_usd),
          deadlineAt: Number(r.deadline_at),
          conclusion: r.conclusion ? String(r.conclusion) : undefined,
          dissentNotes: JSON.parse(String(r.dissent_notes_json)),
          activeGroupId,
          executionStartedAt: typeof extra.executionStartedAt === 'number' ? extra.executionStartedAt : undefined,
          teamGroupId: typeof extra.teamGroupId === 'string' ? extra.teamGroupId : undefined,
          teamGroupName: typeof extra.teamGroupName === 'string' ? extra.teamGroupName : undefined,
          sourceRoomId: typeof extra.sourceRoomId === 'string' ? extra.sourceRoomId : undefined,
          topicStage,
          topicPaused: Boolean(extra.topicPaused || status === 'paused' || status === 'pause_pending'),
          topicWithdrawn: Boolean(extra.topicWithdrawn),
          topicWithdrawImpact: extra.topicWithdrawImpact,
          titleMode: extra.titleMode ?? 'auto',
          titleVer: extra.titleVer ?? 1,
          stage: extra.stage ?? 1,
          proposalVersion: extra.proposalVersion ?? 1,
          proposalText: extra.proposalText ?? String(r.question),
          hostRunId: extra.hostRunId,
          hostTerm: extra.hostTerm ?? 1,
          memberVer: extra.memberVer ?? 1,
          pendingQuestions: extra.pendingQuestions ?? [],
          pinnedSummary: extra.pinnedSummary,
          statusBanner: extra.statusBanner,
          statusLinkTurnId: extra.statusLinkTurnId,
          statusLinkShortId: extra.statusLinkShortId,
          revision: Number(r.revision),
          createdAt: Number(r.created_at),
          updatedAt: Number(r.updated_at),
        };
      }
    );

    const roomTurns = (this.db.prepare('SELECT * FROM room_turns ORDER BY COALESCE(turn_seq, 0) ASC, ts ASC LIMIT 400').all() as Array<Record<string, unknown>>).map(
      (r): RoomTurnRecord => ({
        turnId: String(r.turn_id),
        shortId: r.short_id ? String(r.short_id) : undefined,
        turnSeq: r.turn_seq !== null && r.turn_seq !== undefined ? Number(r.turn_seq) : undefined,
        roomId: String(r.room_id),
        round: Number(r.round),
        speakerRunId: String(r.speaker_run_id),
        speakerLabel: String(r.speaker_label),
        nodeId: String(r.node_id),
        replyToTurnId: r.reply_to_turn_id ? String(r.reply_to_turn_id) : undefined,
        artifactRevision: String(r.artifact_revision),
        content: String(r.content),
        compressedContent: r.compressed_content ? String(r.compressed_content) : undefined,
        compressionSource: r.compression_source ? (String(r.compression_source) as 'rule' | 'l1_model') : undefined,
        evidenceRefs: JSON.parse(String(r.evidence_refs_json)),
        signal: String(r.signal) as RoomTurnRecord['signal'],
        openQuestion: r.open_question ? String(r.open_question) : undefined,
        sealed: Boolean(r.sealed),
        meta: r.meta_json ? JSON.parse(String(r.meta_json)) : undefined,
        ts: Number(r.ts),
      })
    );

    const approvals = (this.db.prepare('SELECT * FROM approvals ORDER BY created_at DESC LIMIT 100').all() as Array<Record<string, unknown>>).map(
      (r): ApprovalRecord => ({
        approvalId: String(r.approval_id),
        taskId: String(r.task_id),
        runId: String(r.run_id),
        nodeId: String(r.node_id),
        nativeRequestId: String(r.native_request_id),
        leaseEpoch: r.lease_epoch !== null && r.lease_epoch !== undefined ? Number(r.lease_epoch) : undefined,
        actionCategory: String(r.action_category),
        actionSummary: String(r.action_summary),
        actionDetail: String(r.action_detail),
        workingDir: r.working_dir ? String(r.working_dir) : undefined,
        reason: r.reason ? String(r.reason) : undefined,
        actionDigest: String(r.action_digest),
        scope: String(r.scope) as ApprovalRecord['scope'],
        supportsTaskRule: Boolean(r.supports_task_rule),
        status: String(r.status) as ApprovalRecord['status'],
        decidedBy: r.decided_by ? String(r.decided_by) : undefined,
        decisionReason: r.decision_reason ? String(r.decision_reason) : undefined,
        appliedAt: r.applied_at ? Number(r.applied_at) : undefined,
        revision: Number(r.revision),
        expiresAt: Number(r.expires_at),
        createdAt: Number(r.created_at),
      })
    );

    const commands = (this.db.prepare('SELECT * FROM commands ORDER BY updated_at DESC LIMIT 100').all() as Array<Record<string, unknown>>).map((r) =>
      this.mapCommandRow(r)
    );

    const budgets = (this.db.prepare('SELECT * FROM budgets ORDER BY billing_date DESC LIMIT 20').all() as Array<Record<string, unknown>>).map(
      (r): BudgetSummary => ({
        accountGroup: String(r.account_group),
        billingDate: String(r.billing_date),
        timezone: String(r.timezone),
        currency: String(r.currency) as 'USD' | 'CNY',
        dailyLimit: Number(r.daily_limit),
        spent: Number(r.spent),
        reserved: Number(r.reserved),
        pendingUnknown: Number(r.pending_unknown),
        unknownUsageCount: Number(r.unknown_usage_count),
        warningThresholdRatio: Number(r.warning_ratio),
      })
    );

    const gateResults = (this.db.prepare('SELECT * FROM gate_results ORDER BY created_at DESC LIMIT 80').all() as Array<Record<string, unknown>>).map(
      (r): GateResultRecord => ({
        gateResultId: String(r.gate_result_id),
        taskId: String(r.task_id),
        runId: String(r.run_id),
        gateId: String(r.gate_id),
        gateDigest: String(r.gate_digest),
        candidateSha: String(r.candidate_sha),
        targetOldSha: String(r.target_old_sha),
        exitCode: Number(r.exit_code),
        passed: Boolean(r.passed),
        protectedChanges: JSON.parse(String(r.protected_changes_json)),
        testFilesChanged: JSON.parse(String(r.test_files_changed_json)),
        artifactId: r.artifact_id ? String(r.artifact_id) : undefined,
        stale: Boolean(r.stale),
        durationMs: Number(r.duration_ms),
        createdAt: Number(r.created_at),
      })
    );

    const studioGroups = (
      this.db.prepare('SELECT state_json FROM studio_groups ORDER BY created_at DESC LIMIT 80').all() as Array<{ state_json: string }>
    ).map((r) => JSON.parse(String(r.state_json)) as StudioGroupRecord);

    const studioTasks = (
      this.db.prepare('SELECT state_json FROM studio_tasks ORDER BY created_at ASC LIMIT 300').all() as Array<{ state_json: string }>
    ).map((r) => JSON.parse(String(r.state_json)) as StudioTaskRecord);

    const recentEvents = (
      this.db.prepare('SELECT * FROM events ORDER BY global_seq DESC LIMIT 400').all() as Array<Record<string, unknown>>
    )
      .reverse()
      .map((r) => this.mapEventRow(r));

    return {
      streamId,
      snapshotSeq,
      serverTime: Date.now(),
      brain: this.getBrainState(),
      nodes,
      plans,
      tasks,
      leases,
      runs,
      rooms,
      roomTurns,
      studioGroups,
      studioTasks,
      approvals,
      commands,
      budgets,
      gateResults,
      recentEvents,
    };
  }

  /** 一致性在线备份（VACUUM INTO + 制品哈希清单，供迁移至 Win2019 云机） */
  public createConsistentBackup(backupDir: string): {
    backupDbPath: string;
    manifestPath: string;
    streamId: string;
    lastGlobalSeq: number;
    artifactCount: number;
  } {
    mkdirSync(backupDir, { recursive: true });
    const backupDbPath = join(backupDir, 'cockpit-hub.sqlite');
    const escapedPath = backupDbPath.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escapedPath}'`);

    const streamId = this.getStreamId();
    const lastGlobalSeq = this.getLatestGlobalSeq();
    const artifacts = this.db.prepare('SELECT * FROM artifacts').all() as Array<Record<string, unknown>>;
    const artifactBackupDir = join(backupDir, 'artifacts');
    mkdirSync(artifactBackupDir, { recursive: true });

    const copied: Array<{ artifactId: string; sha256: string; sizeBytes: number; filename: string }> = [];
    for (const a of artifacts) {
      const src = String(a.storage_path);
      if (existsSync(src)) {
        const dest = join(artifactBackupDir, `${String(a.artifact_id)}.bin`);
        mkdirSync(dirname(dest), { recursive: true });
        copyFileSync(src, dest);
        copied.push({
          artifactId: String(a.artifact_id),
          sha256: String(a.sha256),
          sizeBytes: Number(a.size_bytes),
          filename: String(a.filename),
        });
      }
    }

    const manifest = {
      schemaVersion: this.getMeta('schema_version') ?? '1',
      streamId,
      lastGlobalSeq,
      createdAt: Date.now(),
      note: '恢复至新机器/云机时请执行完整性校验并生成新 streamId、重新配对节点凭据',
      artifacts: copied,
    };
    const manifestPath = join(backupDir, 'backup-manifest.json');
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    return { backupDbPath, manifestPath, streamId, lastGlobalSeq, artifactCount: copied.length };
  }

  /** 从备份恢复到新目录时自动切换 streamId，防止旧客户端错误复用旧游标 */
  public rotateStreamIdAfterRestore(): string {
    const next = randomId('stream', 8);
    this.setMeta('stream_id', next);
    return next;
  }

  public getArtifactRecord(artifactId: string): (ArtifactRecord & { storagePath: string }) | undefined {
    const r = this.db.prepare('SELECT * FROM artifacts WHERE artifact_id = ?').get(artifactId) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return {
      artifactId: String(r.artifact_id),
      taskId: r.task_id ? String(r.task_id) : undefined,
      runId: r.run_id ? String(r.run_id) : undefined,
      kind: String(r.kind) as ArtifactRecord['kind'],
      filename: String(r.filename),
      mimeType: String(r.mime_type),
      sizeBytes: Number(r.size_bytes),
      sha256: String(r.sha256),
      version: String(r.version),
      projectScope: String(r.project_scope),
      allowedDestinations: JSON.parse(String(r.allowed_destinations_json)),
      truncated: Boolean(r.truncated),
      storagePath: String(r.storage_path),
      createdAt: Number(r.created_at),
    };
  }
}

export function hashSecret(raw: string): string {
  return sha256Hex(`cockpit-v1:${raw}`);
}

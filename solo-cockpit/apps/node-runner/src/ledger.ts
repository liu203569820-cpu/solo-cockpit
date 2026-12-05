import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { EventRecord } from '@cockpit/contracts';

export interface LocalCommandReceipt {
  commandId: string;
  payloadDigest: string;
  runId?: string;
  state: 'received' | 'executing' | 'succeeded' | 'failed' | 'outcome_unknown';
  resultRef?: string;
  data?: Record<string, unknown>;
  error?: string;
}

export interface QueuedRunEvent {
  runId: string;
  taskId: string;
  sourceSeq: number;
  kind: EventRecord['kind'];
  body: Record<string, unknown>;
  causedBy?: string;
  ts: number;
}

/** Runner 本机持久账本（去重命令、冻结旧租约代次、本地事件缓冲与进程身份追踪） */
export class RunnerLedger {
  public readonly db: DatabaseSync;
  public readonly dbPath: string;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.dbPath = join(dataDir, 'runner-ledger.sqlite');
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS received_commands (
        command_id TEXT PRIMARY KEY,
        payload_digest TEXT NOT NULL,
        run_id TEXT,
        state TEXT NOT NULL,
        result_ref TEXT,
        data_json TEXT,
        error TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS frozen_leases (
        lease_id TEXT PRIMARY KEY,
        frozen_epoch INTEGER NOT NULL,
        frozen_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS run_seq (
        run_id TEXT PRIMARY KEY,
        next_source_seq INTEGER NOT NULL DEFAULT 1,
        acked_source_seq INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS event_queue (
        run_id TEXT NOT NULL,
        source_seq INTEGER NOT NULL,
        task_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        body_json TEXT NOT NULL,
        caused_by TEXT,
        ts INTEGER NOT NULL,
        PRIMARY KEY (run_id, source_seq)
      );

      CREATE TABLE IF NOT EXISTS process_ledger (
        run_id TEXT PRIMARY KEY,
        pid INTEGER NOT NULL,
        executable TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        lease_id TEXT,
        active INTEGER NOT NULL DEFAULT 1
      );
    `);
  }

  public close(): void {
    this.db.close();
  }

  public getCommand(commandId: string): LocalCommandReceipt | undefined {
    const r = this.db.prepare('SELECT * FROM received_commands WHERE command_id = ?').get(commandId) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return {
      commandId: String(r.command_id),
      payloadDigest: String(r.payload_digest),
      runId: r.run_id ? String(r.run_id) : undefined,
      state: String(r.state) as LocalCommandReceipt['state'],
      resultRef: r.result_ref ? String(r.result_ref) : undefined,
      data: r.data_json ? (JSON.parse(String(r.data_json)) as Record<string, unknown>) : undefined,
      error: r.error ? String(r.error) : undefined,
    };
  }

  public saveCommand(rec: LocalCommandReceipt): void {
    this.db
      .prepare(
        `INSERT INTO received_commands (command_id, payload_digest, run_id, state, result_ref, data_json, error, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(command_id) DO UPDATE SET
           state = excluded.state,
           result_ref = COALESCE(excluded.result_ref, received_commands.result_ref),
           data_json = COALESCE(excluded.data_json, received_commands.data_json),
           error = COALESCE(excluded.error, received_commands.error),
           updated_at = excluded.updated_at`
      )
      .run(
        rec.commandId,
        rec.payloadDigest,
        rec.runId ?? null,
        rec.state,
        rec.resultRef ?? null,
        rec.data ? JSON.stringify(rec.data) : null,
        rec.error ?? null,
        Date.now()
      );
  }

  /** 启动时把上次崩溃前滞留于 executing 的命令标记为 outcome_unknown，严禁自动重跑产生双倍副作用 */
  public markInFlightAsUnknownOnBoot(): LocalCommandReceipt[] {
    const rows = this.db
      .prepare(`SELECT * FROM received_commands WHERE state = 'executing'`)
      .all() as Array<Record<string, unknown>>;
    const now = Date.now();
    this.db
      .prepare(`UPDATE received_commands SET state = 'outcome_unknown', error = 'Runner 重启前仍在执行中，外部副作用待人工核对', updated_at = ? WHERE state = 'executing'`)
      .run(now);
    return rows.map((r) => ({
      commandId: String(r.command_id),
      payloadDigest: String(r.payload_digest),
      runId: r.run_id ? String(r.run_id) : undefined,
      state: 'outcome_unknown',
      error: 'Runner 重启前仍在执行中，外部副作用待人工核对',
    }));
  }

  public freezeLeaseEpoch(leaseId: string, epoch: number): void {
    this.db
      .prepare(
        `INSERT INTO frozen_leases (lease_id, frozen_epoch, frozen_at)
         VALUES (?, ?, ?)
         ON CONFLICT(lease_id) DO UPDATE SET frozen_epoch = MAX(frozen_leases.frozen_epoch, excluded.frozen_epoch), frozen_at = excluded.frozen_at`
      )
      .run(leaseId, epoch, Date.now());
  }

  public isLeaseEpochFrozen(leaseId: string, epoch: number): boolean {
    const row = this.db.prepare('SELECT frozen_epoch FROM frozen_leases WHERE lease_id = ?').get(leaseId) as
      | { frozen_epoch: number }
      | undefined;
    return row !== undefined && epoch <= Number(row.frozen_epoch);
  }

  public listFrozenLeases(): Array<{ leaseId: string; leaseEpoch: number; frozen: boolean }> {
    const rows = this.db.prepare('SELECT lease_id, frozen_epoch FROM frozen_leases').all() as Array<{ lease_id: string; frozen_epoch: number }>;
    return rows.map((r) => ({ leaseId: r.lease_id, leaseEpoch: Number(r.frozen_epoch), frozen: true }));
  }

  /** 分配单调递增 sourceSeq 并将待确认事件写入本机缓冲队列 */
  public enqueueEvent(input: Omit<QueuedRunEvent, 'sourceSeq'>): QueuedRunEvent {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      let row = this.db.prepare('SELECT next_source_seq FROM run_seq WHERE run_id = ?').get(input.runId) as
        | { next_source_seq: number }
        | undefined;
      if (!row) {
        this.db.prepare('INSERT INTO run_seq (run_id, next_source_seq, acked_source_seq) VALUES (?, 1, 0)').run(input.runId);
        row = { next_source_seq: 1 };
      }
      const seq = Number(row.next_source_seq);
      this.db.prepare('UPDATE run_seq SET next_source_seq = ? WHERE run_id = ?').run(seq + 1, input.runId);
      this.db
        .prepare(
          `INSERT INTO event_queue (run_id, source_seq, task_id, kind, body_json, caused_by, ts)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(input.runId, seq, input.taskId, input.kind, JSON.stringify(input.body), input.causedBy ?? null, input.ts);
      this.db.exec('COMMIT');
      return { ...input, sourceSeq: seq };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  public getUnackedEvents(runId: string, limit = 100): QueuedRunEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM event_queue WHERE run_id = ? ORDER BY source_seq ASC LIMIT ?')
      .all(runId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      runId: String(r.run_id),
      taskId: String(r.task_id),
      sourceSeq: Number(r.source_seq),
      kind: String(r.kind) as EventRecord['kind'],
      body: JSON.parse(String(r.body_json)) as Record<string, unknown>,
      causedBy: r.caused_by ? String(r.caused_by) : undefined,
      ts: Number(r.ts),
    }));
  }

  public getEventsRange(runId: string, fromSeq: number, toSeq: number): QueuedRunEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM event_queue WHERE run_id = ? AND source_seq >= ? AND source_seq <= ? ORDER BY source_seq ASC')
      .all(runId, fromSeq, toSeq) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      runId: String(r.run_id),
      taskId: String(r.task_id),
      sourceSeq: Number(r.source_seq),
      kind: String(r.kind) as EventRecord['kind'],
      body: JSON.parse(String(r.body_json)) as Record<string, unknown>,
      causedBy: r.caused_by ? String(r.caused_by) : undefined,
      ts: Number(r.ts),
    }));
  }

  public ackEventsThrough(runId: string, throughSourceSeq: number): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM event_queue WHERE run_id = ? AND source_seq <= ?').run(runId, throughSourceSeq);
      this.db
        .prepare('UPDATE run_seq SET acked_source_seq = MAX(acked_source_seq, ?) WHERE run_id = ?')
        .run(throughSourceSeq, runId);
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  /**
   * 队列容量保护：仅逐出连续的纯文本 delta 区间并生成可验证的 text_only 缺口，
   * 严禁覆盖审批、门禁、失败与终态控制事件！
   */
  public evictOldestTextOnlySpan(runId: string, maxSpan = 50): { fromSourceSeq: number; throughSourceSeq: number } | null {
    const rows = this.db
      .prepare('SELECT source_seq, kind FROM event_queue WHERE run_id = ? ORDER BY source_seq ASC LIMIT ?')
      .all(runId, maxSpan) as Array<{ source_seq: number; kind: string }>;
    const textKinds = new Set(['message.delta', 'thought.delta']);
    let start: number | null = null;
    let end: number | null = null;
    for (const r of rows) {
      if (!textKinds.has(r.kind)) break;
      const seq = Number(r.source_seq);
      if (start === null) {
        start = seq;
        end = seq;
      } else if (seq === end! + 1) {
        end = seq;
      } else {
        break;
      }
    }
    if (start === null || end === null) return null;
    this.db.prepare('DELETE FROM event_queue WHERE run_id = ? AND source_seq >= ? AND source_seq <= ?').run(runId, start, end);
    return { fromSourceSeq: start, throughSourceSeq: end };
  }

  public recordProcess(runId: string, pid: number, executable: string, leaseId?: string): void {
    this.db
      .prepare(
        `INSERT INTO process_ledger (run_id, pid, executable, created_at, lease_id, active)
         VALUES (?, ?, ?, ?, ?, 1)
         ON CONFLICT(run_id) DO UPDATE SET pid = excluded.pid, executable = excluded.executable, created_at = excluded.created_at, active = 1`
      )
      .run(runId, pid, executable, Date.now(), leaseId ?? null);
  }

  public clearProcess(runId: string): void {
    this.db.prepare('UPDATE process_ledger SET active = 0 WHERE run_id = ?').run(runId);
  }

  public listPendingCommands(): Array<{ commandId: string; runId?: string; state: string }> {
    const rows = this.db
      .prepare(`SELECT command_id, run_id, state FROM received_commands WHERE state IN ('received', 'executing', 'outcome_unknown')`)
      .all() as Array<{ command_id: string; run_id: string | null; state: string }>;
    return rows.map((r) => ({ commandId: r.command_id, runId: r.run_id ?? undefined, state: r.state }));
  }

  public listActiveRunCursors(): Array<{ runId: string; taskId: string; lastSourceSeq: number; status: string }> {
    const rows = this.db
      .prepare('SELECT run_id, next_source_seq FROM run_seq')
      .all() as Array<{ run_id: string; next_source_seq: number }>;
    return rows.map((r) => ({ runId: r.run_id, taskId: '', lastSourceSeq: Math.max(0, Number(r.next_source_seq) - 1), status: 'tracked' }));
  }
}

import type { EventRecord } from '@cockpit/contracts';

export interface FoldedEventItem {
  id: string;
  globalSeq: number;
  kind:
    | 'thought'
    | 'message'
    | 'reads_group'
    | 'tool'
    | 'file_edit'
    | 'approval_log'
    | 'steer'
    | 'gate'
    | 'handoff'
    | 'gap'
    | 'status'
    | 'error';
  title: string;
  text: string;
  meta?: Record<string, unknown>;
  paths?: string[];
  ts: number;
  streaming?: boolean;
}

export interface TaskEventSnapshot {
  folded: FoldedEventItem[];
  sparkline: number[];
  rawCount: number;
  version: number;
}

export interface GlobalEventSnapshot {
  events: EventRecord[];
  version: number;
}

interface TaskEventBucket {
  raw: EventRecord[];
  approxBytes: number;
  folded: FoldedEventItem[];
  sparkline: number[];
  lastBucketSec: number;
  version: number;
  cachedSnapshot: TaskEventSnapshot;
}

const MAX_EVENTS_PER_TASK = 2000;
const MAX_BYTES_PER_TASK = 2 * 1024 * 1024; // 2 MiB 硬上限（03 §5）

const EMPTY_TASK_SNAP: TaskEventSnapshot = Object.freeze({
  folded: [],
  sparkline: new Array(24).fill(0),
  rawCount: 0,
  version: 0,
});

/**
 * React 外部高频事件仓库（useSyncExternalStore 严格引用缓存 + rAF 合并绘制）：
 * 每次仅在数据实际变化并 flush 后替换 cachedSnapshot 引用，彻底避免 React 19 无限重渲染崩溃。
 */
class ExternalEventStore {
  private readonly buckets = new Map<string, TaskEventBucket>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly globalListeners = new Set<() => void>();
  private readonly dirtyTasks = new Set<string>();
  private globalDirty = false;
  private rafScheduled = false;
  private allRecent: EventRecord[] = [];
  private globalVersion = 0;
  private cachedGlobalSnapshot: GlobalEventSnapshot = { events: [], version: 0 };

  private getOrCreate(taskId: string): TaskEventBucket {
    let b = this.buckets.get(taskId);
    if (!b) {
      const sparkline = new Array(24).fill(0);
      b = {
        raw: [],
        approxBytes: 0,
        folded: [],
        sparkline,
        lastBucketSec: Math.floor(Date.now() / 5000),
        version: 0,
        cachedSnapshot: { folded: [], sparkline, rawCount: 0, version: 0 },
      };
      this.buckets.set(taskId, b);
    }
    return b;
  }

  public resetWithEvents(events: EventRecord[]): void {
    this.buckets.clear();
    this.allRecent = [];
    this.globalVersion++;
    this.cachedGlobalSnapshot = { events: [], version: this.globalVersion };
    if (events.length > 0) {
      this.ingestBatch(events);
    } else {
      for (const fn of this.globalListeners) fn();
    }
  }

  public ingestBatch(events: EventRecord[]): void {
    if (events.length === 0) return;
    for (const ev of events) {
      const last = this.allRecent[this.allRecent.length - 1];
      if (!last || ev.globalSeq > last.globalSeq) {
        this.allRecent.push(ev);
        if (this.allRecent.length > 600) this.allRecent.shift();
      }
      if (!ev.taskId) continue;

      const bucket = this.getOrCreate(ev.taskId);
      if (bucket.raw.length > 0 && bucket.raw[bucket.raw.length - 1]!.globalSeq >= ev.globalSeq) {
        continue;
      }
      const sizeEst = JSON.stringify(ev.body).length * 2 + 128;
      bucket.raw.push(ev);
      bucket.approxBytes += sizeEst;

      while (bucket.raw.length > MAX_EVENTS_PER_TASK || bucket.approxBytes > MAX_BYTES_PER_TASK) {
        const dropped = bucket.raw.shift();
        if (!dropped) break;
        bucket.approxBytes = Math.max(0, bucket.approxBytes - (JSON.stringify(dropped.body).length * 2 + 128));
      }

      const secBucket = Math.floor(ev.ts / 5000);
      if (secBucket > bucket.lastBucketSec) {
        const shift = Math.min(24, secBucket - bucket.lastBucketSec);
        for (let i = 0; i < shift; i++) {
          bucket.sparkline.shift();
          bucket.sparkline.push(0);
        }
        bucket.lastBucketSec = secBucket;
      }
      bucket.sparkline[bucket.sparkline.length - 1] = Math.min(10, (bucket.sparkline[bucket.sparkline.length - 1] ?? 0) + 1);

      this.dirtyTasks.add(ev.taskId);
    }
    this.globalDirty = true;
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.rafScheduled) return;
    this.rafScheduled = true;
    const flush = () => {
      this.rafScheduled = false;
      for (const taskId of this.dirtyTasks) {
        const b = this.buckets.get(taskId);
        if (!b) continue;
        b.folded = foldTaskEvents(b.raw);
        b.version++;
        b.cachedSnapshot = {
          folded: b.folded,
          sparkline: [...b.sparkline],
          rawCount: b.raw.length,
          version: b.version,
        };
        const subs = this.listeners.get(taskId);
        if (subs) {
          for (const fn of subs) fn();
        }
      }
      this.dirtyTasks.clear();
      if (this.globalDirty) {
        this.globalDirty = false;
        this.globalVersion++;
        this.cachedGlobalSnapshot = {
          events: [...this.allRecent],
          version: this.globalVersion,
        };
        for (const fn of this.globalListeners) fn();
      }
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(flush);
    } else {
      setTimeout(flush, 16);
    }
  }

  public subscribeTask(taskId: string, cb: () => void): () => void {
    let set = this.listeners.get(taskId);
    if (!set) {
      set = new Set();
      this.listeners.set(taskId, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
    };
  }

  public getTaskSnapshot(taskId: string): TaskEventSnapshot {
    const b = this.buckets.get(taskId);
    return b ? b.cachedSnapshot : EMPTY_TASK_SNAP;
  }

  public getTaskRawEvents(taskId: string): EventRecord[] {
    return this.buckets.get(taskId)?.raw ?? [];
  }

  public subscribeGlobal(cb: () => void): () => void {
    this.globalListeners.add(cb);
    return () => this.globalListeners.delete(cb);
  }

  public getGlobalSnapshot(): GlobalEventSnapshot {
    return this.cachedGlobalSnapshot;
  }
}

function foldTaskEvents(raw: EventRecord[]): FoldedEventItem[] {
  const out: FoldedEventItem[] = [];
  for (const ev of raw) {
    const prev = out[out.length - 1];
    const b = ev.body;
    switch (ev.kind) {
      case 'thought.delta': {
        const text = String(b.text ?? '');
        if (prev && prev.kind === 'thought') {
          prev.text += text;
          prev.globalSeq = ev.globalSeq;
        } else {
          out.push({ id: ev.eventId, globalSeq: ev.globalSeq, kind: 'thought', title: '思考过程', text, ts: ev.ts, streaming: true });
        }
        break;
      }
      case 'message.delta': {
        const text = String(b.text ?? '');
        if (prev && prev.kind === 'message' && prev.streaming) {
          prev.text += text;
          prev.globalSeq = ev.globalSeq;
        } else {
          out.push({ id: ev.eventId, globalSeq: ev.globalSeq, kind: 'message', title: '正文输出', text, ts: ev.ts, streaming: true });
        }
        break;
      }
      case 'message.completed': {
        const text = String(b.text ?? '');
        if (prev && prev.kind === 'message' && prev.streaming) {
          prev.text = text || prev.text;
          prev.streaming = false;
          prev.globalSeq = ev.globalSeq;
        } else {
          out.push({ id: ev.eventId, globalSeq: ev.globalSeq, kind: 'message', title: '正文输出', text, ts: ev.ts, streaming: false });
        }
        break;
      }
      case 'tool.started': {
        const tool = String(b.tool ?? 'tool');
        const args = (b.args as Record<string, unknown>) ?? {};
        if (tool === 'read_file' && typeof args.path === 'string') {
          if (prev && prev.kind === 'reads_group' && prev.paths) {
            if (!prev.paths.includes(args.path)) prev.paths.push(args.path);
            prev.title = `读取了 ${prev.paths.length} 个文件`;
            prev.globalSeq = ev.globalSeq;
          } else {
            out.push({
              id: ev.eventId,
              globalSeq: ev.globalSeq,
              kind: 'reads_group',
              title: '读取了 1 个文件',
              text: args.path,
              paths: [args.path],
              ts: ev.ts,
            });
          }
        } else {
          out.push({
            id: ev.eventId,
            globalSeq: ev.globalSeq,
            kind: 'tool',
            title: `执行工具：${tool}`,
            text: JSON.stringify(args).slice(0, 260),
            meta: { callId: b.callId, tool, ok: undefined },
            ts: ev.ts,
          });
        }
        break;
      }
      case 'tool.completed': {
        const callId = b.callId;
        const match = [...out].reverse().find((x) => x.kind === 'tool' && x.meta?.callId === callId);
        if (match) {
          match.meta = { ...match.meta, ok: Boolean(b.ok) };
          match.text = `${match.text}\n→ ${String(b.summary ?? '')}`;
        }
        break;
      }
      case 'file.edited': {
        const p = String(b.path ?? '未知文件');
        const added = Number(b.added ?? 0);
        const deleted = Number(b.deleted ?? 0);
        const diffLines = String(b.diffPreview ?? '').split('\n').slice(0, 12).join('\n');
        out.push({
          id: ev.eventId,
          globalSeq: ev.globalSeq,
          kind: 'file_edit',
          title: `修改 ${p} (+${added} -${deleted})`,
          text: diffLines,
          meta: { path: p, added, deleted },
          ts: ev.ts,
        });
        break;
      }
      case 'approval.decided':
      case 'approval.applied': {
        out.push({
          id: ev.eventId,
          globalSeq: ev.globalSeq,
          kind: 'approval_log',
          title: ev.kind === 'approval.applied' ? '审批已送达节点生效' : `审批决定：${String(b.decision ?? '')}`,
          text: `${String(b.actionSummary ?? '')} ${b.reason ? `（${String(b.reason)}）` : ''}`.trim(),
          ts: ev.ts,
        });
        break;
      }
      case 'steer.accepted':
      case 'steer.delivered': {
        out.push({
          id: ev.eventId,
          globalSeq: ev.globalSeq,
          kind: 'steer',
          title: b.isRelay ? '传话中转（0 Token）' : ev.kind === 'steer.delivered' ? '插话已送达引擎' : '来自你的插话（Hub 已受理）',
          text: String(b.instruction ?? b.mode ?? ''),
          meta: { sourceRef: b.sourceRef, causedBy: ev.causedBy },
          ts: ev.ts,
        });
        break;
      }
      case 'gate.completed': {
        const passed = Boolean(b.passed);
        out.push({
          id: ev.eventId,
          globalSeq: ev.globalSeq,
          kind: 'gate',
          title: passed ? `门禁通过 (${String(b.gateId ?? '')})` : `门禁未通过 (退出码 ${String(b.exitCode ?? 1)})`,
          text: `候选 ${String(b.candidateSha ?? '')} · 耗时 ${String(b.durationMs ?? 0)}ms`,
          meta: b,
          ts: ev.ts,
        });
        break;
      }
      case 'handoff.updated': {
        out.push({
          id: ev.eventId,
          globalSeq: ev.globalSeq,
          kind: 'handoff',
          title: `交接进度：${String(b.stage ?? '')}`,
          text: `${String(b.fromNodeId ?? '')} → ${String(b.toNodeId ?? '')} (${String(b.reason ?? '')})`,
          ts: ev.ts,
        });
        break;
      }
      case 'output.gap': {
        out.push({
          id: ev.eventId,
          globalSeq: ev.globalSeq,
          kind: 'gap',
          title: `输出缺口 (#${String(b.fromSourceSeq)}..#${String(b.throughSourceSeq)})`,
          text: String(b.reason ?? '仅普通文本缓冲已按策略释放，控制与审批记录完整保留'),
          ts: ev.ts,
        });
        break;
      }
      case 'run.failed': {
        out.push({
          id: ev.eventId,
          globalSeq: ev.globalSeq,
          kind: 'error',
          title: '运行失败',
          text: String(b.message ?? '未知错误'),
          ts: ev.ts,
        });
        break;
      }
      case 'run.started':
      case 'run.completed':
      case 'run.status': {
        out.push({
          id: ev.eventId,
          globalSeq: ev.globalSeq,
          kind: 'status',
          title:
            ev.kind === 'run.started'
              ? `会话启动 (${String(b.profileId ?? '')})`
              : ev.kind === 'run.completed'
                ? `回合结束 (${String(b.stopReason ?? 'completed')})`
                : `状态变更：${String(b.status ?? '')}`,
          text: String(b.summary ?? b.reason ?? ''),
          ts: ev.ts,
        });
        break;
      }
    }
  }
  return out;
}

export const eventStore = new ExternalEventStore();

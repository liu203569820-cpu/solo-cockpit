import {
  type QuotaPoolBucketRecord,
  type RoomParticipant,
  type RoomRequestUsageItem,
} from '@cockpit/contracts';
import type { HubDatabase } from './db.js';
import { resolveMemberDefaults, resolveProviderGroup } from './rooms.js';

/** 推导成员实际所属的「账号+模型共享池」Key */
export function resolveQuotaPoolKey(
  p: Partial<Pick<RoomParticipant, 'tool' | 'model' | 'providerGroup' | 'profileId' | 'roleLabel'>>
): {
  poolKey: string;
  providerGroup: string;
  modelFamily: string;
} {
  const providerGroup = resolveProviderGroup({
    tool: p.tool,
    profileId: p.profileId ?? '',
    providerGroup: p.providerGroup,
  });
  const hint = `${p.model ?? ''} ${p.roleLabel ?? ''}`.toLowerCase();
  let modelFamily = 'default';
  if (p.tool === 'chatgpt') modelFamily = 'chatgpt-chat';
  else if (/claude|sonnet|opus|haiku/.test(hint)) modelFamily = 'claude';
  else if (/gemini/.test(hint)) modelFamily = 'gemini';
  else if (/gpt|codex|o1|o3|o4/.test(hint) || p.tool === 'codex') modelFamily = 'codex';
  else if (/kimi|glm|minimax|hunyuan|hy4/.test(hint) || p.tool === 'workbuddy') modelFamily = 'workbuddy';
  else if (/grok/.test(hint) || p.tool === 'grok') modelFamily = 'grok';
  else if (/deepseek|flash/.test(hint) || p.tool === 'dsh') modelFamily = 'deepseek';
  else if (p.tool === 'opencode') modelFamily = 'opencode';

  // Antigravity 内若同账号共享或分池：保留 providerGroup:modelFamily 细粒度，同时可按 providerGroup 关联查询
  return {
    poolKey: `${providerGroup}:${modelFamily}`,
    providerGroup,
    modelFamily,
  };
}

/**
 * 共享模型池健康度与在途预占账本（借鉴 LiteLLM / OpenRouter 路由与冷却思路）：
 * 1. 严格按单次请求 `{requestId, model, tokens}` 去重记账——`meta.models`/`mixed` 仅用于展示，绝不按数组重复扣两次；
 * 2. 计入已派未完成的在途重活预占（inFlightTaskIds），防止两个重活同时看中同一份余额；
 * 3. 无官方精确余量接口时诚实标 `remainingStatus='unknown'`，绝不伪造百分比；低额度未知桶默认标 `unknown_low` 只接轻评审；
 * 4. 429 触发限时冷却窗（cooling_down），派单排序自动绕开冷却或高预占池。
 */
export class QuotaPoolLedger {
  constructor(private readonly db: HubDatabase) {}

  private loadBucket(poolKey: string): QuotaPoolBucketRecord | undefined {
    const row = this.db.db
      .prepare('SELECT state_json FROM quota_pool_ledger WHERE pool_key = ?')
      .get(poolKey) as { state_json: string } | undefined;
    return row ? (JSON.parse(String(row.state_json)) as QuotaPoolBucketRecord) : undefined;
  }

  private saveBucket(rec: QuotaPoolBucketRecord): QuotaPoolBucketRecord {
    const computed = this.computeHealth(rec);
    this.db.db
      .prepare(
        `INSERT INTO quota_pool_ledger (pool_key, state_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(pool_key) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at`
      )
      .run(computed.poolKey, JSON.stringify(computed), computed.updatedAt);
    return computed;
  }

  private computeHealth(rec: QuotaPoolBucketRecord, now = Date.now()): QuotaPoolBucketRecord {
    const cooling = Boolean(rec.cooldownUntil && rec.cooldownUntil > now);
    let healthState: QuotaPoolBucketRecord['healthState'] = 'abundant';
    if (cooling) {
      healthState = 'cooling_down';
    } else if (rec.remainingStatus === 'known' && typeof rec.remainingRatio === 'number') {
      healthState = rec.remainingRatio <= 0.2 ? 'tight' : 'abundant';
    } else if (rec.modelFamily === 'claude' && rec.providerGroup === 'antigravity') {
      // 低额度且无官方余量接口的订阅池，如实标 unknown_low（默认只接轻评审）
      healthState = 'unknown_low';
    } else if (rec.inFlightHeavyCount >= 2 || rec.usedTokensToday >= 500_000) {
      healthState = 'tight';
    }
    return {
      ...rec,
      inFlightHeavyCount: rec.inFlightTaskIds.length,
      cooldownUntil: cooling ? rec.cooldownUntil : undefined,
      cooldownReason: cooling ? rec.cooldownReason : undefined,
      healthState,
    };
  }

  private ensureBucket(poolKey: string, providerGroup: string, modelFamily: string): QuotaPoolBucketRecord {
    const existing = this.loadBucket(poolKey);
    if (existing) return this.computeHealth(existing);
    return {
      poolKey,
      providerGroup,
      modelFamily,
      remainingStatus: 'unknown',
      usedTokensToday: 0,
      requestCountToday: 0,
      inFlightHeavyCount: 0,
      inFlightTaskIds: [],
      healthState: modelFamily === 'claude' && providerGroup === 'antigravity' ? 'unknown_low' : 'abundant',
      recentRequestIds: [],
      updatedAt: Date.now(),
    };
  }

  public listBuckets(): QuotaPoolBucketRecord[] {
    const rows = this.db.db
      .prepare('SELECT state_json FROM quota_pool_ledger ORDER BY updated_at DESC')
      .all() as Array<{ state_json: string }>;
    return rows.map((r) => this.computeHealth(JSON.parse(String(r.state_json)) as QuotaPoolBucketRecord));
  }

  public getBucket(poolKey: string): QuotaPoolBucketRecord | undefined {
    const rec = this.loadBucket(poolKey);
    return rec ? this.computeHealth(rec) : undefined;
  }

  /**
   * 按单次请求 `{requestId, model, tokens}` 精确记账（严格按 requestId 去重，绝不对混用回合重复计费！）
   */
  public recordRequestUsages(params: {
    providerGroup: string;
    usages: RoomRequestUsageItem[];
    remainingRatio?: number;
  }, inTx = false): { recordedCount: number; deduplicatedCount: number; buckets: QuotaPoolBucketRecord[] } {
    let recordedCount = 0;
    let deduplicatedCount = 0;
    const touchedKeys = new Set<string>();
    const now = Date.now();

    const write = () => {
      for (const u of params.usages) {
        const reqId = String(u.requestId ?? '').trim();
        const model = String(u.model ?? 'unknown').trim() || 'unknown';
        const tokens = Math.max(0, Number(u.tokens ?? 0) || 0);
        if (!reqId) continue;

        const { poolKey, providerGroup, modelFamily } = resolveQuotaPoolKey({
          providerGroup: params.providerGroup,
          model,
        });
        const bucket = this.ensureBucket(poolKey, providerGroup, modelFamily);
        if (bucket.recentRequestIds.includes(reqId)) {
          deduplicatedCount += 1;
          touchedKeys.add(poolKey);
          continue;
        }
        const nextIds = [...bucket.recentRequestIds.slice(-199), reqId];
        const updated: QuotaPoolBucketRecord = {
          ...bucket,
          usedTokensToday: bucket.usedTokensToday + tokens,
          requestCountToday: bucket.requestCountToday + 1,
          remainingStatus: typeof params.remainingRatio === 'number' ? 'known' : bucket.remainingStatus,
          remainingRatio: typeof params.remainingRatio === 'number' ? params.remainingRatio : bucket.remainingRatio,
          recentRequestIds: nextIds,
          updatedAt: now,
        };
        this.saveBucket(updated);
        recordedCount += 1;
        touchedKeys.add(poolKey);
      }
    };
    if (inTx) write();
    else this.db.transaction(write);

    return {
      recordedCount,
      deduplicatedCount,
      buckets: [...touchedKeys].map((k) => this.getBucket(k)!).filter(Boolean),
    };
  }

  /** 为已派发但尚未完成的重活登记在途预占（防止两个重活同时看中同一份余额） */
  public reserveInFlightTask(params: {
    participant: Pick<RoomParticipant, 'tool' | 'model' | 'providerGroup' | 'profileId' | 'roleLabel'>;
    taskId: string;
  }): QuotaPoolBucketRecord {
    const { poolKey, providerGroup, modelFamily } = resolveQuotaPoolKey(params.participant);
    return this.db.transaction(() => {
      const bucket = this.ensureBucket(poolKey, providerGroup, modelFamily);
      const nextIds = bucket.inFlightTaskIds.includes(params.taskId)
        ? bucket.inFlightTaskIds
        : [...bucket.inFlightTaskIds, params.taskId];
      return this.saveBucket({
        ...bucket,
        inFlightTaskIds: nextIds,
        inFlightHeavyCount: nextIds.length,
        updatedAt: Date.now(),
      });
    });
  }

  /** 任务完工/取消后释放在途预占 */
  public releaseInFlightTask(taskId: string): void {
    const rows = this.db.db.prepare('SELECT state_json FROM quota_pool_ledger').all() as Array<{ state_json: string }>;
    this.db.transaction(() => {
      for (const r of rows) {
        const bucket = JSON.parse(String(r.state_json)) as QuotaPoolBucketRecord;
        if (!bucket.inFlightTaskIds.includes(taskId)) continue;
        const nextIds = bucket.inFlightTaskIds.filter((id) => id !== taskId);
        this.saveBucket({
          ...bucket,
          inFlightTaskIds: nextIds,
          inFlightHeavyCount: nextIds.length,
          updatedAt: Date.now(),
        });
      }
    });
  }

  /** 429 临时冷却（参考 LiteLLM cooldown） */
  public markPoolCooldown(params: {
    participant?: Pick<RoomParticipant, 'tool' | 'model' | 'providerGroup' | 'profileId' | 'roleLabel'>;
    poolKey?: string;
    durationMs: number;
    reason: string;
  }): QuotaPoolBucketRecord {
    const info = params.participant
      ? resolveQuotaPoolKey(params.participant)
      : {
          poolKey: params.poolKey || 'default:default',
          providerGroup: (params.poolKey || 'default:default').split(':')[0] || 'default',
          modelFamily: (params.poolKey || 'default:default').split(':')[1] || 'default',
        };
    const now = Date.now();
    return this.db.transaction(() => {
      const bucket = this.ensureBucket(info.poolKey, info.providerGroup, info.modelFamily);
      return this.saveBucket({
        ...bucket,
        cooldownUntil: now + Math.max(1000, params.durationMs),
        cooldownReason: params.reason,
        updatedAt: now,
      });
    });
  }

  /**
   * 为新重活按共享池健康度 + 在途预占排序候选成员：
   * 1. 在线优先；
   * 2. 排除/垫底 low 额度未知池（如 ④ Claude 默认只接轻评审）；
   * 3. 绕开冷却中（cooling_down）的池；
   * 4. 计入在途预占（inFlightHeavyCount 越少越优先），避免两项重活撞进同一份余额！
   */
  public rankParticipantsForHeavyWork(participants: RoomParticipant[]): Array<{
    participant: RoomParticipant;
    pool: QuotaPoolBucketRecord;
    eligibleForHeavy: boolean;
    score: number;
  }> {
    const now = Date.now();
    const healthPenalty: Record<QuotaPoolBucketRecord['healthState'], number> = {
      abundant: 0,
      tight: 40,
      unknown_low: 120,
      cooling_down: 200,
    };

    return participants
      .map((p) => {
        const info = resolveQuotaPoolKey(p);
        const pool = this.computeHealth(this.ensureBucket(info.poolKey, info.providerGroup, info.modelFamily), now);
        const defaults = resolveMemberDefaults(p);
        const eligibleForHeavy =
          p.online !== false &&
          defaults.roleKind !== 'light_reviewer' &&
          defaults.budgetTier !== 'low' &&
          pool.healthState !== 'cooling_down' &&
          pool.healthState !== 'unknown_low';
        const offlinePen = p.online === false ? 500 : 0;
        const lowRolePen = defaults.roleKind === 'light_reviewer' || defaults.budgetTier === 'low' ? 150 : 0;
        const inFlightPen = pool.inFlightHeavyCount * 35;
        const score = offlinePen + lowRolePen + healthPenalty[pool.healthState] + inFlightPen;
        return { participant: p, pool, eligibleForHeavy, score };
      })
      .sort((a, b) => a.score - b.score || (a.participant.seatNumber ?? 99) - (b.participant.seatNumber ?? 99));
  }
}

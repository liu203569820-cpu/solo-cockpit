import os from 'node:os';
import type { NodeMetrics } from '@cockpit/contracts';

export interface ResourceGovernorConfig {
  osKind: 'win11' | 'win2019' | 'linux' | 'macos';
  maxHeavySlots: number;
  maxApiSlots: number;
  reserveFreeRamMb: number;
  recoverFreeRamMb: number;
}

/**
 * 节点资源看门狗（严格遵循 02 §4）：
 * - 按 Windows 可用物理内存采样（非堆上限）
 * - 连续 3 次低于预留值暂停新重任务，恢复至高水位持续 60s 才重新准入（防抖动）
 * - 4C8G Win2019 默认重 CLI 槽为 0，API 槽为 1，防止 OOM
 */
export class ResourceGovernor {
  private lowMemStreak = 0;
  private recoverSince: number | null = null;
  private pausedByMemory = false;
  private activeHeavyRuns = 0;
  private activeApiRuns = 0;
  private prevCpu = os.cpus();

  constructor(public readonly config: ResourceGovernorConfig) {}

  public static forEnvironment(osKind: ResourceGovernorConfig['osKind']): ResourceGovernor {
    const totalMb = Math.round(os.totalmem() / (1024 * 1024));
    const isSmallCloud = osKind === 'win2019' || totalMb <= 9000;
    const defaultHeavy = isSmallCloud ? 0 : 2;
    const defaultApi = isSmallCloud ? 1 : 4;
    return new ResourceGovernor({
      osKind,
      maxHeavySlots: Number(process.env.COCKPIT_MAX_HEAVY_SLOTS ?? defaultHeavy),
      maxApiSlots: Number(process.env.COCKPIT_MAX_API_SLOTS ?? defaultApi),
      reserveFreeRamMb: Number(process.env.COCKPIT_RESERVE_RAM_MB ?? (isSmallCloud ? 2048 : 1536)),
      recoverFreeRamMb: Number(process.env.COCKPIT_RECOVER_RAM_MB ?? (isSmallCloud ? 2560 : 2048)),
    });
  }

  public acquireSlot(isHeavyCli: boolean): { ok: true } | { ok: false; reason: string } {
    const m = this.sample();
    if (m.admissionState !== 'open') {
      return { ok: false, reason: m.admissionReason ?? `节点当前处于限流状态 (${m.admissionState})` };
    }
    if (isHeavyCli) {
      if (this.activeHeavyRuns >= this.config.maxHeavySlots) {
        return {
          ok: false,
          reason: `重型 CLI 槽位已满 (${this.activeHeavyRuns}/${this.config.maxHeavySlots})，请排队或改派主力节点`,
        };
      }
      this.activeHeavyRuns++;
    } else {
      if (this.activeApiRuns >= this.config.maxApiSlots) {
        return { ok: false, reason: `API/轻量槽位已满 (${this.activeApiRuns}/${this.config.maxApiSlots})` };
      }
      this.activeApiRuns++;
    }
    return { ok: true };
  }

  public releaseSlot(isHeavyCli: boolean): void {
    if (isHeavyCli) this.activeHeavyRuns = Math.max(0, this.activeHeavyRuns - 1);
    else this.activeApiRuns = Math.max(0, this.activeApiRuns - 1);
  }

  public sample(): NodeMetrics {
    const totalRamMb = Math.round(os.totalmem() / (1024 * 1024));
    const freeRamMb = Math.round(os.freemem() / (1024 * 1024));
    const commitUsedRatio = Number(((totalRamMb - freeRamMb) / Math.max(1, totalRamMb)).toFixed(3));
    const cpuPercent = this.sampleCpuPercent();
    const now = Date.now();

    if (freeRamMb < this.config.reserveFreeRamMb || commitUsedRatio >= 0.92) {
      this.lowMemStreak++;
      this.recoverSince = null;
      if (this.lowMemStreak >= 3) this.pausedByMemory = true;
    } else if (this.pausedByMemory) {
      if (freeRamMb >= this.config.recoverFreeRamMb && commitUsedRatio < 0.8) {
        this.recoverSince ??= now;
        if (now - this.recoverSince >= 60_000) {
          this.pausedByMemory = false;
          this.lowMemStreak = 0;
          this.recoverSince = null;
        }
      } else {
        this.recoverSince = null;
      }
    } else {
      this.lowMemStreak = 0;
    }

    let admissionState: NodeMetrics['admissionState'] = 'open';
    let admissionReason: string | undefined;
    if (this.pausedByMemory) {
      admissionState = 'paused_memory';
      admissionReason = `可用物理内存 ${freeRamMb} MiB 低于预留水位 ${this.config.reserveFreeRamMb} MiB，已暂停接新任务`;
    } else if (this.activeHeavyRuns >= this.config.maxHeavySlots && this.config.maxHeavySlots > 0) {
      admissionState = 'paused_slots';
      admissionReason = `重型 CLI 槽位已占满 (${this.activeHeavyRuns}/${this.config.maxHeavySlots})`;
    }

    return {
      freeRamMb,
      totalRamMb,
      commitUsedRatio,
      cpuPercent,
      activeHeavyRuns: this.activeHeavyRuns,
      maxHeavySlots: this.config.maxHeavySlots,
      activeApiRuns: this.activeApiRuns,
      maxApiSlots: this.config.maxApiSlots,
      admissionState,
      admissionReason,
    };
  }

  private sampleCpuPercent(): number {
    const cur = os.cpus();
    let idleDiff = 0;
    let totalDiff = 0;
    for (let i = 0; i < cur.length; i++) {
      const a = this.prevCpu[i]?.times;
      const b = cur[i]?.times;
      if (!a || !b) continue;
      const tA = a.user + a.nice + a.sys + a.idle + a.irq;
      const tB = b.user + b.nice + b.sys + b.idle + b.irq;
      idleDiff += b.idle - a.idle;
      totalDiff += tB - tA;
    }
    this.prevCpu = cur;
    if (totalDiff <= 0) return 0;
    return Math.min(100, Math.max(0, Math.round((1 - idleDiff / totalDiff) * 100)));
  }
}

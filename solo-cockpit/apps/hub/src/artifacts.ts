import { mkdirSync, renameSync, unlinkSync, readFileSync, createWriteStream, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { type ArtifactRecord, randomId, sha256Hex } from '@cockpit/contracts';
import { HubDatabase } from './db.js';

export const DEFAULT_MAX_ARTIFACT_BYTES = 16 * 1024 * 1024; // 16 MiB 单件硬上限

export class ArtifactStore {
  private readonly dir: string;
  private readonly tmpDir: string;

  constructor(
    private readonly db: HubDatabase,
    private readonly maxBytes = DEFAULT_MAX_ARTIFACT_BYTES
  ) {
    this.dir = join(db.dataDir, 'artifacts');
    this.tmpDir = join(db.dataDir, 'artifacts-tmp');
    mkdirSync(this.dir, { recursive: true });
    mkdirSync(this.tmpDir, { recursive: true });
  }

  /** 将内存缓冲原子写盘并登记 SHA-256（适用于 diff、摘要、交接单） */
  public saveBuffer(params: {
    artifactId?: string;
    taskId?: string;
    runId?: string;
    kind: ArtifactRecord['kind'];
    filename: string;
    mimeType: string;
    version: string;
    projectScope: string;
    allowedDestinations: string[];
    data: Buffer;
    truncated?: boolean;
  }): ArtifactRecord {
    if (params.data.length > this.maxBytes) {
      throw new Error(`制品大小 ${params.data.length} 超过单件限额 ${this.maxBytes} 字节`);
    }
    const artifactId = params.artifactId ?? randomId('art', 8);
    const hash = sha256Hex(params.data);
    const tmpPath = join(this.tmpDir, `${artifactId}_${Date.now()}.tmp`);
    const finalPath = join(this.dir, `${artifactId}.bin`);
    writeFileSync(tmpPath, params.data);
    renameSync(tmpPath, finalPath);
    const now = Date.now();
    this.db.db
      .prepare(
        `INSERT INTO artifacts (artifact_id, task_id, run_id, kind, filename, mime_type, size_bytes, sha256, version, project_scope, allowed_destinations_json, truncated, storage_path, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(artifact_id) DO NOTHING`
      )
      .run(
        artifactId,
        params.taskId ?? null,
        params.runId ?? null,
        params.kind,
        params.filename,
        params.mimeType,
        params.data.length,
        hash,
        params.version,
        params.projectScope,
        JSON.stringify(params.allowedDestinations),
        params.truncated ? 1 : 0,
        finalPath,
        now
      );
    return {
      artifactId,
      taskId: params.taskId,
      runId: params.runId,
      kind: params.kind,
      filename: params.filename,
      mimeType: params.mimeType,
      sizeBytes: params.data.length,
      sha256: hash,
      version: params.version,
      projectScope: params.projectScope,
      allowedDestinations: params.allowedDestinations,
      truncated: Boolean(params.truncated),
      createdAt: now,
    };
  }

  /** 流式接收 Runner 上传的 Git bundle / 大制品：先写临时文件，超限立刻中止，校验 SHA-256 后发布 */
  public async saveFromRequestStream(
    req: IncomingMessage,
    params: {
      artifactId: string;
      taskId?: string;
      runId?: string;
      kind: ArtifactRecord['kind'];
      filename: string;
      mimeType: string;
      version: string;
      projectScope: string;
      allowedDestinations: string[];
      expectedSha256?: string;
    }
  ): Promise<ArtifactRecord> {
    const tmpPath = join(this.tmpDir, `${params.artifactId}_${Date.now()}.tmp`);
    const finalPath = join(this.dir, `${params.artifactId}.bin`);
    const hasher = createHash('sha256');
    const out = createWriteStream(tmpPath);
    let total = 0;

    try {
      await new Promise<void>((resolve, reject) => {
        req.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > this.maxBytes) {
            out.destroy();
            req.destroy();
            reject(new Error(`制品上传超过单件限额 ${this.maxBytes} 字节，已中止`));
            return;
          }
          hasher.update(chunk);
          if (!out.write(chunk)) {
            req.pause();
            out.once('drain', () => req.resume());
          }
        });
        req.on('end', () => {
          out.end(() => resolve());
        });
        req.on('error', reject);
        out.on('error', reject);
      });

      const actualSha = hasher.digest('hex');
      if (params.expectedSha256 && params.expectedSha256 !== actualSha) {
        throw new Error(`制品 SHA-256 校验失败：期望 ${params.expectedSha256}，实际 ${actualSha}`);
      }

      renameSync(tmpPath, finalPath);
      const now = Date.now();
      this.db.db
        .prepare(
          `INSERT INTO artifacts (artifact_id, task_id, run_id, kind, filename, mime_type, size_bytes, sha256, version, project_scope, allowed_destinations_json, truncated, storage_path, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
           ON CONFLICT(artifact_id) DO NOTHING`
        )
        .run(
          params.artifactId,
          params.taskId ?? null,
          params.runId ?? null,
          params.kind,
          params.filename,
          params.mimeType,
          total,
          actualSha,
          params.version,
          params.projectScope,
          JSON.stringify(params.allowedDestinations),
          finalPath,
          now
        );

      return {
        artifactId: params.artifactId,
        taskId: params.taskId,
        runId: params.runId,
        kind: params.kind,
        filename: params.filename,
        mimeType: params.mimeType,
        sizeBytes: total,
        sha256: actualSha,
        version: params.version,
        projectScope: params.projectScope,
        allowedDestinations: params.allowedDestinations,
        truncated: false,
        createdAt: now,
      };
    } catch (err) {
      if (existsSync(tmpPath)) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // 忽略清理失败
        }
      }
      throw err;
    }
  }

  public readTextSlice(artifactId: string, startLine = 1, endLine = 200): { record: ArtifactRecord; text: string; totalLines: number } | null {
    const rec = this.db.getArtifactRecord(artifactId);
    if (!rec || !existsSync(rec.storagePath)) return null;
    const raw = readFileSync(rec.storagePath, 'utf8');
    const lines = raw.split(/\r?\n/);
    const s = Math.max(1, startLine);
    const e = Math.min(lines.length, Math.max(s, endLine));
    return {
      record: rec,
      text: lines.slice(s - 1, e).join('\n'),
      totalLines: lines.length,
    };
  }

  public readRawBuffer(artifactId: string): { record: ArtifactRecord; data: Buffer } | null {
    const rec = this.db.getArtifactRecord(artifactId);
    if (!rec || !existsSync(rec.storagePath)) return null;
    return { record: rec, data: readFileSync(rec.storagePath) };
  }
}

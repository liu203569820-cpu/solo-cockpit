#!/usr/bin/env node
/**
 * 官方 Antigravity CLI (agy) 断点续传 + 多分片加速 + SHA-512 校验安装脚本（Windows）
 * - 解决官方 install.ps1 在本地代理环境下单流大文件下载易 EOF 断流的问题；
 * - 严格从官方清单获取下载地址与 SHA-512，分片断点续传，校验通过后安装至 %LOCALAPPDATA%\agy\bin\agy.exe。
 */
import crypto from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MANIFEST_URL = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_amd64.json';
const CHUNK_SIZE = 2 * 1024 * 1024; // 2MB per chunk
const CONCURRENCY = Number(process.env.AGY_DL_CONCURRENCY ?? 16);
const MAX_RETRIES = 12;

function getTargetPath() {
  const localAppData = process.env.LOCALAPPDATA ?? join(process.env.USERPROFILE ?? '', 'AppData', 'Local');
  return {
    dir: join(localAppData, 'agy', 'bin'),
    exe: join(localAppData, 'agy', 'bin', 'agy.exe'),
  };
}

async function fetchManifest() {
  const { stdout } = await execFileAsync('curl.exe', ['--http1.1', '-fsSL', '--retry', '3', MANIFEST_URL], {
    timeout: 30_000,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

async function fetchContentLength(url) {
  const { stdout } = await execFileAsync('curl.exe', ['--http1.1', '-fsSIL', '--retry', '3', url], {
    timeout: 30_000,
    windowsHide: true,
  });
  const matches = [...stdout.matchAll(/^content-length:\s*(\d+)/gim)];
  if (matches.length === 0) throw new Error('无法获取远端文件大小 (Content-Length)');
  return Number(matches[matches.length - 1][1]);
}

async function downloadChunk(url, start, end, outFile) {
  const expected = end - start + 1;
  if (existsSync(outFile) && statSync(outFile).size === expected) {
    return { bytes: expected, cached: true };
  }
  const tmpPart = `${outFile}.part`;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      await execFileAsync(
        'curl.exe',
        ['--http1.1', '-sS', '-f', '-L', '--max-time', '90', '--connect-timeout', '20', '-r', `${start}-${end}`, url, '-o', tmpPart],
        { timeout: 95_000, windowsHide: true }
      );
      if (existsSync(tmpPart) && statSync(tmpPart).size === expected) {
        renameSync(tmpPart, outFile);
        return { bytes: expected, cached: false };
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, Math.min(3000, attempt * 400)));
  }
  throw new Error(`分片 ${start}-${end} 重试 ${MAX_RETRIES} 次仍失败`);
}

async function assembleAndHash(chunkFiles, outFile) {
  const hash = crypto.createHash('sha512');
  const ws = createWriteStream(outFile);
  for (const cf of chunkFiles) {
    await new Promise((resolve, reject) => {
      const rs = createReadStream(cf);
      rs.on('data', (chunk) => {
        hash.update(chunk);
        if (!ws.write(chunk)) {
          rs.pause();
          ws.once('drain', () => rs.resume());
        }
      });
      rs.on('end', resolve);
      rs.on('error', reject);
    });
  }
  await new Promise((resolve, reject) => {
    ws.end(() => resolve());
    ws.on('error', reject);
  });
  return hash.digest('hex').toLowerCase();
}

async function main() {
  const { dir, exe } = getTargetPath();
  const force = process.argv.includes('--force');
  if (existsSync(exe) && !force) {
    const ver = execFileSync(exe, ['--version'], { encoding: 'utf8', windowsHide: true }).trim();
    console.log(`[install-agy] 已安装: ${exe} (${ver})`);
    return;
  }

  console.log('[install-agy] 正在拉取官方 Antigravity CLI 发布清单…');
  const manifest = await fetchManifest();
  const { version, url, sha512 } = manifest;
  if (!version || !url || !sha512) throw new Error('官方清单字段不完整');
  const totalBytes = await fetchContentLength(url);
  console.log(`[install-agy] 目标版本: ${version} | 大小: ${(totalBytes / 1024 / 1024).toFixed(1)} MB | 并发分片: ${CONCURRENCY}`);

  const chunkDir = join(tmpdir(), `agy-cli-chunks-${version}`);
  mkdirSync(chunkDir, { recursive: true });

  const chunks = [];
  for (let start = 0, idx = 0; start < totalBytes; start += CHUNK_SIZE, idx++) {
    const end = Math.min(totalBytes - 1, start + CHUNK_SIZE - 1);
    chunks.push({ idx, start, end, file: join(chunkDir, `chunk_${String(idx).padStart(4, '0')}.bin`) });
  }

  let nextIdx = 0;
  let doneBytes = 0;
  let freshBytes = 0;
  const startedAt = Date.now();
  let lastLogAt = 0;

  const workers = Array.from({ length: Math.min(CONCURRENCY, chunks.length) }, async () => {
    while (true) {
      const i = nextIdx++;
      if (i >= chunks.length) break;
      const c = chunks[i];
      const r = await downloadChunk(url, c.start, c.end, c.file);
      doneBytes += r.bytes;
      if (!r.cached) freshBytes += r.bytes;
      const now = Date.now();
      if (now - lastLogAt >= 4000 || doneBytes >= totalBytes) {
        lastLogAt = now;
        const pct = ((doneBytes / totalBytes) * 100).toFixed(1);
        const elapsed = Math.max(0.1, (now - startedAt) / 1000);
        const speedKBs = freshBytes / 1024 / elapsed;
        console.log(
          `[install-agy] 进度: ${pct}% (${(doneBytes / 1024 / 1024).toFixed(1)}/${(totalBytes / 1024 / 1024).toFixed(1)} MB) | 平均速度: ${speedKBs.toFixed(0)} KB/s`
        );
      }
    }
  });

  await Promise.all(workers);

  console.log('[install-agy] 分片下载完成，正在合并并校验官方 SHA-512…');
  mkdirSync(dir, { recursive: true });
  const stageFile = join(dir, `agy.exe.staging-${Date.now()}`);
  const actualHash = await assembleAndHash(
    chunks.map((c) => c.file),
    stageFile
  );
  if (actualHash !== String(sha512).toLowerCase()) {
    rmSync(stageFile, { force: true });
    throw new Error(`SHA-512 校验不匹配！expected=${sha512.slice(0, 16)} actual=${actualHash.slice(0, 16)}`);
  }

  renameSync(stageFile, exe);
  rmSync(chunkDir, { recursive: true, force: true });

  // 将 %LOCALAPPDATA%\agy\bin 加入用户 PATH（若尚未加入）
  try {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `$d='${dir.replace(/'/g, "''")}'; $p=[Environment]::GetEnvironmentVariable('Path','User'); if ($p -notlike "*$d*") { [Environment]::SetEnvironmentVariable('Path', "$p;$d", 'User') }`,
      ],
      { windowsHide: true }
    );
  } catch {
    // ignore PATH update error
  }

  const verOut = execFileSync(exe, ['--version'], { encoding: 'utf8', windowsHide: true }).trim();
  console.log(`[install-agy] ✅ 安装与 SHA-512 校验全部通过: ${exe} (${verOut})`);
}

main().catch((err) => {
  console.error('[install-agy] 失败:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});

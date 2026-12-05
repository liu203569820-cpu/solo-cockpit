import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { NodeRunner } from './runner.js';

const hubDataDir = resolve(process.env.COCKPIT_DATA_DIR ?? join(process.cwd(), '.cockpit-data', 'hub'));
const runnerErrLog = join(hubDataDir, 'node-runner-error.log');
const recordRunnerFatal = (tag: string, err: unknown) => {
  try {
    mkdirSync(hubDataDir, { recursive: true });
    const detail = err instanceof Error ? err.stack || err.message : String(err);
    appendFileSync(runnerErrLog, `${new Date().toISOString()} [${tag}] ${detail}\n`, 'utf8');
  } catch {
    // ignore
  }
  console.error(`[runner] 捕获到未处理异常 (${tag})，已隔离防宕机:`, err);
};
process.on('uncaughtException', (err) => recordRunnerFatal('uncaughtException', err));
process.on('unhandledRejection', (reason) => recordRunnerFatal('unhandledRejection', reason));
const bootstrapFile = join(hubDataDir, 'bootstrap', 'local-credentials.json');

let hubUrl = process.env.COCKPIT_HUB_URL ?? 'http://127.0.0.1:3721';
let nodeId = process.env.COCKPIT_NODE_ID ?? 'local-win11';
let nodeToken = process.env.COCKPIT_NODE_TOKEN ?? '';

// 若本机启动未显式传入令牌，自动读取同机 Hub 生成的受限引导文件
if (!nodeToken && existsSync(bootstrapFile)) {
  const creds = JSON.parse(readFileSync(bootstrapFile, 'utf8')) as {
    hubUrl: string;
    localNodeId: string;
    localNodeToken: string;
  };
  hubUrl = process.env.COCKPIT_HUB_URL ?? creds.hubUrl;
  nodeId = process.env.COCKPIT_NODE_ID ?? creds.localNodeId;
  nodeToken = creds.localNodeToken;
}

if (!nodeToken) {
  console.error('[runner] 未找到 COCKPIT_NODE_TOKEN（也未找到本机引导凭据文件），请先启动 Hub 或通过配对码获取节点令牌');
  process.exit(1);
}

const hubWsUrl = hubUrl.replace(/^http/i, 'ws').replace(/\/$/, '') + '/node-ws';
const runnerDataDir = resolve(process.env.COCKPIT_RUNNER_DATA_DIR ?? join(process.cwd(), '.cockpit-data', `runner-${nodeId}`));
const label = process.env.COCKPIT_NODE_LABEL ?? (nodeId.includes('2019') ? '云电脑 Win2019' : '本机主力 Win11');
const osKind = (process.env.COCKPIT_NODE_OS as 'win11' | 'win2019' | 'linux' | 'macos' | undefined) ?? 'win11';

const runner = new NodeRunner({
  nodeId,
  label,
  osKind,
  hubWsUrl,
  hubHttpUrl: hubUrl,
  nodeToken,
  dataDir: runnerDataDir,
  tags: (process.env.COCKPIT_NODE_TAGS ?? 'local,heavy-code').split(',').map((s) => s.trim()).filter(Boolean),
});

runner.start();
console.log(`[runner] 节点 ${nodeId} (${label}) 已启动，主动连接 ${hubWsUrl}`);
console.log(`[runner] 发现可用引擎档位: ${runner.profiles.map((p) => `${p.profileId}[${p.architecture}]`).join(', ')}`);

const shutdown = async () => {
  console.log('\n[runner] 正在优雅停止并保存账本...');
  await runner.stop();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

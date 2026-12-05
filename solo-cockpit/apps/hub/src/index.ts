import { join, resolve } from 'node:path';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { randomToken } from '@cockpit/contracts';
import { HubServer } from './server.js';

const host = process.env.COCKPIT_HOST ?? '127.0.0.1';
const port = Number(process.env.COCKPIT_PORT ?? 3721);
const dataDir = resolve(process.env.COCKPIT_DATA_DIR ?? join(process.cwd(), '.cockpit-data', 'hub'));
const webDistDir = resolve(process.env.COCKPIT_WEB_DIST ?? join(import.meta.dirname, '..', '..', 'web', 'dist'));
const publicHosts = (process.env.COCKPIT_PUBLIC_HOSTS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const publicOrigins = (process.env.COCKPIT_PUBLIC_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const secureCookie = process.env.COCKPIT_SECURE_COOKIE === '1';

const hub = new HubServer({
  host,
  port,
  dataDir,
  webDistDir: existsSync(webDistDir) ? webDistDir : undefined,
  publicHosts,
  publicOrigins,
  secureCookie,
  autoDispatchWorkBuddy: process.env.COCKPIT_WB_AUTO_DISPATCH === '1',
});

const info = await hub.start();

// 签发本次启动的一次性人类配对码、本机默认节点凭据与 MCP 桥凭据，写入本地受限凭据文件（不进事件流/URL）
const bootstrapDir = join(dataDir, 'bootstrap');
mkdirSync(bootstrapDir, { recursive: true });
const humanPairingCode = hub.auth.issuePairingCode('human', { ttlMs: 24 * 3600_000 });
const localNodeId = process.env.COCKPIT_LOCAL_NODE_ID ?? 'local-win11';
const localNodeToken = hub.auth.issueNodeToken(localNodeId, '本机主力节点');
const mcpToken = hub.auth.issueMcpToken('mcp:local-brain', ['read', 'propose', 'dispatch_confirmed']);
const desktopBridgeToken = `cockpit_dsh_${randomToken(24)}`;
hub.auth.setDesktopBridgeToken(desktopBridgeToken);

writeFileSync(
  join(bootstrapDir, 'local-credentials.json'),
  JSON.stringify(
    {
      hubUrl: info.url,
      humanPairingCode,
      localNodeId,
      localNodeToken,
      mcpToken,
      desktopBridgeToken,
      issuedAt: new Date().toISOString(),
      warning: '仅本机使用，严禁提交到 Git 或泄露给工兵进程环境变量',
    },
    null,
    2
  ),
  { encoding: 'utf8', mode: 0o600 }
);

console.log('=======================================================');
console.log(` solo-cockpit Hub 已启动: ${info.url}`);
console.log(` 数据目录 (SQLite WAL):   ${dataDir}`);
console.log(` 一次性浏览器配对码:       ${humanPairingCode}`);
console.log(` 本机引导凭据文件:         ${join(bootstrapDir, 'local-credentials.json')}`);
console.log('=======================================================');

const shutdown = async () => {
  console.log('\n[hub] 正在优雅停机并刷盘 SQLite WAL...');
  await hub.stop();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

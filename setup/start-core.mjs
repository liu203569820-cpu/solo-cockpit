import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'solo-cockpit');
const port = Number(process.env.COCKPIT_PORT || 3721);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('COCKPIT_PORT must be 1..65535');
const host = '127.0.0.1';
const url = `http://${host}:${port}`;
const dataDir = resolve(process.env.COCKPIT_DATA_DIR || join(root, '.cockpit-data/hub'));
if (existsSync(join(dataDir, 'cockpit-hub.sqlite')) && !process.argv.includes('--reuse-data')) {
  throw new Error('Existing runtime data found. Review its pending tasks first, then use --reuse-data for an intentional restart. Never delete it to bypass this check.');
}
for (const file of ['apps/hub/dist/index.js', 'apps/node-runner/dist/index.js', 'apps/web/dist/index.html']) {
  if (!existsSync(join(root, file))) throw new Error(`Build first: missing ${file}`);
}
await new Promise((resolve, reject) => {
  const server = createServer();
  server.once('error', () => reject(new Error(`Port ${port} is occupied. Inspect the existing service; this launcher will not replace or stop it.`)));
  server.listen(port, host, () => server.close(resolve));
});
const env = { ...process.env, COCKPIT_HOST: host, COCKPIT_PORT: String(port), COCKPIT_DATA_DIR: dataDir, COCKPIT_WB_AUTO_DISPATCH: '0' };
const startedAt = Date.now();
const hub = spawn(process.execPath, [join(root, 'apps/hub/dist/index.js')], { cwd: root, env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
let ownHubReady = false;
const hubLines = createInterface({ input: hub.stdout });
hubLines.on('line', line => { if (line.trim() === `solo-cockpit Hub 已启动: ${url}`) ownHubReady = true; });
let runner;
let stopping = false;
function stop(exitCode = 0) {
  if (stopping) return;
  stopping = true;
  runner?.kill(); hub.kill();
  process.exitCode = exitCode;
}
process.on('SIGINT', () => stop());
process.on('SIGTERM', () => stop());
hub.on('error', () => stop(1));
hub.on('exit', code => stop(code || 0));
try {
  let ready = false;
  for (let attempt = 0; attempt < 50 && !stopping; attempt++) {
    try {
      const health = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1000) }).then(response => response.json());
      if (ownHubReady && !stopping && hub.exitCode === null && health.ok && health.service === 'solo-cockpit-hub') { ready = true; break; }
    } catch {}
    await wait(200);
  }
  if (!ready) throw new Error('Core startup timed out. Check build and port; no external client was started.');
  const credentialsPath = join(dataDir, 'bootstrap/local-credentials.json');
  for (let attempt = 0; attempt < 20 && !existsSync(credentialsPath); attempt++) await wait(100);
  let credentials;
  try { credentials = JSON.parse(readFileSync(credentialsPath, 'utf8')); }
  catch { throw new Error('Local bootstrap credentials are missing or invalid; no credential contents were logged.'); }
  if (!credentials.localNodeId || !credentials.localNodeToken || credentials.hubUrl !== url
    || !(Date.parse(credentials.issuedAt) >= startedAt) || stopping || hub.exitCode !== null) throw new Error('Fresh credentials for this Hub instance were not confirmed');
  const runnerDataDir = join(dataDir, 'runner-local');
  runner = spawn(process.execPath, [join(root, 'apps/node-runner/dist/index.js')], { cwd: root, stdio: 'ignore', windowsHide: true,
    env: { ...env, COCKPIT_HUB_URL: url, COCKPIT_NODE_ID: credentials.localNodeId, COCKPIT_NODE_TOKEN: credentials.localNodeToken,
      COCKPIT_RUNNER_DATA_DIR: runnerDataDir } });
  runner.on('error', () => stop(1));
  runner.on('exit', code => stop(code || 0));
  console.log(JSON.stringify({ ok: true, url, hubPid: hub.pid, runnerPid: runner.pid, runnerStatus: 'spawned; verify registration in Hub',
    dataDir, runnerDataDir, workBuddyAutoDispatch: false, credentialsPath,
    note: 'Pair locally using the freshly generated file. No pairing code/token printed, clipboard touched, native client or remote-control service started.' }));
} catch (error) { stop(1); console.error(error.message); }

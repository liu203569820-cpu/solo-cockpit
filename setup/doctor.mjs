import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const home = homedir();
const required = ['solo-cockpit/package.json', 'solo-cockpit/pnpm-lock.yaml', 'solo-cockpit/apps/hub/src/server.ts', 'solo-cockpit/apps/web/src/App.tsx'];
function locate(command) {
  const result = spawnSync(process.platform === 'win32' ? 'where.exe' : 'which', [command], { encoding: 'utf8', windowsHide: true });
  return result.status === 0 ? result.stdout.trim().split(/\r?\n/).filter(Boolean) : [];
}
const nodeMajor = Number(process.versions.node.split('.')[0]);
const missing = required.filter(path => !existsSync(join(root, path)));
const report = { ok: nodeMajor >= 24 && missing.length === 0, platform: process.platform, node: process.version,
  requiredNode: '>=24', referencePnpm: '12.23.0', packageRoot: root, missing,
  commands: Object.fromEntries(['pnpm', 'git', 'codex', 'agy', 'claude', 'opencode'].map(command => [command, locate(command)])),
  clients: { codexConfigDirectory: process.env.CODEX_HOME || join(home, '.codex'), antigravityConfigPresent: existsSync(join(home, '.gemini/config')),
    dshDesktopProfilePresent: existsSync(join(home, '.dsh/profiles/desktop/package.json')), workBuddyConfigPresent: existsSync(process.env.WORKBUDDY_CONFIG_DIR || join(home, '.workbuddy')) },
  notes: ['Read-only check; no credentials read, clients started, configuration changed, or model requests made.', 'Missing optional client CLIs are not proof a desktop client is absent. Discover native installation paths before adapting.', 'Git is required for worktree features and the full Runner regression suite.'] };
console.log(JSON.stringify(report, null, 2));
if (!report.ok) process.exitCode = 1;

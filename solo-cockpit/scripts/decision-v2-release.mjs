/**
 * Default and --check only query health and aggregate counts (read-only SQLite).
 * --prepare builds a separate tree. --apply and --rollback require deliberate operator consent.
 * Do not switch while transient jobs or desktop clients are using this Hub.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const root = realpathSync(resolve(import.meta.dirname, '..'));
const state = join(root, '.cockpit-data', 'hub');
const bundles = join(root, '.cockpit-data', 'decision-v2-releases');
const local = 'http://127.0.0.1:3721';
const distDirs = ['packages/contracts/dist', 'apps/web/dist', 'apps/hub/dist'];
const [mode = '--check', id, confirmation] = process.argv.slice(2);

function check(ok, message) {
  if (!ok) throw new Error(message);
}
async function health() {
  const response = await fetch(local + '/api/health', { redirect: 'error', signal: AbortSignal.timeout(1800) });
  const h = await response.json();
  check(response.ok && h.ok && h.service === 'solo-cockpit-hub', '3721 不是预期的本机 Hub');
  return h;
}
function status() {
  const db = new DatabaseSync(join(state, 'cockpit-hub.sqlite'), { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON;BEGIN');
    const n = sql => Number(db.prepare(sql).get().n);
    const pending = {};
    for (const [table, terminal] of Object.entries({
      runs: ['succeeded', 'failed', 'cancelled', 'completed', 'stopped'],
      commands: ['succeeded', 'failed', 'cancelled'],
      room_relay_queue: ['completed', 'cancelled', 'failed'],
      room_turn_requests: ['completed', 'cancelled', 'failed', 'answered', 'superseded'],
      room_brain_requests: ['completed', 'cancelled', 'failed'],
      room_dialogue_claims: ['complete', 'cancelled', 'failed'],
      room_summary_requests: ['complete', 'cancelled', 'failed'],
    })) {
      pending[table] = n("SELECT count(*) n FROM " + table + " WHERE status NOT IN ('" + terminal.join("','") + "')");
    }
    pending.outbox = n("SELECT count(*) n FROM outbox WHERE delivery_status NOT IN ('acked','cancelled')");
    pending.approvals = n("SELECT count(*) n FROM approvals WHERE status='pending'");
    pending.plan = n("SELECT count(*) n FROM studio_tasks t,json_each(t.state_json,'$.planDispatches') d WHERE json_extract(d.value,'$.status') IN ('queued','dispatched','waiting_dependency')");
    return {
      pending, online: n("SELECT count(*) n FROM nodes WHERE status='online'"),
      heartbeat: n("SELECT coalesce(max(last_heartbeat_at),0) n FROM nodes WHERE status='online'"),
      activeRooms: n("SELECT count(*) n FROM rooms WHERE status IN ('active','executing')"),
      openDecisions: n("SELECT count(*) n FROM rooms r,json_each(r.state_json,'$.decisions') d WHERE json_extract(d.value,'$.status')='open'"),
      lastTurn: n('SELECT coalesce(max(ts),0) n FROM room_turns'),
    };
  } finally {
    db.close();
  }
}
function digest(base) {
  const hash = createHash('sha256');
  for (const dir of distDirs) {
    const abs = join(base, dir);
    check(realpathSync(abs) === abs && lstatSync(abs).isDirectory(), '产物路径不是本机普通目录');
    for (const file of readdirSync(abs, { recursive: true }).sort()) {
      const path = join(abs, file);
      const meta = lstatSync(path);
      check(!meta.isSymbolicLink(), '产物中含链接，停止切换');
      if (meta.isFile()) hash.update(dir + '/' + file + '\0' + meta.size + '\0').update(readFileSync(path));
    }
  }
  return hash.digest('hex');
}
function run(build, ...args) {
  const result = spawnSync(process.execPath, args, { cwd: build, windowsHide: true, stdio: 'inherit' });
  check(result.status === 0, '隔离编译或测试失败，保留现场，不触碰运行目录');
}
function prepare() {
  const key = randomUUID();
  const base = join(bundles, key);
  const build = join(base, 'next');
  mkdirSync(build, { recursive: true });
  check(realpathSync(build) === build, '暂存路径不能重定向');
  console.log('暂存批次 ' + key);
  for (const name of ['tsconfig.base.json', 'package.json']) cpSync(join(root, name), join(build, name));
  const link = (from, to) => symlinkSync(from, to, process.platform === 'win32' ? 'junction' : 'dir');
  link(join(root, 'node_modules'), join(build, 'node_modules'));
  for (const pkg of ['packages/contracts', 'apps/hub', 'apps/web']) {
    const dest = join(build, pkg);
    const deps = join(dest, 'node_modules');
    mkdirSync(deps, { recursive: true });
    for (const part of ['src', 'tests', 'package.json', 'tsconfig.json', 'index.html', 'vite.config.ts']) {
      const source = join(root, pkg, part);
      if (existsSync(source)) cpSync(source, join(dest, part), { recursive: true });
    }
    for (const dep of readdirSync(join(root, pkg, 'node_modules'))) {
      if (dep.startsWith('.')) continue;
      if (dep === '@cockpit') {
        mkdirSync(join(deps, dep));
        link(join(build, 'packages/contracts'), join(deps, dep, 'contracts'));
      } else link(join(root, pkg, 'node_modules', dep), join(deps, dep));
    }
    run(build, 'node_modules/typescript/bin/tsc', '-p', pkg);
  }
  const adapter = 'packages/dsh-workbench/lib/mobile-bridge.js';
  cpSync(join(root, adapter), join(build, adapter));
  run(join(build, 'apps/web'), 'node_modules/vite/bin/vite.js', 'build');
  run(build, '--test', '--test-concurrency=1', 'apps/hub/dist/decision-v2.test.js',
    'apps/hub/dist/plan-http.test.js', 'apps/hub/dist/plan-dispatch.test.js');
  const manifest = { before: digest(root), after: digest(build) };
  writeFileSync(join(base, 'manifest.json'), JSON.stringify(manifest), { flag: 'wx' });
  console.log('构建及隔离测试通过，尚未切换。批次 ' + key);
}
async function preflight() {
  const h = await health();
  const counts = status();
  const disk = Math.floor(statSync(join(root, 'apps/hub/dist/server.js')).mtimeMs);
  console.log(JSON.stringify({ buildMtime: h.buildMtime, diskMtime: disk, ...counts }));
  return { counts, matched: h.buildMtime === disk };
}

async function switchBuild(rollback) {
  check(confirmation === '--owner-confirmed' && /^[a-f0-9-]{36}$/.test(id ?? ''), '切换需要批次和明确的操作者授权');
  const base = join(bundles, id);
  check(realpathSync(base) === base, '拒绝跳转暂存路径');
  const manifest = JSON.parse(readFileSync(join(base, 'manifest.json'), 'utf8'));
  const incoming = join(base, rollback ? 'previous' : 'next');
  const outgoing = join(base, rollback ? 'withdrawn' : 'previous');
  check(!existsSync(outgoing) && digest(root) === (rollback ? manifest.after : manifest.before) &&
    digest(incoming) === (rollback ? manifest.before : manifest.after), '产物已变化或批次已使用，停止切换');
  const { counts, matched } = await preflight();
  check(matched && counts.online === 1 && Object.values(counts.pending).every(n => n === 0),
    '在途队列非空、节点数异常或运行版本不符，停止切换');
  // Only an authorized local switch may use the existing server-side bridge. No secret appears in output or argv.
  let stopped = false;
  try {
    const auth = JSON.parse(readFileSync(join(state, 'bootstrap/local-credentials.json'), 'utf8').replace(/^\uFEFF/, ''));
    check(auth.hubUrl === local && typeof auth.desktopBridgeToken === 'string', '桌面桥接不可用');
    const response = await fetch(local + '/api/admin/shutdown', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4000),
      headers: { 'x-cockpit-desktop-bridge': auth.desktopBridgeToken, 'content-type': 'application/json' }, body: '{}',
    });
    stopped = response.ok && (await response.json()).shuttingDown === true;
  } catch {
    throw new Error('桌面桥接不可用或退出回执未知，请检查原进程，不强杀或重投');
  }
  check(stopped, '旧 Hub 未受理退出，不强杀或重投');
  let offline = 0;
  for (let i = 0; i < 30 && offline < 3; i++) {
    await wait(350);
    try { await health(); offline = 0; } catch (e) {
      if (e.cause?.code !== 'ECONNREFUSED') throw new Error('端口状态未知，请核对后再操作');
      offline++;
    }
  }
  check(offline === 3, '未确认端口释放，请核对桌面自动启动状态');
  const moved = [];
  try {
    check(Object.values(status().pending).every(n => n === 0), '退出时出现新请求，保留当前版本');
    for (const rel of distDirs) {
      const from = join(incoming, rel), live = join(root, rel), saved = join(outgoing, rel);
      mkdirSync(resolve(saved, '..'), { recursive: true });
      check(realpathSync(resolve(saved, '..')) === resolve(saved, '..'), '备份路径异常');
      renameSync(live, saved);
      moved.push([saved, live]);
      renameSync(from, live);
      moved.push([live, from]);
    }
    check(digest(root) === (rollback ? manifest.before : manifest.after), '替换后哈希不符');
  } catch (e) {
    for (const [from, to] of moved.reverse()) renameSync(from, to);
    console.error('已恢复切换前目录，需核验并重新启动本机 Hub');
    throw e;
  }
  const started = Date.now();
  const child = spawn(process.execPath, ['scripts/start-local.mjs', '--no-open', '--local-only'], {
    cwd: root, windowsHide: true, detached: true, stdio: 'ignore',
    env: { ...process.env, COCKPIT_PORT: '3721', COCKPIT_HOST: '127.0.0.1', COCKPIT_DATA_DIR: state,
      COCKPIT_WEB_DIST: join(root, 'apps/web/dist') },
  });
  child.unref();
  const expected = Math.floor(statSync(join(root, 'apps/hub/dist/server.js')).mtimeMs);
  for (let i = 0; i < 45; i++) {
    await wait(500);
    const h = await health().catch(() => null);
    if (h?.buildMtime === expected && status().heartbeat >= started) {
      console.log('已切换并核实本机 Hub 版本和节点新心跳，批次 ' + id);
      return;
    }
  }
  throw new Error('目录已切换，未核实新版心跳。保留现场，先查 --check，不盲目重启或回滚');
}

try {
  if (mode === '--check') await preflight();
  else if (mode === '--prepare') prepare();
  else if (mode === '--apply' || mode === '--rollback') await switchBuild(mode === '--rollback');
  else throw new Error('只接受 --check / --prepare / --apply / --rollback');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { apply } from '../lib/index.js';

const BASE = '/api/solo-cockpit';
function loadClient() {
  let plugin;
  const window = { __ModuleLoader__: { load(spec) { plugin = spec; } } };
  vm.runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), { window, URL });
  return plugin.factory(() => ({}));
}

test('DSH 0.3 owner admission and legacy rejection precede write and path checks', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const root = mkdtempSync(join(tmpdir(), 'solo-cockpit-admission-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let route, connection;
  apply({
    effect: start => t.after(start()),
    get: name => name === 'connection' ? connection : undefined,
    webServer: { register(spec) { route = spec; } },
  }, { cockpitRoot: root, dataDir: root });
  const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal };
  const revoked = { ...owner, signal: AbortSignal.abort() };
  const headers = { 'x-solo-cockpit-workbench': '1' };
  async function call(peer, method = 'GET', requestHeaders = {}, url = BASE + '/app') {
    const req = { url, method, headers: requestHeaders, peer: owner };
    const res = { writeHead(status) { this.status = status; }, end() {} };
    await route.handler(req, res, peer);
    return res.status;
  }

  assert.equal(route.auth ?? 'required', 'required');
  assert.equal(await call(owner), 302);
  assert.equal(await call(undefined), 503); // req.peer is not trusted
  assert.equal(await call({}), 401);
  assert.equal(await call({ principal: owner.principal }), 401);
  assert.equal(await call(revoked), 401);
  assert.equal(await call({ ...owner, principal: { kind: 'guest' } }), 403);
  assert.equal(await call(owner, 'POST'), 403);
  assert.equal(await call(owner, 'POST', { ...headers, 'sec-fetch-site': 'cross-site' }), 403);
  assert.equal(await call(owner, 'POST', headers), 404);
  assert.equal(await call(owner, 'GET', {}, BASE + '-prefix/app'), 404);

  connection = { requestRejection() { return undefined; } };
  assert.equal(await call(undefined), 302);
  assert.equal(await call(revoked), 401);
  for (const status of [401, 403, 503]) {
    connection = { requestRejection() { return status; } };
    assert.equal(await call(owner), status);
  }
});

test('DSH sidebar declaration teardown, remount and final cleanup release slots in reverse order', () => {
  let mount, dispose;
  const log = [];
  loadClient().apply({
    effect(effect, name) {
      const cleanup = effect();
      if (name.endsWith('cleanup')) dispose = cleanup;
    },
    slots: {
      inject(name, fn) { assert.equal(name, 'sidebar.panellist'); mount = fn; },
      register({ name }) { log.push(name); return () => log.push('-' + name); },
    },
  });
  assert.deepEqual(log, []);
  const unmount = mount();
  assert.equal(typeof unmount, 'function');
  unmount();
  const cycle = ['main', 'sidebar.panellist', '-sidebar.panellist', '-main'];
  assert.deepEqual(log.splice(0), cycle);
  const unmountAgain = mount();
  dispose();
  unmountAgain();
  assert.deepEqual(log, cycle);
});

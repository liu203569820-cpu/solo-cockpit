import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { listAllLocalSessions, readCodexThreadMeta, readLocalSessionDetail } from './session-scanner.js';

const os = createRequire(import.meta.url)('node:os') as typeof import('node:os');
const readRoot = { path: { type: 'special', value: { kind: 'root' } }, access: 'read' };
const writeProject = { path: { type: 'special', value: { kind: 'project_roots' } }, access: 'write' };
const managed = (...entries: unknown[]) => ({ type: 'managed', file_system: { type: 'restricted', entries }, network: 'restricted' });
const applied = (approval: string, profile: unknown, activeId?: string) => ({
  type: 'event_msg', payload: { type: 'thread_settings_applied', thread_settings: {
    approval_policy: approval, permission_profile: profile,
    active_permission_profile: activeId ? { id: activeId } : undefined,
  } },
});
const turnContext = { type: 'turn_context', payload: {
  approval_policy: 'never', sandbox_policy: { type: 'workspace-write' }, permission_profile: managed(readRoot, writeProject),
} };

function fixture(t: TestContext, sqliteSandbox: unknown = managed(readRoot, writeProject), sqliteApproval = 'never') {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-codex-access-'));
  const homedir = t.mock.method(os, 'homedir', () => root);
  syncBuiltinESMExports();
  t.after(() => {
    homedir.mock.restore();
    syncBuiltinESMExports();
    if (dirname(root) === resolve(tmpdir())) rmSync(root, { recursive: true, force: true });
  });
  const threadId = 'fixture-codex-thread';
  const codexDir = join(root, '.codex');
  const sessionDir = join(codexDir, 'sessions');
  mkdirSync(sessionDir, { recursive: true });
  const rolloutPath = join(sessionDir, `rollout-${threadId}.jsonl`);
  writeFileSync(rolloutPath, `${JSON.stringify({ type: 'session_meta', payload: { id: threadId, cwd: root } })}\n`);
  const db = new DatabaseSync(join(codexDir, 'state_5.sqlite'));
  try {
    db.exec(`CREATE TABLE threads (
      id TEXT, name TEXT, title TEXT, cwd TEXT, project_id TEXT, model TEXT, reasoning_effort TEXT,
      sandbox_policy TEXT, approval_mode TEXT, is_pinned INTEGER, git_branch TEXT,
      created_at INTEGER, updated_at INTEGER, updated_at_ms INTEGER, recency_at_ms INTEGER,
      rollout_path TEXT, first_user_message TEXT, archived INTEGER, attached_thread_parent_id TEXT, source TEXT
    ); CREATE TABLE thread_spawn_edges (child_thread_id TEXT);`);
    db.prepare(`INSERT INTO threads (id, title, cwd, model, sandbox_policy, approval_mode, created_at, updated_at, rollout_path, archived)
      VALUES (?, 'Fixture thread', ?, 'fixture-model', ?, ?, 1700000000, 1700000000, ?, 0)`)
      .run(threadId, root, JSON.stringify(sqliteSandbox), sqliteApproval, rolloutPath);
  } finally {
    db.close();
  }
  return {
    append(...events: unknown[]) {
      appendFileSync(rolloutPath, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
    },
    access() {
      const listed = listAllLocalSessions('fixture-node', 'Fixture', { tool: 'codex' }).find((session) => session.sessionId === threadId);
      const detail = readLocalSessionDetail('fixture-node', 'Fixture', 'codex', threadId);
      const meta = readCodexThreadMeta(threadId);
      assert.ok(listed && detail && meta);
      assert.equal(listed.sourceStore, 'app');
      return [listed.accessMode, detail.session.accessMode, meta.sandboxMode, meta.approvalPolicy];
    },
  };
}

test('Codex list, detail and thread metadata prefer applied scope restoration to late turn context and SQLite', (t) => {
  const f = fixture(t);
  f.append(applied('never', managed(readRoot, writeProject)), applied('on-request', managed(readRoot), ':read-only'), turnContext);
  assert.deepEqual(f.access(), ['只读模式 · 按需审批', '只读模式 · 按需审批', 'read-only', 'on-request']);

  // A real subsequent settings change invalidates the cached access data. The tool's custom roots do not map to a legacy workspace grant.
  f.append(applied('never', managed(readRoot, writeProject), ':workspace'), turnContext);
  assert.deepEqual(f.access(), ['受限写入 · 免审批', '受限写入 · 免审批', undefined, undefined]);
});

test('Codex legacy SQLite permissions still display when the rollout has no applied permission event', (t) => {
  const f = fixture(t, { type: 'workspace-write' });
  f.append(turnContext, { type: 'event_msg', payload: { type: 'thread_settings_applied', thread_settings: { model: 'fixture-model' } } });
  assert.deepEqual(f.access(), ['工作区写入 · 自动', '工作区写入 · 自动', 'workspace-write', 'never']);
});

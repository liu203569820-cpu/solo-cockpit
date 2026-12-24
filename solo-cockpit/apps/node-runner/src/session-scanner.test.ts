import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import {
  cleanGrokUserQueryText,
  listAllLocalSessions,
  normalizeLocalFilePath,
  readCodexThreadMeta,
  readLocalImageBinary,
  readLocalSessionDetail,
} from './session-scanner.js';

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
    root,
    threadId,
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

test('Codex image_gen.generation, ImageView and markdown image links are captured into messages & artifacts and readLocalImageBinary enforces extension allowlist', (t) => {
  const f = fixture(t);
  const outDir = join(f.root, 'outputs');
  mkdirSync(outDir, { recursive: true });
  const png1x1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const genImg = join(outDir, 'gen-master.png');
  const exportImg = join(outDir, 'export-card.png');
  const envFile = join(f.root, '.env');
  writeFileSync(genImg, png1x1);
  writeFileSync(exportImg, png1x1);
  writeFileSync(envFile, 'SECRET=should-not-read');

  const fileUrl = `file:///${exportImg.replace(/\\/g, '/')}`;
  f.append(
    {
      timestamp: '2026-12-06T06:20:00.000Z',
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        item: {
          type: 'Extension',
          kind: 'image_gen.generation',
          id: 'exec-img-1',
          status: 'completed',
          revisedPrompt: 'Minimal tomato red editorial icon',
          savedPath: genImg,
        },
      },
    },
    {
      timestamp: '2026-12-06T06:20:05.000Z',
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        item: {
          type: 'ImageView',
          id: 'exec-view-1',
          path: fileUrl,
        },
      },
    },
    {
      timestamp: '2026-12-06T06:20:10.000Z',
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        item: {
          type: 'AgentMessage',
          id: 'msg-img-1',
          content: [{ type: 'Text', text: `已完成导出：[导出验收图](<${exportImg.replace(/\\/g, '/')}>)` }],
        },
      },
    }
  );

  const detail = readLocalSessionDetail('fixture-node', 'Fixture', 'codex', f.threadId);
  assert.ok(detail);
  const assistantMsg = detail.messages.find((m) => m.id === 'msg-img-1');
  assert.ok(assistantMsg, '应解析出助手正文消息');
  assert.equal(assistantMsg.images?.length, 2, '应把本轮 image_gen 与 ImageView 关联挂在助手回复上');
  assert.equal(assistantMsg.images?.[0]?.source, 'image_gen');
  assert.ok(detail.artifacts.some((a) => a.path.toLowerCase() === genImg.toLowerCase() && a.kind === 'image'));
  assert.ok(detail.artifacts.some((a) => a.path.toLowerCase() === exportImg.toLowerCase() && a.kind === 'image'));

  // 路径归一化与安全读图
  assert.equal(normalizeLocalFilePath(`<${fileUrl}>`).toLowerCase(), exportImg.toLowerCase());
  const okRead = readLocalImageBinary({ filePath: `<${exportImg.replace(/\\/g, '/')}>` });
  assert.equal(okRead.ok, true);
  assert.equal(okRead.mime, 'image/png');
  assert.equal(Buffer.from(okRead.base64 ?? '', 'base64').equals(png1x1), true);

  const blockedEnv = readLocalImageBinary({ filePath: envFile });
  assert.equal(blockedEnv.ok, false);
  assert.equal(blockedEnv.statusCode, 400);
});

test('Grok Build 双源扫描：state.vscdb + agent-transcripts JSONL 解析、清理 <user_query>、气泡合并与草稿过滤', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'grok-scan-'));
  const prevDb = process.env.COCKPIT_CURSOR_STATE_DB;
  const prevProj = process.env.COCKPIT_CURSOR_PROJECTS_DIR;
  t.after(() => {
    if (prevDb === undefined) delete process.env.COCKPIT_CURSOR_STATE_DB;
    else process.env.COCKPIT_CURSOR_STATE_DB = prevDb;
    if (prevProj === undefined) delete process.env.COCKPIT_CURSOR_PROJECTS_DIR;
    else process.env.COCKPIT_CURSOR_PROJECTS_DIR = prevProj;
    rmSync(dir, { recursive: true, force: true });
  });

  const dbPath = join(dir, 'state.vscdb');
  const projDir = join(dir, 'projects');
  process.env.COCKPIT_CURSOR_STATE_DB = dbPath;
  process.env.COCKPIT_CURSOR_PROJECTS_DIR = projDir;

  const workFile = join(dir, 'demo.ts');
  writeFileSync(workFile, 'export const ok = true;\n');

  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE composerHeaders (
      composerId TEXT PRIMARY KEY,
      workspaceId TEXT,
      createdAt INTEGER,
      lastUpdatedAt INTEGER,
      isArchived INTEGER,
      isSubagent INTEGER,
      value TEXT
    );
    CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT);
  `);
  const insH = db.prepare(
    'INSERT INTO composerHeaders (composerId, workspaceId, createdAt, lastUpdatedAt, isArchived, isSubagent, value) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  const insKV = db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)');

  const now = Date.now();
  // 1) 正常桌面会话（带 JSONL transcript）
  insH.run(
    'grok-sess-1',
    'demo',
    now - 5000,
    now - 1000,
    0,
    0,
    JSON.stringify({ name: '破局红队分析', subtitle: 'Edited demo.ts', isDraft: false, unifiedMode: 'agent' })
  );
  insKV.run(
    'composerData:grok-sess-1',
    JSON.stringify({ modelConfig: { modelName: 'grok-4.7' }, trackedGitRepos: [dir], totalLinesAdded: 12, totalLinesRemoved: 2 })
  );

  // 2) 仅气泡（无 JSONL）桌面会话
  insH.run(
    'grok-bubble-2',
    'empty-window',
    now - 9000,
    now - 3000,
    0,
    0,
    JSON.stringify({ name: '纯气泡历史会话', isDraft: false })
  );
  insKV.run('composerData:grok-bubble-2', JSON.stringify({ modelConfig: { modelName: 'grok-4.6' } }));
  insKV.run(
    'bubbleId:grok-bubble-2:b1',
    JSON.stringify({ type: 1, bubbleId: 'b1', text: '帮我拆穿这个伪需求', createdAt: now - 8000 })
  );
  insKV.run(
    'bubbleId:grok-bubble-2:b2/s:0',
    JSON.stringify({ type: 2, bubbleId: 'b2/s:0', text: '', thinking: { text: '先检查获客成本与留存假设' }, createdAt: now - 7500 })
  );
  insKV.run(
    'bubbleId:grok-bubble-2:b2/s:1',
    JSON.stringify({ type: 2, bubbleId: 'b2/s:1', text: '第一个致命漏洞是冷启动获客成本高于客单价。', createdAt: now - 7000 })
  );

  // 3) 应被过滤的草稿、临时会话、子代理
  insH.run('empty-state-draft', 'empty-window', now, now, 0, 0, JSON.stringify({ isDraft: true }));
  insH.run('ephem-1', 'empty-window', now, null, 0, 0, JSON.stringify({ isEphemeral: true }));
  insH.run('subagent-1', 'empty-window', now, now, 0, 1, JSON.stringify({ name: '子代理', isDraft: false }));
  db.close();

  // 写入 grok-sess-1 的 JSONL 与纯 CLI 会话 grok-cli-3 的 JSONL
  const t1Dir = join(projDir, 'demo', 'agent-transcripts', 'grok-sess-1');
  mkdirSync(t1Dir, { recursive: true });
  writeFileSync(
    join(t1Dir, 'grok-sess-1.jsonl'),
    [
      JSON.stringify({
        role: 'user',
        message: { content: [{ type: 'text', text: '<timestamp>2026-12-07T01:00:00Z</timestamp>\n<user_query>\n审查 demo.ts 架构边界\n</user_query>' }] },
      }),
      JSON.stringify({
        role: 'assistant',
        message: {
          content: [
            { type: 'tool_use', name: 'Read', input: { file_path: workFile } },
            { type: 'text', text: '已核查 demo.ts，核心假设成立但缺边界校验。' },
          ],
        },
      }),
      JSON.stringify({ type: 'turn_ended', status: 'success' }),
    ].join('\n') + '\n'
  );

  const t3Dir = join(projDir, 'cli-proj', 'agent-transcripts', 'grok-cli-3');
  mkdirSync(t3Dir, { recursive: true });
  writeFileSync(
    join(t3Dir, 'grok-cli-3.jsonl'),
    [
      JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: '<user_query>纯 ACP CLI 对话</user_query>' }] } }),
      JSON.stringify({ role: 'assistant', message: { content: [{ type: 'text', text: '收到，纯 ACP 通道回复。' }] } }),
    ].join('\n') + '\n'
  );

  assert.equal(cleanGrokUserQueryText('<timestamp>2026</timestamp>\n<user_query>\n你好 Grok\n</user_query>'), '你好 Grok');

  const listed = listAllLocalSessions('n1', '测试机', { tool: 'grok', forceRefresh: true });
  assert.deepEqual(
    listed.map((s) => s.sessionId).sort(),
    ['grok-bubble-2', 'grok-cli-3', 'grok-sess-1'],
    '应只扫描有效会话，过滤草稿、临时会话与子代理，并兼容纯 CLI JSONL'
  );
  const s1 = listed.find((s) => s.sessionId === 'grok-sess-1')!;
  assert.equal(s1.tool, 'grok');
  assert.equal(s1.model, 'Grok 4.7');
  assert.equal(s1.sourceStore, 'app');
  assert.equal(listed.find((s) => s.sessionId === 'grok-cli-3')?.sourceStore, 'cli');

  const d1 = readLocalSessionDetail('n1', '测试机', 'grok', 'grok-sess-1');
  assert.ok(d1);
  assert.equal(d1.messages[0]?.text, '审查 demo.ts 架构边界');
  assert.equal(d1.messages[1]?.tools?.[0]?.name, 'Read');
  assert.ok(d1.artifacts.some((a) => a.path.toLowerCase() === workFile.toLowerCase()));

  const d2 = readLocalSessionDetail('n1', '测试机', 'grok', 'grok-bubble-2');
  assert.ok(d2);
  assert.equal(d2.session.model, 'Grok 4.6');
  assert.equal(d2.messages.length, 2, '同轮 /s:0 思考与 /s:1 正文气泡应合并为 1 条助手消息');
  assert.match(d2.messages[1]?.thoughts ?? '', /获客成本/);
  assert.match(d2.messages[1]?.text ?? '', /第一个致命漏洞/);
});

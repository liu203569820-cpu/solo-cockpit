/**
 * 跨工具真实本地会话扫描器与产物预览器（0 Token，零侵入只读）
 * 支持自动读取本机已启动/历史存在的 6 大 AI 工具真实会话与产物：
 * - DeepSeek Harness (.dsh/sessions/.../session.v4.jsonl.zstd，Node 24 内置多帧 Zstd 解码)
 * - Codex (.codex/state_5.sqlite + .codex/sessions/.../rollout-*.jsonl，大文件智能首尾快读不卡顿)
 * - Antigravity (.gemini/antigravity/conversation_summaries.db + brain/.../transcript*.jsonl + annotations)
 * - WorkBuddy (.workbuddy/workbuddy.db + .workbuddy/projects/.../*.jsonl，只读解析对话/思考/工具/产物)
 * - Claude Code (.claude/projects/.../*.jsonl)
 * - OpenCode (.local/share/opencode/opencode.db，Node 24 内置只读 SQLite)
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, openSync, readFileSync, readSync, readdirSync, statSync, closeSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import {
  type ExternalChatImageItem,
  type ExternalChatMessage,
  type ExternalChatToolItem,
  type ExternalSessionDetail,
  type ExternalSessionSummary,
  type ExternalToolKind,
  type SessionArtifactItem,
  type SessionArtifactPreview,
  type SessionDiffStats,
  type SessionPlanState,
  type SessionPlanStep,
  redactText,
} from '@cockpit/contracts';

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.avif', '.svg']);
const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
};
const MAX_LOCAL_IMAGE_BYTES = 15 * 1024 * 1024;
const CODE_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java', '.c', '.cpp', '.h',
  '.cs', '.css', '.scss', '.html', '.sql', '.sh', '.ps1', '.bat', '.cmd', '.yml', '.yaml', '.toml',
]);
const BLOCKED_SECRET_FILE = /(^|[\\/])(\.env(\..+)?|id_rsa|id_ed25519|.*\.(pem|key|p12|pfx))$/i;

/** 将 file:///、尖括号 <C:/...>、前导斜杠 /C:/... 或相对路径归一化为本机绝对路径 */
export function normalizeLocalFilePath(rawPath: string, cwd?: string): string {
  let s = (rawPath || '').trim();
  if (!s) return '';
  // 去掉 Codex Markdown 常见的 <...> 或引号包裹
  if ((s.startsWith('<') && s.endsWith('>')) || (s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  // 去掉可选查询串/锚点（保留 Windows 盘符冒号）
  s = s.replace(/[?#].*$/, '').trim();
  if (/^file:\/\//i.test(s)) {
    try {
      s = fileURLToPath(s);
    } catch {
      s = s.replace(/^file:\/\/\/?/i, '');
      try {
        s = decodeURIComponent(s);
      } catch {
        // ignore malformed percent sequence
      }
    }
  } else if (/%[0-9a-fA-F]{2}/.test(s) && !existsSync(s)) {
    try {
      const decoded = decodeURIComponent(s);
      if (decoded) s = decoded;
    } catch {
      // ignore
    }
  }
  s = s.replace(/^\\\\\?\\/, '');
  // 兼容 Codex 输出的 /C:/Users/... 形式
  if (/^\/[A-Za-z]:[\\/]/.test(s)) {
    s = s.slice(1);
  }
  // 去掉非图片代码链接末尾的 :123 或 :123:45 行号后缀
  if (/:(\d+)(?::\d+)?$/.test(s) && !existsSync(s)) {
    s = s.replace(/:(\d+)(?::\d+)?$/, '');
  }
  if (!s || s.length > 512 || /[\0<>|*]/.test(s)) return '';
  if (isAbsolute(s) || /^[A-Za-z]:[\\/]/.test(s)) {
    return resolve(s);
  }
  if (cwd && cwd.trim()) {
    return resolve(cwd, s);
  }
  return '';
}

/** 从 Markdown 回复中提取本地图片路径（支持 ![](...)、[文字](<C:/...png>) 与绝对路径） */
function extractImagePathsFromMarkdown(text: string, cwd?: string): string[] {
  if (!text) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  const tryAdd = (raw: string) => {
    const abs = normalizeLocalFilePath(raw, cwd);
    if (!abs) return;
    if (!IMAGE_EXTS.has(extname(abs).toLowerCase())) return;
    const k = abs.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    found.push(abs);
  };
  // 1. ![alt](<path>) / [label](<path>) 或不带尖括号的本地路径
  const mdLinkRe = /!?\[[^\]]*\]\((?:<([^>\n]+)>|([^)\s]+))\)/g;
  let m: RegExpExecArray | null;
  while ((m = mdLinkRe.exec(text)) !== null) {
    const target = (m[1] ?? m[2] ?? '').trim();
    if (!target || /^https?:\/\//i.test(target) || /^data:/i.test(target)) continue;
    tryAdd(target);
  }
  // 2. 独立/反引号中的 Windows 绝对图片路径（排除 file:/// 尾部误匹配）
  const winImgRe = /(?<![A-Za-z0-9_])[A-Za-z]:[\\/](?!\/)[^\s"'`<>|*?()[\]]+\.(?:png|jpe?g|webp|gif|bmp|ico|avif|svg)/gi;
  while ((m = winImgRe.exec(text)) !== null) {
    tryAdd(m[0]);
  }
  return found;
}

function classifyArtifactKind(filePath: string): SessionArtifactItem['kind'] {
  const ext = extname(filePath).toLowerCase();
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (ext === '.md' || ext === '.mdx' || ext === '.txt') return 'markdown';
  if (ext === '.json' || ext === '.jsonl') return 'json';
  if (CODE_EXTS.has(ext)) return 'code';
  return 'file';
}

function cleanTitle(raw: string, fallback: string, shortId?: string): string {
  const trimmed = (raw || '').trim();
  // 识别工作台自动生成的「跨端热交接」提示词，提纯为清爽可读且带短 ID 防重名的标题
  const handoffMatch = trimmed.match(/【跨端热交接：继续\s*(?:Antigravity|Codex|WorkBuddy|Claude|OpenCode)?\s*会话「([^」]+)」/);
  if (handoffMatch?.[1]) {
    const core = handoffMatch[1].replace(/\s+/g, ' ').trim();
    const compact = core.length > 28 ? `${core.slice(0, 28)}…` : core;
    const tag = shortId ? ` #${shortId.slice(0, 4)}` : '';
    return `↪ ${compact}${tag}`;
  }
  // 识别工作台群聊提示词，提纯为「讨论组 · 议题」
  const groupMatch =
    trimmed.match(/讨论组议题[：:]\s*([^\r\n]{1,60})/) ??
    trimmed.match(/你正在参与一个多\s*AI\s*讨论组[（(]议题[：:]\s*([^）)\n]{1,60})[）)]/);
  if (groupMatch?.[1]) {
    const topic = groupMatch[1].replace(/\s+/g, ' ').trim();
    const compact = topic.length > 36 ? `${topic.slice(0, 36)}…` : topic;
    return `💬 讨论组 · ${compact}`;
  }
  const oneLine = trimmed
    .replace(/<untrusted_peer_msg[^>]*>[\s\S]*?<\/untrusted_peer_msg>/gi, ' ')
    .replace(/<\/?[a-z_][a-z0-9_-]*>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!oneLine) return fallback;
  return oneLine.length > 48 ? `${oneLine.slice(0, 48)}…` : oneLine;
}

function isCodexBoilerplateText(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  return (
    t.startsWith('# AGENTS.md instructions') ||
    t.startsWith('<INSTRUCTIONS>') ||
    t.startsWith('<environment_context>') ||
    t.startsWith('<app-context>') ||
    t.startsWith('<multi_agent_') ||
    t.startsWith('<permissions instructions>') ||
    t.startsWith('<collaboration_mode>') ||
    t.startsWith('<send_user_message_question_reply>') ||
    t.startsWith('<turn_aborted>') ||
    t.startsWith('You are Codex,')
  );
}

function walkFiles(dir: string, matcher: (name: string) => boolean, maxDepth = 5): Array<{ path: string; mtimeMs: number; size: number }> {
  const out: Array<{ path: string; mtimeMs: number; size: number }> = [];
  if (!existsSync(dir)) return out;
  const walk = (cur: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = join(cur, e.name);
      if (e.isDirectory()) {
        walk(full, depth + 1);
      } else if (matcher(e.name)) {
        try {
          const st = statSync(full);
          if (st.size > 0) out.push({ path: full, mtimeMs: st.mtimeMs, size: st.size });
        } catch {
          // ignore race
        }
      }
    }
  };
  walk(dir, 0);
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** 解码 DeepSeek Harness 多帧拼接的 session.v4.jsonl.zstd */
function decodeDshZstdEvents(filePath: string): Array<Record<string, unknown>> {
  if (typeof zlib.zstdDecompressSync !== 'function') return [];
  const raw = readFileSync(filePath);
  const offsets: number[] = [];
  let idx = 0;
  while ((idx = raw.indexOf(ZSTD_MAGIC, idx)) !== -1) {
    offsets.push(idx);
    idx += 4;
  }
  const events: Array<Record<string, unknown>> = [];
  for (let i = 0; i < offsets.length; i++) {
    const slice = raw.subarray(offsets[i]!, offsets[i + 1] ?? raw.length);
    try {
      const text = zlib.zstdDecompressSync(slice).toString('utf8');
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          events.push(JSON.parse(trimmed) as Record<string, unknown>);
        } catch {
          // ignore malformed line
        }
      }
    } catch {
      // skip incomplete trailing frame
    }
  }
  return events;
}

function extractTextFromContentParts(content: unknown): { text: string; thoughts: string } {
  if (typeof content === 'string') return { text: content, thoughts: '' };
  if (!Array.isArray(content)) return { text: '', thoughts: '' };
  const texts: string[] = [];
  const thoughts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const p = part as Record<string, unknown>;
    const t = String(p.type ?? '').toLowerCase();
    if (t === 'text' || t === 'input_text' || t === 'output_text') {
      if (typeof p.text === 'string') texts.push(p.text);
    } else if (t === 'thinking' || t === 'reasoning') {
      if (typeof p.thinking === 'string') thoughts.push(p.thinking);
      else if (typeof p.text === 'string') thoughts.push(p.text);
    }
  }
  return { text: texts.join('\n').trim(), thoughts: thoughts.join('\n').trim() };
}

function collectPathCandidates(rawObj: unknown, cwd: string, out: Map<string, SessionArtifactItem>): void {
  if (!rawObj || typeof rawObj !== 'object') return;
  const obj = rawObj as Record<string, unknown>;
  const pathKeys = ['file_path', 'filePath', 'path', 'target_file', 'TargetFile', 'Path'];
  for (const k of pathKeys) {
    const val = obj[k];
    if (typeof val === 'string' && val.trim()) {
      addArtifactCandidate(val.trim(), cwd, 'modified', out);
    }
  }
  // 解析 apply_patch 格式的 *** Update File: / *** Add File:
  const patchText =
    typeof obj.patch === 'string'
      ? obj.patch
      : typeof obj.input === 'string'
        ? obj.input
        : typeof obj.arguments === 'string'
          ? obj.arguments
          : '';
  if (patchText) {
    const re = /\*\*\*\s+(Add|Update|Delete)\s+File:\s*([^\r\n]+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(patchText)) !== null) {
      const status = m[1] === 'Add' ? 'created' : 'modified';
      addArtifactCandidate(m[2]!.trim(), cwd, status, out);
    }
  }
}

function addArtifactCandidate(
  rawPath: string,
  cwd: string,
  status: SessionArtifactItem['status'],
  out: Map<string, SessionArtifactItem>
): void {
  const abs = normalizeLocalFilePath(rawPath, cwd);
  if (!abs) return;
  const normKey = abs.toLowerCase();
  if (out.has(normKey)) return;
  let sizeBytes: number | undefined;
  try {
    if (!existsSync(abs)) return;
    const st = statSync(abs);
    if (st.isDirectory()) return;
    sizeBytes = st.size;
  } catch {
    return;
  }
  const relPath = cwd && abs.toLowerCase().startsWith(resolve(cwd).toLowerCase()) ? relative(cwd, abs) : undefined;
  out.set(normKey, {
    path: abs,
    name: basename(abs),
    relPath: relPath && !relPath.startsWith('..') ? relPath : undefined,
    kind: classifyArtifactKind(abs),
    status,
    sizeBytes,
  });
}

function isSafeProjectGitDir(cwd: string): boolean {
  if (!cwd || !existsSync(cwd)) return false;
  const norm = resolve(cwd).toLowerCase();
  const home = resolve(homedir()).toLowerCase();
  const tmp = resolve(tmpdir()).toLowerCase();
  return norm !== home && norm !== tmp && norm.length > 4;
}

function appendGitDirtyArtifacts(cwd: string, out: Map<string, SessionArtifactItem>): void {
  if (!isSafeProjectGitDir(cwd)) return;
  try {
    const gitOut = execFileSync('git', ['status', '--porcelain'], {
      cwd,
      encoding: 'utf8',
      timeout: 2500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const line of gitOut.split(/\r?\n/)) {
      if (!line.trim() || line.length < 4) continue;
      const code = line.slice(0, 2);
      const rel = line.slice(3).trim().replace(/^"|"$/g, '');
      const status: SessionArtifactItem['status'] = code.includes('?') || code.includes('A') ? 'created' : 'modified';
      addArtifactCandidate(rel, cwd, status, out);
      if (out.size >= 40) break;
    }
  } catch {
    // 非 Git 目录直接忽略
  }
}

/** 计算工作区 Git 改动统计（文件数 / +新增行 / -删除行），用于对话底部清爽改动胶囊 */
function computeGitDiffStats(cwd: string): SessionDiffStats | undefined {
  if (!isSafeProjectGitDir(cwd)) return undefined;
  const runGit = (args: string[]): string | null => {
    try {
      return execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        timeout: 3500,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      return null;
    }
  };
  try {
    const inside = runGit(['rev-parse', '--is-inside-work-tree']);
    if (!inside || inside.trim() !== 'true') return undefined;
    // 优先与 HEAD 对比；若是尚无初始提交的新仓库，自动降级为工作区 + 暂存区 numstat
    const headDiff = runGit(['diff', 'HEAD', '--numstat']);
    const rawNumstat =
      headDiff !== null
        ? headDiff
        : `${runGit(['diff', '--numstat']) ?? ''}\n${runGit(['diff', '--cached', '--numstat']) ?? ''}`;

    let added = 0;
    let removed = 0;
    const seen = new Set<string>();
    for (const line of rawNumstat.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const a = Number(parts[0]);
      const r = Number(parts[1]);
      const p = parts.slice(2).join('\t').trim();
      if (p) seen.add(p);
      if (Number.isFinite(a)) added += a;
      if (Number.isFinite(r)) removed += r;
    }
    const untracked = runGit(['ls-files', '--others', '--exclude-standard']);
    if (untracked) {
      for (const rel of untracked.split(/\r?\n/)) {
        const clean = rel.trim();
        if (clean) seen.add(clean);
      }
    }
    if (seen.size === 0 && added === 0 && removed === 0) return undefined;
    return { files: seen.size, added, removed };
  } catch {
    return undefined;
  }
}

function normalizePathForMatch(p: string): string {
  return stripWinExtendedPrefix(p || '')
    .replace(/\//g, '\\')
    .replace(/\\+$/, '')
    .toLowerCase();
}

interface ResolvedProject {
  projectId: string;
  projectName: string;
  projectPosition: number;
}

interface CodexProjectContext {
  ts: number;
  projectsById: Map<string, { id: string; name: string; position: number; rootPaths: string[] }>;
  threadToProjectId: Map<string, string>;
  projectlessThreads: Set<string>;
  pinnedThreads: Set<string>;
  agyProjectRootById: Map<string, string>;
  agyProjectIdByNormRoot: Map<string, string>;
  rootsSorted: Array<{ normRoot: string; project: ResolvedProject }>;
}

function decodeFileUriToPath(raw: string): string {
  const s = (raw || '').trim();
  if (!s) return '';
  if (!/^file:/i.test(s)) return stripWinExtendedPrefix(s);
  try {
    return stripWinExtendedPrefix(fileURLToPath(s));
  } catch {
    try {
      return stripWinExtendedPrefix(decodeURIComponent(s.replace(/^file:\/\/\//i, '').replace(/^file:\/\//i, ''))).replace(/\//g, '\\');
    } catch {
      return '';
    }
  }
}

function readGitBranchFast(cwd: string): string | undefined {
  if (!isSafeProjectGitDir(cwd)) return undefined;
  try {
    let gitDir = join(cwd, '.git');
    if (!existsSync(gitDir)) return undefined;
    const st = statSync(gitDir);
    if (st.isFile()) {
      const ptr = readFileSync(gitDir, 'utf8').trim();
      const m = ptr.match(/^gitdir:\s*(.+)$/i);
      if (!m?.[1]) return undefined;
      gitDir = isAbsolute(m[1].trim()) ? m[1].trim() : resolve(cwd, m[1].trim());
    }
    const headFile = join(gitDir, 'HEAD');
    if (!existsSync(headFile)) return undefined;
    const head = readFileSync(headFile, 'utf8').trim();
    const refMatch = head.match(/^ref:\s*refs\/heads\/(.+)$/i);
    if (refMatch?.[1]) return refMatch[1].trim();
    return head ? head.slice(0, 8) : undefined;
  } catch {
    return undefined;
  }
}

let codexProjectCtxCache: CodexProjectContext | null = null;

/** 读取 Codex Desktop 的项目分组、排序与会话归属（同时兼容 .codex-global-state.json 与 state_5.sqlite） */
function loadCodexProjectContext(force = false): CodexProjectContext {
  const now = Date.now();
  if (!force && codexProjectCtxCache && now - codexProjectCtxCache.ts < 5000) {
    return codexProjectCtxCache;
  }

  const projectsById = new Map<string, { id: string; name: string; position: number; rootPaths: string[] }>();
  const threadToProjectId = new Map<string, string>();
  const projectlessThreads = new Set<string>();
  const pinnedThreads = new Set<string>();
  const agyProjectRootById = new Map<string, string>();
  const agyProjectIdByNormRoot = new Map<string, string>();
  const codexDir = join(homedir(), '.codex');

  // 1. 优先读取 .codex-global-state.json（Codex Desktop 侧边栏真实项目归属与顺序）
  const gsPath = join(codexDir, '.codex-global-state.json');
  if (existsSync(gsPath)) {
    try {
      const gs = JSON.parse(readFileSync(gsPath, 'utf8')) as Record<string, unknown>;
      const orderArr = Array.isArray(gs['project-order']) ? (gs['project-order'] as string[]) : [];
      const orderMap = new Map<string, number>();
      orderArr.forEach((id, idx) => orderMap.set(String(id), idx));

      const localProjects = (gs['local-projects'] as Record<string, { id?: string; name?: string; rootPaths?: string[] }>) ?? {};
      let fallbackPos = orderArr.length;
      for (const [k, proj] of Object.entries(localProjects)) {
        if (!proj || typeof proj !== 'object') continue;
        const pid = String(proj.id || k);
        const name = String(proj.name || '').trim();
        if (!name) continue;
        const pos = orderMap.has(pid) ? orderMap.get(pid)! : fallbackPos++;
        const roots = Array.isArray(proj.rootPaths) ? proj.rootPaths.filter((x): x is string => typeof x === 'string') : [];
        projectsById.set(pid, { id: pid, name, position: pos, rootPaths: roots });
      }

      // 将 app-server 新 projectId 也别名为同一个项目，确保新旧 ID 均命中
      const legacyMapWrap = (gs['app-server-project-id-by-legacy-project-id-by-host'] as Record<string, Record<string, string>>) ?? {};
      for (const hostMap of Object.values(legacyMapWrap)) {
        if (!hostMap || typeof hostMap !== 'object') continue;
        for (const [legacyId, appProjId] of Object.entries(hostMap)) {
          const hit = projectsById.get(legacyId);
          if (hit && appProjId && !projectsById.has(appProjId)) {
            projectsById.set(appProjId, hit);
          }
        }
      }

      const assignments = (gs['thread-project-assignments'] as Record<string, { projectId?: string }>) ?? {};
      for (const [tid, info] of Object.entries(assignments)) {
        if (info && typeof info.projectId === 'string' && info.projectId) {
          threadToProjectId.set(tid, info.projectId);
        }
      }

      if (Array.isArray(gs['projectless-thread-ids'])) {
        for (const tid of gs['projectless-thread-ids']) {
          if (typeof tid === 'string') projectlessThreads.add(tid);
        }
      }

      if (Array.isArray(gs['pinned-thread-ids'])) {
        for (const tid of gs['pinned-thread-ids']) {
          if (typeof tid === 'string') pinnedThreads.add(tid);
        }
      }
    } catch {
      // ignore corrupt global state
    }
  }

  // 2. 补充读取 state_5.sqlite 的 projects 与 project_roots
  const statePath = join(codexDir, 'state_5.sqlite');
  if (existsSync(statePath)) {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(statePath, { readOnly: true });
      const pRows = db.prepare('SELECT id, name, position FROM projects ORDER BY position ASC').all() as Array<{
        id: string;
        name: string;
        position: number;
      }>;
      const rRows = db.prepare('SELECT project_id, path FROM project_roots').all() as Array<{ project_id: string; path: string }>;
      const rootsByPid = new Map<string, string[]>();
      for (const r of rRows) {
        const arr = rootsByPid.get(r.project_id) ?? [];
        if (r.path) arr.push(r.path);
        rootsByPid.set(r.project_id, arr);
      }
      for (const p of pRows) {
        const existing = projectsById.get(p.id);
        if (existing) {
          const mergedRoots = new Set([...existing.rootPaths, ...(rootsByPid.get(p.id) ?? [])]);
          existing.rootPaths = [...mergedRoots];
        } else if (p.name?.trim()) {
          projectsById.set(p.id, {
            id: p.id,
            name: p.name.trim(),
            position: Number(p.position ?? 99),
            rootPaths: rootsByPid.get(p.id) ?? [],
          });
        }
      }
    } catch {
      // ignore
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  // 3. 补充读取 Antigravity 项目分组 (~/.gemini/config/projects/*.json)，并与同路径项目自动合并防重复文件夹
  const agyProjectsDir = join(homedir(), '.gemini', 'config', 'projects');
  if (existsSync(agyProjectsDir)) {
    const existingByNormRoot = new Map<string, { id: string; name: string; position: number; rootPaths: string[] }>();
    for (const p of projectsById.values()) {
      for (const rp of p.rootPaths) {
        const nr = normalizePathForMatch(rp);
        if (nr && !existingByNormRoot.has(nr)) existingByNormRoot.set(nr, p);
      }
    }
    try {
      const files = readdirSync(agyProjectsDir).filter((n) => n.endsWith('.json'));
      let agyPos = 50;
      for (const fn of files) {
        try {
          const obj = JSON.parse(readFileSync(join(agyProjectsDir, fn), 'utf8')) as {
            id?: string;
            name?: string;
            sidecar?: unknown;
            projectResources?: {
              resources?: Array<{ folderUri?: string; gitFolder?: { folderUri?: string } }>;
            };
          };
          if (obj.sidecar) continue; // 跳过内置 sidecar 虚拟项目（如 swarm/swarm_board）
          const pid = String(obj.id || basename(fn, '.json')).trim();
          const name = String(obj.name || '').trim();
          if (!pid || !name || pid === 'default-cli-project') continue; // 跳过空壳默认 CLI 占位项目，改由 cwd 自动匹配真实项目
          const roots: string[] = [];
          for (const res of obj.projectResources?.resources ?? []) {
            const uri = res.folderUri ?? res.gitFolder?.folderUri;
            if (uri) {
              const decoded = decodeFileUriToPath(uri);
              if (decoded) roots.push(decoded);
            }
          }
          if (roots[0]) agyProjectRootById.set(pid, roots[0]);
          for (const rp of roots) {
            const nr = normalizePathForMatch(rp);
            if (nr && !agyProjectIdByNormRoot.has(nr)) agyProjectIdByNormRoot.set(nr, pid);
          }
          // 若与 Codex 已有项目指向同一物理目录（如「示例项目」「协作项目」），自动归并到同一项目文件夹下！
          let matchedCanonical: { id: string; name: string; position: number; rootPaths: string[] } | undefined;
          for (const rp of roots) {
            const hit = existingByNormRoot.get(normalizePathForMatch(rp));
            if (hit) {
              matchedCanonical = hit;
              break;
            }
          }
          if (matchedCanonical) {
            const mergedRoots = new Set([...matchedCanonical.rootPaths, ...roots]);
            matchedCanonical.rootPaths = [...mergedRoots];
            projectsById.set(pid, matchedCanonical);
          } else {
            const rec = { id: pid, name, position: agyPos++, rootPaths: roots };
            projectsById.set(pid, rec);
            for (const rp of roots) {
              const nr = normalizePathForMatch(rp);
              if (nr) existingByNormRoot.set(nr, rec);
            }
          }
        } catch {
          // ignore malformed project json
        }
      }
    } catch {
      // ignore
    }
  }

  // 构建按路径长度降序排列的根目录匹配索引（最精确目录优先，且按项目 position 打破平局）
  const rootsSorted: Array<{ normRoot: string; project: ResolvedProject }> = [];
  const seenCanonical = new Set<string>();
  for (const proj of projectsById.values()) {
    if (seenCanonical.has(proj.id)) continue;
    seenCanonical.add(proj.id);
    for (const rp of proj.rootPaths) {
      const normRoot = normalizePathForMatch(rp);
      if (!normRoot) continue;
      rootsSorted.push({
        normRoot,
        project: { projectId: proj.id, projectName: proj.name, projectPosition: proj.position },
      });
    }
  }
  rootsSorted.sort((a, b) => b.normRoot.length - a.normRoot.length || a.project.projectPosition - b.project.projectPosition);

  codexProjectCtxCache = {
    ts: now,
    projectsById,
    threadToProjectId,
    projectlessThreads,
    pinnedThreads,
    agyProjectRootById,
    agyProjectIdByNormRoot,
    rootsSorted,
  };
  return codexProjectCtxCache;
}

function resolveProjectForCodex(
  ctx: CodexProjectContext,
  threadId: string,
  explicitProjectId: string | null | undefined,
  cwd: string
): ResolvedProject | undefined {
  const assignedPid = ctx.threadToProjectId.get(threadId) || (explicitProjectId ?? '');
  if (assignedPid) {
    const p = ctx.projectsById.get(assignedPid);
    if (p) return { projectId: p.id, projectName: p.name, projectPosition: p.position };
  }
  if (ctx.projectlessThreads.has(threadId)) return undefined;
  return resolveProjectByCwd(ctx, cwd);
}

function resolveProjectByCwd(ctx: CodexProjectContext, cwd: string): ResolvedProject | undefined {
  const norm = normalizePathForMatch(cwd);
  if (!norm) return undefined;
  for (const entry of ctx.rootsSorted) {
    if (norm === entry.normRoot || norm.startsWith(`${entry.normRoot}\\`)) {
      return entry.project;
    }
  }
  return undefined;
}

export function formatModelLabel(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const s = raw.trim();
  if (!s) return undefined;
  if (/^gpt-(\d+(?:\.\d+)?)-([a-z0-9-]+)$/i.test(s)) {
    const m = s.match(/^gpt-(\d+(?:\.\d+)?)-([a-z0-9-]+)$/i)!;
    const suffix = m[2]!
      .split('-')
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ');
    return `GPT-${m[1]} ${suffix}`;
  }
  if (s.toLowerCase() === 'deepseek-flash') return 'DeepSeek Flash';
  const grokCore = s.replace(/\[[^\]]*\]$/, '');
  if (/^grok-(\d+(?:\.\d+)?)(?:-(.+))?$/i.test(grokCore)) {
    const m = grokCore.match(/^grok-(\d+(?:\.\d+)?)(?:-(.+))?$/i)!;
    const suffix = m[2]
      ? ' ' +
        m[2]
          .split('-')
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(' ')
      : '';
    return `Grok ${m[1]}${suffix}`;
  }
  const agyFmt = formatAntigravityModelAndEffort(s);
  if (agyFmt.model) return agyFmt.model;
  return s;
}

/** 将 Antigravity 模型标识（如 gemini-4-neon-xhigh / claude-opus-5-5-high）拆成清爽的人类可读模型名与推理档位 */
export function formatAntigravityModelAndEffort(raw?: string | null): { model?: string; effort?: string } {
  if (!raw) return {};
  const s = raw.trim();
  if (!s) return {};
  const effortSuffixRe = /-(xhigh|ultra|max|high|medium|low|minimal)$/i;
  let effort: string | undefined;
  let core = s;
  const em = core.match(effortSuffixRe);
  if (em?.[1]) {
    effort = formatEffortLabel(em[1]);
    core = core.slice(0, -em[0].length);
  }
  const low = core.toLowerCase();
  if (low.startsWith('gemini-') || low.startsWith('claude-')) {
    const parts = core.split('-').filter(Boolean);
    const out: string[] = [];
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]!;
      // 把 claude-opus-5-5 这种连续纯数字版本拼成 5.5
      if (/^\d+$/.test(p) && i + 1 < parts.length && /^\d+$/.test(parts[i + 1]!)) {
        out.push(`${p}.${parts[i + 1]}`);
        i++;
        continue;
      }
      out.push(p.charAt(0).toUpperCase() + p.slice(1));
    }
    return { model: out.join(' '), effort };
  }
  return { model: effort ? core : undefined, effort };
}

export function formatEffortLabel(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const low = raw.trim().toLowerCase();
  if (!low) return undefined;
  const map: Record<string, string> = {
    ultra: 'Ultra',
    xhigh: 'XHigh',
    high: 'High',
    medium: 'Medium',
    low: 'Low',
    minimal: 'Minimal',
  };
  return map[low] ?? raw.trim();
}

function formatCodexAccessMode(sandboxPolicy?: string | null, approvalMode?: string | null): string | undefined {
  let sbType = '';
  if (sandboxPolicy) {
    try {
      const parsed = JSON.parse(sandboxPolicy) as { type?: string };
      sbType = String(parsed.type ?? '').toLowerCase();
    } catch {
      sbType = sandboxPolicy.toLowerCase();
    }
  }
  const ap = (approvalMode ?? '').toLowerCase();
  if (sbType === 'disabled' || sbType === 'danger-full-access') {
    return ap === 'never' || !ap ? '完全访问' : '完全访问 · 按需审批';
  }
  if (sbType.includes('workspace')) return ap === 'never' ? '工作区写入 · 自动' : '工作区写入';
  if (sbType.includes('read')) return '只读模式';
  if (ap === 'never') return '自动执行';
  if (ap === 'on-request') return '按需审批';
  return undefined;
}

/** 将 Codex 冗长的 PowerShell/cmd 包装命令提纯为人类一眼看懂的真实命令 */
function cleanCommandPreview(command: unknown): string {
  let raw = '';
  if (Array.isArray(command)) {
    const arr = command.map((x) => String(x));
    const cmdFlagIdx = arr.findIndex((a) => /^-c(ommand)?$|^\/c$/i.test(a));
    if (cmdFlagIdx >= 0 && arr[cmdFlagIdx + 1]) {
      raw = arr.slice(cmdFlagIdx + 1).join(' ');
    } else {
      raw = arr.join(' ');
    }
  } else if (typeof command === 'string') {
    raw = command;
  }
  raw = raw
    .replace(/^"[^"]*?(?:pwsh|powershell|cmd)(?:\.exe)?"\s+(?:-NoProfile\s+)?(?:-Command|\/c)\s+/i, '')
    .replace(/^['"]|['"]$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return redactText(raw);
}

function formatRunCommandPrefix(ms?: number): string {
  if (!ms || ms < 0) return '已运行';
  if (ms < 1000) return '已在 1s 内运行';
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `已在 ${sec}s 内运行`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `已运行 ${min}m ${rem}s` : `已运行 ${min}m`;
}

function prettifyAgentName(agentPath?: string): string {
  if (!agentPath) return '子代理';
  const seg = agentPath.split('/').filter(Boolean).pop() ?? agentPath;
  const words = seg.replace(/[_-]+/g, ' ').trim();
  if (!words) return '子代理';
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function prettifyMcpServer(server?: string): string {
  if (!server) return 'MCP';
  return server
    .split(/[-_]+/)
    .map((w) => (w.toLowerCase() === 'mcp' ? 'MCP' : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ');
}

/**
 * 检测指定 Codex 会话当前是否被 Codex Desktop 持有活跃写入锁（Windows 上 readFileSync 会抛出 EBUSY/EACCES）。
 * 注意：openSync('r') 在 Windows 上可能不触发字节范围锁检查，必须用 readFileSync 探测。
 */
export function isCodexWriterLocked(sessionId: string): boolean {
  if (!sessionId) return false;
  const lockFile = join(homedir(), '.codex', 'thread-writer-locks', `${sessionId}.lock`);
  if (!existsSync(lockFile)) return false;
  try {
    readFileSync(lockFile);
    return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === 'EBUSY' || code === 'EACCES' || code === 'EPERM' || code === 'EAGAIN';
  }
}

function latestCodexLifecycle(lines: string[]): 'started' | 'ended' | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (line.includes('"task_complete"') || line.includes('"turn_aborted"')) {
      try {
        const obj = JSON.parse(line) as { type?: string; payload?: { type?: string } };
        if (obj.type === 'event_msg' && (obj.payload?.type === 'task_complete' || obj.payload?.type === 'turn_aborted')) {
          return 'ended';
        }
      } catch {
        // ignore
      }
    } else if (line.includes('"task_started"')) {
      try {
        const obj = JSON.parse(line) as { type?: string; payload?: { type?: string } };
        if (obj.type === 'event_msg' && obj.payload?.type === 'task_started') {
          return 'started';
        }
      } catch {
        // ignore
      }
    }
  }
  return null;
}

/** Only a terminal lifecycle event is sufficient evidence for unattended recovery. */
export function haveCodexLocksFinished(ids: string[], codexDir = join(homedir(), '.codex')): boolean {
  if (!ids.length) return false;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(join(codexDir, 'state_5.sqlite'), { readOnly: true });
    const query = db.prepare('SELECT rollout_path FROM threads WHERE id = ?');
    return ids.every(id => {
      const row = query.get(id);
      if (typeof row?.rollout_path !== 'string') return false;
      const file = stripWinExtendedPrefix(row.rollout_path);
      const size = statSync(file).size;
      return latestCodexLifecycle(readTailLines(file, size, 64 * 1024).lines) === 'ended';
    });
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

/** 根据 rollout 末尾文本、修改时间与锁状态判断 Codex 会话是否正在运行（不强依赖单线程 .lock 文件，兼容新版 .coordination.lock） */
export function detectCodexRunningFromTail(
  tailText: string,
  mtimeMs: number,
  hasPerThreadLock: boolean,
  nowMs = Date.now()
): boolean {
  const lastLifecycle = latestCodexLifecycle(tailText.split(/\r?\n/));
  if (lastLifecycle === 'ended') return false;
  const ageMs = Math.max(0, nowMs - mtimeMs);
  if (lastLifecycle === 'started') {
    return hasPerThreadLock || ageMs < 20 * 60 * 1000;
  }
  // 末尾 64KB 没遇到 task_complete/task_started（长任务连续刷出大量步骤）
  if (hasPerThreadLock) {
    return ageMs < 2 * 60 * 60 * 1000 || tailText.includes('"clock"') || tailText.includes('"clock.sleep"');
  }
  return ageMs < 5 * 60 * 1000;
}

/** 毫秒级检查 Codex 会话当前是否正在运行（同时兼容旧版 per-thread .lock 与新版实时 rollout 末尾生命周期事件） */
function isCodexThreadRunning(sessionId: string, rolloutPath?: string | null): boolean {
  if (!rolloutPath) return false;
  const rp = stripWinExtendedPrefix(rolloutPath);
  if (!existsSync(rp)) return false;
  const lockFile = join(homedir(), '.codex', 'thread-writer-locks', `${sessionId}.lock`);
  const hasPerThreadLock = existsSync(lockFile);
  try {
    const st = statSync(rp);
    // 无 per-thread 锁且超过 20 分钟无写入，直接快速返回 idle，避免无谓磁盘 IO
    if (!hasPerThreadLock && Date.now() - st.mtimeMs > 20 * 60 * 1000) return false;
    const tailLen = Math.min(st.size, 64 * 1024);
    const fd = openSync(rp, 'r');
    let text = '';
    try {
      const buf = Buffer.alloc(tailLen);
      const n = readSync(fd, buf, 0, tailLen, Math.max(0, st.size - tailLen));
      text = buf.subarray(0, n).toString('utf8');
    } finally {
      closeSync(fd);
    }
    return detectCodexRunningFromTail(text, st.mtimeMs, hasPerThreadLock);
  } catch {
    return false;
  }
}

/** 1. 解析单个 DeepSeek Harness 会话 */
function parseDshSession(
  filePath: string,
  mtimeMs: number,
  nodeId: string,
  nodeLabel: string,
  includeDetails: boolean,
  limit = 60
): { summary: ExternalSessionSummary; detail?: ExternalSessionDetail } | null {
  const events = decodeDshZstdEvents(filePath);
  if (events.length === 0) return null;

  let sessionId = basename(resolve(filePath, '..'));
  let cwd = '';
  let title = '';
  let model = 'deepseek-flash';
  let createdAt = mtimeMs;
  const messages: ExternalChatMessage[] = [];
  const artifacts = new Map<string, SessionArtifactItem>();
  let pendingTools: ExternalChatToolItem[] = [];

  for (const ev of events) {
    const type = String(ev.type ?? '');
    const ts = Number(ev.time ?? ev.createdAt ?? mtimeMs);
    const data = (ev.data as Record<string, unknown>) ?? {};

    if (type === 'session') {
      if (typeof ev.id === 'string') sessionId = ev.id;
      if (typeof ev.cwd === 'string') cwd = ev.cwd;
      if (typeof ev.createdAt === 'number') createdAt = ev.createdAt;
    } else if (type === 'session/title' && typeof data.title === 'string' && data.title.trim()) {
      title = data.title.trim();
    } else if (type === 'model/selection' && typeof data.model === 'string') {
      model = data.model;
    } else if (type === 'user/message') {
      const { text } = extractTextFromContentParts(data.content);
      if (text) {
        if (!title) title = cleanTitle(text, sessionId);
        messages.push({ id: String(data.id ?? `u_${messages.length}`), role: 'user', kind: 'chat', text, ts });
      }
    } else if (type === 'tool/call') {
      const toolName = String(data.name ?? data.tool ?? 'tool');
      const args = data.arguments ?? data.input ?? data;
      collectPathCandidates(args, cwd, artifacts);
      pendingTools.push({
        name: toolName,
        kind: 'tool',
        summary: redactText(typeof args === 'string' ? args : JSON.stringify(args)).slice(0, 140),
      });
    } else if (type === 'assistant/message') {
      const msgObj = (data.message as Record<string, unknown>) ?? data;
      const { text, thoughts } = extractTextFromContentParts(msgObj.content ?? data.content);
      if (text || thoughts || pendingTools.length > 0) {
        messages.push({
          id: String(msgObj.id ?? data.id ?? `a_${messages.length}`),
          role: 'assistant',
          kind: 'chat',
          text: text || '（已执行工具调用）',
          thoughts: thoughts || undefined,
          tools: pendingTools.length > 0 ? pendingTools : undefined,
          ts,
        });
        pendingTools = [];
      }
    }
  }

  const proj = resolveProjectByCwd(loadCodexProjectContext(), cwd);
  const diffStats = includeDetails ? computeGitDiffStats(cwd) : undefined;
  if (includeDetails) appendGitDirtyArtifacts(cwd, artifacts);
  const lastMsg = messages[messages.length - 1];
  const summary: ExternalSessionSummary = {
    key: `${nodeId}:dsh:${sessionId}`,
    nodeId,
    nodeLabel,
    tool: 'dsh',
    sessionId,
    title: cleanTitle(title, `DSH 会话 ${sessionId.slice(-6)}`),
    cwd,
    projectId: proj?.projectId,
    projectName: proj?.projectName,
    projectPosition: proj?.projectPosition,
    model: formatModelLabel(model),
    accessMode: '托管执行',
    diffStats,
    status: 'idle',
    messageCount: messages.length,
    artifactCount: artifacts.size,
    preview: lastMsg ? redactText(lastMsg.text).slice(0, 80) : undefined,
    createdAt,
    updatedAt: mtimeMs,
  };
  if (!includeDetails) return { summary };
  return {
    summary,
    detail: {
      session: summary,
      messages: messages.slice(-limit),
      artifacts: [...artifacts.values()],
      hasMore: messages.length > limit,
    },
  };
}

/** 读取大文件的首部与尾部行，防止 50MB Codex Desktop 日志拖慢列表加载 */
function readHeadAndTailLines(filePath: string, size: number, headBytes = 65536, tailBytes = 524288): string[] {
  if (size <= headBytes + tailBytes) {
    return readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
  }
  const fd = openSync(filePath, 'r');
  try {
    const headBuf = Buffer.alloc(headBytes);
    const headRead = readSync(fd, headBuf, 0, headBytes, 0);
    const tailBuf = Buffer.alloc(tailBytes);
    const tailRead = readSync(fd, tailBuf, 0, tailBytes, Math.max(0, size - tailBytes));
    const headLines = headBuf.subarray(0, headRead).toString('utf8').split(/\r?\n/);
    headLines.pop(); // 丢弃尾部可能截断的一行
    const tailLines = tailBuf.subarray(0, tailRead).toString('utf8').split(/\r?\n/);
    tailLines.shift(); // 丢弃头部可能截断的一行
    return [...headLines, ...tailLines].filter(Boolean);
  } finally {
    closeSync(fd);
  }
}

/** 仅读取大文件末尾指定字节块（O(windowSize)，读 352MB 文件末尾 28MB 仅需 ~100ms） */
function readTailLines(filePath: string, size: number, windowBytes: number): { lines: string[]; truncatedHead: boolean } {
  if (size <= windowBytes) {
    return { lines: readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean), truncatedHead: false };
  }
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(windowBytes);
    const n = readSync(fd, buf, 0, windowBytes, Math.max(0, size - windowBytes));
    const lines = buf.subarray(0, n).toString('utf8').split(/\r?\n/);
    lines.shift(); // 丢弃开头被截断的残行
    return { lines: lines.filter(Boolean), truncatedHead: true };
  } finally {
    closeSync(fd);
  }
}

/** 2a. 从 Codex Desktop 官方 SQLite (state_5.sqlite) + .codex-global-state.json 毫秒级读取全部顶级会话（含项目分组、短标题、设定、运行态） */
function stripWinExtendedPrefix(p: string): string {
  return p.replace(/^\\\\\?\\/, '');
}

type CodexAppliedAccess = {
  accessMode: string;
  approvalPolicy?: ReturnType<typeof normalizeCodexApprovalPolicy>;
  sandboxMode?: ReturnType<typeof normalizeCodexSandboxMode>;
};

const codexAppliedAccessCache = new Map<string, { size: number; mtimeMs: number; access?: CodexAppliedAccess }>();

function codexObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function parseCodexAppliedAccess(line: string): CodexAppliedAccess | undefined {
  if (!line.includes('"thread_settings_applied"')) return undefined;
  const record = JSON.parse(line) as { type?: string; payload?: { type?: string; thread_settings?: unknown } } | null;
  if (record?.type !== 'event_msg' || record.payload?.type !== 'thread_settings_applied') return undefined;
  const settings = codexObject(record.payload.thread_settings);
  if (!settings || !('permission_profile' in settings || 'sandbox_policy' in settings || 'approval_policy' in settings)) return undefined;

  const approval = typeof settings.approval_policy === 'string' ? normalizeCodexApprovalPolicy(settings.approval_policy) : undefined;
  let sandboxMode: CodexAppliedAccess['sandboxMode'];
  let label = '权限未识别';
  const profile = codexObject(settings.permission_profile);
  if (profile?.type === 'managed') {
    const filesystem = codexObject(profile.file_system);
    if (filesystem?.type === 'restricted' && Array.isArray(filesystem.entries)) {
      const entries = filesystem.entries.map(codexObject);
      const hasWrite = entries.some((entry) => entry?.access === 'write');
      const knownAccess = entries.every((entry) => entry?.access === 'read' || entry?.access === 'deny' || entry?.access === 'write');
      label = hasWrite ? '受限写入' : knownAccess ? '只读模式' : '受限文件访问';
      const entry = entries[0];
      const path = codexObject(entry?.path);
      // Only the canonical managed read-only profile can be projected without broadening custom roots.
      if (profile.network === 'restricted' && entries.length === 1 && entry?.access === 'read' &&
          path?.type === 'special' && codexObject(path.value)?.kind === 'root') sandboxMode = 'read-only';
    } else if (filesystem?.type === 'unrestricted') {
      label = '不限文件访问';
    }
  } else if (profile?.type === 'disabled') {
    sandboxMode = 'danger-full-access';
    label = '完全访问';
  } else if (profile?.type === 'external') {
    label = '外部沙箱';
  } else if (!('permission_profile' in settings)) {
    const legacyType = typeof settings.sandbox_policy === 'string' ? settings.sandbox_policy : codexObject(settings.sandbox_policy)?.type;
    if (legacyType === 'read-only' || legacyType === 'workspace-write' || legacyType === 'danger-full-access') {
      sandboxMode = legacyType;
      label = formatCodexAccessMode(legacyType) ?? label;
    }
  }
  const approvalLabel = approval === 'on-request' ? ' · 按需审批' : approval === 'never' ? ' · 免审批' : approval === 'untrusted' ? ' · 严格审批' : '';
  return { accessMode: label + approvalLabel, sandboxMode, approvalPolicy: !sandboxMode && approval === 'never' ? undefined : approval };
}

function readCodexAppliedAccess(rolloutPath?: string | null): CodexAppliedAccess | undefined {
  if (!rolloutPath) return undefined;
  const path = stripWinExtendedPrefix(rolloutPath);
  try {
    const { size, mtimeMs } = statSync(path);
    const cached = codexAppliedAccessCache.get(path);
    if (cached?.size === size && cached.mtimeMs === mtimeMs) return cached.access;
    const { lines } = readTailLines(path, size, 4 * 1024 * 1024);
    let access: CodexAppliedAccess | undefined;
    // A late turn_context describes a prior turn's scope. Only applied thread settings update this metadata.
    for (let index = lines.length - 1; index >= 0 && !access; index--) {
      try { access = parseCodexAppliedAccess(lines[index]!); } catch { /* partial or malformed rollout row */ }
    }
    if (codexAppliedAccessCache.size >= 128 && !cached) {
      const oldest = codexAppliedAccessCache.keys().next().value;
      if (oldest) codexAppliedAccessCache.delete(oldest);
    }
    codexAppliedAccessCache.set(path, { size, mtimeMs, access });
    return access;
  } catch {
    return undefined;
  }
}

function listCodexSqliteSessions(nodeId: string, nodeLabel: string, maxItems: number): ExternalSessionSummary[] {
  const dbPath = join(homedir(), '.codex', 'state_5.sqlite');
  if (!existsSync(dbPath)) return [];
  const projectCtx = loadCodexProjectContext();
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT t.id, t.name, t.title, t.cwd, t.project_id, t.model, t.reasoning_effort,
                t.sandbox_policy, t.approval_mode, t.is_pinned, t.git_branch,
                t.created_at, t.updated_at, t.updated_at_ms, t.recency_at_ms,
                t.rollout_path, t.first_user_message
         FROM threads t
         WHERE t.archived = 0
           AND t.attached_thread_parent_id IS NULL
           AND COALESCE(t.source, '') NOT LIKE '{"subagent"%'
           AND COALESCE(t.model, '') != 'codex-auto-review'
           AND NOT EXISTS (SELECT 1 FROM thread_spawn_edges e WHERE e.child_thread_id = t.id)
         ORDER BY COALESCE(t.updated_at_ms, t.recency_at_ms, t.updated_at * 1000) DESC
         LIMIT ?`
      )
      .all(maxItems) as Array<{
      id: string;
      name?: string | null;
      title: string;
      cwd: string;
      project_id?: string | null;
      model?: string | null;
      reasoning_effort?: string | null;
      sandbox_policy?: string | null;
      approval_mode?: string | null;
      is_pinned?: number;
      git_branch?: string | null;
      created_at: number;
      updated_at: number;
      updated_at_ms?: number | null;
      recency_at_ms?: number | null;
      rollout_path?: string | null;
      first_user_message?: string;
    }>;

    const out: ExternalSessionSummary[] = [];
    for (const r of rows) {
      const preferredName = (r.name || '').trim();
      const rawTitle = preferredName || (r.title || r.first_user_message || '').trim();
      if (!rawTitle && !r.cwd) continue;
      const cwd = stripWinExtendedPrefix(r.cwd || '');
      const createdAt = Number(r.created_at || 0);
      const createdMs = createdAt > 0 && createdAt < 1e12 ? createdAt * 1000 : createdAt || Date.now();
      let updatedMs = Number(r.updated_at_ms || r.recency_at_ms || 0);
      if (!updatedMs) {
        const u = Number(r.updated_at || 0);
        updatedMs = u > 0 && u < 1e12 ? u * 1000 : u || Date.now();
      }
      const running = isCodexThreadRunning(r.id, r.rollout_path);
      if (r.rollout_path) {
        try {
          const rp = stripWinExtendedPrefix(r.rollout_path);
          const mtime = statSync(rp).mtimeMs;
          if (mtime > updatedMs) updatedMs = mtime;
        } catch {
          // ignore
        }
      }
      const proj = resolveProjectForCodex(projectCtx, r.id, r.project_id, cwd);
      const title = preferredName ? cleanTitle(preferredName, `Codex 会话 ${r.id.slice(-6)}`) : cleanTitle(rawTitle, `Codex 会话 ${r.id.slice(-6)}`);
      out.push({
        key: `${nodeId}:codex:${r.id}`,
        nodeId,
        nodeLabel,
        tool: 'codex',
        sessionId: r.id,
        title,
        cwd,
        projectId: proj?.projectId,
        projectName: proj?.projectName,
        projectPosition: proj?.projectPosition,
        isPinned: Boolean(r.is_pinned) || projectCtx.pinnedThreads.has(r.id),
        model: formatModelLabel(r.model),
        rawModel: r.model || undefined,
        reasoningEffort: formatEffortLabel(r.reasoning_effort),
        accessMode: readCodexAppliedAccess(r.rollout_path)?.accessMode ?? formatCodexAccessMode(r.sandbox_policy, r.approval_mode),
        gitBranch: r.git_branch || undefined,
        writerLocked: isCodexWriterLocked(r.id),
        sourceStore: 'app',
        status: running ? 'running' : 'idle',
        messageCount: 1,
        artifactCount: 0,
        preview: proj?.projectName || basename(cwd) || undefined,
        createdAt: createdMs,
        updatedAt: updatedMs,
      });
    }
    return out;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

/** 解析 Codex rollout 实时日志末尾窗口，产出清爽的对话 + 单行活动时间线（100% 解决 SQLite 投影滞后） */
function parseCodexRolloutWindow(
  lines: string[],
  cwd: string,
  fallbackTs: number,
  isRunning: boolean
): {
  messages: ExternalChatMessage[];
  artifacts: Map<string, SessionArtifactItem>;
  model?: string;
  usedStructuredItems: boolean;
  windowDiffStats?: SessionDiffStats;
} {
  const artifacts = new Map<string, SessionArtifactItem>();
  let detectedModel: string | undefined;
  const diffFiles = new Set<string>();
  let diffAdded = 0;
  let diffRemoved = 0;

  // 第一遍：提取新版 Codex Desktop 结构化 event_msg:item_completed 时间线（最干净、信息最完整）
  interface RawEntry {
    id: string;
    ts: number;
    kind: 'user' | 'assistant' | 'compaction' | 'command' | 'subagent' | 'mcp' | 'file_change' | 'sleep' | 'image_gen' | 'image_view';
    text: string;
    detail?: string;
    durationMs?: number;
    ok?: boolean;
    agentName?: string;
    serverName?: string;
    files?: string[];
    imagePath?: string;
    imageLabel?: string;
    imagePrompt?: string;
  }

  const structuredEntries: RawEntry[] = [];
  let lastCmdEntry: RawEntry | null = null;
  let lastSleepActive = false;

  for (const line of lines) {
    if (!line.startsWith('{')) continue;
    // 字符串快速预筛：跳过海量加密 Reasoning / token_count，28MB 扫描提速 10 倍
    const maybeUseful =
      line.includes('"item_completed"') ||
      line.includes('"thread_settings_applied"') ||
      line.includes('"task_complete"') ||
      line.includes('"turn_aborted"') ||
      line.includes('"clock"');
    if (!maybeUseful) continue;

    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const ts = rec.timestamp ? Date.parse(String(rec.timestamp)) || fallbackTs : fallbackTs;
    const type = String(rec.type ?? '');
    const payload = (rec.payload as Record<string, unknown>) ?? {};

    if (type === 'response_item' && payload.type === 'function_call' && payload.namespace === 'clock' && payload.name === 'sleep') {
      lastSleepActive = true;
      continue;
    }
    if (type !== 'event_msg') continue;
    const evType = String(payload.type ?? '');

    if (evType === 'thread_settings_applied') {
      const tsObj = (payload.thread_settings as Record<string, unknown>) ?? {};
      if (typeof tsObj.model === 'string') detectedModel = tsObj.model;
      continue;
    }
    if (evType === 'task_complete') {
      lastSleepActive = false;
      continue;
    }
    if (evType === 'turn_aborted') {
      lastSleepActive = false;
      const reason = typeof payload.reason === 'string' && payload.reason.trim() ? payload.reason.trim() : 'interrupted';
      structuredEntries.push({
        id: `abort_${structuredEntries.length}`,
        ts,
        kind: 'compaction',
        text: `本轮已中断（${reason}）`,
      });
      continue;
    }
    if (evType !== 'item_completed') continue;

    const item = (payload.item as Record<string, unknown>) ?? {};
    const itype = String(item.type ?? '');
    if (!itype || itype === 'Reasoning') continue;

    if (itype === 'UserMessage') {
      const { text } = extractTextFromContentParts(item.content);
      if (text && !isCodexBoilerplateText(text)) {
        lastSleepActive = false;
        structuredEntries.push({ id: String(item.id ?? `u_${structuredEntries.length}`), ts, kind: 'user', text });
      }
    } else if (itype === 'AgentMessage') {
      const { text } = extractTextFromContentParts(item.content);
      const plain = text || (typeof item.text === 'string' ? item.text.trim() : '');
      if (plain) {
        lastSleepActive = false;
        for (const imgAbs of extractImagePathsFromMarkdown(plain, cwd)) {
          addArtifactCandidate(imgAbs, cwd, 'created', artifacts);
        }
        structuredEntries.push({ id: String(item.id ?? `a_${structuredEntries.length}`), ts, kind: 'assistant', text: plain });
      }
    } else if (itype === 'ContextCompaction') {
      structuredEntries.push({
        id: String(item.id ?? `cmp_${structuredEntries.length}`),
        ts,
        kind: 'compaction',
        text: '上下文已自动压缩',
      });
    } else if (itype === 'CommandExecution') {
      lastSleepActive = false;
      const cmdClean = cleanCommandPreview(item.command);
      const durObj = item.duration as { secs?: number; nanos?: number } | undefined;
      const durationMs =
        typeof item.duration_ms === 'number'
          ? item.duration_ms
          : durObj && typeof durObj.secs === 'number'
            ? durObj.secs * 1000 + Math.round((durObj.nanos ?? 0) / 1e6)
            : undefined;
      const entry: RawEntry = {
        id: String(item.id ?? `cmd_${structuredEntries.length}`),
        ts,
        kind: 'command',
        text: cmdClean.slice(0, 120) || 'shell 命令',
        detail: cmdClean.slice(0, 600),
        durationMs,
        ok: item.exit_code === 0 || item.exitCode === 0 || item.status !== 'failed',
      };
      lastCmdEntry = entry;
      structuredEntries.push(entry);
    } else if (itype === 'SubAgentActivity') {
      const kindStr = String(item.kind ?? '');
      if (kindStr === 'completed' || kindStr === 'spawned') {
        const agentName = prettifyAgentName(typeof item.agent_path === 'string' ? item.agent_path : undefined);
        structuredEntries.push({
          id: String(item.id ?? `sub_${structuredEntries.length}`),
          ts,
          kind: 'subagent',
          text: kindStr === 'completed' ? `${agentName} 已完成` : `已启动子代理 ${agentName}`,
          agentName,
          ok: true,
        });
      }
    } else if (itype === 'McpToolCall') {
      const serverName = prettifyMcpServer(typeof item.server === 'string' ? item.server : undefined);
      const toolName = String(item.tool ?? 'tool');
      collectPathCandidates(item.arguments, cwd, artifacts);
      const durObj = item.duration as { secs?: number; nanos?: number } | undefined;
      const durationMs = durObj && typeof durObj.secs === 'number' ? durObj.secs * 1000 : undefined;
      structuredEntries.push({
        id: String(item.id ?? `mcp_${structuredEntries.length}`),
        ts,
        kind: 'mcp',
        serverName,
        text: `${serverName} · ${toolName}`,
        detail: redactText(JSON.stringify(item.arguments ?? {})).slice(0, 400),
        durationMs,
        ok: item.status !== 'failed',
      });
    } else if (itype === 'FileChange') {
      const changedFiles: string[] = [];
      const changesObj = item.changes;
      if (changesObj && typeof changesObj === 'object' && !Array.isArray(changesObj)) {
        for (const [fPath, info] of Object.entries(changesObj as Record<string, { type?: string; unified_diff?: string }>)) {
          const st = String(info?.type ?? '').toLowerCase().includes('add') ? 'created' : 'modified';
          addArtifactCandidate(fPath, cwd, st, artifacts);
          changedFiles.push(basename(fPath));
          diffFiles.add(fPath.toLowerCase());
          if (typeof info?.unified_diff === 'string') {
            for (const dl of info.unified_diff.split(/\r?\n/)) {
              if (dl.startsWith('+') && !dl.startsWith('+++')) diffAdded += 1;
              else if (dl.startsWith('-') && !dl.startsWith('---')) diffRemoved += 1;
            }
          }
        }
      } else if (Array.isArray(changesObj)) {
        for (const ch of changesObj) {
          if (ch && typeof ch === 'object' && typeof (ch as { path?: string }).path === 'string') {
            const fp = (ch as { path: string }).path;
            addArtifactCandidate(fp, cwd, 'modified', artifacts);
            changedFiles.push(basename(fp));
            diffFiles.add(fp.toLowerCase());
          }
        }
      }
      if (changedFiles.length > 0) {
        structuredEntries.push({
          id: String(item.id ?? `fc_${structuredEntries.length}`),
          ts,
          kind: 'file_change',
          files: changedFiles,
          text: `编辑了 ${changedFiles.length === 1 ? changedFiles[0] : `${changedFiles.length} 个文件`}`,
          detail: changedFiles.join(', '),
          ok: true,
        });
      }
    } else if (itype === 'Extension' && item.kind === 'clock.sleep') {
      lastSleepActive = false;
    } else if (itype === 'Extension' && item.kind === 'image_gen.generation') {
      lastSleepActive = false;
      const savedRaw = typeof item.savedPath === 'string' ? item.savedPath : typeof item.saved_path === 'string' ? item.saved_path : '';
      const imgAbs = normalizeLocalFilePath(savedRaw, cwd);
      if (imgAbs && IMAGE_EXTS.has(extname(imgAbs).toLowerCase())) {
        addArtifactCandidate(imgAbs, cwd, 'created', artifacts);
        structuredEntries.push({
          id: String(item.id ?? `imggen_${structuredEntries.length}`),
          ts,
          kind: 'image_gen',
          text: `Codex 生成图片 · ${basename(imgAbs)}`,
          imagePath: imgAbs,
          imageLabel: basename(imgAbs),
          imagePrompt: typeof item.revisedPrompt === 'string' ? item.revisedPrompt.slice(0, 220) : undefined,
          ok: item.status !== 'failed',
        });
      }
    } else if (itype === 'ImageView') {
      const imgAbs = normalizeLocalFilePath(typeof item.path === 'string' ? item.path : '', cwd);
      if (imgAbs && IMAGE_EXTS.has(extname(imgAbs).toLowerCase())) {
        addArtifactCandidate(imgAbs, cwd, 'referenced', artifacts);
        structuredEntries.push({
          id: String(item.id ?? `imgview_${structuredEntries.length}`),
          ts,
          kind: 'image_view',
          text: basename(imgAbs),
          imagePath: imgAbs,
          imageLabel: basename(imgAbs),
          ok: true,
        });
      }
    }
  }

  const hasStructuredChat = structuredEntries.some(
    (e) => e.kind === 'user' || e.kind === 'assistant' || e.kind === 'image_gen'
  );
  if (!hasStructuredChat) {
    return { messages: [], artifacts, model: detectedModel, usedStructuredItems: false };
  }

  // 将海量中间活动智能归并成跟 Codex Desktop 截图一致的清爽单行时间线（绝不刷屏淹没正文）
  const messages: ExternalChatMessage[] = [];
  let actBucket: RawEntry[] = [];

  const flushActivities = () => {
    if (actBucket.length === 0) return;

    const cmds = actBucket.filter((x) => x.kind === 'command');
    const subs = actBucket.filter((x) => x.kind === 'subagent');
    const mcps = actBucket.filter((x) => x.kind === 'mcp');
    const fcs = actBucket.filter((x) => x.kind === 'file_change');
    const items: ExternalChatToolItem[] = [];
    const lastTs = actBucket[actBucket.length - 1]!.ts;

    // 1. 保留代表性的命令执行行（最多 2 条直接展开摘要，多余的收纳为一行可点击展开）
    if (cmds.length > 0) {
      const firstCmd = cmds[0]!;
      items.push({
        name: formatRunCommandPrefix(firstCmd.durationMs),
        kind: 'command',
        summary: firstCmd.text,
        detail: cmds.map((c, idx) => `#${idx + 1} ${c.detail || c.text}`).join('\n\n'),
        durationMs: firstCmd.durationMs,
        ok: firstCmd.ok,
      });
      if (cmds.length > 2) {
        items.push({
          name: `另外运行了 ${cmds.length - 2} 条命令`,
          kind: 'command',
          summary: '点击展开查看全部命令',
          detail: cmds
            .slice(1, -1)
            .map((c, idx) => `#${idx + 2} ${c.detail || c.text}`)
            .join('\n\n'),
          ok: true,
        });
      }
      if (cmds.length >= 2) {
        const tailCmd = cmds[cmds.length - 1]!;
        items.push({
          name: formatRunCommandPrefix(tailCmd.durationMs),
          kind: 'command',
          summary: tailCmd.text,
          detail: tailCmd.detail || tailCmd.text,
          durationMs: tailCmd.durationMs,
          ok: tailCmd.ok,
        });
      }
    }

    // 2. 合并子代理完成行（如 "Later full nav、First full nav 和 Financial outcomes 已完成"）
    if (subs.length > 0) {
      const names = [...new Set(subs.map((s) => s.agentName).filter((x): x is string => Boolean(x)))];
      const joined =
        names.length <= 1
          ? names[0] ?? '子代理'
          : names.length === 2
            ? `${names[0]} 和 ${names[1]}`
            : `${names.slice(0, -1).join('、')} 和 ${names[names.length - 1]}`;
      items.push({
        name: '子代理',
        kind: 'subagent',
        summary: `${joined} 已完成`,
        detail: subs.map((s) => s.text).join('\n'),
        ok: true,
      });
    }

    // 3. 合并 MCP + 文件修改摘要（如 "已使用 Codebase Memory MCP 集成编辑了 5 个文件"）
    if (mcps.length > 0 || fcs.length > 0) {
      const servers = [...new Set(mcps.map((m) => m.serverName).filter(Boolean))];
      const allFiles = [...new Set(fcs.flatMap((f) => f.files ?? []))];
      const parts: string[] = [];
      if (servers.length > 0) parts.push(`已使用 ${servers.join('、')}`);
      if (allFiles.length > 0) parts.push(`编辑了 ${allFiles.length} 个文件`);
      if (parts.length === 0) parts.push(`调用了 ${mcps.length} 个工具`);
      items.push({
        name: servers.length > 0 ? 'MCP 与文件改动' : '文件编辑',
        kind: servers.length > 0 ? 'mcp' : 'file_change',
        summary: parts.join('，'),
        detail: [
          ...mcps.map((m) => `[MCP] ${m.text} ${m.detail ?? ''}`),
          ...(allFiles.length > 0 ? [`[文件] ${allFiles.join(', ')}`] : []),
        ].join('\n'),
        ok: mcps.every((m) => m.ok !== false),
      });
    }

    if (items.length > 0) {
      messages.push({
        id: `act_${actBucket[0]!.id}`,
        role: 'assistant',
        kind: 'activity',
        text: items.map((i) => `${i.name} ${i.summary}`).join('；'),
        tools: items,
        ts: lastTs,
      });
    }
    actBucket = [];
  };

  let pendingImages: ExternalChatImageItem[] = [];
  let pendingImageTs = fallbackTs;

  const pushPendingImage = (entry: RawEntry) => {
    if (!entry.imagePath) return;
    const key = entry.imagePath.toLowerCase();
    const src: ExternalChatImageItem['source'] = entry.kind === 'image_gen' ? 'image_gen' : 'image_view';
    const existingIdx = pendingImages.findIndex((x) => x.path.toLowerCase() === key);
    if (existingIdx >= 0) {
      if (src === 'image_gen') {
        pendingImages[existingIdx] = {
          path: entry.imagePath,
          label: entry.imageLabel ?? basename(entry.imagePath),
          source: 'image_gen',
          prompt: entry.imagePrompt ?? pendingImages[existingIdx]!.prompt,
        };
      }
      return;
    }
    pendingImages.push({
      path: entry.imagePath,
      label: entry.imageLabel ?? basename(entry.imagePath),
      source: src,
      prompt: entry.imagePrompt,
    });
    pendingImageTs = entry.ts;
  };

  const flushOrphanImages = () => {
    if (pendingImages.length === 0) return;
    const imgs = pendingImages;
    pendingImages = [];
    messages.push({
      id: `img_gallery_${messages.length}_${pendingImageTs}`,
      role: 'assistant',
      kind: 'chat',
      text: imgs.some((x) => x.source === 'image_gen') ? '已生成图片：' : '已查看图片：',
      images: imgs,
      ts: pendingImageTs,
    });
  };

  for (const e of structuredEntries) {
    if (e.kind === 'user') {
      flushActivities();
      flushOrphanImages();
      messages.push({ id: e.id, role: 'user', kind: 'chat', text: e.text, ts: e.ts });
    } else if (e.kind === 'assistant') {
      flushActivities();
      const attached = pendingImages.length > 0 ? pendingImages : undefined;
      pendingImages = [];
      messages.push({
        id: e.id,
        role: 'assistant',
        kind: 'chat',
        text: e.text,
        images: attached,
        ts: e.ts,
      });
    } else if (e.kind === 'compaction') {
      flushActivities();
      flushOrphanImages();
      messages.push({ id: e.id, role: 'system', kind: 'compaction', text: e.text || '上下文已自动压缩', ts: e.ts });
    } else if (e.kind === 'image_gen' || e.kind === 'image_view') {
      pushPendingImage(e);
    } else {
      actBucket.push(e);
    }
  }
  flushActivities();
  flushOrphanImages();

  // 若会话此刻正在运行，末尾补一条实时进行中活动行（就像截图底部 "正在运行 Get-Process ..."）
  if (isRunning) {
    const runningTool: ExternalChatToolItem = lastSleepActive
      ? {
          name: '后台等待中',
          kind: 'sleep',
          summary: lastCmdEntry ? `定时观测/子代理协同中（最近命令：${lastCmdEntry.text.slice(0, 80)}）` : '正在后台等待定时观测与子代理回执…',
          running: true,
          ok: true,
        }
      : {
          name: '正在运行',
          kind: 'command',
          summary: lastCmdEntry ? lastCmdEntry.text : '正在执行任务步骤…',
          detail: lastCmdEntry?.detail,
          running: true,
          ok: true,
        };
    messages.push({
      id: `live_running_${fallbackTs}`,
      role: 'assistant',
      kind: 'activity',
      text: `${runningTool.name} ${runningTool.summary}`,
      tools: [runningTool],
      ts: fallbackTs,
    });
  }

  const windowDiffStats =
    diffFiles.size > 0 || diffAdded > 0 || diffRemoved > 0
      ? { files: diffFiles.size, added: diffAdded, removed: diffRemoved }
      : undefined;
  return { messages, artifacts, model: detectedModel, usedStructuredItems: true, windowDiffStats };
}

function readCodexSqliteDetail(
  nodeId: string,
  nodeLabel: string,
  sessionId: string,
  limit = 80
): ExternalSessionDetail | null {
  const statePath = join(homedir(), '.codex', 'state_5.sqlite');
  const histPath = join(homedir(), '.codex', 'thread_history_1.sqlite');
  if (!existsSync(statePath)) return null;

  const projectCtx = loadCodexProjectContext();
  let threadRow:
    | {
        id: string;
        name?: string | null;
        title: string;
        cwd: string;
        project_id?: string | null;
        model?: string | null;
        reasoning_effort?: string | null;
        sandbox_policy?: string | null;
        approval_mode?: string | null;
        is_pinned?: number;
        git_branch?: string | null;
        created_at: number;
        updated_at: number;
        updated_at_ms?: number | null;
        recency_at_ms?: number | null;
        rollout_path: string;
        first_user_message?: string;
      }
    | undefined;
  let sdb: DatabaseSync | null = null;
  try {
    sdb = new DatabaseSync(statePath, { readOnly: true });
    threadRow = sdb
      .prepare(
        `SELECT id, name, title, cwd, project_id, model, reasoning_effort, sandbox_policy, approval_mode,
                is_pinned, git_branch, created_at, updated_at, updated_at_ms, recency_at_ms, rollout_path, first_user_message
         FROM threads WHERE id = ?`
      )
      .get(sessionId) as typeof threadRow;
  } catch {
    return null;
  } finally {
    try {
      sdb?.close();
    } catch {
      // ignore
    }
  }
  if (!threadRow) return null;

  const cwd = stripWinExtendedPrefix(threadRow.cwd || '');
  const createdMs = threadRow.created_at < 1e12 ? threadRow.created_at * 1000 : threadRow.created_at;
  let updatedMs = Number(threadRow.updated_at_ms || threadRow.recency_at_ms || 0);
  if (!updatedMs) updatedMs = threadRow.updated_at < 1e12 ? threadRow.updated_at * 1000 : threadRow.updated_at;
  const preferredName = (threadRow.name || '').trim();
  const title = cleanTitle(preferredName || threadRow.title || threadRow.first_user_message || '', `Codex 会话 ${sessionId.slice(-6)}`);
  const proj = resolveProjectForCodex(projectCtx, sessionId, threadRow.project_id, cwd);
  const running = isCodexThreadRunning(sessionId, threadRow.rollout_path);

  let messages: ExternalChatMessage[] = [];
  let artifacts = new Map<string, SessionArtifactItem>();
  let hasMore = false;
  let detectedModel = threadRow.model || undefined;
  let windowDiffStats: SessionDiffStats | undefined;

  // 1. 优先从实时 rollout_path 末尾窗口读取（100% 最新，绝不受 thread_history_1.sqlite 异步投影滞后影响！）
  if (threadRow.rollout_path) {
    const rp = stripWinExtendedPrefix(threadRow.rollout_path);
    if (existsSync(rp)) {
      try {
        const st = statSync(rp);
        if (st.mtimeMs > updatedMs) updatedMs = st.mtimeMs;
        // 自适应尾窗口：先读 8MB，若因为长轮次思考/工具导致真实对话不足 6 条且文件更大，扩到 28MB
        let tail = readTailLines(rp, st.size, 8 * 1024 * 1024);
        let parsed = parseCodexRolloutWindow(tail.lines, cwd, st.mtimeMs, running);
        let chatCount = parsed.messages.filter((m) => m.kind === 'chat').length;
        if (tail.truncatedHead && chatCount < 6 && st.size > 8 * 1024 * 1024) {
          tail = readTailLines(rp, st.size, 28 * 1024 * 1024);
          parsed = parseCodexRolloutWindow(tail.lines, cwd, st.mtimeMs, running);
          chatCount = parsed.messages.filter((m) => m.kind === 'chat').length;
        }
        if (parsed.usedStructuredItems && parsed.messages.length > 0) {
          messages = parsed.messages;
          artifacts = parsed.artifacts;
          windowDiffStats = parsed.windowDiffStats;
          hasMore = tail.truncatedHead;
          if (!detectedModel && parsed.model) detectedModel = parsed.model;
        } else {
          // 旧格式 rollout（无 item_completed）退回通用 JSONL 解析
          const fallback = parseCodexSession(rp, st.mtimeMs, st.size, nodeId, nodeLabel, true, limit)?.detail;
          if (fallback && fallback.messages.length > 0) {
            messages = fallback.messages;
            for (const a of fallback.artifacts) artifacts.set(a.path.toLowerCase(), a);
            hasMore = Boolean(fallback.hasMore);
            if (!detectedModel && fallback.session.model) detectedModel = fallback.session.model;
          }
        }
      } catch {
        // rollout 不可读时退回 SQLite 投影库
      }
    }
  }

  // 2. 若 rollout_path 不存在或为空，再退回 thread_history_1.sqlite
  if (messages.length === 0 && existsSync(histPath)) {
    let hdb: DatabaseSync | null = null;
    try {
      hdb = new DatabaseSync(histPath, { readOnly: true });
      const maxItems = Math.max(200, limit * 4);
      const rawRows = hdb
        .prepare(
          `SELECT item_id, item_type, created_at_ms, item_json
           FROM thread_items
           WHERE thread_id = ?
           ORDER BY rollout_ordinal DESC
           LIMIT ?`
        )
        .all(sessionId, maxItems) as Array<{ item_id: string; item_type: string; created_at_ms: number; item_json: string }>;

      hasMore = rawRows.length >= maxItems;
      rawRows.reverse();

      let pendingTools: ExternalChatToolItem[] = [];
      let pendingThoughts = '';

      for (const row of rawRows) {
        let item: Record<string, unknown>;
        try {
          item = JSON.parse(row.item_json) as Record<string, unknown>;
        } catch {
          continue;
        }
        const itype = String(item.type ?? row.item_type ?? '');
        const ts = Number(row.created_at_ms || updatedMs);

        if (itype === 'userMessage') {
          const { text } = extractTextFromContentParts(item.content);
          if (text && !isCodexBoilerplateText(text)) {
            messages.push({ id: String(item.id ?? row.item_id), role: 'user', kind: 'chat', text, ts });
          }
        } else if (itype === 'reasoning') {
          const sum = Array.isArray(item.summary) ? item.summary : [];
          const sText = sum
            .map((s) => (typeof s === 'string' ? s : typeof (s as { text?: string })?.text === 'string' ? (s as { text: string }).text : ''))
            .filter(Boolean)
            .join('\n');
          if (sText) pendingThoughts = (pendingThoughts ? `${pendingThoughts}\n` : '') + sText;
        } else if (itype === 'fileChange') {
          const changes = Array.isArray(item.changes) ? item.changes : [];
          const names: string[] = [];
          for (const ch of changes) {
            if (!ch || typeof ch !== 'object') continue;
            const c = ch as Record<string, unknown>;
            if (typeof c.path === 'string') {
              const st = String(c.kind ?? '').toLowerCase().includes('add') ? 'created' : 'modified';
              addArtifactCandidate(c.path, cwd, st, artifacts);
              names.push(basename(c.path));
            }
          }
          pendingTools.push({
            name: '编辑文件',
            kind: 'file_change',
            summary: names.join(', ') || '文件变更',
            ok: item.status !== 'failed',
          });
        } else if (itype === 'commandExecution') {
          const cmd = cleanCommandPreview(item.command).slice(0, 140);
          pendingTools.push({
            name: '已运行',
            kind: 'command',
            summary: cmd || 'shell',
            ok: item.exitCode === 0 || item.status === 'completed',
          });
        } else if (itype === 'mcpToolCall' || itype === 'dynamicToolCall') {
          const tName = String(item.tool ?? itype);
          collectPathCandidates(item.arguments, cwd, artifacts);
          pendingTools.push({
            name: tName,
            kind: 'mcp',
            summary: redactText(JSON.stringify(item.arguments ?? {})).slice(0, 140),
            ok: item.status !== 'failed',
          });
        } else if (itype === 'agentMessage') {
          const txt = typeof item.text === 'string' ? item.text.trim() : '';
          if (txt) {
            messages.push({
              id: String(item.id ?? row.item_id),
              role: 'assistant',
              kind: 'chat',
              text: txt,
              thoughts: pendingThoughts || undefined,
              tools: pendingTools.length > 0 ? pendingTools : undefined,
              ts,
            });
            pendingThoughts = '';
            pendingTools = [];
          }
        }
      }
    } catch {
      // ignore
    } finally {
      try {
        hdb?.close();
      } catch {
        // ignore
      }
    }
  }

  appendGitDirtyArtifacts(cwd, artifacts);
  const diffStats = computeGitDiffStats(cwd) ?? windowDiffStats;
  const lastChat = [...messages].reverse().find((m) => m.kind !== 'activity' && m.kind !== 'compaction');
  const summary: ExternalSessionSummary = {
    key: `${nodeId}:codex:${sessionId}`,
    nodeId,
    nodeLabel,
    tool: 'codex',
    sessionId,
    title,
    cwd,
    projectId: proj?.projectId,
    projectName: proj?.projectName,
    projectPosition: proj?.projectPosition,
    isPinned: Boolean(threadRow.is_pinned) || projectCtx.pinnedThreads.has(sessionId),
    model: formatModelLabel(detectedModel),
    rawModel: detectedModel || undefined,
    reasoningEffort: formatEffortLabel(threadRow.reasoning_effort),
    accessMode: readCodexAppliedAccess(threadRow.rollout_path)?.accessMode ?? formatCodexAccessMode(threadRow.sandbox_policy, threadRow.approval_mode),
    gitBranch: threadRow.git_branch || undefined,
    writerLocked: isCodexWriterLocked(sessionId),
    sourceStore: 'app',
    diffStats,
    status: running ? 'running' : 'idle',
    messageCount: messages.length,
    artifactCount: artifacts.size,
    preview: lastChat?.text.slice(0, 80),
    createdAt: createdMs,
    updatedAt: updatedMs,
  };
  return {
    session: summary,
    messages: messages.slice(-limit),
    artifacts: [...artifacts.values()],
    hasMore: hasMore || messages.length > limit,
  };
}

/** 2b. 解析单个 Codex 会话（JSONL 兜底） */
function parseCodexSession(
  filePath: string,
  mtimeMs: number,
  size: number,
  nodeId: string,
  nodeLabel: string,
  includeDetails: boolean,
  limit = 60
): { summary: ExternalSessionSummary; detail?: ExternalSessionDetail } | null {
  const lines = includeDetails
    ? readHeadAndTailLines(filePath, size, 131072, 1024 * 1024)
    : readHeadAndTailLines(filePath, size, 98304, 196608);
  if (lines.length === 0) return null;

  let sessionId = basename(filePath, '.jsonl');
  let cwd = '';
  let title = '';
  let model = '';
  let createdAt = mtimeMs;
  const messages: ExternalChatMessage[] = [];
  const artifacts = new Map<string, SessionArtifactItem>();
  let pendingTools: ExternalChatToolItem[] = [];
  let pendingThoughts = '';

  for (const line of lines) {
    if (!line.startsWith('{')) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const ts = rec.timestamp ? Date.parse(String(rec.timestamp)) || mtimeMs : mtimeMs;
    const type = String(rec.type ?? '');
    const payload = (rec.payload as Record<string, unknown>) ?? {};

    if (type === 'session_meta') {
      if (typeof payload.session_id === 'string') sessionId = payload.session_id;
      else if (typeof payload.id === 'string') sessionId = payload.id;
      if (typeof payload.cwd === 'string') cwd = payload.cwd;
      if (payload.timestamp) createdAt = Date.parse(String(payload.timestamp)) || createdAt;
    } else if (type === 'event_msg') {
      const evType = String(payload.type ?? '');
      if (evType === 'thread_settings_applied') {
        const tsObj = (payload.thread_settings as Record<string, unknown>) ?? {};
        if (typeof tsObj.model === 'string') model = tsObj.model;
      } else if (evType === 'user_message' && typeof payload.message === 'string') {
        const txt = payload.message.trim();
        if (txt && !isCodexBoilerplateText(txt)) {
          if (!title) title = cleanTitle(txt, sessionId);
          messages.push({ id: `cu_${messages.length}`, role: 'user', text: txt, ts });
        }
      } else if (evType === 'agent_message' && typeof payload.message === 'string') {
        const txt = payload.message.trim();
        if (txt) {
          messages.push({
            id: `ca_${messages.length}`,
            role: 'assistant',
            text: txt,
            thoughts: pendingThoughts || undefined,
            tools: pendingTools.length > 0 ? pendingTools : undefined,
            ts,
          });
          pendingThoughts = '';
          pendingTools = [];
        }
      }
    } else if (type === 'response_item') {
      const pType = String(payload.type ?? '');
      if (pType === 'message') {
        const role = String(payload.role ?? '');
        if (role === 'user' || role === 'assistant') {
          const { text } = extractTextFromContentParts(payload.content);
          if (text && (role === 'assistant' || !isCodexBoilerplateText(text))) {
            if (role === 'user' && !title) title = cleanTitle(text, sessionId);
            // 避免与 event_msg 的 user_message/agent_message 重复
            const prev = messages[messages.length - 1];
            if (!prev || prev.role !== role || prev.text !== text) {
              messages.push({
                id: String(payload.id ?? `cm_${messages.length}`),
                role,
                text,
                thoughts: role === 'assistant' && pendingThoughts ? pendingThoughts : undefined,
                tools: role === 'assistant' && pendingTools.length > 0 ? pendingTools : undefined,
                ts,
              });
              if (role === 'assistant') {
                pendingThoughts = '';
                pendingTools = [];
              }
            }
          }
        }
      } else if (pType === 'reasoning') {
        const sum = Array.isArray(payload.summary) ? payload.summary : [];
        const sText = sum
          .map((s) => (typeof s === 'string' ? s : typeof (s as { text?: string })?.text === 'string' ? (s as { text: string }).text : ''))
          .filter(Boolean)
          .join('\n');
        if (sText) pendingThoughts = (pendingThoughts ? `${pendingThoughts}\n` : '') + sText;
      } else if (pType === 'function_call' || pType === 'custom_tool_call') {
        const toolName = String(payload.name ?? pType);
        const rawArgs = payload.arguments ?? payload.input ?? '';
        let parsedArgs: unknown = rawArgs;
        if (typeof rawArgs === 'string' && rawArgs.trim().startsWith('{')) {
          try {
            parsedArgs = JSON.parse(rawArgs);
          } catch {
            // keep string
          }
        }
        collectPathCandidates(typeof parsedArgs === 'object' ? parsedArgs : { input: String(rawArgs) }, cwd, artifacts);
        pendingTools.push({
          name: toolName,
          summary: redactText(typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs)).slice(0, 140),
        });
      }
    }
  }

  if (messages.length === 0 && !title) return null;
  if (includeDetails) appendGitDirtyArtifacts(cwd, artifacts);
  const lastMsg = messages[messages.length - 1];
  const summary: ExternalSessionSummary = {
    key: `${nodeId}:codex:${sessionId}`,
    nodeId,
    nodeLabel,
    tool: 'codex',
    sessionId,
    title: cleanTitle(title, `Codex 会话 ${sessionId.slice(-6)}`),
    cwd,
    model: model || undefined,
    accessMode: readCodexAppliedAccess(filePath)?.accessMode,
    status: 'idle',
    messageCount: messages.length,
    artifactCount: artifacts.size,
    preview: lastMsg ? redactText(lastMsg.text).slice(0, 80) : undefined,
    createdAt,
    updatedAt: mtimeMs,
  };
  if (!includeDetails) return { summary };
  return {
    summary,
    detail: {
      session: summary,
      messages: messages.slice(-limit),
      artifacts: [...artifacts.values()],
      hasMore: messages.length > limit,
    },
  };
}

/** 3. 解析单个 Claude Code 会话 */
function parseClaudeSession(
  filePath: string,
  mtimeMs: number,
  nodeId: string,
  nodeLabel: string,
  includeDetails: boolean,
  limit = 60
): { summary: ExternalSessionSummary; detail?: ExternalSessionDetail } | null {
  let lines: string[];
  try {
    lines = readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
  } catch {
    return null;
  }
  if (lines.length === 0) return null;

  let sessionId = basename(filePath, '.jsonl');
  let cwd = '';
  let title = '';
  let model = '';
  let createdAt = mtimeMs;
  const messages: ExternalChatMessage[] = [];
  const artifacts = new Map<string, SessionArtifactItem>();
  const seenMsgIds = new Map<string, number>();

  for (const line of lines) {
    if (!line.startsWith('{')) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const ts = rec.timestamp ? Date.parse(String(rec.timestamp)) || mtimeMs : mtimeMs;
    if (typeof rec.sessionId === 'string' && rec.sessionId) sessionId = rec.sessionId;
    if (typeof rec.cwd === 'string' && rec.cwd && !cwd) cwd = rec.cwd;
    if (rec.type === 'last-prompt' && typeof rec.lastPrompt === 'string' && !title) {
      title = cleanTitle(rec.lastPrompt, sessionId);
    }

    const type = String(rec.type ?? '');
    if (type === 'user' || type === 'assistant') {
      const msg = (rec.message as Record<string, unknown>) ?? {};
      if (typeof msg.model === 'string' && msg.model) model = msg.model;
      const content = msg.content;
      const { text, thoughts } = extractTextFromContentParts(content);
      const tools: ExternalChatToolItem[] = [];
      if (Array.isArray(content)) {
        for (const blk of content) {
          if (!blk || typeof blk !== 'object') continue;
          const b = blk as Record<string, unknown>;
          if (b.type === 'tool_use') {
            const toolName = String(b.name ?? 'tool');
            collectPathCandidates(b.input, cwd, artifacts);
            tools.push({
              name: toolName,
              summary: redactText(JSON.stringify(b.input ?? {})).slice(0, 140),
            });
          }
        }
      }
      if (!text && !thoughts && tools.length === 0) continue;
      if (type === 'user' && text && !title) title = cleanTitle(text, sessionId);
      if (createdAt === mtimeMs && ts < createdAt) createdAt = ts;

      // Claude JSONL 会把同一条 assistant message 的 thinking / text / tool_use 分成多行，按 msg.id 合并！
      const msgId = typeof msg.id === 'string' ? msg.id : String(rec.uuid ?? `cl_${messages.length}`);
      const existingIdx = type === 'assistant' ? seenMsgIds.get(msgId) : undefined;
      if (existingIdx !== undefined) {
        const cur = messages[existingIdx]!;
        if (text) cur.text = cur.text && cur.text !== '（思考/工具调用）' ? `${cur.text}\n${text}` : text;
        if (thoughts) cur.thoughts = cur.thoughts ? `${cur.thoughts}\n${thoughts}` : thoughts;
        if (tools.length > 0) cur.tools = [...(cur.tools ?? []), ...tools];
      } else {
        if (type === 'assistant') seenMsgIds.set(msgId, messages.length);
        messages.push({
          id: msgId,
          role: type,
          text: text || (tools.length > 0 ? '（已执行工具调用）' : '（思考/工具调用）'),
          thoughts: thoughts || undefined,
          tools: tools.length > 0 ? tools : undefined,
          ts,
        });
      }
    }
  }

  if (messages.length === 0) return null;
  const proj = resolveProjectByCwd(loadCodexProjectContext(), cwd);
  const diffStats = includeDetails ? computeGitDiffStats(cwd) : undefined;
  if (includeDetails) appendGitDirtyArtifacts(cwd, artifacts);
  const lastMsg = messages[messages.length - 1];
  const summary: ExternalSessionSummary = {
    key: `${nodeId}:claude:${sessionId}`,
    nodeId,
    nodeLabel,
    tool: 'claude',
    sessionId,
    title: cleanTitle(title, `Claude 会话 ${sessionId.slice(0, 8)}`),
    cwd,
    projectId: proj?.projectId,
    projectName: proj?.projectName,
    projectPosition: proj?.projectPosition,
    model: formatModelLabel(model),
    accessMode: '自动工具',
    diffStats,
    status: 'idle',
    messageCount: messages.length,
    artifactCount: artifacts.size,
    preview: lastMsg ? redactText(lastMsg.text).slice(0, 80) : undefined,
    createdAt,
    updatedAt: mtimeMs,
  };
  if (!includeDetails) return { summary };
  return {
    summary,
    detail: {
      session: summary,
      messages: messages.slice(-limit),
      artifacts: [...artifacts.values()],
      hasMore: messages.length > limit,
    },
  };
}

/** 清理 Grok Build / Cursor agent-transcripts 中包裹用户提问的 <timestamp> / <user_query> 标签 */
export function cleanGrokUserQueryText(raw: string): string {
  if (!raw) return '';
  let text = raw.replace(/<timestamp>[\s\S]*?<\/timestamp>/gi, '');
  const uqMatch = text.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/i);
  if (uqMatch && typeof uqMatch[1] === 'string') {
    text = uqMatch[1];
  } else {
    text = text.replace(/<\/?user_query>/gi, '');
  }
  return text.replace(/^\s+|\s+$/g, '');
}

function getGrokBuildStateDbPath(): string {
  const override = process.env.COCKPIT_CURSOR_STATE_DB?.trim();
  if (override) return override;
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming');
    return join(appData, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  }
  return join(homedir(), '.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
}

function getGrokBuildProjectsDir(): string {
  const override = process.env.COCKPIT_CURSOR_PROJECTS_DIR?.trim();
  if (override) return override;
  return join(homedir(), '.cursor', 'projects');
}

interface GrokTranscriptEntry {
  composerId: string;
  filePath: string;
  projectSlug: string;
  mtimeMs: number;
  size: number;
}

function findGrokTranscriptFiles(projectsDir: string): Map<string, GrokTranscriptEntry> {
  const map = new Map<string, GrokTranscriptEntry>();
  if (!existsSync(projectsDir)) return map;
  let projEntries;
  try {
    projEntries = readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return map;
  }
  for (const proj of projEntries) {
    if (!proj.isDirectory()) continue;
    const transcriptsDir = join(projectsDir, proj.name, 'agent-transcripts');
    if (!existsSync(transcriptsDir)) continue;
    let convEntries;
    try {
      convEntries = readdirSync(transcriptsDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const conv of convEntries) {
      if (!conv.isDirectory()) continue;
      const composerId = conv.name;
      const jsonlPath = join(transcriptsDir, composerId, `${composerId}.jsonl`);
      if (!existsSync(jsonlPath)) continue;
      try {
        const st = statSync(jsonlPath);
        const existing = map.get(composerId);
        if (!existing || st.mtimeMs > existing.mtimeMs) {
          map.set(composerId, {
            composerId,
            filePath: jsonlPath,
            projectSlug: proj.name,
            mtimeMs: st.mtimeMs,
            size: st.size,
          });
        }
      } catch {
        // ignore single unreadable file
      }
    }
  }
  return map;
}

function decodeCursorUriToPath(uri?: unknown): string {
  if (typeof uri !== 'string' || !uri.trim()) return '';
  const trimmed = uri.trim();
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return '';
    }
  }
  return existsSync(trimmed) ? trimmed : '';
}

function decodeGrokCwd(
  headerObj?: Record<string, unknown>,
  composerDataObj?: Record<string, unknown>
): string {
  const repos = composerDataObj?.trackedGitRepos;
  if (Array.isArray(repos)) {
    for (const r of repos) {
      const candidate = typeof r === 'string' ? r : typeof (r as { path?: unknown })?.path === 'string' ? (r as { path: string }).path : '';
      if (candidate && existsSync(candidate)) return candidate;
    }
  }
  const wsId1 = headerObj?.workspaceIdentifier as { uri?: unknown; path?: unknown } | undefined;
  const wsId2 = composerDataObj?.workspaceIdentifier as { uri?: unknown; path?: unknown } | undefined;
  for (const raw of [wsId1?.path, wsId2?.path, wsId1?.uri, wsId2?.uri]) {
    const p = decodeCursorUriToPath(raw);
    if (p) return p;
  }
  return '';
}

function classifyGrokToolKind(toolName: string): ExternalChatToolItem['kind'] {
  const low = toolName.toLowerCase();
  if (low.includes('shell') || low.includes('bash') || low.includes('terminal') || low.includes('command')) return 'command';
  if (low.includes('edit') || low.includes('write') || low.includes('patch') || low.includes('delete') || low.includes('strreplace')) return 'file_change';
  if (low.includes('mcp')) return 'mcp';
  if (low.includes('task') || low.includes('subagent')) return 'subagent';
  return 'tool';
}

function parseGrokTranscriptJsonl(
  filePath: string,
  cwd: string,
  artifacts: Map<string, SessionArtifactItem>,
  fallbackTs: number
): ExternalChatMessage[] {
  const messages: ExternalChatMessage[] = [];
  let content = '';
  try {
    content = readFileSync(filePath, 'utf8');
  } catch {
    return messages;
  }
  const lines = content.split(/\r?\n/);
  let idx = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const roleRaw = obj.role;
    if (roleRaw !== 'user' && roleRaw !== 'assistant') continue;
    const msgObj = (obj.message as Record<string, unknown> | undefined) ?? obj;
    const parts = Array.isArray(msgObj.content)
      ? (msgObj.content as Array<Record<string, unknown>>)
      : typeof msgObj.content === 'string'
        ? [{ type: 'text', text: msgObj.content }]
        : [];
    const texts: string[] = [];
    const thoughts: string[] = [];
    const tools: ExternalChatToolItem[] = [];
    for (const part of parts) {
      const pt = String(part.type ?? '');
      if (pt === 'text' && typeof part.text === 'string') {
        const cleaned = roleRaw === 'user' ? cleanGrokUserQueryText(part.text) : part.text.trim();
        if (cleaned) texts.push(cleaned);
      } else if (pt === 'thinking' && typeof part.thinking === 'string' && part.thinking.trim()) {
        thoughts.push(part.thinking.trim());
      } else if (pt === 'tool_use') {
        const tName = String(part.name ?? 'tool');
        const input = part.input as Record<string, unknown> | undefined;
        if (input) collectPathCandidates(input, cwd, artifacts);
        const summarySrc =
          typeof input?.path === 'string'
            ? input.path
            : typeof input?.file_path === 'string'
              ? input.file_path
              : typeof input?.command === 'string'
                ? input.command
                : typeof input?.glob_pattern === 'string'
                  ? input.glob_pattern
                  : typeof input?.pattern === 'string'
                    ? input.pattern
                    : input
                      ? JSON.stringify(input)
                      : tName;
        tools.push({
          name: tName,
          kind: classifyGrokToolKind(tName),
          summary: redactText(summarySrc).slice(0, 140),
          ok: true,
        });
      }
    }
    const text = texts.join('\n').trim();
    if (!text && thoughts.length === 0 && tools.length === 0) continue;
    const prev = messages[messages.length - 1];
    // 合并连续的同轮 assistant 工具步骤与最终回复，避免一条对话被拆成十几条「（已执行工具调用）」碎片
    if (roleRaw === 'assistant' && prev && prev.role === 'assistant') {
      if (thoughts.length > 0) {
        prev.thoughts = [prev.thoughts, redactText(thoughts.join('\n').trim())].filter(Boolean).join('\n');
      }
      if (tools.length > 0) {
        prev.tools = [...(prev.tools ?? []), ...tools];
      }
      if (text) {
        const clean = redactText(text);
        prev.text = prev.text === '（已执行工具调用）' ? clean : `${prev.text}\n${clean}`.trim();
      }
      continue;
    }
    idx += 1;
    const tsRaw = obj.timestamp ?? obj.ts ?? msgObj.timestamp;
    const parsedTs =
      typeof tsRaw === 'number'
        ? tsRaw
        : typeof tsRaw === 'string' && Number.isFinite(Date.parse(tsRaw))
          ? Date.parse(tsRaw)
          : fallbackTs + idx;
    messages.push({
      id: `grok_jl_${idx}`,
      role: roleRaw,
      text: redactText(text || '（已执行工具调用）'),
      thoughts: thoughts.length > 0 ? redactText(thoughts.join('\n').trim()) : undefined,
      tools: tools.length > 0 ? tools : undefined,
      ts: parsedTs,
    });
  }
  return messages;
}

function readGrokBubblesFromDb(
  db: DatabaseSync,
  composerId: string,
  cwd: string,
  artifacts: Map<string, SessionArtifactItem>
): { messages: ExternalChatMessage[]; detectedModel?: string } {
  const messages: ExternalChatMessage[] = [];
  let detectedModel: string | undefined;
  let rows: Array<{ key: string; value: string }> = [];
  try {
    rows = db
      .prepare('SELECT key, value FROM cursorDiskKV WHERE key LIKE ?')
      .all(`bubbleId:${composerId}:%`) as Array<{ key: string; value: string }>;
  } catch {
    return { messages };
  }
  interface ParsedBubble {
    key: string;
    baseId: string;
    subOrder: number;
    type: number;
    text: string;
    thinking: string;
    ts: number;
    modelName?: string;
  }
  const parsed: ParsedBubble[] = [];
  for (const r of rows) {
    try {
      const obj = JSON.parse(r.value) as Record<string, unknown>;
      const typeNum = Number(obj.type ?? 0);
      if (typeNum !== 1 && typeNum !== 2) continue;
      const bubbleId = String(obj.bubbleId ?? r.key.slice(`bubbleId:${composerId}:`.length));
      const subMatch = bubbleId.match(/^(.*)\/s:(\d+)$/);
      const baseId = subMatch ? subMatch[1]! : bubbleId;
      const subOrder = subMatch ? Number(subMatch[2]) : -1;
      const text = typeof obj.text === 'string' ? obj.text.trim() : '';
      const thinkingObj = obj.thinking as { text?: unknown } | undefined;
      const thinking = typeof thinkingObj?.text === 'string' ? thinkingObj.text.trim() : '';
      const createdAt =
        typeof obj.createdAt === 'number'
          ? obj.createdAt
          : typeof obj.createdAt === 'string' && Number.isFinite(Date.parse(obj.createdAt))
            ? Date.parse(obj.createdAt)
            : 0;
      const modelInfo = obj.modelInfo as { modelName?: unknown } | undefined;
      const modelName = typeof modelInfo?.modelName === 'string' ? modelInfo.modelName : undefined;
      if (modelName) detectedModel = modelName;
      if (Array.isArray(obj.relevantFiles)) {
        for (const f of obj.relevantFiles) {
          if (typeof f === 'string') addArtifactCandidate(f, cwd, 'referenced', artifacts);
        }
      }
      if (!text && !thinking) continue;
      parsed.push({ key: r.key, baseId, subOrder, type: typeNum, text, thinking, ts: createdAt, modelName });
    } catch {
      // skip corrupt bubble
    }
  }
  parsed.sort((a, b) => a.ts - b.ts || a.subOrder - b.subOrder || a.key.localeCompare(b.key));
  // 合并同一轮 assistant 子气泡（/s:0 思考 + /s:1 正文）
  for (const b of parsed) {
    const role: 'user' | 'assistant' = b.type === 1 ? 'user' : 'assistant';
    const prev = messages[messages.length - 1];
    if (role === 'assistant' && prev && prev.role === 'assistant' && prev.id === `grok_bb_${b.baseId}`) {
      if (b.thinking) prev.thoughts = [prev.thoughts, redactText(b.thinking)].filter(Boolean).join('\n');
      if (b.text) {
        prev.text = prev.text === '（思考中）' ? redactText(b.text) : `${prev.text}\n${redactText(b.text)}`.trim();
      }
      if (b.ts > prev.ts) prev.ts = b.ts;
    } else {
      messages.push({
        id: `grok_bb_${b.baseId}`,
        role,
        text: redactText(b.text || (b.thinking ? '（思考中）' : '')),
        thoughts: b.thinking ? redactText(b.thinking) : undefined,
        ts: b.ts || Date.now(),
      });
    }
  }
  return { messages, detectedModel };
}

/** 5. 双源 0-Token 扫描 Grok Build（Cursor 桌面端 state.vscdb + .cursor/projects agent-transcripts JSONL） */
function listGrokBuildSessions(nodeId: string, nodeLabel: string, maxItems: number): ExternalSessionSummary[] {
  const dbPath = getGrokBuildStateDbPath();
  const projectsDir = getGrokBuildProjectsDir();
  const transcripts = findGrokTranscriptFiles(projectsDir);
  const results: ExternalSessionSummary[] = [];
  const seen = new Set<string>();
  const projectCtx = loadCodexProjectContext();

  let db: DatabaseSync | null = null;
  if (existsSync(dbPath)) {
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const hasHeadersTable = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'composerHeaders'")
        .get() as { name?: string } | undefined;
      if (hasHeadersTable?.name) {
        const rows = db
          .prepare(
            `SELECT composerId, workspaceId, createdAt, lastUpdatedAt, isArchived, isSubagent, value
             FROM composerHeaders
             WHERE COALESCE(isArchived, 0) = 0 AND COALESCE(isSubagent, 0) = 0
             ORDER BY COALESCE(lastUpdatedAt, createdAt, 0) DESC
             LIMIT ?`
          )
          .all(Math.max(maxItems * 2, 40)) as Array<{
          composerId: string;
          workspaceId?: string;
          createdAt?: number;
          lastUpdatedAt?: number;
          value?: string;
        }>;

        const composerDataStmt = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?');

        for (const row of rows) {
          if (results.length >= maxItems) break;
          const id = (row.composerId || '').trim();
          if (!id || id === 'empty-state-draft') continue;
          let headerObj: Record<string, unknown> = {};
          try {
            headerObj = row.value ? (JSON.parse(row.value) as Record<string, unknown>) : {};
          } catch {
            // ignore
          }
          if (headerObj.isDraft === true || headerObj.isEphemeral === true || headerObj.isArchived === true) continue;

          let composerDataObj: Record<string, unknown> | undefined;
          try {
            const cdRow = composerDataStmt.get(`composerData:${id}`) as { value?: string } | undefined;
            if (cdRow?.value) composerDataObj = JSON.parse(cdRow.value) as Record<string, unknown>;
          } catch {
            // ignore
          }

          const transcript = transcripts.get(id);
          const rawName = typeof headerObj.name === 'string' ? headerObj.name.trim() : '';
          const subtitle = typeof headerObj.subtitle === 'string' ? headerObj.subtitle.trim() : '';
          const hasActivity = Boolean(rawName || transcript || row.lastUpdatedAt);
          if (!hasActivity) continue;

          const cwd = decodeGrokCwd(headerObj, composerDataObj);
          const proj = resolveProjectByCwd(projectCtx, cwd);
          const modelConfig = composerDataObj?.modelConfig as { modelName?: unknown } | undefined;
          const rawModel = typeof modelConfig?.modelName === 'string' ? modelConfig.modelName.trim() : undefined;

          let messageCount = 0;
          let preview: string | undefined = subtitle ? redactText(subtitle).slice(0, 80) : undefined;
          let firstUserText = '';
          const artifacts = new Map<string, SessionArtifactItem>();
          if (transcript) {
            const parsedMsgs = parseGrokTranscriptJsonl(transcript.filePath, cwd, artifacts, transcript.mtimeMs);
            messageCount = parsedMsgs.length;
            firstUserText = parsedMsgs.find((m) => m.role === 'user')?.text ?? '';
            const meaningfulLast = [...parsedMsgs].reverse().find((m) => m.text && m.text !== '（已执行工具调用）');
            if (meaningfulLast?.text) preview = meaningfulLast.text.slice(0, 80);
          } else if (db) {
            const bb = readGrokBubblesFromDb(db, id, cwd, artifacts);
            messageCount = bb.messages.length;
            firstUserText = bb.messages.find((m) => m.role === 'user')?.text ?? '';
            const meaningfulLast = [...bb.messages].reverse().find((m) => m.text && m.text !== '（已执行工具调用）');
            if (meaningfulLast?.text) preview = meaningfulLast.text.slice(0, 80);
          }

          const totalAdded = Number(headerObj.totalLinesAdded ?? composerDataObj?.totalLinesAdded ?? 0) || 0;
          const totalRemoved = Number(headerObj.totalLinesRemoved ?? composerDataObj?.totalLinesRemoved ?? 0) || 0;
          const diffStats: SessionDiffStats | undefined =
            totalAdded > 0 || totalRemoved > 0
              ? { files: Math.max(1, artifacts.size), added: totalAdded, removed: totalRemoved }
              : undefined;

          const createdAt = Number(row.createdAt ?? headerObj.createdAt ?? transcript?.mtimeMs ?? Date.now());
          const updatedAt = Math.max(
            Number(row.lastUpdatedAt ?? headerObj.lastUpdatedAt ?? createdAt),
            transcript?.mtimeMs ?? 0
          );
          const displayTitle = cleanTitle(rawName || firstUserText || subtitle, `Grok Build ${id.slice(0, 8)}`);

          seen.add(id);
          results.push({
            key: `${nodeId}:grok:${id}`,
            nodeId,
            nodeLabel,
            tool: 'grok',
            sessionId: id,
            title: displayTitle,
            cwd,
            projectId: proj?.projectId,
            projectName: proj?.projectName,
            projectPosition: proj?.projectPosition,
            model: formatModelLabel(rawModel) ?? 'Grok Build',
            rawModel,
            accessMode: typeof headerObj.unifiedMode === 'string' ? headerObj.unifiedMode : undefined,
            diffStats,
            sourceStore: 'app',
            status: 'idle',
            messageCount,
            artifactCount: artifacts.size,
            preview,
            createdAt,
            updatedAt,
          });
        }
      }
    } catch {
      // state.vscdb 异常时降级只扫描 JSONL transcripts
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  // 补充仅存在于 agent-transcripts JSONL（例如纯 cursor-agent ACP 产生的会话）
  const extraTranscripts = [...transcripts.values()]
    .filter((t) => !seen.has(t.composerId))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const t of extraTranscripts) {
    if (results.length >= maxItems) break;
    const artifacts = new Map<string, SessionArtifactItem>();
    const msgs = parseGrokTranscriptJsonl(t.filePath, '', artifacts, t.mtimeMs);
    if (msgs.length === 0) continue;
    const firstUser = msgs.find((m) => m.role === 'user')?.text ?? '';
    const lastMsg = msgs[msgs.length - 1];
    results.push({
      key: `${nodeId}:grok:${t.composerId}`,
      nodeId,
      nodeLabel,
      tool: 'grok',
      sessionId: t.composerId,
      title: cleanTitle(firstUser, `Grok Build ${t.composerId.slice(0, 8)}`),
      cwd: '',
      model: 'Grok Build',
      sourceStore: 'cli',
      status: 'idle',
      messageCount: msgs.length,
      artifactCount: artifacts.size,
      preview: lastMsg?.text.slice(0, 80),
      createdAt: t.mtimeMs,
      updatedAt: t.mtimeMs,
    });
  }

  results.sort((a, b) => b.updatedAt - a.updatedAt);
  return results.slice(0, maxItems);
}

function readGrokBuildDetail(
  nodeId: string,
  nodeLabel: string,
  sessionId: string,
  limit = 60
): ExternalSessionDetail | null {
  const dbPath = getGrokBuildStateDbPath();
  const projectsDir = getGrokBuildProjectsDir();
  const transcripts = findGrokTranscriptFiles(projectsDir);
  const transcript = transcripts.get(sessionId);

  let headerObj: Record<string, unknown> | undefined;
  let composerDataObj: Record<string, unknown> | undefined;
  let createdAt = transcript?.mtimeMs ?? Date.now();
  let updatedAt = transcript?.mtimeMs ?? Date.now();
  let db: DatabaseSync | null = null;
  let hasDbEntry = false;

  const artifacts = new Map<string, SessionArtifactItem>();
  let messages: ExternalChatMessage[] = [];
  let detectedModel: string | undefined;

  if (existsSync(dbPath)) {
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const hasHeadersTable = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'composerHeaders'")
        .get() as { name?: string } | undefined;
      if (hasHeadersTable?.name) {
        const hRow = db
          .prepare('SELECT createdAt, lastUpdatedAt, value FROM composerHeaders WHERE composerId = ?')
          .get(sessionId) as { createdAt?: number; lastUpdatedAt?: number; value?: string } | undefined;
        if (hRow) {
          hasDbEntry = true;
          if (hRow.value) {
            try {
              headerObj = JSON.parse(hRow.value) as Record<string, unknown>;
            } catch {
              // ignore
            }
          }
          if (hRow.createdAt) createdAt = Number(hRow.createdAt);
          if (hRow.lastUpdatedAt) updatedAt = Math.max(updatedAt, Number(hRow.lastUpdatedAt));
        }
      }
      const cdRow = db
        .prepare('SELECT value FROM cursorDiskKV WHERE key = ?')
        .get(`composerData:${sessionId}`) as { value?: string } | undefined;
      if (cdRow?.value) {
        hasDbEntry = true;
        try {
          composerDataObj = JSON.parse(cdRow.value) as Record<string, unknown>;
        } catch {
          // ignore
        }
      }
      const cwd = decodeGrokCwd(headerObj, composerDataObj);
      const modelConfig = composerDataObj?.modelConfig as { modelName?: unknown } | undefined;
      if (typeof modelConfig?.modelName === 'string' && modelConfig.modelName.trim()) {
        detectedModel = modelConfig.modelName.trim();
      }
      if (transcript) {
        messages = parseGrokTranscriptJsonl(transcript.filePath, cwd, artifacts, createdAt);
      }
      if (messages.length === 0 && db) {
        const bb = readGrokBubblesFromDb(db, sessionId, cwd, artifacts);
        messages = bb.messages;
        if (!detectedModel && bb.detectedModel) detectedModel = bb.detectedModel;
      }
    } catch {
      // fallback to transcript below
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  if (!hasDbEntry && !transcript) return null;
  const cwd = decodeGrokCwd(headerObj, composerDataObj);
  if (messages.length === 0 && transcript) {
    messages = parseGrokTranscriptJsonl(transcript.filePath, cwd, artifacts, createdAt);
  }
  if (cwd) appendGitDirtyArtifacts(cwd, artifacts);
  const diffStats = cwd ? computeGitDiffStats(cwd) : undefined;
  const proj = resolveProjectByCwd(loadCodexProjectContext(), cwd);

  const rawName = typeof headerObj?.name === 'string' ? headerObj.name.trim() : '';
  const firstUserText = messages.find((m) => m.role === 'user')?.text ?? messages[0]?.text ?? '';
  const displayTitle = cleanTitle(rawName || firstUserText, `Grok Build ${sessionId.slice(0, 8)}`);

  const summary: ExternalSessionSummary = {
    key: `${nodeId}:grok:${sessionId}`,
    nodeId,
    nodeLabel,
    tool: 'grok',
    sessionId,
    title: displayTitle,
    cwd,
    projectId: proj?.projectId,
    projectName: proj?.projectName,
    projectPosition: proj?.projectPosition,
    model: formatModelLabel(detectedModel) ?? 'Grok Build',
    rawModel: detectedModel,
    accessMode: typeof headerObj?.unifiedMode === 'string' ? headerObj.unifiedMode : undefined,
    diffStats,
    sourceStore: hasDbEntry ? 'app' : 'cli',
    status: 'idle',
    messageCount: messages.length,
    artifactCount: artifacts.size,
    preview: messages[messages.length - 1]?.text.slice(0, 80),
    createdAt,
    updatedAt,
  };
  return {
    session: summary,
    messages: messages.slice(-limit),
    artifacts: [...artifacts.values()],
    hasMore: messages.length > limit,
  };
}

/** 4. 解析 OpenCode SQLite 会话列表与详情 */
function listOpenCodeSessions(nodeId: string, nodeLabel: string, maxItems: number): ExternalSessionSummary[] {
  const dbPath = join(homedir(), '.local', 'share', 'opencode', 'opencode.db');
  if (!existsSync(dbPath)) return [];
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare('SELECT id, title, directory, time_created, time_updated FROM session ORDER BY time_updated DESC LIMIT ?')
      .all(maxItems) as Array<{ id: string; title: string; directory: string; time_created: number; time_updated: number }>;

    const countStmt = db.prepare('SELECT COUNT(*) as c FROM message WHERE session_id = ?');
    const lastPartStmt = db.prepare(
      `SELECT data FROM part WHERE session_id = ? AND data LIKE '%"type":"text"%' ORDER BY time_created DESC LIMIT 1`
    );
    const projectCtx = loadCodexProjectContext();

    return rows.map((r) => {
      const cnt = Number((countStmt.get(r.id) as { c?: number } | undefined)?.c ?? 0);
      let preview: string | undefined;
      try {
        const pRow = lastPartStmt.get(r.id) as { data?: string } | undefined;
        if (pRow?.data) {
          const parsed = JSON.parse(pRow.data) as { text?: string };
          if (parsed.text) preview = redactText(parsed.text).slice(0, 80);
        }
      } catch {
        // ignore
      }
      const rawTitle = (r.title || '').trim();
      const isGeneric = !rawTitle || /^New session\s*-/i.test(rawTitle);
      const displayTitle = isGeneric && preview ? cleanTitle(preview, `OpenCode ${r.id.slice(-6)}`) : cleanTitle(rawTitle, `OpenCode ${r.id.slice(-6)}`);
      const proj = resolveProjectByCwd(projectCtx, r.directory || '');
      return {
        key: `${nodeId}:opencode:${r.id}`,
        nodeId,
        nodeLabel,
        tool: 'opencode' as const,
        sessionId: r.id,
        title: displayTitle,
        cwd: r.directory || '',
        projectId: proj?.projectId,
        projectName: proj?.projectName,
        projectPosition: proj?.projectPosition,
        status: 'idle' as const,
        messageCount: cnt,
        artifactCount: 0,
        preview,
        createdAt: Number(r.time_created || Date.now()),
        updatedAt: Number(r.time_updated || Date.now()),
      };
    });
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function readOpenCodeDetail(
  nodeId: string,
  nodeLabel: string,
  sessionId: string,
  limit = 60
): ExternalSessionDetail | null {
  const dbPath = join(homedir(), '.local', 'share', 'opencode', 'opencode.db');
  if (!existsSync(dbPath)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const sRow = db
      .prepare('SELECT id, title, directory, time_created, time_updated FROM session WHERE id = ?')
      .get(sessionId) as { id: string; title: string; directory: string; time_created: number; time_updated: number } | undefined;
    if (!sRow) return null;

    const msgRows = db
      .prepare('SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created ASC')
      .all(sessionId) as Array<{ id: string; time_created: number; data: string }>;
    const partRows = db
      .prepare('SELECT message_id, data FROM part WHERE session_id = ? ORDER BY time_created ASC')
      .all(sessionId) as Array<{ message_id: string; data: string }>;

    const partsByMsg = new Map<string, Array<Record<string, unknown>>>();
    for (const pr of partRows) {
      try {
        const obj = JSON.parse(pr.data) as Record<string, unknown>;
        const arr = partsByMsg.get(pr.message_id) ?? [];
        arr.push(obj);
        partsByMsg.set(pr.message_id, arr);
      } catch {
        // ignore
      }
    }

    const cwd = sRow.directory || '';
    const artifacts = new Map<string, SessionArtifactItem>();
    const messages: ExternalChatMessage[] = [];
    let detectedModel: string | undefined;
    for (const mr of msgRows) {
      let role: 'user' | 'assistant' = 'assistant';
      try {
        const md = JSON.parse(mr.data) as { role?: string; modelID?: string; model?: { modelID?: string } };
        if (md.role === 'user') role = 'user';
        const mId = md.modelID ?? md.model?.modelID;
        if (typeof mId === 'string' && mId) detectedModel = mId;
      } catch {
        // ignore
      }
      const parts = partsByMsg.get(mr.id) ?? [];
      const texts: string[] = [];
      const thoughts: string[] = [];
      const tools: ExternalChatToolItem[] = [];
      for (const p of parts) {
        const pt = String(p.type ?? '');
        if (pt === 'text' && typeof p.text === 'string') texts.push(p.text);
        else if (pt === 'reasoning' && typeof p.text === 'string') thoughts.push(p.text);
        else if (pt === 'tool' || pt === 'tool-invocation') {
          const toolName = String(p.tool ?? p.toolName ?? 'tool');
          const state = (p.state as Record<string, unknown>) ?? p;
          collectPathCandidates(state.input ?? state, cwd, artifacts);
          tools.push({
            name: toolName,
            summary: redactText(JSON.stringify(state.input ?? state.title ?? toolName)).slice(0, 140),
            ok: state.status !== 'error',
          });
        } else if (pt === 'patch' && Array.isArray(p.files)) {
          for (const f of p.files) {
            if (typeof f === 'string') addArtifactCandidate(f, cwd, 'modified', artifacts);
          }
        }
      }
      const text = texts.join('\n').trim();
      if (!text && thoughts.length === 0 && tools.length === 0) continue;
      messages.push({
        id: mr.id,
        role,
        text: text || '（已执行工具调用）',
        thoughts: thoughts.join('\n').trim() || undefined,
        tools: tools.length > 0 ? tools : undefined,
        ts: Number(mr.time_created || sRow.time_updated),
      });
    }

    appendGitDirtyArtifacts(cwd, artifacts);
    const diffStats = computeGitDiffStats(cwd);
    const proj = resolveProjectByCwd(loadCodexProjectContext(), cwd);
    const rawTitle = (sRow.title || '').trim();
    const isGeneric = !rawTitle || /^New session\s*-/i.test(rawTitle);
    const firstUserText = messages.find((m) => m.role === 'user')?.text ?? messages[0]?.text ?? '';
    const displayTitle = isGeneric && firstUserText ? cleanTitle(firstUserText, `OpenCode ${sRow.id.slice(-6)}`) : cleanTitle(rawTitle, `OpenCode ${sRow.id.slice(-6)}`);
    const summary: ExternalSessionSummary = {
      key: `${nodeId}:opencode:${sRow.id}`,
      nodeId,
      nodeLabel,
      tool: 'opencode',
      sessionId: sRow.id,
      title: displayTitle,
      cwd,
      projectId: proj?.projectId,
      projectName: proj?.projectName,
      projectPosition: proj?.projectPosition,
      model: formatModelLabel(detectedModel),
      diffStats,
      status: 'idle',
      messageCount: messages.length,
      artifactCount: artifacts.size,
      preview: messages[messages.length - 1]?.text.slice(0, 80),
      createdAt: Number(sRow.time_created || Date.now()),
      updatedAt: Number(sRow.time_updated || Date.now()),
    };
    return {
      session: summary,
      messages: messages.slice(-limit),
      artifacts: [...artifacts.values()],
      hasMore: messages.length > limit,
    };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

/** 5. 解析 Antigravity 会话列表与详情（SQLite conversation_summaries.db + annotations + brain transcript*.jsonl） */
function parseAntigravityTimestamp(raw?: string | null): number {
  if (!raw) return 0;
  const s = String(raw).trim();
  if (!s) return 0;
  // 把 "2026-11-22 13:47:15.0925147+00:00" 规范成 ISO 8601 毫秒格式以便 Date.parse 稳定解析
  const iso = s.replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1');
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function getAntigravityBaseDirs(): string[] {
  const home = homedir();
  const candidates = [join(home, '.gemini', 'antigravity'), join(home, '.gemini', 'antigravity-cli')];
  return candidates.filter((d) => existsSync(d));
}

function unescapePbtxtString(raw: string): string {
  // 处理 protobuf text format 的八进制 UTF-8 转义（如 \346\273\232）与常见反斜杠转义
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1]!;
      if (/[0-7]/.test(next)) {
        const oct = raw.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)?.[0] ?? next;
        bytes.push(parseInt(oct, 8) & 0xff);
        i += oct.length;
        continue;
      }
      if (next === 'n') bytes.push(10);
      else if (next === 'r') bytes.push(13);
      else if (next === 't') bytes.push(9);
      else bytes.push(...Buffer.from(next, 'utf8'));
      i++;
    } else {
      bytes.push(...Buffer.from(ch, 'utf8'));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function readAntigravityAnnotation(baseDir: string, convId: string): { title?: string; isPinned?: boolean; accessMode?: string } {
  const annPath = join(baseDir, 'annotations', `${convId}.pbtxt`);
  if (!existsSync(annPath)) return {};
  try {
    const raw = readFileSync(annPath, 'utf8');
    let title: string | undefined;
    const tm = raw.match(/title:\s*"((?:\\.|[^"\\])*)"/);
    if (tm?.[1]) title = unescapePbtxtString(tm[1]).trim();
    const isPinned = /\bpinned:\s*true\b/i.test(raw);
    let accessMode: string | undefined;
    const pm = raw.match(/permission_preset:\s*([A-Z0-9_]+)/);
    if (pm?.[1]) {
      const preset = pm[1].toUpperCase();
      if (preset.includes('TURBO') || preset.includes('ALWAYS')) accessMode = '自动执行 (Turbo)';
      else if (preset.includes('AUTO')) accessMode = '自动安全';
      else if (preset.includes('STRICT')) accessMode = '严格审批';
      else if (preset.includes('REVIEW') || preset.includes('SAFE')) accessMode = '按需审批';
    }
    return { title, isPinned, accessMode };
  } catch {
    return {};
  }
}

function unwrapAgyArg(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (typeof val !== 'string') return JSON.stringify(val);
  const s = val.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
    try {
      const parsed = JSON.parse(s);
      return typeof parsed === 'string' ? parsed : JSON.stringify(parsed);
    } catch {
      // keep raw
    }
  }
  return s;
}

function extractAgyUserText(raw: string): string {
  if (!raw) return '';
  const reqMatches = [...raw.matchAll(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/gi)];
  if (reqMatches.length > 0) {
    // 若用户短时间内连续队列发了重复消息，去重保留干净原文
    const parts: string[] = [];
    for (const m of reqMatches) {
      const t = (m[1] ?? '').trim();
      if (t && parts[parts.length - 1] !== t) parts.push(t);
    }
    return parts.join('\n\n').trim();
  }
  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
    .trim();
}

/** 剥除 DSH 桥接内部请求标记并推断用户消息来源标签 */
function classifyUserPromptSource(text: string, defaultLabel: string): { cleanText: string; sourceLabel: string } {
  const hasDshReq = /\[DSH_REQ:[^\]]+\]/i.test(text);
  const cleanText = text.replace(/\n*\[DSH_REQ:[^\]]+\]\s*$/gi, '').replace(/\[DSH_REQ:[^\]]+\]/gi, '').trim();
  if (/^【来自指挥中心群聊/.test(cleanText)) {
    return { cleanText, sourceLabel: '指挥中心派单' };
  }
  if (/^你正在参与一个?多\s*AI\s*讨论组/.test(cleanText)) {
    const roundM = cleanText.match(/第\s*(\d+)\s*\/\s*(\d+)\s*轮/);
    return { cleanText, sourceLabel: roundM ? `讨论组传话 · 第 ${roundM[1]} 轮` : '讨论组传话' };
  }
  if (/^你是当前讨论组的主持/.test(cleanText)) {
    return { cleanText, sourceLabel: '主持总结指令' };
  }
  if (/^【转发自\s/.test(cleanText) || /【转发自\s[^\]]+】/.test(cleanText)) {
    return { cleanText, sourceLabel: '控制台转发' };
  }
  return { cleanText, sourceLabel: hasDshReq ? '控制台发送' : defaultLabel };
}

/**
 * 提取通过 Antigravity 官方 agentapi send-message（Sidecar 桥接）注入桌面原会话的用户发言：
 * - 这类消息在 transcript*.jsonl 中记录为 type="SYSTEM_MESSAGE"、sender=system；
 * - 精准过滤后台子任务/子代理/浏览器主机回执，只保留真正发给对端的用户/控制台/群聊/派单消息！
 */
function extractAgyInjectedUserMessage(raw: string): { text: string; sourceLabel: string } | null {
  if (!raw || !raw.includes('[Message]')) return null;
  // 先剥除说明前缀中的字面量 "<SYSTEM_MESSAGE>"，避免非贪婪正则错从说明句开始匹配
  const stripped = raw.replace(
    /The following is a <SYSTEM_MESSAGE> not actually sent by the user\.[^\n]*\n*/gi,
    ''
  );
  const blocks = [...stripped.matchAll(/<SYSTEM_MESSAGE>\s*([\s\S]*?)(?:\s*<\/SYSTEM_MESSAGE>|$)/gi)];
  const parts: string[] = [];
  for (const b of blocks) {
    const inner = (b[1] ?? '').trim();
    if (!inner) continue;
    // 跳过系统内部后台任务完成通知、浏览器主机事实与子代理回执
    if (/^\[BROWSER_HOST_FACTS\b/i.test(inner)) continue;
    const msgHeader = inner.match(/^\[Message\]\s+([^\r\n]*?)\bcontent=([\s\S]*)$/i);
    if (!msgHeader) continue;
    const headerMeta = msgHeader[1] ?? '';
    const body = (msgHeader[2] ?? '').trim();
    if (!body) continue;
    if (/sender=[^\s]*\/task-/i.test(headerMeta)) continue;
    if (/^Task id\s+"[^"]+"\s+(?:finished|was canceled|failed)/i.test(body)) continue;
    if (/^\[BROWSER_HOST_FACTS\b/i.test(body)) continue;
    if (/sender=system\b/i.test(headerMeta) || /\[DSH_REQ:[^\]]+\]/i.test(body)) {
      parts.push(body);
    }
  }
  if (parts.length === 0) return null;
  const combined = parts.join('\n\n').trim();
  const { cleanText, sourceLabel } = classifyUserPromptSource(combined, '控制台发送');
  if (!cleanText) return null;
  return { text: cleanText, sourceLabel };
}

function parseAgyStepsArg(rawSteps: unknown): SessionPlanStep[] {
  let list: unknown = rawSteps;
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  const validStatus = new Set<SessionPlanStep['status']>(['pending', 'in_progress', 'done', 'skipped', 'failed']);
  const out: SessionPlanStep[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const title = String(rec.title ?? rec.step ?? '').trim();
    const rawSt = String(rec.status ?? 'pending').trim().toLowerCase() as SessionPlanStep['status'];
    const status: SessionPlanStep['status'] = validStatus.has(rawSt) ? rawSt : 'pending';
    if (title) out.push({ title, status });
  }
  return out;
}

function probeAntigravityTranscriptMeta(brainDir: string): {
  rawModel?: string;
  model?: string;
  effort?: string;
  mtimeMs?: number;
  lastAssistantPreview?: string;
  firstUserText?: string;
  createdAt?: number;
} {
  const tp = join(brainDir, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(tp)) return {};
  try {
    const st = statSync(tp);
    const tailBytes = Math.min(st.size, 48 * 1024);
    const fd = openSync(tp, 'r');
    let headChunk = '';
    let tailChunk = '';
    try {
      const hLen = Math.min(st.size, 8 * 1024);
      const hBuf = Buffer.alloc(hLen);
      const hn = readSync(fd, hBuf, 0, hLen, 0);
      headChunk = hBuf.subarray(0, hn).toString('utf8');
      if (st.size > hLen) {
        const tBuf = Buffer.alloc(tailBytes);
        const tn = readSync(fd, tBuf, 0, tailBytes, Math.max(0, st.size - tailBytes));
        tailChunk = tBuf.subarray(0, tn).toString('utf8');
      } else {
        tailChunk = headChunk;
      }
    } finally {
      closeSync(fd);
    }

    let createdAt: number | undefined;
    const createdMatch = headChunk.match(/"created_at"\s*:\s*"([^"]+)"/);
    if (createdMatch?.[1]) {
      const ts = Date.parse(createdMatch[1]);
      if (Number.isFinite(ts)) createdAt = ts;
    }

    let firstUserText: string | undefined;
    const reqMatch = headChunk.match(/<USER_REQUEST>(?:\\n|\s)*([\s\S]{1,300}?)(?:\\n|\s)*<\/USER_REQUEST>/i);
    if (reqMatch?.[1]) {
      firstUserText = reqMatch[1].replace(/\\n/g, ' ').trim();
    }

    let rawModel: string | undefined;
    const modelMatches = [...tailChunk.matchAll(/"model"\s*:\s*"([a-zA-Z0-9._-]+)"/g)];
    if (modelMatches.length > 0) {
      rawModel = modelMatches[modelMatches.length - 1]![1];
    } else {
      const headModel = headChunk.match(/"model"\s*:\s*"([a-zA-Z0-9._-]+)"/);
      if (headModel?.[1]) rawModel = headModel[1];
    }

    let lastAssistantPreview: string | undefined;
    const tailLines = tailChunk.split(/\r?\n/);
    for (let i = tailLines.length - 1; i >= 0; i--) {
      const line = tailLines[i]!;
      if (!line.includes('"PLANNER_RESPONSE"') || !line.includes('"content"')) continue;
      try {
        const rec = JSON.parse(line) as { type?: string; content?: string };
        if (rec.type === 'PLANNER_RESPONSE' && typeof rec.content === 'string' && rec.content.trim()) {
          lastAssistantPreview = redactText(rec.content.trim()).slice(0, 80);
          break;
        }
      } catch {
        // ignore truncated boundary line
      }
    }

    const fmt = formatAntigravityModelAndEffort(rawModel);
    return {
      rawModel,
      model: fmt.model ?? formatModelLabel(rawModel),
      effort: fmt.effort,
      mtimeMs: st.mtimeMs,
      firstUserText,
      lastAssistantPreview,
      createdAt,
    };
  } catch {
    return {};
  }
}

function resolveProjectForAntigravity(
  ctx: CodexProjectContext,
  explicitProjectId: string | null | undefined,
  cwd: string
): ResolvedProject | undefined {
  const pid = (explicitProjectId ?? '').trim();
  if (pid && pid !== 'outside-of-project' && pid !== 'default-cli-project') {
    const hit = ctx.projectsById.get(pid);
    if (hit) return { projectId: hit.id, projectName: hit.name, projectPosition: hit.position };
  }
  return resolveProjectByCwd(ctx, cwd);
}

function parseAntigravityWorkspaceCwd(rawWorkspaceUris: string | null | undefined, projectId: string | null | undefined, ctx: CodexProjectContext): string {
  const raw = (rawWorkspaceUris ?? '').trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string' && item.trim()) {
            const p = decodeFileUriToPath(item);
            if (p) return p;
          }
        }
      } else if (typeof parsed === 'string') {
        const p = decodeFileUriToPath(parsed);
        if (p) return p;
      }
    } catch {
      const p = decodeFileUriToPath(raw);
      if (p) return p;
    }
  }
  const pid = (projectId ?? '').trim();
  if (pid && pid !== 'outside-of-project') {
    return ctx.agyProjectRootById.get(pid) ?? '';
  }
  return '';
}

function findFreshestAntigravityBrainDir(baseDirs: string[], convId: string): { baseDir: string; brainDir: string; mtimeMs: number } | null {
  let best: { baseDir: string; brainDir: string; mtimeMs: number } | null = null;
  for (const baseDir of baseDirs) {
    const brainDir = join(baseDir, 'brain', convId);
    if (!existsSync(brainDir)) continue;
    let mtimeMs = 0;
    for (const fn of ['transcript_full.jsonl', 'transcript.jsonl']) {
      const lp = join(brainDir, '.system_generated', 'logs', fn);
      if (existsSync(lp)) {
        try {
          const st = statSync(lp);
          if (st.mtimeMs > mtimeMs) mtimeMs = st.mtimeMs;
        } catch {
          // ignore
        }
      }
    }
    if (!best || mtimeMs > best.mtimeMs) {
      best = { baseDir, brainDir, mtimeMs };
    }
  }
  return best;
}

function listAntigravitySessions(nodeId: string, nodeLabel: string, maxItems: number): ExternalSessionSummary[] {
  const baseDirs = getAntigravityBaseDirs();
  if (baseDirs.length === 0) return [];
  const projectCtx = loadCodexProjectContext();
  const seen = new Set<string>();
  const knownInDb = new Set<string>();
  const out: ExternalSessionSummary[] = [];

  for (const baseDir of baseDirs) {
    const dbPath = join(baseDir, 'conversation_summaries.db');
    if (existsSync(dbPath)) {
      let db: DatabaseSync | null = null;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        // 先记录数据库里已登记的全部会话 ID（含子代理/已终止会话），避免下方 brain/ 兜底扫盘误把子代理重新捞回！
        const allIds = db.prepare('SELECT conversation_id FROM conversation_summaries').all() as Array<{ conversation_id: string }>;
        for (const row of allIds) {
          if (row.conversation_id) knownInDb.add(row.conversation_id.trim());
        }
        const rows = db
          .prepare(
            `SELECT conversation_id, title, preview, step_count, last_modified_time,
                    workspace_uris, status, source, project_id, agent_name,
                    parent_conversation_id, nesting_depth, not_fully_idle, killed,
                    last_user_input_time
             FROM conversation_summaries
             WHERE COALESCE(nesting_depth, 0) = 0
               AND COALESCE(parent_conversation_id, '') = ''
               AND COALESCE(agent_name, '') = ''
               AND COALESCE(killed, 0) = 0
             ORDER BY last_modified_time DESC
             LIMIT ?`
          )
          .all(maxItems) as Array<{
          conversation_id: string;
          title?: string;
          preview?: string;
          step_count?: number;
          last_modified_time?: string;
          workspace_uris?: string;
          status?: string;
          source?: string;
          project_id?: string;
          not_fully_idle?: number;
          last_user_input_time?: string;
        }>;

        for (const r of rows) {
          const cid = (r.conversation_id || '').trim();
          if (!cid || seen.has(cid)) continue;
          seen.add(cid);

          const cwd = parseAntigravityWorkspaceCwd(r.workspace_uris, r.project_id, projectCtx);
          const proj = resolveProjectForAntigravity(projectCtx, r.project_id, cwd);
          const ann = readAntigravityAnnotation(baseDir, cid);
          const freshestBrain = findFreshestAntigravityBrainDir(baseDirs, cid);
          const meta = freshestBrain ? probeAntigravityTranscriptMeta(freshestBrain.brainDir) : {};

          const dbUpdated = parseAntigravityTimestamp(r.last_modified_time);
          const updatedAt = Math.max(dbUpdated, meta.mtimeMs ?? 0) || Date.now();
          const createdAt = meta.createdAt || parseAntigravityTimestamp(r.last_user_input_time) || updatedAt;

          const dbStatus = String(r.status ?? '').toUpperCase();
          const dbRunning = dbStatus.includes('RUNNING') || Number(r.not_fully_idle ?? 0) === 1;
          // 防止异常崩溃留下的陈旧运行态永久转圈：超过 3 小时无任何文件写入则视为已空闲
          const running = dbRunning && Date.now() - updatedAt < 3 * 60 * 60 * 1000;

          const rawTitle = (ann.title || r.title || meta.firstUserText || r.preview || '').trim();
          const title = cleanTitle(rawTitle, `Antigravity 会话 ${cid.slice(0, 8)}`, cid);
          const isCliStore =
            baseDir.toLowerCase().endsWith('antigravity-cli') ||
            existsSync(join(homedir(), '.gemini', 'antigravity-cli', 'conversations', `${cid}.db`));

          out.push({
            key: `${nodeId}:antigravity:${cid}`,
            nodeId,
            nodeLabel,
            tool: 'antigravity',
            sessionId: cid,
            title,
            cwd,
            projectId: proj?.projectId,
            projectName: proj?.projectName,
            projectPosition: proj?.projectPosition,
            isPinned: ann.isPinned,
            model: meta.model,
            rawModel: meta.rawModel,
            reasoningEffort: meta.effort,
            accessMode: ann.accessMode ?? '默认权限',
            gitBranch: readGitBranchFast(cwd),
            sourceStore: isCliStore ? 'cli' : 'app',
            status: running ? 'running' : 'idle',
            messageCount: Math.max(1, Number(r.step_count ?? 1)),
            artifactCount: 0,
            preview: meta.lastAssistantPreview || proj?.projectName || (r.preview ? redactText(r.preview).slice(0, 80) : undefined),
            createdAt,
            updatedAt,
          });
        }
      } catch {
        // ignore sqlite read race
      } finally {
        try {
          db?.close();
        } catch {
          // ignore
        }
      }
    }

    // 兜底补充扫描 brain/<uuid> 目录中尚未刷新进 SQLite 的最新会话
    const brainRoot = join(baseDir, 'brain');
    if (existsSync(brainRoot)) {
      try {
        const dirs = readdirSync(brainRoot, { withFileTypes: true });
        for (const d of dirs) {
          if (!d.isDirectory()) continue;
          const cid = d.name;
          if (seen.has(cid) || knownInDb.has(cid) || cid === 'tempmediaStorage' || !/^[0-9a-f-]{16,}$/i.test(cid)) continue;
          const brainDir = join(brainRoot, cid);
          const tp = join(brainDir, '.system_generated', 'logs', 'transcript.jsonl');
          if (!existsSync(tp)) continue;
          seen.add(cid);
          const ann = readAntigravityAnnotation(baseDir, cid);
          const meta = probeAntigravityTranscriptMeta(brainDir);
          const updatedAt = meta.mtimeMs || Date.now();
          const isCliStore =
            baseDir.toLowerCase().endsWith('antigravity-cli') ||
            existsSync(join(homedir(), '.gemini', 'antigravity-cli', 'conversations', `${cid}.db`));
          out.push({
            key: `${nodeId}:antigravity:${cid}`,
            nodeId,
            nodeLabel,
            tool: 'antigravity',
            sessionId: cid,
            title: cleanTitle(ann.title || meta.firstUserText || '', `Antigravity 会话 ${cid.slice(0, 8)}`),
            cwd: '',
            isPinned: ann.isPinned,
            model: meta.model,
            rawModel: meta.rawModel,
            reasoningEffort: meta.effort,
            accessMode: ann.accessMode ?? '默认权限',
            sourceStore: isCliStore ? 'cli' : 'app',
            status: 'idle',
            messageCount: 1,
            artifactCount: 0,
            preview: meta.lastAssistantPreview,
            createdAt: meta.createdAt || updatedAt,
            updatedAt,
          });
        }
      } catch {
        // ignore
      }
    }
  }

  return out.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, maxItems);
}

/** 解析 Antigravity transcript*.jsonl 末尾窗口，产出与 Codex 一致的清爽对话流 + 可展开单行活动时间线 */
function parseAntigravityTranscriptWindow(
  lines: string[],
  cwd: string,
  fallbackTs: number,
  isRunning: boolean
): {
  messages: ExternalChatMessage[];
  artifacts: Map<string, SessionArtifactItem>;
  rawModel?: string;
  plan?: SessionPlanState;
} {
  const artifacts = new Map<string, SessionArtifactItem>();
  let rawModel: string | undefined;
  let latestPlanSteps: SessionPlanStep[] = [];
  let latestFocus: string | undefined;
  let latestPlanUpdatedAt: number | undefined;

  interface AgyRawEntry {
    id: string;
    ts: number;
    kind: 'user' | 'assistant' | 'compaction' | 'command' | 'read' | 'file_change' | 'subagent' | 'mcp' | 'sleep' | 'tool';
    text: string;
    sourceLabel?: string;
    thoughts?: string;
    detail?: string;
    durationMs?: number;
    ok?: boolean;
    agentName?: string;
    serverName?: string;
    files?: string[];
  }

  const entries: AgyRawEntry[] = [];
  const pendingToolRefs: AgyRawEntry[] = [];
  let lastCmdEntry: AgyRawEntry | null = null;
  let lastRunningTool: AgyRawEntry | null = null;

  for (const line of lines) {
    if (!line.startsWith('{')) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const ts = typeof rec.created_at === 'string' ? Date.parse(rec.created_at) || fallbackTs : fallbackTs;
    const typ = String(rec.type ?? '');
    const status = String(rec.status ?? '').toUpperCase();
    const stepIdx = rec.step_index ?? entries.length;

    if (typeof rec.model === 'string' && rec.model.trim()) {
      rawModel = rec.model.trim();
    }

    if (typ === 'USER_INPUT') {
      const rawUserText = typeof rec.content === 'string' ? extractAgyUserText(rec.content) : '';
      const { cleanText, sourceLabel } = classifyUserPromptSource(rawUserText, '桌面端发送');
      const media = Array.isArray(rec.media) ? (rec.media as Array<{ uri?: string; mime_type?: string }>) : [];
      const mediaPaths: string[] = [];
      for (const m of media) {
        if (typeof m?.uri === 'string' && m.uri.trim()) {
          const decoded = decodeFileUriToPath(m.uri);
          if (decoded) {
            addArtifactCandidate(decoded, cwd, 'referenced', artifacts);
            mediaPaths.push(basename(decoded));
          }
        }
      }
      const suffix = mediaPaths.length > 0 ? `\n\n[附带文件: ${mediaPaths.join(', ')}]` : '';
      const finalText = (cleanText + suffix).trim();
      if (finalText) {
        lastRunningTool = null;
        pendingToolRefs.length = 0;
        entries.push({ id: `agy_u_${stepIdx}`, ts, kind: 'user', sourceLabel, text: finalText });
      }
      continue;
    }

    if (typ === 'SYSTEM_MESSAGE') {
      const injected = typeof rec.content === 'string' ? extractAgyInjectedUserMessage(rec.content) : null;
      if (injected) {
        lastRunningTool = null;
        pendingToolRefs.length = 0;
        entries.push({
          id: `agy_su_${stepIdx}`,
          ts,
          kind: 'user',
          sourceLabel: injected.sourceLabel,
          text: injected.text,
        });
      }
      continue;
    }

    if (typ === 'CHECKPOINT') {
      pendingToolRefs.length = 0;
      entries.push({ id: `agy_cp_${stepIdx}`, ts, kind: 'compaction', text: '上下文已保存检查点' });
      continue;
    }

    if (typ === 'PLANNER_RESPONSE') {
      lastRunningTool = null;
      pendingToolRefs.length = 0;
      const content = typeof rec.content === 'string' ? rec.content.trim() : '';
      const thinking = typeof rec.thinking === 'string' ? rec.thinking.trim() : '';
      const tcs = Array.isArray(rec.tool_calls) ? (rec.tool_calls as Array<{ name?: string; args?: Record<string, unknown> }>) : [];

      if (content) {
        entries.push({
          id: `agy_a_${stepIdx}`,
          ts,
          kind: 'assistant',
          text: content,
          thoughts: thinking || undefined,
        });
      }

      for (let ti = 0; ti < tcs.length; ti++) {
        const tc = tcs[ti];
        if (!tc) continue;
        const name = String(tc.name ?? 'tool');
        const rawArgs = (tc.args && typeof tc.args === 'object' ? tc.args : {}) as Record<string, unknown>;
        const id = `agy_tc_${stepIdx}_${ti}`;

        if (name === 'update_steps') {
          const parsedSteps = parseAgyStepsArg(rawArgs.steps);
          if (parsedSteps.length > 0) {
            latestPlanSteps = parsedSteps;
            latestPlanUpdatedAt = ts;
          }
          continue;
        }
        if (name === 'update_focus') {
          const f = unwrapAgyArg(rawArgs.focus);
          if (f) {
            latestFocus = f;
            latestPlanUpdatedAt = ts;
          }
          continue;
        }
        if (name === 'run_command') {
          const cmdRaw = unwrapAgyArg(rawArgs.CommandLine ?? rawArgs.command);
          const summaryRaw = unwrapAgyArg(rawArgs.toolSummary);
          const cmdClean = cleanCommandPreview(cmdRaw);
          const entry: AgyRawEntry = {
            id,
            ts,
            kind: 'command',
            text: (summaryRaw || cmdClean).slice(0, 120) || '执行命令',
            detail: cmdClean ? `${summaryRaw ? `[${summaryRaw}]\n` : ''}${cmdClean.slice(0, 600)}` : summaryRaw,
            ok: true,
          };
          lastCmdEntry = entry;
          entries.push(entry);
          pendingToolRefs.push(entry);
        } else if (name === 'edit_file' || name === 'write_file') {
          const p = unwrapAgyArg(rawArgs.Path ?? rawArgs.TargetFile ?? rawArgs.file_path);
          if (p) {
            addArtifactCandidate(p, cwd, name === 'write_file' ? 'created' : 'modified', artifacts);
            const fn = basename(p);
            const entry: AgyRawEntry = {
              id,
              ts,
              kind: 'file_change',
              files: [fn],
              text: `${name === 'write_file' ? '写入' : '编辑'} ${fn}`,
              detail: p,
              ok: true,
            };
            entries.push(entry);
            pendingToolRefs.push(entry);
          }
        } else if (name === 'read_file') {
          const p = unwrapAgyArg(rawArgs.Path ?? rawArgs.file_path);
          const fn = p ? basename(p) : '文件';
          const entry: AgyRawEntry = {
            id,
            ts,
            kind: 'read',
            files: [fn],
            text: `读取 ${fn}`,
            detail: p || fn,
            ok: true,
          };
          entries.push(entry);
          pendingToolRefs.push(entry);
        } else if (name === 'invoke_subagent' || name === 'send_message' || name === 'swarm') {
          const role = unwrapAgyArg(rawArgs.Role ?? rawArgs.TypeName ?? rawArgs.name ?? '子代理');
          const entry: AgyRawEntry = {
            id,
            ts,
            kind: 'subagent',
            agentName: role || '子代理',
            text: name === 'invoke_subagent' ? `委派子代理 ${role}` : `${name}: ${role}`,
            detail: redactText(unwrapAgyArg(rawArgs.Prompt ?? rawArgs.Message ?? rawArgs.brief)).slice(0, 300),
            ok: true,
          };
          entries.push(entry);
          pendingToolRefs.push(entry);
        } else if (name === 'search_web') {
          const q = unwrapAgyArg(rawArgs.query);
          const entry: AgyRawEntry = {
            id,
            ts,
            kind: 'tool',
            text: `搜索网页: ${redactText(q).slice(0, 90)}`,
            detail: redactText(q).slice(0, 300),
            ok: true,
          };
          entries.push(entry);
          pendingToolRefs.push(entry);
        } else if (name === 'schedule' || name === 'manage_task') {
          const act = unwrapAgyArg(rawArgs.Action ?? rawArgs.Prompt ?? name);
          const entry: AgyRawEntry = {
            id,
            ts,
            kind: 'sleep',
            text: `${name === 'schedule' ? '定时调度' : '任务管理'}: ${redactText(act).slice(0, 80)}`,
            ok: true,
          };
          entries.push(entry);
          pendingToolRefs.push(entry);
        } else {
          // 其他工具或 MCP 工具
          const isMcp = name.includes('__') || name.startsWith('mcp_');
          const serverName = isMcp ? prettifyMcpServer(name.split('__')[0]) : undefined;
          const unwrappedArgs: Record<string, string> = {};
          for (const [k, v] of Object.entries(rawArgs)) {
            unwrappedArgs[k] = unwrapAgyArg(v);
          }
          collectPathCandidates(unwrappedArgs, cwd, artifacts);
          const entry: AgyRawEntry = {
            id,
            ts,
            kind: isMcp ? 'mcp' : 'tool',
            serverName,
            text: `${name}`,
            detail: redactText(JSON.stringify(unwrappedArgs)).slice(0, 360),
            ok: true,
          };
          entries.push(entry);
          pendingToolRefs.push(entry);
        }
      }
      continue;
    }

    if (typ === 'GENERIC') {
      const ref = pendingToolRefs.shift();
      if (ref) {
        if (status === 'ERROR') ref.ok = false;
        if (status === 'RUNNING') lastRunningTool = ref;
        if (typeof rec.content === 'string') {
          const cm = rec.content.match(/Created At:\s*([^\r\n]+)/);
          const dm = rec.content.match(/Completed At:\s*([^\r\n]+)/);
          if (cm?.[1] && dm?.[1]) {
            const t1 = Date.parse(cm[1].trim());
            const t2 = Date.parse(dm[1].trim());
            if (Number.isFinite(t1) && Number.isFinite(t2) && t2 >= t1) {
              ref.durationMs = t2 - t1;
            }
          }
        }
      }
    }
  }

  // 与 Codex 一致：把两段正文之间的海量中间工具调用归并成清爽的单行可展开活动流
  const messages: ExternalChatMessage[] = [];
  let actBucket: AgyRawEntry[] = [];

  const flushActivities = () => {
    if (actBucket.length === 0) return;

    const cmds = actBucket.filter((x) => x.kind === 'command');
    const reads = actBucket.filter((x) => x.kind === 'read');
    const subs = actBucket.filter((x) => x.kind === 'subagent');
    const mcps = actBucket.filter((x) => x.kind === 'mcp');
    const fcs = actBucket.filter((x) => x.kind === 'file_change');
    const others = actBucket.filter((x) => x.kind === 'tool' || x.kind === 'sleep');
    const items: ExternalChatToolItem[] = [];
    const lastTs = actBucket[actBucket.length - 1]!.ts;

    if (cmds.length > 0) {
      const firstCmd = cmds[0]!;
      items.push({
        name: formatRunCommandPrefix(firstCmd.durationMs),
        kind: 'command',
        summary: firstCmd.text,
        detail: cmds.map((c, idx) => `#${idx + 1} ${c.detail || c.text}`).join('\n\n'),
        durationMs: firstCmd.durationMs,
        ok: firstCmd.ok,
      });
      if (cmds.length > 2) {
        items.push({
          name: `另外运行了 ${cmds.length - 2} 条命令`,
          kind: 'command',
          summary: '点击展开查看全部命令',
          detail: cmds
            .slice(1, -1)
            .map((c, idx) => `#${idx + 2} ${c.detail || c.text}`)
            .join('\n\n'),
          ok: true,
        });
      }
      if (cmds.length >= 2) {
        const tailCmd = cmds[cmds.length - 1]!;
        items.push({
          name: formatRunCommandPrefix(tailCmd.durationMs),
          kind: 'command',
          summary: tailCmd.text,
          detail: tailCmd.detail || tailCmd.text,
          durationMs: tailCmd.durationMs,
          ok: tailCmd.ok,
        });
      }
    }

    if (reads.length > 0) {
      const uniqueFiles = [...new Set(reads.flatMap((r) => r.files ?? []))];
      items.push({
        name: '已读取',
        kind: 'tool',
        summary: uniqueFiles.length <= 2 ? uniqueFiles.join('、') : `${uniqueFiles.length} 个文件（${uniqueFiles.slice(0, 2).join('、')} 等）`,
        detail: reads.map((r) => r.detail || r.text).join('\n'),
        ok: true,
      });
    }

    if (subs.length > 0) {
      const names = [...new Set(subs.map((s) => s.agentName).filter((x): x is string => Boolean(x)))];
      const joined =
        names.length <= 1
          ? names[0] ?? '子代理'
          : names.length === 2
            ? `${names[0]} 和 ${names[1]}`
            : `${names.slice(0, -1).join('、')} 和 ${names[names.length - 1]}`;
      items.push({
        name: '子代理',
        kind: 'subagent',
        summary: `${joined} 已协同`,
        detail: subs.map((s) => `${s.text}${s.detail ? `\n${s.detail}` : ''}`).join('\n\n'),
        ok: subs.every((s) => s.ok !== false),
      });
    }

    if (mcps.length > 0 || fcs.length > 0) {
      const servers = [...new Set(mcps.map((m) => m.serverName).filter(Boolean))];
      const allFiles = [...new Set(fcs.flatMap((f) => f.files ?? []))];
      const parts: string[] = [];
      if (servers.length > 0) parts.push(`已使用 ${servers.join('、')}`);
      if (allFiles.length > 0) parts.push(`编辑了 ${allFiles.length === 1 ? allFiles[0] : `${allFiles.length} 个文件`}`);
      if (parts.length === 0) parts.push(`调用了 ${mcps.length} 个 MCP 工具`);
      items.push({
        name: servers.length > 0 ? 'MCP 与文件改动' : '文件编辑',
        kind: servers.length > 0 ? 'mcp' : 'file_change',
        summary: parts.join('，'),
        detail: [
          ...mcps.map((m) => `[MCP] ${m.text} ${m.detail ?? ''}`),
          ...(allFiles.length > 0 ? [`[文件] ${allFiles.join(', ')}`] : []),
        ].join('\n'),
        ok: mcps.every((m) => m.ok !== false),
      });
    }

    if (others.length > 0) {
      const firstOther = others[0]!;
      items.push({
        name: others.length === 1 ? '工具调用' : `执行了 ${others.length} 次工具调用`,
        kind: firstOther.kind === 'sleep' ? 'sleep' : 'tool',
        summary: others.length === 1 ? firstOther.text : `${firstOther.text} 等`,
        detail: others.map((o, idx) => `#${idx + 1} ${o.text}${o.detail ? ` — ${o.detail}` : ''}`).join('\n'),
        ok: others.every((o) => o.ok !== false),
      });
    }

    if (items.length > 0) {
      messages.push({
        id: `agy_act_${actBucket[0]!.id}`,
        role: 'assistant',
        kind: 'activity',
        text: items.map((i) => `${i.name} ${i.summary}`).join('；'),
        tools: items,
        ts: lastTs,
      });
    }
    actBucket = [];
  };

  for (const e of entries) {
    if (e.kind === 'user') {
      flushActivities();
      messages.push({ id: e.id, role: 'user', kind: 'chat', sourceLabel: e.sourceLabel, text: e.text, ts: e.ts });
    } else if (e.kind === 'assistant') {
      flushActivities();
      messages.push({ id: e.id, role: 'assistant', kind: 'chat', text: e.text, thoughts: e.thoughts, ts: e.ts });
    } else if (e.kind === 'compaction') {
      flushActivities();
      messages.push({ id: e.id, role: 'system', kind: 'compaction', text: e.text, ts: e.ts });
    } else {
      actBucket.push(e);
    }
  }
  flushActivities();

  if (isRunning) {
    const activeTool = lastRunningTool ?? lastCmdEntry;
    const runningTool: ExternalChatToolItem = {
      name: '正在运行',
      kind: activeTool?.kind === 'sleep' ? 'sleep' : 'command',
      summary: latestFocus || (activeTool ? activeTool.text : '正在思考并执行任务步骤…'),
      detail: activeTool?.detail,
      running: true,
      ok: true,
    };
    messages.push({
      id: `agy_live_${fallbackTs}`,
      role: 'assistant',
      kind: 'activity',
      text: `${runningTool.name} ${runningTool.summary}`,
      tools: [runningTool],
      ts: fallbackTs,
    });
  }

  const plan: SessionPlanState | undefined =
    latestPlanSteps.length > 0 || latestFocus
      ? {
          steps: latestPlanSteps,
          currentFocus: latestFocus,
          updatedAt: latestPlanUpdatedAt,
        }
      : undefined;

  return { messages, artifacts, rawModel, plan };
}

function readAntigravityDetail(
  nodeId: string,
  nodeLabel: string,
  sessionId: string,
  limit = 80
): ExternalSessionDetail | null {
  const baseDirs = getAntigravityBaseDirs();
  if (baseDirs.length === 0) return null;
  const projectCtx = loadCodexProjectContext();

  let matchedBaseDir = '';
  let dbRow:
    | {
        conversation_id: string;
        title?: string;
        preview?: string;
        step_count?: number;
        last_modified_time?: string;
        workspace_uris?: string;
        status?: string;
        project_id?: string;
        not_fully_idle?: number;
        last_user_input_time?: string;
      }
    | undefined;

  for (const baseDir of baseDirs) {
    const dbPath = join(baseDir, 'conversation_summaries.db');
    if (existsSync(dbPath)) {
      let db: DatabaseSync | null = null;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        const row = db
          .prepare(
            `SELECT conversation_id, title, preview, step_count, last_modified_time,
                    workspace_uris, status, project_id, not_fully_idle, last_user_input_time
             FROM conversation_summaries WHERE conversation_id = ?`
          )
          .get(sessionId) as typeof dbRow;
        if (row) {
          dbRow = row;
          matchedBaseDir = baseDir;
          break;
        }
      } catch {
        // ignore
      } finally {
        try {
          db?.close();
        } catch {
          // ignore
        }
      }
    }
    if (!matchedBaseDir && existsSync(join(baseDir, 'brain', sessionId))) {
      matchedBaseDir = baseDir;
    }
  }

  if (!matchedBaseDir) return null;

  const freshestBrain = findFreshestAntigravityBrainDir(baseDirs, sessionId);
  const brainDir = freshestBrain?.brainDir ?? join(matchedBaseDir, 'brain', sessionId);
  const ann =
    readAntigravityAnnotation(matchedBaseDir, sessionId).title || readAntigravityAnnotation(matchedBaseDir, sessionId).accessMode
      ? readAntigravityAnnotation(matchedBaseDir, sessionId)
      : readAntigravityAnnotation(freshestBrain?.baseDir ?? matchedBaseDir, sessionId);
  const cwd = parseAntigravityWorkspaceCwd(dbRow?.workspace_uris, dbRow?.project_id, projectCtx);
  const proj = resolveProjectForAntigravity(projectCtx, dbRow?.project_id, cwd);

  let updatedAt = parseAntigravityTimestamp(dbRow?.last_modified_time) || Date.now();
  const createdAt = parseAntigravityTimestamp(dbRow?.last_user_input_time) || updatedAt;

  // 优先读 transcript_full.jsonl（完整不截断），若 transcript.jsonl 更新更近则取最新文件
  const fullLogPath = join(brainDir, '.system_generated', 'logs', 'transcript_full.jsonl');
  const compactLogPath = join(brainDir, '.system_generated', 'logs', 'transcript.jsonl');
  let logPath = '';
  let logSize = 0;
  try {
    const hasFull = existsSync(fullLogPath);
    const hasCompact = existsSync(compactLogPath);
    if (hasFull && hasCompact) {
      const stFull = statSync(fullLogPath);
      const stCompact = statSync(compactLogPath);
      if (stCompact.mtimeMs > stFull.mtimeMs + 3000) {
        logPath = compactLogPath;
        logSize = stCompact.size;
        if (stCompact.mtimeMs > updatedAt) updatedAt = stCompact.mtimeMs;
      } else {
        logPath = fullLogPath;
        logSize = stFull.size;
        if (stFull.mtimeMs > updatedAt) updatedAt = stFull.mtimeMs;
      }
    } else if (hasFull) {
      const st = statSync(fullLogPath);
      logPath = fullLogPath;
      logSize = st.size;
      if (st.mtimeMs > updatedAt) updatedAt = st.mtimeMs;
    } else if (hasCompact) {
      const st = statSync(compactLogPath);
      logPath = compactLogPath;
      logSize = st.size;
      if (st.mtimeMs > updatedAt) updatedAt = st.mtimeMs;
    }
  } catch {
    // ignore
  }

  const dbStatus = String(dbRow?.status ?? '').toUpperCase();
  const dbRunning = dbStatus.includes('RUNNING') || Number(dbRow?.not_fully_idle ?? 0) === 1;
  const running = dbRunning && Date.now() - updatedAt < 3 * 60 * 60 * 1000;

  let messages: ExternalChatMessage[] = [];
  let artifacts = new Map<string, SessionArtifactItem>();
  let hasMore = false;
  let rawModel: string | undefined;
  let plan: SessionPlanState | undefined;

  if (logPath && logSize > 0) {
    try {
      const tail = readTailLines(logPath, logSize, 16 * 1024 * 1024);
      const parsed = parseAntigravityTranscriptWindow(tail.lines, cwd, updatedAt, running);
      messages = parsed.messages;
      artifacts = parsed.artifacts;
      rawModel = parsed.rawModel;
      plan = parsed.plan;
      hasMore = tail.truncatedHead;
    } catch {
      // ignore parse failure
    }
  }

  // 收集 Antigravity brain/<id>/ 目录下的正式产物文件（如方案/计划/总结 Markdown、图片等）
  const planArtifacts: Array<{ name: string; path: string }> = [];
  if (existsSync(brainDir)) {
    try {
      const entries = readdirSync(brainDir, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isFile()) continue;
        if (e.name.startsWith('.')) continue;
        const fullPath = join(brainDir, e.name);
        addArtifactCandidate(fullPath, brainDir, 'created', artifacts);
        if (e.name.toLowerCase().endsWith('.md')) {
          planArtifacts.push({ name: e.name, path: fullPath });
        }
      }
    } catch {
      // ignore
    }
  }
  if (planArtifacts.length > 0) {
    plan = {
      steps: plan?.steps ?? [],
      currentFocus: plan?.currentFocus,
      updatedAt: plan?.updatedAt ?? updatedAt,
      planArtifacts,
    };
  }

  appendGitDirtyArtifacts(cwd, artifacts);
  const diffStats = computeGitDiffStats(cwd);
  const fmtModel = formatAntigravityModelAndEffort(rawModel);
  const firstUser = messages.find((m) => m.role === 'user')?.text ?? '';
  const lastChat = [...messages].reverse().find((m) => m.kind !== 'activity' && m.kind !== 'compaction');
  const title = cleanTitle(
    ann.title || dbRow?.title || firstUser || dbRow?.preview || '',
    `Antigravity 会话 ${sessionId.slice(0, 8)}`,
    sessionId
  );

  const isCliStore =
    matchedBaseDir.toLowerCase().endsWith('antigravity-cli') ||
    existsSync(join(homedir(), '.gemini', 'antigravity-cli', 'conversations', `${sessionId}.db`));

  const summary: ExternalSessionSummary = {
    key: `${nodeId}:antigravity:${sessionId}`,
    nodeId,
    nodeLabel,
    tool: 'antigravity',
    sessionId,
    title,
    cwd,
    projectId: proj?.projectId,
    projectName: proj?.projectName,
    projectPosition: proj?.projectPosition,
    isPinned: ann.isPinned,
    model: fmtModel.model ?? formatModelLabel(rawModel),
    rawModel,
    reasoningEffort: fmtModel.effort,
    accessMode: ann.accessMode ?? '默认权限',
    gitBranch: readGitBranchFast(cwd),
    sourceStore: isCliStore ? 'cli' : 'app',
    diffStats,
    status: running ? 'running' : 'idle',
    messageCount: messages.length,
    artifactCount: artifacts.size,
    preview: lastChat ? redactText(lastChat.text).slice(0, 80) : undefined,
    createdAt,
    updatedAt,
  };

  return {
    session: summary,
    messages: messages.slice(-limit),
    artifacts: [...artifacts.values()],
    plan,
    hasMore: hasMore || messages.length > limit,
  };
}

/** 扫描本机全部 5 大 AI 工具会话列表（内置 3 秒轻量缓存防高频重复扫盘） */
let listCache: { ts: number; items: ExternalSessionSummary[] } | null = null;

export function listAllLocalSessions(
  nodeId: string,
  nodeLabel: string,
  opts?: { tool?: ExternalToolKind; forceRefresh?: boolean; maxPerTool?: number }
): ExternalSessionSummary[] {
  const now = Date.now();
  const maxPerTool = opts?.maxPerTool ?? 20;
  if (!opts?.forceRefresh && !opts?.tool && listCache && now - listCache.ts < 3000) {
    return listCache.items;
  }
  if (opts?.forceRefresh) {
    loadCodexProjectContext(true);
  }

  const all: ExternalSessionSummary[] = [];
  const home = homedir();

  if (!opts?.tool || opts.tool === 'dsh') {
    const files = walkFiles(join(home, '.dsh', 'sessions'), (n) => n === 'session.v4.jsonl.zstd', 4).slice(0, maxPerTool);
    for (const f of files) {
      try {
        const parsed = parseDshSession(f.path, f.mtimeMs, nodeId, nodeLabel, false);
        if (parsed) all.push(parsed.summary);
      } catch {
        // skip single corrupt session
      }
    }
  }

  if (!opts?.tool || opts.tool === 'codex') {
    // 优先读取 Codex Desktop 官方 SQLite (state_5.sqlite)，覆盖全部顶级真实会话（自动过滤子代理）
    const seenCodex = new Set<string>();
    const sqliteCodex = listCodexSqliteSessions(nodeId, nodeLabel, Math.max(maxPerTool, 45));
    for (const item of sqliteCodex) {
      seenCodex.add(item.sessionId);
      all.push(item);
    }
    // 补充扫描可能尚未入库的最新 JSONL 会话
    const files = walkFiles(join(home, '.codex', 'sessions'), (n) => n.endsWith('.jsonl'), 5).slice(0, 12);
    for (const f of files) {
      try {
        const parsed = parseCodexSession(f.path, f.mtimeMs, f.size, nodeId, nodeLabel, false);
        if (parsed && !seenCodex.has(parsed.summary.sessionId)) {
          seenCodex.add(parsed.summary.sessionId);
          all.push(parsed.summary);
        }
      } catch {
        // skip
      }
    }
  }

  if (!opts?.tool || opts.tool === 'antigravity') {
    all.push(...listAntigravitySessions(nodeId, nodeLabel, Math.max(maxPerTool, 45)));
  }

  if (!opts?.tool || opts.tool === 'claude') {
    const files = walkFiles(join(home, '.claude', 'projects'), (n) => n.endsWith('.jsonl'), 4).slice(0, maxPerTool);
    for (const f of files) {
      try {
        const parsed = parseClaudeSession(f.path, f.mtimeMs, nodeId, nodeLabel, false);
        if (parsed) all.push(parsed.summary);
      } catch {
        // skip
      }
    }
  }

  if (!opts?.tool || opts.tool === 'opencode') {
    all.push(...listOpenCodeSessions(nodeId, nodeLabel, maxPerTool));
  }

  if (!opts?.tool || opts.tool === 'workbuddy') {
    all.push(...listWorkBuddySessions(nodeId, nodeLabel, maxPerTool));
  }

  if (!opts?.tool || opts.tool === 'grok') {
    all.push(...listGrokBuildSessions(nodeId, nodeLabel, maxPerTool));
  }

  all.sort((a, b) => b.updatedAt - a.updatedAt);
  if (!opts?.tool) listCache = { ts: now, items: all };
  return all;
}

/** 读取指定工具会话的完整聊天记录与产物列表 */
export function readLocalSessionDetail(
  nodeId: string,
  nodeLabel: string,
  tool: ExternalToolKind,
  sessionId: string,
  limit = 60
): ExternalSessionDetail | null {
  const home = homedir();
  if (tool === 'antigravity') {
    return readAntigravityDetail(nodeId, nodeLabel, sessionId, limit);
  }
  if (tool === 'opencode') {
    return readOpenCodeDetail(nodeId, nodeLabel, sessionId, limit);
  }
  if (tool === 'dsh') {
    const files = walkFiles(join(home, '.dsh', 'sessions'), (n) => n === 'session.v4.jsonl.zstd', 4);
    const hit = files.find((f) => f.path.includes(sessionId));
    if (!hit) return null;
    return parseDshSession(hit.path, hit.mtimeMs, nodeId, nodeLabel, true, limit)?.detail ?? null;
  }
  if (tool === 'codex') {
    const fromSqlite = readCodexSqliteDetail(nodeId, nodeLabel, sessionId, limit);
    if (fromSqlite) return fromSqlite;
    const files = walkFiles(join(home, '.codex', 'sessions'), (n) => n.endsWith('.jsonl'), 5);
    const hit = files.find((f) => f.path.includes(sessionId));
    if (!hit) return null;
    return parseCodexSession(hit.path, hit.mtimeMs, hit.size, nodeId, nodeLabel, true, limit)?.detail ?? null;
  }
  if (tool === 'workbuddy') {
    return readWorkBuddyDetail(nodeId, nodeLabel, sessionId, limit);
  }
  if (tool === 'grok') {
    return readGrokBuildDetail(nodeId, nodeLabel, sessionId, limit);
  }
  if (tool === 'claude') {
    const files = walkFiles(join(home, '.claude', 'projects'), (n) => n.endsWith('.jsonl'), 4);
    const hit = files.find((f) => basename(f.path, '.jsonl') === sessionId || f.path.includes(sessionId));
    if (!hit) return null;
    return parseClaudeSession(hit.path, hit.mtimeMs, nodeId, nodeLabel, true, limit)?.detail ?? null;
  }
  return null;
}

/** 受控只读读取本机图片文件二进制（严格限定图片扩展名白名单与 15MB 上限，供工作台 <img> 直出） */
export function readLocalImageBinary(opts: {
  filePath: string;
  cwd?: string;
}): {
  ok: boolean;
  statusCode?: number;
  error?: string;
  path?: string;
  name?: string;
  mime?: string;
  sizeBytes?: number;
  mtimeMs?: number;
  base64?: string;
} {
  const abs = normalizeLocalFilePath(opts.filePath, opts.cwd);
  if (!abs) {
    return { ok: false, statusCode: 400, error: '图片路径无效' };
  }
  const ext = extname(abs).toLowerCase();
  const mime = IMAGE_MIME_BY_EXT[ext];
  if (!mime || !IMAGE_EXTS.has(ext)) {
    return { ok: false, statusCode: 400, error: '仅允许读取图片文件（png/jpg/webp/gif/bmp/ico/avif/svg）' };
  }
  if (BLOCKED_SECRET_FILE.test(abs)) {
    return { ok: false, statusCode: 403, error: '敏感文件禁止访问' };
  }
  if (!existsSync(abs)) {
    return { ok: false, statusCode: 404, error: '图片文件已移动或不存在' };
  }
  let st;
  try {
    st = statSync(abs);
  } catch {
    return { ok: false, statusCode: 404, error: '无法读取图片元信息' };
  }
  if (st.isDirectory()) {
    return { ok: false, statusCode: 400, error: '目标路径是目录而非图片文件' };
  }
  if (st.size > MAX_LOCAL_IMAGE_BYTES) {
    return { ok: false, statusCode: 413, error: '图片超过 15MB，请点击「打开目录」使用系统看图器查看' };
  }
  try {
    const base64 = readFileSync(abs).toString('base64');
    return {
      ok: true,
      path: abs,
      name: basename(abs),
      mime,
      sizeBytes: st.size,
      mtimeMs: st.mtimeMs,
      base64,
    };
  } catch (err) {
    return { ok: false, statusCode: 500, error: err instanceof Error ? err.message : '读取图片失败' };
  }
}

/** 预览产物文件内容 / 查看 Git 改动对比 / 在资源管理器打开所在目录 */
export function inspectLocalArtifact(opts: {
  filePath: string;
  cwd?: string;
  mode: 'content' | 'diff' | 'open_folder';
}): SessionArtifactPreview {
  const abs = normalizeLocalFilePath(opts.filePath, opts.cwd) || resolve(opts.filePath);
  const name = basename(abs);
  const kind = classifyArtifactKind(abs);

  if (!existsSync(abs)) {
    return { path: abs, name, kind, error: '文件已移动或不存在' };
  }

  if (opts.mode === 'open_folder') {
    if (process.platform === 'win32') {
      const child = spawn('explorer.exe', [`/select,${abs}`], { detached: true, stdio: 'ignore', windowsHide: false });
      child.unref();
    }
    return { path: abs, name, kind, content: '已唤起本地文件夹' };
  }

  if (BLOCKED_SECRET_FILE.test(abs)) {
    return { path: abs, name, kind, error: '安全保护：敏感凭据/私钥文件（如 .env / .pem）禁止明文预览' };
  }

  const cwd = opts.cwd && existsSync(opts.cwd) ? opts.cwd : resolve(abs, '..');
  let isGitRepo = false;
  let diff: string | undefined;
  try {
    const inside = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd,
      encoding: 'utf8',
      timeout: 1500,
      windowsHide: true,
    }).trim();
    isGitRepo = inside === 'true';
    if (isGitRepo) {
      const rel = relative(cwd, abs).replace(/\\/g, '/');
      if (rel && !rel.startsWith('..')) {
        const d1 = execFileSync('git', ['diff', 'HEAD', '--', rel], {
          cwd,
          encoding: 'utf8',
          timeout: 2500,
          windowsHide: true,
        });
        diff = d1.trim() ? redactText(d1.slice(0, 120_000)) : undefined;
      }
    }
  } catch {
    // 非 Git 仓忽略
  }

  const st = statSync(abs);
  if (kind === 'image') {
    if (st.size > MAX_LOCAL_IMAGE_BYTES) {
      return { path: abs, name, kind, isGitRepo, error: '图片超过 15MB，请点击「打开目录」直接查看' };
    }
    const ext = extname(abs).toLowerCase();
    const mime = IMAGE_MIME_BY_EXT[ext] ?? `image/${ext.slice(1)}`;
    const b64 = readFileSync(abs).toString('base64');
    return { path: abs, name, kind, isGitRepo, dataUrl: `data:${mime};base64,${b64}` };
  }

  const maxBytes = 160 * 1024;
  const truncated = st.size > maxBytes;
  let content = '';
  if (truncated) {
    const fd = openSync(abs, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      const n = readSync(fd, buf, 0, maxBytes, 0);
      content = redactText(buf.subarray(0, n).toString('utf8'));
    } finally {
      closeSync(fd);
    }
  } else {
    content = redactText(readFileSync(abs, 'utf8'));
  }

  return { path: abs, name, kind, content, diff, truncated, isGitRepo };
}

/** 按目录路径反查 Codex App-Server 官方 projects 表中的正式 projectId（如「示例项目」「协作项目」），让新/分支会话自动归入正式项目 */
export function resolveCodexOfficialProjectId(cwd?: string | null, explicitProjectId?: string | null): string | undefined {
  const dbPath = join(homedir(), '.codex', 'state_5.sqlite');
  if (!existsSync(dbPath)) return undefined;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const pRows = db.prepare('SELECT id FROM projects').all() as Array<{ id: string }>;
    const validIds = new Set(pRows.map((p) => p.id));
    if (explicitProjectId && validIds.has(explicitProjectId)) {
      return explicitProjectId;
    }
    const normCwd = normalizePathForMatch(cwd || '');
    if (!normCwd) return undefined;
    const roots = db.prepare('SELECT project_id, path FROM project_roots').all() as Array<{ project_id: string; path: string }>;
    let best: { projectId: string; len: number } | null = null;
    for (const r of roots) {
      if (!validIds.has(r.project_id)) continue;
      const nr = normalizePathForMatch(r.path || '');
      if (!nr) continue;
      if (normCwd === nr || normCwd.startsWith(`${nr}\\`)) {
        if (!best || nr.length > best.len) best = { projectId: r.project_id, len: nr.length };
      }
    }
    return best?.projectId;
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function normalizeCodexSandboxMode(raw?: string | null): 'read-only' | 'workspace-write' | 'danger-full-access' | undefined {
  if (!raw) return undefined;
  let s = raw.trim().toLowerCase();
  try {
    const parsed = JSON.parse(raw) as { type?: string };
    if (typeof parsed.type === 'string') s = parsed.type.toLowerCase();
  } catch {
    // plain string
  }
  if (s === 'disabled' || s === 'danger-full-access' || s === 'dangerfullaccess') return 'danger-full-access';
  if (s.includes('workspace')) return 'workspace-write';
  if (s.includes('read')) return 'read-only';
  return undefined;
}

function normalizeCodexApprovalPolicy(raw?: string | null): 'untrusted' | 'on-request' | 'never' | undefined {
  if (!raw) return undefined;
  const s = raw.trim().toLowerCase();
  if (s === 'never' || s === 'on-request' || s === 'untrusted') return s;
  return undefined;
}

/** 只读查询 Codex 源会话的真实模型、推理档位、官方项目 ID、权限策略、工作目录与桌面端锁定态（0 Token） */
export function readCodexThreadMeta(threadId: string): {
  rawModel?: string;
  model?: string;
  rawReasoningEffort?: string;
  reasoningEffort?: string;
  projectId?: string;
  approvalPolicy?: 'untrusted' | 'on-request' | 'never';
  sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access';
  cwd?: string;
  title?: string;
  writerLocked: boolean;
} | null {
  if (!threadId) return null;
  const dbPath = join(homedir(), '.codex', 'state_5.sqlite');
  if (!existsSync(dbPath)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db
      .prepare(
        'SELECT id, name, title, cwd, project_id, model, reasoning_effort, approval_mode, sandbox_policy, rollout_path, first_user_message FROM threads WHERE id = ?'
      )
      .get(threadId) as
      | {
          id: string;
          name?: string | null;
          title?: string | null;
          cwd?: string | null;
          project_id?: string | null;
          model?: string | null;
          reasoning_effort?: string | null;
          approval_mode?: string | null;
          sandbox_policy?: string | null;
          rollout_path?: string | null;
          first_user_message?: string | null;
        }
      | undefined;
    if (!row) return null;
    const rawModel = row.model?.trim() || undefined;
    const rawEffort = row.reasoning_effort?.trim() || undefined;
    const cwd = row.cwd ? stripWinExtendedPrefix(row.cwd) : undefined;
    const title = cleanTitle(row.name || row.title || row.first_user_message || '', `Codex 会话 ${threadId.slice(-6)}`);
    const projectId = resolveCodexOfficialProjectId(cwd, row.project_id);
    const appliedAccess = readCodexAppliedAccess(row.rollout_path);
    const sqliteSandboxMode = normalizeCodexSandboxMode(row.sandbox_policy);
    const sqliteApprovalPolicy = normalizeCodexApprovalPolicy(row.approval_mode);
    return {
      rawModel,
      model: formatModelLabel(rawModel),
      rawReasoningEffort: rawEffort,
      reasoningEffort: formatEffortLabel(rawEffort),
      projectId,
      approvalPolicy: appliedAccess ? appliedAccess.approvalPolicy : !sqliteSandboxMode && sqliteApprovalPolicy === 'never' ? undefined : sqliteApprovalPolicy,
      sandboxMode: appliedAccess ? appliedAccess.sandboxMode : sqliteSandboxMode,
      cwd,
      title,
      writerLocked: isCodexWriterLocked(threadId),
    };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

/** 只读查询 Antigravity 源会话的原始 CLI 模型 ID、原生项目 ID、工作目录与是否属于 CLI 原生会话（0 Token） */
export function readAntigravitySourceMeta(sessionId: string): {
  rawModel?: string;
  model?: string;
  reasoningEffort?: string;
  projectId?: string;
  cwd?: string;
  title?: string;
  isCliNative: boolean;
} | null {
  if (!sessionId) return null;
  const baseDirs = getAntigravityBaseDirs();
  if (baseDirs.length === 0) return null;
  const projectCtx = loadCodexProjectContext();
  const cliConvDb = join(homedir(), '.gemini', 'antigravity-cli', 'conversations', `${sessionId}.db`);
  const isCliNative = existsSync(cliConvDb);

  let matchedBaseDir = '';
  let dbRow:
    | {
        title?: string;
        preview?: string;
        workspace_uris?: string;
        project_id?: string;
      }
    | undefined;

  for (const baseDir of baseDirs) {
    const dbPath = join(baseDir, 'conversation_summaries.db');
    if (existsSync(dbPath)) {
      let db: DatabaseSync | null = null;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        const row = db
          .prepare('SELECT title, preview, workspace_uris, project_id FROM conversation_summaries WHERE conversation_id = ?')
          .get(sessionId) as typeof dbRow;
        if (row) {
          dbRow = row;
          matchedBaseDir = baseDir;
          break;
        }
      } catch {
        // ignore
      } finally {
        try {
          db?.close();
        } catch {
          // ignore
        }
      }
    }
    if (!matchedBaseDir && existsSync(join(baseDir, 'brain', sessionId))) {
      matchedBaseDir = baseDir;
    }
  }

  if (!matchedBaseDir && !isCliNative) return null;

  const freshestBrain = findFreshestAntigravityBrainDir(baseDirs, sessionId);
  const meta = freshestBrain ? probeAntigravityTranscriptMeta(freshestBrain.brainDir) : {};
  const ann = matchedBaseDir ? readAntigravityAnnotation(matchedBaseDir, sessionId) : {};
  const cwd = parseAntigravityWorkspaceCwd(dbRow?.workspace_uris, dbRow?.project_id, projectCtx);

  // 解析原生 Antigravity project_id（必须是 ~/.gemini/config/projects/*.json 认可的 ID，跳过 default-cli-project/outside-of-project）
  let nativeProjectId: string | undefined;
  const rawPid = (dbRow?.project_id ?? '').trim();
  if (rawPid && rawPid !== 'outside-of-project' && rawPid !== 'default-cli-project') {
    nativeProjectId = rawPid;
  } else if (cwd) {
    const norm = normalizePathForMatch(cwd);
    for (const [normRoot, pid] of projectCtx.agyProjectIdByNormRoot.entries()) {
      if (norm === normRoot || norm.startsWith(`${normRoot}\\`)) {
        nativeProjectId = pid;
        break;
      }
    }
  }

  const title = cleanTitle(ann.title || dbRow?.title || meta.firstUserText || dbRow?.preview || '', `Antigravity 会话 ${sessionId.slice(0, 8)}`);
  return {
    rawModel: meta.rawModel,
    model: meta.model,
    reasoningEffort: meta.effort,
    projectId: nativeProjectId,
    cwd: cwd || undefined,
    title,
    isCliNative,
  };
}

/** 回合结束后从 Antigravity CLI/桌面 transcript.jsonl 末尾提取最近一轮完整思考内容与真实模型 ID（0 Token） */
export function readAntigravityLatestThinking(sessionId: string): { thoughts?: string; rawModel?: string } {
  if (!sessionId) return {};
  const cliBase = join(homedir(), '.gemini', 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl');
  const appBase = join(homedir(), '.gemini', 'antigravity', 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl');
  const logPath = existsSync(cliBase) ? cliBase : existsSync(appBase) ? appBase : '';
  if (!logPath) return {};
  try {
    const st = statSync(logPath);
    if (st.size <= 0) return {};
    const tail = readTailLines(logPath, st.size, 256 * 1024);
    const thoughtsParts: string[] = [];
    let rawModel: string | undefined;
    // 从末尾往回找直到最近一次 USER_INPUT，把该轮所有 PLANNER_RESPONSE.thinking 收集起来
    const reversed: Array<{ thinking?: string; model?: string }> = [];
    for (let i = tail.lines.length - 1; i >= 0; i--) {
      const line = tail.lines[i]!;
      if (!line.startsWith('{')) continue;
      let rec: Record<string, unknown>;
      try {
        rec = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (rec.type === 'USER_INPUT') break;
      if (rec.type === 'PLANNER_RESPONSE') {
        const th = typeof rec.thinking === 'string' && rec.thinking.trim() ? rec.thinking.trim() : undefined;
        const md = typeof rec.model === 'string' && rec.model.trim() ? rec.model.trim() : undefined;
        if (th || md) reversed.push({ thinking: th, model: md });
      }
    }
    reversed.reverse();
    for (const item of reversed) {
      if (item.model) rawModel = item.model;
      if (item.thinking) thoughtsParts.push(item.thinking);
    }
    return {
      thoughts: thoughtsParts.length > 0 ? thoughtsParts.join('\n\n') : undefined,
      rawModel,
    };
  } catch {
    return {};
  }
}

/* ==================== 6. WorkBuddy 本地会话扫描、详情解析与元数据读取（0 Token 只读） ==================== */

function getWorkBuddyDataDir(): string {
  const override = process.env.WORKBUDDY_CONFIG_DIR?.trim();
  return override || join(homedir(), '.workbuddy');
}

function formatWorkBuddyAccessMode(raw?: string | null): string | undefined {
  const s = (raw ?? '').trim().toLowerCase();
  if (!s) return undefined;
  if (s === 'fullaccess' || s === 'bypasspermissions') return '完全访问';
  if (s === 'acceptedits') return '自动编辑';
  if (s === 'plan') return '计划模式';
  if (s === 'dontask') return '免询问';
  if (s === 'auto') return '自动权限';
  if (s === 'default') return '默认权限';
  return raw?.trim();
}

function findWorkBuddyJsonlMap(wbDir: string): Map<string, { path: string; mtimeMs: number; size: number }> {
  const map = new Map<string, { path: string; mtimeMs: number; size: number }>();
  const projRoot = join(wbDir, 'projects');
  if (!existsSync(projRoot)) return map;
  const files = walkFiles(projRoot, (n) => n.endsWith('.jsonl'), 3);
  for (const f of files) {
    const sid = basename(f.path, '.jsonl');
    if (!sid) continue;
    const prev = map.get(sid);
    if (!prev || f.mtimeMs > prev.mtimeMs) map.set(sid, f);
  }
  return map;
}

function readWorkBuddyActiveInteractiveSessions(wbDir: string): Set<string> {
  const active = new Set<string>();
  const sessDir = join(wbDir, 'sessions');
  if (!existsSync(sessDir)) return active;
  const now = Date.now();
  try {
    for (const fn of readdirSync(sessDir)) {
      if (!fn.endsWith('.json')) continue;
      try {
        const obj = JSON.parse(readFileSync(join(sessDir, fn), 'utf8')) as {
          kind?: string;
          sessionId?: string;
          lastHeartbeat?: number;
          updatedAt?: number;
        };
        if (obj.kind === 'interactive' && typeof obj.sessionId === 'string' && obj.sessionId) {
          const ts = Number(obj.updatedAt ?? obj.lastHeartbeat ?? 0);
          if (ts > 0 && now - ts < 10 * 60_000) active.add(obj.sessionId);
        }
      } catch {
        // ignore single malformed session heartbeat
      }
    }
  } catch {
    // ignore
  }
  return active;
}

function extractWorkBuddyReasoningText(rec: Record<string, unknown>): string {
  const parts: string[] = [];
  const collect = (arr: unknown) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      const it = item as Record<string, unknown>;
      if (typeof it.text === 'string' && it.text.trim()) parts.push(it.text.trim());
      else if (typeof it.thinking === 'string' && it.thinking.trim()) parts.push(it.thinking.trim());
    }
  };
  collect(rec.rawContent);
  collect(rec.content);
  return parts.join('\n').trim();
}

function parseWorkBuddyJsonl(
  filePath: string,
  size: number,
  cwdFallback: string,
  mtimeMs: number,
  includeDetails: boolean
): {
  sessionId: string;
  cwd: string;
  aiTitle?: string;
  rawModel?: string;
  modelName?: string;
  createdAt: number;
  updatedAt: number;
  messages: ExternalChatMessage[];
  artifacts: Map<string, SessionArtifactItem>;
  hasMore: boolean;
} {
  const maxWindow = includeDetails ? 12 * 1024 * 1024 : 256 * 1024;
  const tail = readTailLines(filePath, size, maxWindow);
  const sessionId = basename(filePath, '.jsonl');
  let cwd = cwdFallback;
  let aiTitle: string | undefined;
  let rawModel: string | undefined;
  let modelName: string | undefined;
  let createdAt = mtimeMs;
  let updatedAt = mtimeMs;

  const messages: ExternalChatMessage[] = [];
  const artifacts = new Map<string, SessionArtifactItem>();
  let pendingThoughts: string[] = [];
  let pendingTools: ExternalChatToolItem[] = [];
  const toolByCallId = new Map<string, ExternalChatToolItem>();

  const flushPendingAssistantIfNeeded = (ts: number) => {
    if (pendingThoughts.length === 0 && pendingTools.length === 0) return;
    const last = messages[messages.length - 1];
    if (last && last.role === 'assistant') {
      if (pendingThoughts.length > 0) {
        last.thoughts = [last.thoughts, ...pendingThoughts].filter(Boolean).join('\n\n');
      }
      if (pendingTools.length > 0) {
        last.tools = [...(last.tools ?? []), ...pendingTools];
      }
    } else {
      messages.push({
        id: `wb_act_${messages.length}`,
        role: 'assistant',
        kind: pendingTools.length > 0 ? 'activity' : 'chat',
        text: pendingTools.length > 0 ? '（已执行工具调用）' : '（深度思考）',
        thoughts: pendingThoughts.length > 0 ? pendingThoughts.join('\n\n') : undefined,
        tools: pendingTools.length > 0 ? [...pendingTools] : undefined,
        ts,
      });
    }
    pendingThoughts = [];
    pendingTools = [];
  };

  for (const line of tail.lines) {
    if (!line.startsWith('{')) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const rawTs = rec.timestamp;
    const ts =
      typeof rawTs === 'number' && Number.isFinite(rawTs)
        ? rawTs
        : typeof rawTs === 'string'
          ? Date.parse(rawTs) || mtimeMs
          : mtimeMs;
    if (ts > 0 && ts < createdAt) createdAt = ts;
    if (ts > updatedAt) updatedAt = ts;
    if (typeof rec.cwd === 'string' && rec.cwd.trim() && !cwd) cwd = rec.cwd.trim();

    const pd = (rec.providerData as Record<string, unknown> | undefined) ?? undefined;
    if (pd) {
      if (typeof pd.requestModelId === 'string' && pd.requestModelId.trim()) rawModel = pd.requestModelId.trim();
      else if (typeof pd.model === 'string' && pd.model.trim()) rawModel = pd.model.trim();
      if (typeof pd.requestModelName === 'string' && pd.requestModelName.trim()) modelName = pd.requestModelName.trim();
    }

    const type = String(rec.type ?? '');
    if (type === 'ai-title' && typeof rec.aiTitle === 'string' && rec.aiTitle.trim()) {
      aiTitle = rec.aiTitle.trim();
      continue;
    }

    if (type === 'reasoning') {
      const th = extractWorkBuddyReasoningText(rec);
      if (th) pendingThoughts.push(th);
      continue;
    }

    if (type === 'function_call') {
      const callId = typeof rec.callId === 'string' ? rec.callId : '';
      const name = String(rec.name ?? 'tool');
      let parsedArgs: unknown = rec.arguments;
      if (typeof rec.arguments === 'string') {
        try {
          parsedArgs = JSON.parse(rec.arguments);
        } catch {
          parsedArgs = rec.arguments;
        }
      }
      collectPathCandidates(parsedArgs, cwd, artifacts);
      const displayArgs =
        typeof pd?.argumentsDisplayText === 'string' && pd.argumentsDisplayText.trim()
          ? pd.argumentsDisplayText.trim()
          : typeof rec.arguments === 'string'
            ? rec.arguments
            : JSON.stringify(parsedArgs ?? {});
      const low = name.toLowerCase();
      const kind: ExternalChatToolItem['kind'] =
        low.includes('bash') || low.includes('powershell') || low.includes('command')
          ? 'command'
          : low.includes('edit') || low.includes('write')
            ? 'file_change'
            : low.startsWith('mcp__')
              ? 'mcp'
              : low.includes('agent')
                ? 'subagent'
                : 'tool';
      const item: ExternalChatToolItem = {
        name,
        kind,
        summary: redactText(displayArgs).slice(0, 140) || name,
        ok: true,
      };
      pendingTools.push(item);
      if (callId) toolByCallId.set(callId, item);
      continue;
    }

    if (type === 'function_call_result') {
      const callId = typeof rec.callId === 'string' ? rec.callId : '';
      const hit = callId ? toolByCallId.get(callId) : undefined;
      if (hit) {
        const st = String(rec.status ?? '').toLowerCase();
        if (st === 'failed' || st === 'error') hit.ok = false;
        const outObj = rec.output as { text?: string } | string | undefined;
        const outText = typeof outObj === 'string' ? outObj : typeof outObj?.text === 'string' ? outObj.text : '';
        if (outText) hit.detail = redactText(outText).slice(0, 400);
      }
      continue;
    }

    if (type === 'message') {
      const role = rec.role === 'user' ? 'user' : rec.role === 'assistant' ? 'assistant' : null;
      if (!role) continue;
      const { text, thoughts } = extractTextFromContentParts(rec.content);
      if (role === 'user') {
        flushPendingAssistantIfNeeded(ts);
        if (!text) continue;
        const { cleanText, sourceLabel } = classifyUserPromptSource(text, 'WorkBuddy 发送');
        if (!cleanText) continue;
        messages.push({
          id: String(rec.id ?? `wb_u_${messages.length}`),
          role: 'user',
          sourceLabel,
          text: cleanText,
          ts,
        });
      } else {
        const mergedThoughts = [...pendingThoughts, thoughts].filter(Boolean).join('\n\n') || undefined;
        const mergedTools = pendingTools.length > 0 ? [...pendingTools] : undefined;
        pendingThoughts = [];
        pendingTools = [];
        if (!text && !mergedThoughts && !mergedTools) continue;
        messages.push({
          id: String(rec.id ?? `wb_a_${messages.length}`),
          role: 'assistant',
          text: text || (mergedTools ? '（已执行工具调用）' : '（深度思考）'),
          thoughts: mergedThoughts,
          tools: mergedTools,
          ts,
        });
      }
    }
  }

  flushPendingAssistantIfNeeded(updatedAt);

  return {
    sessionId,
    cwd,
    aiTitle,
    rawModel,
    modelName,
    createdAt,
    updatedAt,
    messages,
    artifacts,
    hasMore: tail.truncatedHead,
  };
}

function listWorkBuddySessions(nodeId: string, nodeLabel: string, maxItems: number): ExternalSessionSummary[] {
  const wbDir = getWorkBuddyDataDir();
  if (!existsSync(wbDir)) return [];

  const projectCtx = loadCodexProjectContext();
  const jsonlMap = findWorkBuddyJsonlMap(wbDir);
  const activeInteractive = readWorkBuddyActiveInteractiveSessions(wbDir);
  const seen = new Set<string>();
  const out: ExternalSessionSummary[] = [];

  const dbPath = join(wbDir, 'workbuddy.db');
  if (existsSync(dbPath)) {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const rows = db
        .prepare(
          `SELECT id, cwd, title, custom_title, status, created_at, updated_at, last_activity_at,
                  model, permission_mode, thought_level
           FROM sessions
           WHERE deleted_at IS NULL
           ORDER BY COALESCE(last_activity_at, updated_at, created_at) DESC
           LIMIT ?`
        )
        .all(Math.max(maxItems, 30)) as Array<{
        id: string;
        cwd?: string | null;
        title?: string | null;
        custom_title?: string | null;
        status?: string | null;
        created_at?: number | null;
        updated_at?: number | null;
        last_activity_at?: number | null;
        model?: string | null;
        permission_mode?: string | null;
        thought_level?: string | null;
      }>;

      for (const r of rows) {
        const sid = (r.id || '').trim();
        if (!sid || seen.has(sid)) continue;
        seen.add(sid);

        const cwd = stripWinExtendedPrefix((r.cwd || '').replace(/\//g, '\\'));
        const jf = jsonlMap.get(sid);
        const parsed = jf ? parseWorkBuddyJsonl(jf.path, jf.size, cwd, jf.mtimeMs, false) : null;
        const proj = resolveProjectByCwd(projectCtx, parsed?.cwd || cwd);

        const rawModel = parsed?.rawModel || r.model?.trim() || undefined;
        const displayModel = parsed?.modelName || formatModelLabel(rawModel) || rawModel;
        const firstUser = parsed?.messages.find((m) => m.role === 'user')?.text ?? '';
        const lastChat = parsed ? [...parsed.messages].reverse().find((m) => m.kind !== 'activity') : undefined;
        const title = cleanTitle(
          r.custom_title || r.title || parsed?.aiTitle || firstUser || '',
          `WorkBuddy 会话 ${sid.slice(0, 8)}`,
          sid
        );
        const updatedAt = Math.max(
          Number(r.last_activity_at ?? 0),
          Number(r.updated_at ?? 0),
          parsed?.updatedAt ?? 0
        ) || Date.now();
        const createdAt = Number(r.created_at ?? 0) || parsed?.createdAt || updatedAt;
        const isRunning =
          (String(r.status ?? '').toLowerCase() === 'running' || activeInteractive.has(sid)) &&
          Date.now() - updatedAt < 10 * 60_000;

        out.push({
          key: `${nodeId}:workbuddy:${sid}`,
          nodeId,
          nodeLabel,
          tool: 'workbuddy',
          sessionId: sid,
          title,
          cwd: parsed?.cwd || cwd,
          projectId: proj?.projectId,
          projectName: proj?.projectName,
          projectPosition: proj?.projectPosition,
          model: displayModel,
          rawModel,
          reasoningEffort: formatEffortLabel(r.thought_level),
          accessMode: formatWorkBuddyAccessMode(r.permission_mode) ?? 'WorkBuddy 默认',
          gitBranch: readGitBranchFast(parsed?.cwd || cwd),
          sourceStore: 'app',
          status: isRunning ? 'running' : 'idle',
          messageCount: parsed ? Math.max(1, parsed.messages.length) : 1,
          artifactCount: parsed?.artifacts.size ?? 0,
          preview: lastChat ? redactText(lastChat.text).slice(0, 80) : undefined,
          createdAt,
          updatedAt,
        });
      }
    } catch {
      // ignore sqlite read error, fallback to jsonl scan
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  // 补充扫描 CLI 新建或尚未写入 workbuddy.db 的 JSONL 会话
  for (const [sid, jf] of jsonlMap.entries()) {
    if (seen.has(sid)) continue;
    try {
      const parsed = parseWorkBuddyJsonl(jf.path, jf.size, '', jf.mtimeMs, false);
      if (parsed.messages.length === 0) continue;
      seen.add(sid);
      const proj = resolveProjectByCwd(projectCtx, parsed.cwd);
      const firstUser = parsed.messages.find((m) => m.role === 'user')?.text ?? '';
      const lastChat = [...parsed.messages].reverse().find((m) => m.kind !== 'activity');
      out.push({
        key: `${nodeId}:workbuddy:${sid}`,
        nodeId,
        nodeLabel,
        tool: 'workbuddy',
        sessionId: sid,
        title: cleanTitle(parsed.aiTitle || firstUser || '', `WorkBuddy 会话 ${sid.slice(0, 8)}`, sid),
        cwd: parsed.cwd,
        projectId: proj?.projectId,
        projectName: proj?.projectName,
        projectPosition: proj?.projectPosition,
        model: parsed.modelName || formatModelLabel(parsed.rawModel) || parsed.rawModel,
        rawModel: parsed.rawModel,
        accessMode: 'WorkBuddy CLI',
        gitBranch: readGitBranchFast(parsed.cwd),
        sourceStore: 'cli',
        status: 'idle',
        messageCount: parsed.messages.length,
        artifactCount: parsed.artifacts.size,
        preview: lastChat ? redactText(lastChat.text).slice(0, 80) : undefined,
        createdAt: parsed.createdAt,
        updatedAt: parsed.updatedAt,
      });
    } catch {
      // skip corrupt jsonl
    }
  }

  return out.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, maxItems);
}

function readWorkBuddyDetail(
  nodeId: string,
  nodeLabel: string,
  sessionId: string,
  limit = 60
): ExternalSessionDetail | null {
  const wbDir = getWorkBuddyDataDir();
  if (!existsSync(wbDir)) return null;

  const projectCtx = loadCodexProjectContext();
  const jsonlMap = findWorkBuddyJsonlMap(wbDir);
  const jf = jsonlMap.get(sessionId);

  let dbRow:
    | {
        id: string;
        cwd?: string | null;
        title?: string | null;
        custom_title?: string | null;
        status?: string | null;
        created_at?: number | null;
        updated_at?: number | null;
        last_activity_at?: number | null;
        model?: string | null;
        permission_mode?: string | null;
        thought_level?: string | null;
      }
    | undefined;

  const dbPath = join(wbDir, 'workbuddy.db');
  if (existsSync(dbPath)) {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      dbRow = db
        .prepare(
          `SELECT id, cwd, title, custom_title, status, created_at, updated_at, last_activity_at,
                  model, permission_mode, thought_level
           FROM sessions WHERE id = ?`
        )
        .get(sessionId) as typeof dbRow;
    } catch {
      // ignore
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  if (!dbRow && !jf) return null;

  const baseCwd = stripWinExtendedPrefix((dbRow?.cwd || '').replace(/\//g, '\\'));
  const parsed = jf ? parseWorkBuddyJsonl(jf.path, jf.size, baseCwd, jf.mtimeMs, true) : null;
  const cwd = parsed?.cwd || baseCwd;
  const proj = resolveProjectByCwd(projectCtx, cwd);
  const artifacts = parsed?.artifacts ?? new Map<string, SessionArtifactItem>();
  appendGitDirtyArtifacts(cwd, artifacts);
  const diffStats = computeGitDiffStats(cwd);
  const messages = parsed?.messages ?? [];
  const rawModel = parsed?.rawModel || dbRow?.model?.trim() || undefined;
  const displayModel = parsed?.modelName || formatModelLabel(rawModel) || rawModel;
  const firstUser = messages.find((m) => m.role === 'user')?.text ?? '';
  const lastChat = [...messages].reverse().find((m) => m.kind !== 'activity');
  const updatedAt = Math.max(
    Number(dbRow?.last_activity_at ?? 0),
    Number(dbRow?.updated_at ?? 0),
    parsed?.updatedAt ?? 0
  ) || Date.now();
  const createdAt = Number(dbRow?.created_at ?? 0) || parsed?.createdAt || updatedAt;

  const summary: ExternalSessionSummary = {
    key: `${nodeId}:workbuddy:${sessionId}`,
    nodeId,
    nodeLabel,
    tool: 'workbuddy',
    sessionId,
    title: cleanTitle(
      dbRow?.custom_title || dbRow?.title || parsed?.aiTitle || firstUser || '',
      `WorkBuddy 会话 ${sessionId.slice(0, 8)}`,
      sessionId
    ),
    cwd,
    projectId: proj?.projectId,
    projectName: proj?.projectName,
    projectPosition: proj?.projectPosition,
    model: displayModel,
    rawModel,
    reasoningEffort: formatEffortLabel(dbRow?.thought_level),
    accessMode: formatWorkBuddyAccessMode(dbRow?.permission_mode) ?? (dbRow ? 'WorkBuddy 默认' : 'WorkBuddy CLI'),
    gitBranch: readGitBranchFast(cwd),
    sourceStore: dbRow ? 'app' : 'cli',
    diffStats,
    status: String(dbRow?.status ?? '').toLowerCase() === 'running' && Date.now() - updatedAt < 10 * 60_000 ? 'running' : 'idle',
    messageCount: messages.length,
    artifactCount: artifacts.size,
    preview: lastChat ? redactText(lastChat.text).slice(0, 80) : undefined,
    createdAt,
    updatedAt,
  };

  return {
    session: summary,
    messages: messages.slice(-limit),
    artifacts: [...artifacts.values()],
    hasMore: Boolean(parsed?.hasMore) || messages.length > limit,
  };
}

/** 只读查询 WorkBuddy 源会话的真实模型、工作目录、权限模式与标题（0 Token） */
export function readWorkBuddySourceMeta(sessionId: string): {
  rawModel?: string;
  model?: string;
  cwd?: string;
  title?: string;
  permissionMode?: string;
  isDesktopApp: boolean;
} | null {
  if (!sessionId) return null;
  const detail = readWorkBuddyDetail('local', 'local', sessionId, 4);
  if (!detail) return null;
  return {
    rawModel: detail.session.rawModel,
    model: detail.session.model,
    cwd: detail.session.cwd || undefined,
    title: detail.session.title,
    permissionMode: detail.session.accessMode,
    isDesktopApp: detail.session.sourceStore === 'app',
  };
}

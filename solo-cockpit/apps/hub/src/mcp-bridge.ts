#!/usr/bin/env node
/**
 * solo-cockpit Stdio MCP 桥（专为 DeepSeek Harness `.dsh` / Hermes / Antigravity / Claude Code / Codex 打造）
 * 特性：
 * 1. 兼容标准 MCP 生命周期（initialize / ping / tools/list / tools/call / resources/list / prompts/list）；
 * 2. 若目标为本机 127.0.0.1:3721 且 Hub 尚未启动，首次调用工具时自动静默后台拉起 Hub + 本机 Runner（免每次手动先开黑框）；
 * 3. 自动读取本机引导凭据，跨机连云中转时用 COCKPIT_HUB_URL + COCKPIT_MCP_TOKEN 覆盖；
 * 4. 仅暴露 12 个编排/查询/双 AI 互聊工具，严禁审批/改预算/合并越权。
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { TOOL_CORE_DEFINITIONS, randomId } from '@cockpit/contracts';

const projectRoot = resolve(import.meta.dirname, '..', '..', '..');
const defaultDataDir = resolve(process.env.COCKPIT_DATA_DIR ?? join(projectRoot, '.cockpit-data', 'hub'));

function loadHubConfig(): { hubUrl: string; mcpToken: string; isLocalDefault: boolean } {
  let hubUrl = (process.env.COCKPIT_HUB_URL ?? '').trim();
  let mcpToken = (process.env.COCKPIT_MCP_TOKEN ?? '').trim();
  const isLocalDefault = !hubUrl || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/i.test(hubUrl);

  if (!mcpToken) {
    const credPath = join(defaultDataDir, 'bootstrap', 'local-credentials.json');
    if (existsSync(credPath)) {
      try {
        const creds = JSON.parse(readFileSync(credPath, 'utf8')) as { hubUrl?: string; mcpToken?: string };
        if (!hubUrl && creds.hubUrl) hubUrl = creds.hubUrl;
        if (creds.mcpToken) mcpToken = creds.mcpToken;
      } catch {
        // ignore
      }
    }
  }
  return { hubUrl: (hubUrl || 'http://127.0.0.1:3721').replace(/\/$/, ''), mcpToken, isLocalDefault };
}

async function isHubAlive(hubUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${hubUrl}/api/health`, { signal: AbortSignal.timeout(1200) });
    return res.ok;
  } catch {
    return false;
  }
}

/** 本机模式下若 Hub 尚未启动，自动静默拉起 Hub + 本地 Runner 并等待就绪 */
async function ensureLocalHubReady(): Promise<{ hubUrl: string; mcpToken: string }> {
  let cfg = loadHubConfig();
  if (await isHubAlive(cfg.hubUrl)) {
    return { hubUrl: cfg.hubUrl, mcpToken: cfg.mcpToken };
  }
  if (!cfg.isLocalDefault) {
    throw new Error(`无法连接远端中转 Hub (${cfg.hubUrl})，请确认云服务器 Hub 与私网在线`);
  }

  const startScript = join(projectRoot, 'scripts', 'start-local.mjs');
  if (!existsSync(startScript)) {
    throw new Error(`未找到启动脚本: ${startScript}`);
  }
  const child = spawn(process.execPath, [startScript, '--no-open'], {
    cwd: projectRoot,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, COCKPIT_DATA_DIR: defaultDataDir },
  });
  child.unref();

  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    cfg = loadHubConfig();
    if (cfg.mcpToken && (await isHubAlive(cfg.hubUrl))) {
      // 等待本机 node-runner 完成本机 CLI 探测并真实连上（最多等 15 秒，一上线立即放行）
      for (let j = 0; j < 60; j++) {
        try {
          const snapRes = await fetch(`${cfg.hubUrl}/api/snapshot`, {
            headers: { Authorization: `Bearer ${cfg.mcpToken}` },
            signal: AbortSignal.timeout(1500),
          });
          if (snapRes.ok) {
            const snap = (await snapRes.json()) as { nodes?: Array<{ status?: string }> };
            if (Array.isArray(snap.nodes) && snap.nodes.some((n) => n.status === 'online')) break;
          }
        } catch {
          // wait
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      return { hubUrl: cfg.hubUrl, mcpToken: cfg.mcpToken };
    }
  }
  throw new Error('自动拉起本机 solo-cockpit Hub 超时，请尝试手动双击「双击启动-solo-cockpit.bat」');
}

function send(obj: unknown): void {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

async function hubFetch(path: string, init?: RequestInit): Promise<unknown> {
  const { hubUrl, mcpToken } = await ensureLocalHubReady();
  if (!mcpToken) throw new Error('未找到 MCP 凭据，请先启动 solo-cockpit Hub 或设置 COCKPIT_MCP_TOKEN');
  const res = await fetch(`${hubUrl}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${mcpToken}`,
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    throw new Error(`Hub 返回 ${res.status}: ${JSON.stringify(json)}`);
  }
  return json;
}

async function dispatchTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  const { hubUrl } = loadHubConfig();
  switch (name) {
    case 'list_nodes_and_engines': {
      const snap = (await hubFetch('/api/snapshot')) as {
        nodes: Array<{ nodeId: string; label: string; status: string; profiles?: Array<{ profileId: string; label: string }> }>;
        budgets: unknown;
        rooms: Array<{ roomId: string; topic: string; status: string; currentRound: number; maxRounds: number }>;
        approvals: Array<{ status?: string }>;
      };
      const pendingApprovals = Array.isArray(snap.approvals) ? snap.approvals.filter((a) => a.status === 'pending').length : 0;
      const nodesBrief = (Array.isArray(snap.nodes) ? snap.nodes : []).map((n) => ({
        nodeId: n.nodeId,
        label: n.label,
        status: n.status,
        engines: (n.profiles ?? []).map((p) => p.profileId),
      }));
      const activeGroups = (Array.isArray(snap.rooms) ? snap.rooms : [])
        .filter((r) => r.status === 'active' || r.status === 'paused')
        .map((r) => ({ roomId: r.roomId, topic: r.topic, status: r.status, round: `${r.currentRound}/${r.maxRounds}` }));
      return {
        dashboardUrl: hubUrl,
        nodes: nodesBrief,
        pendingApprovals,
        activeGroups,
      };
    }
    case 'read_worker_summary':
      return hubFetch(`/api/tasks/${encodeURIComponent(String(args.taskId))}/summary`);
    case 'read_diff_hunk':
      return hubFetch(
        `/api/artifacts/${encodeURIComponent(String(args.artifactId))}?startLine=${Number(args.startLine ?? 1)}&endLine=${Number(args.endLine ?? 120)}`
      );
    case 'start_ai_dialogue': {
      const res = (await hubFetch('/api/commands', {
        method: 'POST',
        body: JSON.stringify({ commandId: randomId('mcp', 8), kind: 'room.auto_chat', targetId: 'new_room', payload: args }),
      })) as Record<string, unknown>;
      return { ...res, dashboardUrl: hubUrl, hint: '已启动自动互聊，可用 get_dialogue_transcript 查进度与结论，或在 dashboardUrl 实时围观' };
    }
    case 'get_dialogue_transcript': {
      const rawRef = String(args.roomId ?? '').trim();
      const [ridRaw, tidRaw] = rawRef.includes('#') ? rawRef.split('#', 2) : [rawRef, ''];
      const rid = (ridRaw ?? rawRef).trim();
      const tid = (tidRaw ?? '').trim();
      const qs = tid ? `?turnId=${encodeURIComponent(tid)}` : '';
      return hubFetch(`/api/rooms/${encodeURIComponent(rid)}${qs}`);
    }
    case 'propose_room_transfer': {
      const rawRef = String(args.roomId ?? '').trim();
      const [ridRaw, tidFromRoom] = rawRef.includes('#') ? rawRef.split('#', 2) : [rawRef, ''];
      const rid = (ridRaw ?? rawRef).trim();
      const payload = {
        ...args,
        refTurnId: args.refTurnId ? String(args.refTurnId) : tidFromRoom?.trim() || undefined,
      };
      return hubFetch(`/api/rooms/${encodeURIComponent(rid)}/transfers`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    }
    case 'propose_plan':
      return hubFetch('/api/commands', {
        method: 'POST',
        body: JSON.stringify({ commandId: randomId('mcp', 8), kind: 'plan.propose', targetId: 'new_plan', payload: args }),
      });
    case 'spawn_task': {
      const res = (await hubFetch('/api/commands', {
        method: 'POST',
        body: JSON.stringify({ commandId: randomId('mcp', 8), kind: 'task.spawn', targetId: 'new_task', payload: args }),
      })) as Record<string, unknown>;
      return { ...res, dashboardUrl: hubUrl };
    }
    case 'send_or_steer':
      return hubFetch('/api/commands', {
        method: 'POST',
        body: JSON.stringify({ commandId: randomId('mcp', 8), kind: 'run.steer', targetId: String(args.taskId), payload: args }),
      });
    case 'open_dialogue_room':
      return hubFetch('/api/commands', {
        method: 'POST',
        body: JSON.stringify({ commandId: randomId('mcp', 8), kind: 'room.open', targetId: 'new_room', payload: args }),
      });
    case 'room_intervene':
      return hubFetch('/api/commands', {
        method: 'POST',
        body: JSON.stringify({ commandId: randomId('mcp', 8), kind: 'room.intervene', targetId: String(args.roomId), payload: args }),
      });
    case 'handoff_task':
      return hubFetch('/api/commands', {
        method: 'POST',
        body: JSON.stringify({ commandId: randomId('mcp', 8), kind: 'task.handoff', targetId: String(args.taskId), payload: args }),
      });
    case 'stop_or_verify':
      return hubFetch('/api/commands', {
        method: 'POST',
        body: JSON.stringify({
          commandId: randomId('mcp', 8),
          kind: args.action === 'verify' ? 'task.verify' : 'run.cancel',
          targetId: String(args.taskId),
          payload: args,
        }),
      });
    case 'list_all_sessions': {
      const qs = new URLSearchParams();
      if (args.nodeId) qs.set('nodeId', String(args.nodeId));
      if (args.tool) qs.set('tool', String(args.tool));
      const raw = (await hubFetch(`/api/sessions${qs.toString() ? `?${qs.toString()}` : ''}`)) as {
        items?: Array<{
          key: string;
          nodeId: string;
          nodeLabel: string;
          tool: string;
          sessionId: string;
          title: string;
          projectName?: string;
          model?: string;
          reasoningEffort?: string;
          accessMode?: string;
          status: string;
          updatedAt: number;
        }>;
        onlineNodeIds?: string[];
      };
      const allItems = Array.isArray(raw.items) ? raw.items : [];
      const includeAll = Boolean(args.includeAll);
      const limit = Math.min(50, Math.max(1, Number(args.limit ?? 12) || 12));
      const NOISE_RE = /^(?:只需回复\s*OK|只回复：?收到测试|只回复：?AGY|收到测试A|AGY实机连通|你正在参与(?:一个)?多\s*AI\s*讨论组|say hello world|print hello|Respond exactly|(?:Chinese |Evening |Morning )?Greeting$)/i;

      // 默认过滤一次性探活测试句，并把运行中 + 项目内会话优先排在前面，防止主脑汇报时蹦出一大堆旧流水账
      const filtered = includeAll ? allItems : allItems.filter((s) => !NOISE_RE.test(s.title.trim()));
      const ranked = [...filtered].sort((a, b) => {
        const score = (x: typeof a) =>
          (x.status === 'running' ? 1_000_000_000_000 : 0) +
          (x.projectName ? 100_000_000_000 : 0) +
          (x.updatedAt || 0);
        return score(b) - score(a);
      });

      const projects: Record<string, string[]> = {};
      for (const s of ranked) {
        if (!s.projectName) continue;
        const arr = projects[s.projectName] ?? [];
        if (arr.length < 6) arr.push(`[${s.tool}] ${s.title}${s.status === 'running' ? '（运行中）' : ''}`);
        projects[s.projectName] = arr;
      }

      const items = ranked.slice(0, limit).map((s) => ({
        nodeId: s.nodeId,
        tool: s.tool,
        sessionId: s.sessionId,
        title: s.title,
        projectName: s.projectName ?? null,
        status: s.status,
        model: s.model ? `${s.model}${s.reasoningEffort ? ` ${s.reasoningEffort}` : ''}` : undefined,
        accessMode: s.accessMode,
        updatedAt: new Date(s.updatedAt).toLocaleString('zh-CN', { hour12: false }),
      }));

      return {
        totalSessions: allItems.length,
        shown: items.length,
        onlineNodeIds: raw.onlineNodeIds ?? [],
        projects,
        items,
        hint: '默认仅返回最核心/近期重点会话；向用户汇报时请按项目精简汇总 3~6 条重点即可，不要把历史流水账全列出来。',
      };
    }
    case 'create_group_chat': {
      const res = (await hubFetch('/api/rooms/group', {
        method: 'POST',
        body: JSON.stringify(args),
      })) as Record<string, unknown>;
      return {
        ...res,
        dashboardUrl: hubUrl,
        hint: '讨论组已创建并开始第一轮自动发言，用户可在左侧「讨论组」实时围观或随时插话；可用 get_dialogue_transcript(roomId) 查看最新发言。',
      };
    }
    case 'list_group_chats': {
      const res = (await hubFetch('/api/rooms')) as { rooms?: Array<Record<string, unknown>> };
      const rooms = (res.rooms ?? []).map((r) => ({
        roomId: r.roomId,
        topic: r.topic,
        status: r.status,
        round: `${r.currentRound}/${r.maxRounds}`,
        members: Array.isArray(r.participants) ? (r.participants as Array<{ roleLabel?: string }>).map((p) => p.roleLabel) : [],
        conclusion: r.conclusion ?? null,
      }));
      return { count: rooms.length, rooms };
    }
    case 'read_session_messages': {
      const limit = Number(args.limit ?? 30);
      return hubFetch(
        `/api/sessions/${encodeURIComponent(String(args.nodeId))}/${encodeURIComponent(String(args.tool))}/${encodeURIComponent(String(args.sessionId))}?limit=${limit}`
      );
    }
    case 'send_message_to_session':
      return hubFetch('/api/sessions/send', {
        method: 'POST',
        body: JSON.stringify(args),
      });
    case 'forward_session_message':
      return hubFetch('/api/sessions/forward', {
        method: 'POST',
        body: JSON.stringify(args),
      });
    default:
      throw new Error(`未知或无权调用的工具: ${name}`);
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let req: { id?: string | number; method?: string; params?: Record<string, unknown> };
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  if (req.id === undefined) return; // 通知（如 notifications/initialized）不回复

  try {
    if (req.method === 'initialize') {
      const clientProto = typeof req.params?.protocolVersion === 'string' ? req.params.protocolVersion : '2024-11-05';
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          protocolVersion: clientProto,
          serverInfo: { name: 'solo-cockpit-mcp', version: '0.3.0' },
          capabilities: { tools: {} },
        },
      });
    } else if (req.method === 'ping') {
      send({ jsonrpc: '2.0', id: req.id, result: {} });
    } else if (req.method === 'resources/list') {
      send({ jsonrpc: '2.0', id: req.id, result: { resources: [] } });
    } else if (req.method === 'prompts/list') {
      send({ jsonrpc: '2.0', id: req.id, result: { prompts: [] } });
    } else if (req.method === 'tools/list') {
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          tools: TOOL_CORE_DEFINITIONS.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.parameters,
          })),
        },
      });
    } else if (req.method === 'tools/call') {
      const toolName = String(req.params?.name ?? '');
      const toolArgs = (req.params?.arguments as Record<string, unknown>) ?? {};
      const data = await dispatchTool(toolName, toolArgs);
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] },
      });
    } else {
      send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `方法未实现: ${req.method}` } });
    }
  } catch (err) {
    send({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
    });
  }
});

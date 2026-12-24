import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import {
  type DialogueSignal,
  type EventRecord,
  type RoomRecord,
  type RoomTurnMeta,
  redactText,
} from '@cockpit/contracts';
import type { HubDatabase } from './db.js';
import {
  type DialogueRoomEngine,
  buildAutoDialoguePrompt,
  parseDialogueSignalFromReply,
} from './rooms.js';

export const CHATGPT_DEFAULT_MODEL = 'GPT-6.2';
export const CHATGPT_DEFAULT_EFFORT = 'Extra High';

interface SecretStoreFile {
  token: string;
  createdAt: number;
}

const REMOTE_TOOLS = [
  {
    name: 'probe_ping',
    title: 'Solo-Cockpit 连通性探针',
    description: '只读连通性检测：确认 ChatGPT 聊天模式已连上本机 solo-cockpit 讨论室。',
    inputSchema: {
      type: 'object',
      properties: {
        note: { type: 'string', description: '可选备注' },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'room_read',
    title: '读取联调讨论室最新上下文',
    description:
      '只读读取 solo-cockpit 讨论室的成员、最新发言以及当前是否轮到 ChatGPT 发言（若轮到 ChatGPT，会自动返回完整的本轮讨论提示词）。不填 roomName 时列出最近活跃房间。',
    inputSchema: {
      type: 'object',
      properties: {
        roomName: { type: 'string', description: '可选：房间 ID（room_xxx）或房间主题/短名' },
        limit: { type: 'number', description: '返回最近发言条数，默认 12' },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'room_post',
    title: '代表 ChatGPT 向讨论室发言并推进下一棒',
    description:
      '向指定 solo-cockpit 讨论室提交本轮发言。发言会立即同步到工作台大屏，并自动唤醒下一位 AI 成员（Antigravity / DSH / Codex / Grok 等）继续讨论。',
    inputSchema: {
      type: 'object',
      properties: {
        roomName: { type: 'string', description: '房间 ID（room_xxx）或房间主题/短名' },
        content: { type: 'string', description: '本轮发言正文（支持 Markdown）' },
        signal: {
          type: 'string',
          enum: ['ASK_PEER', 'AGREE', 'ESCALATE'],
          description: '对话信号：继续讨论用 ASK_PEER，完全同意用 AGREE，重大分歧请人类拍板用 ESCALATE',
        },
        agentName: { type: 'string', description: '可选：席位名称，默认自动匹配群内 ChatGPT 席位' },
        model: { type: 'string', description: '可选：当前实际使用的模型，默认 GPT-6.2' },
        reasoningEffort: { type: 'string', description: '可选：思考强度档位，默认 Extra High' },
      },
      required: ['roomName', 'content'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
];

export interface ChatGptRemoteMcpCallbacks {
  onEvents: (events: EventRecord[]) => void;
  onTurnRecorded: (roomId: string, recorded: { room: RoomRecord; readyForHostSummary?: unknown }) => void;
}

/**
 * 面向 ChatGPT 聊天模式（GPT-6.2 · Extra High · 零 Codex 额度）的受限远程 Streamable HTTP MCP 端点。
 * 严格安全边界：
 * - 仅暴露讨论室读/发帖工具，严禁审批、预算、文件写入、命令执行或工作室派单；
 * - 无状态 Streamable HTTP（GET 返回 405，适配 openai-mcp/1.0.0 短连接与重握手特征）；
 * - 路径携带 48 位随机十六进制令牌，常数时间比对，严禁在日志中打印令牌明文。
 */
export class ChatGptRemoteMcpService {
  private readonly secretFile: string;
  private secretToken: string;

  constructor(
    dataDir: string,
    private readonly db: HubDatabase,
    private readonly rooms: DialogueRoomEngine,
    private readonly callbacks: ChatGptRemoteMcpCallbacks
  ) {
    this.secretFile = join(dataDir, 'bootstrap', 'chatgpt-mcp-secret.json');
    this.secretToken = this.loadOrCreateSecret();
  }

  private loadOrCreateSecret(): string {
    if (existsSync(this.secretFile)) {
      try {
        const parsed = JSON.parse(readFileSync(this.secretFile, 'utf8')) as Partial<SecretStoreFile>;
        if (typeof parsed.token === 'string' && /^[a-f0-9]{32,96}$/i.test(parsed.token)) {
          return parsed.token;
        }
      } catch {
        // fallback to regenerate
      }
    }
    const token = randomBytes(24).toString('hex');
    this.persistSecret(token);
    return token;
  }

  private persistSecret(token: string): void {
    mkdirSync(dirname(this.secretFile), { recursive: true });
    writeFileSync(this.secretFile, JSON.stringify({ token, createdAt: Date.now() }, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
  }

  public rotateSecret(): string {
    const token = randomBytes(24).toString('hex');
    this.persistSecret(token);
    this.secretToken = token;
    return token;
  }

  public getPublicConfig(baseOrigin: string): {
    endpointPath: string;
    localUrl: string;
    defaultModel: string;
    defaultReasoningEffort: string;
    tools: string[];
  } {
    const endpointPath = `/mcp/chatgpt/${this.secretToken}`;
    return {
      endpointPath,
      localUrl: `${baseOrigin.replace(/\/$/, '')}${endpointPath}`,
      defaultModel: CHATGPT_DEFAULT_MODEL,
      defaultReasoningEffort: CHATGPT_DEFAULT_EFFORT,
      tools: REMOTE_TOOLS.map((t) => t.name),
    };
  }

  private verifyToken(candidate: string): boolean {
    const a = Buffer.from(candidate, 'utf8');
    const b = Buffer.from(this.secretToken, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  private findRoom(roomRef?: string): RoomRecord | undefined {
    const ref = String(roomRef ?? '').trim();
    if (!ref) return undefined;
    const direct = this.rooms.getRoom(ref);
    if (direct) return direct;
    const all = this.rooms.listRooms();
    const lower = ref.toLowerCase();
    return (
      all.find((r) => (r.teamGroupName ?? '').trim().toLowerCase() === lower) ??
      all.find((r) => r.topic.trim().toLowerCase() === lower) ??
      all.find((r) => r.topic.toLowerCase().includes(lower) || (r.teamGroupName ?? '').toLowerCase().includes(lower))
    );
  }

  private handleReadRoom(args: Record<string, unknown>): Record<string, unknown> {
    const limit = Math.min(30, Math.max(1, Number(args.limit ?? 12) || 12));
    const roomRef = args.roomName ? String(args.roomName).trim() : '';
    if (!roomRef) {
      const list = this.rooms
        .listRooms()
        .slice(0, 12)
        .map((r) => {
          const activeSeat = r.participants.find((p) => p.runId === r.activeSpeakerRunId);
          return {
            roomId: r.roomId,
            roomName: r.teamGroupName ?? r.topic,
            topic: r.topic,
            status: r.status,
            round: `${r.currentRound}/${r.maxRounds}`,
            waitingForChatGpt: r.status === 'active' && activeSeat?.tool === 'chatgpt',
            activeSpeaker: activeSeat?.roleLabel ?? null,
            participants: r.participants.map((p) => ({
              name: p.roleLabel,
              tool: p.tool ?? null,
              model: p.model ?? null,
              reasoningEffort: p.reasoningEffort ?? null,
            })),
          };
        });
      return {
        hint: '请用 roomId 调用 room_read 查看某房间发言，或调用 room_post 代表 ChatGPT 发言。请确保当前使用聊天模式 GPT-6.2 · Extra High。',
        rooms: list,
      };
    }

    const room = this.findRoom(roomRef);
    if (!room) throw new Error(`未找到讨论室: ${roomRef}`);
    const allTurns = this.rooms.getTurns(room.roomId);
    const recentTurns = allTurns.slice(-limit).map((t) => ({
      round: t.round,
      speaker: t.speakerLabel,
      tool: t.meta?.tool ?? null,
      signal: t.signal,
      content: t.content,
      ts: t.ts,
    }));
    const activeSeat = room.participants.find((p) => p.runId === room.activeSpeakerRunId);
    const chatGptSeat =
      (activeSeat?.tool === 'chatgpt' ? activeSeat : undefined) ??
      room.participants.find((p) => p.tool === 'chatgpt');
    const isMyTurn = room.status === 'active' && activeSeat?.tool === 'chatgpt';
    const turnPrompt =
      isMyTurn && activeSeat
        ? buildAutoDialoguePrompt({
            room,
            speakerLabel: activeSeat.roleLabel,
            peerLabel:
              room.participants
                .filter((p) => p.runId !== activeSeat.runId)
                .map((p) => p.roleLabel)
                .join('、') || '同组成员',
            historyTurns: allTurns,
          })
        : undefined;

    return {
      roomId: room.roomId,
      roomName: room.teamGroupName ?? room.topic,
      topic: room.topic,
      status: room.status,
      round: `${room.currentRound}/${room.maxRounds}`,
      waitingForChatGpt: isMyTurn,
      expectedModel: chatGptSeat?.model ?? CHATGPT_DEFAULT_MODEL,
      expectedReasoningEffort: chatGptSeat?.reasoningEffort ?? CHATGPT_DEFAULT_EFFORT,
      activeSpeaker: activeSeat?.roleLabel ?? null,
      participants: room.participants.map((p) => ({
        runId: p.runId,
        name: p.roleLabel,
        tool: p.tool ?? null,
        model: p.model ?? null,
        reasoningEffort: p.reasoningEffort ?? null,
        tacticalRole: p.tacticalRole ?? null,
      })),
      turns: recentTurns,
      ...(turnPrompt ? { turnPrompt } : {}),
    };
  }

  private handlePostTurn(args: Record<string, unknown>): Record<string, unknown> {
    const roomRef = String(args.roomName ?? '').trim();
    const rawContent = String(args.content ?? '').trim();
    if (!roomRef) throw new Error('roomName（房间 ID 或名称）不能为空');
    if (!rawContent) throw new Error('content（发言正文）不能为空');

    const room = this.findRoom(roomRef);
    if (!room) throw new Error(`未找到讨论室: ${roomRef}`);
    if (room.status !== 'active') {
      throw new Error(`讨论室「${room.topic}」当前状态为 ${room.status}，暂不接收新发言`);
    }

    const activeSeat = room.participants.find((p) => p.runId === room.activeSpeakerRunId);
    const agentHint = String(args.agentName ?? '').trim().toLowerCase();
    let seat = activeSeat?.tool === 'chatgpt' ? activeSeat : undefined;
    if (!seat && agentHint) {
      seat = room.participants.find(
        (p) => p.tool === 'chatgpt' && p.roleLabel.trim().toLowerCase() === agentHint
      );
    }
    if (!seat) {
      seat = room.participants.find((p) => p.tool === 'chatgpt');
    }
    if (!seat) {
      throw new Error(`讨论室「${room.topic}」中没有 ChatGPT 聊天成员，请在工作台拉群时添加 ChatGPT 成员`);
    }
    if (room.activeSpeakerRunId && room.activeSpeakerRunId !== seat.runId) {
      throw new Error(`当前轮到「${activeSeat?.roleLabel ?? room.activeSpeakerRunId}」发言，尚未轮到「${seat.roleLabel}」`);
    }

    const parsed = parseDialogueSignalFromReply(rawContent);
    const explicitSig = args.signal ? String(args.signal).trim().toUpperCase() : '';
    const finalSignal: DialogueSignal =
      explicitSig === 'AGREE' || explicitSig === 'ASK_PEER' || explicitSig === 'ESCALATE'
        ? (explicitSig as DialogueSignal)
        : parsed.signal;
    const selectedModel = String(args.model ?? seat.model ?? CHATGPT_DEFAULT_MODEL).trim() || CHATGPT_DEFAULT_MODEL;
    const selectedEffort =
      String(args.reasoningEffort ?? seat.reasoningEffort ?? CHATGPT_DEFAULT_EFFORT).trim() || CHATGPT_DEFAULT_EFFORT;

    const meta: RoomTurnMeta = {
      tool: 'chatgpt',
      nativeDesktopDirect: true,
      selectedModel,
      selectedReasoningEffort: selectedEffort,
      model: selectedModel,
      modelSource: 'unknown',
    };

    const events: EventRecord[] = [];
    const recorded = this.db.transaction(() =>
      this.rooms.recordTurn(
        {
          roomId: room.roomId,
          speakerRunId: seat.runId,
          speakerLabel: seat.roleLabel,
          nodeId: seat.nodeId || 'hub',
          artifactRevision: room.artifactRevision,
          proposalVersion: room.proposalVersion,
          content: redactText(parsed.cleanText || rawContent),
          signal: finalSignal,
          meta,
          deferCloseForHostSummary: true,
        },
        events
      )
    );

    this.callbacks.onEvents(events);
    this.callbacks.onTurnRecorded(room.roomId, {
      room: recorded.room,
      readyForHostSummary: recorded.readyForHostSummary,
    });

    const nextSeat = recorded.room.participants.find((p) => p.runId === recorded.room.activeSpeakerRunId);
    return {
      ok: true,
      roomId: room.roomId,
      turnId: recorded.turn.turnId,
      round: recorded.turn.round,
      speaker: seat.roleLabel,
      signal: finalSignal,
      roomStatus: recorded.room.status,
      nextSpeaker: nextSeat?.roleLabel ?? null,
      message:
        recorded.room.status === 'active'
          ? `发言已同步至工作台大屏，已自动唤醒下一位成员「${nextSeat?.roleLabel ?? '同组成员'}」`
          : `发言已同步，讨论室进入状态：${recorded.room.status}`,
    };
  }

  private async handleRpc(msg: unknown): Promise<Record<string, unknown> | null> {
    if (!msg || typeof msg !== 'object') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const { id, method, params } = msg as { id?: string | number | null; method?: string; params?: Record<string, unknown> };
    if (id === undefined || id === null) return null;

    try {
      if (method === 'initialize') {
        const proto = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26';
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: proto,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'solo-cockpit-chatgpt-room', version: '1.0.0' },
          },
        };
      }
      if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
      if (method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: [] } };
      if (method === 'prompts/list') return { jsonrpc: '2.0', id, result: { prompts: [] } };
      if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: REMOTE_TOOLS } };
      if (method === 'tools/call') {
        const toolName = String(params?.name ?? '');
        const args = (params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;
        let result: unknown;
        if (toolName === 'probe_ping') {
          result = {
            ok: true,
            service: 'solo-cockpit-chatgpt-room',
            defaultModel: CHATGPT_DEFAULT_MODEL,
            defaultReasoningEffort: CHATGPT_DEFAULT_EFFORT,
            time: new Date().toISOString(),
            note: String(args.note ?? ''),
          };
        } else if (toolName === 'room_read') {
          result = this.handleReadRoom(args);
        } else if (toolName === 'room_post') {
          result = this.handlePostTurn(args);
        } else {
          return {
            jsonrpc: '2.0',
            id,
            result: { isError: true, content: [{ type: 'text', text: `未授权或未知工具: ${toolName}` }] },
          };
        }
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] },
        };
      }
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${String(method ?? '')}` } };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
        },
      };
    }
  }

  public async handleHttp(req: IncomingMessage, res: ServerResponse, candidateToken: string): Promise<void> {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version');
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (!this.verifyToken(candidateToken)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not Found' }));
      return;
    }

    if (req.method === 'GET') {
      res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST, DELETE, OPTIONS' });
      res.end(JSON.stringify({ error: 'Method Not Allowed: stateless MCP endpoint uses POST' }));
      return;
    }

    if (req.method === 'DELETE') {
      res.writeHead(200);
      res.end();
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405);
      res.end();
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > 2 * 1024 * 1024) {
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Payload Too Large' }));
        return;
      }
      chunks.push(buf);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
      return;
    }

    const sessionId = req.headers['mcp-session-id'] || randomUUID();
    res.setHeader('Mcp-Session-Id', String(sessionId));

    if (Array.isArray(parsed)) {
      const replies: Record<string, unknown>[] = [];
      for (const item of parsed) {
        const out = await this.handleRpc(item);
        if (out !== null) replies.push(out);
      }
      if (replies.length === 0) {
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(replies));
      return;
    }

    const out = await this.handleRpc(parsed);
    if (out === null) {
      res.writeHead(202);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out));
  }
}

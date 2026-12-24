#!/usr/bin/env node
/**
 * 原生双桌面直连对讲室 MCP 服务器（借鉴 mcp_agent_mail + pal-mcp-server 精华）
 * -------------------------------------------------------------------------------
 * 设计原则：
 * 1. 零网络依赖、永不断连：直接读写本地 SQLite WAL (cockpit-hub.sqlite)，不依赖 3721 网页是否开启；
 * 2. 100% 原生正式对话：直接挂载到 Antigravity Desktop (~/.gemini/config/mcp_config.json)
 *    与 Codex Desktop (~/.codex/config.toml)，两个官方桌面软件里的正式原对话直接互通，
 *    零桌面端写入锁冲突、零 CLI/桌面存储隔离、100% 保持原模型与完整上下文；
 * 3. 单一事实源：与 solo-cockpit 网页工作台共享 rooms / room_turns / room_file_leases 表，
 *    网页大屏可实时围观并随时由人类插话，0.5 秒内唤醒双端 AI；
 * 4. 6 个极简防呆工具：room_join_or_create / room_post / room_wait / room_read / file_lease / ask_peer_cli。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import {
  type DialogueSignal,
  type ExternalToolKind,
  type RoomParticipant,
  type RoomTurnMeta,
  randomId,
  redactText,
  sha256Hex,
} from '@cockpit/contracts';
import { HubDatabase } from './db.js';

const projectRoot = resolve(import.meta.dirname, '..', '..', '..');
const defaultDataDir = resolve(process.env.COCKPIT_DATA_DIR ?? join(projectRoot, '.cockpit-data', 'hub'));

export interface DirectRoomTurnView {
  cursor: number;
  turnId: string;
  round: number;
  speaker: string;
  isHuman: boolean;
  signal: DialogueSignal;
  content: string;
  evidenceRefs: string[];
  model?: string;
  tool?: string;
  ts: number;
}

export class AgentRoomStore {
  public readonly hubDb: HubDatabase;

  constructor(dataDir = defaultDataDir) {
    this.hubDb = new HubDatabase(dataDir);
  }

  public close(): void {
    this.hubDb.close();
  }

  private withRetry<T>(fn: () => T): T {
    let lastErr: unknown;
    for (let i = 0; i < 6; i++) {
      try {
        return fn();
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (!/SQLITE_BUSY|database is locked/i.test(msg) || i === 5) throw err;
        const until = Date.now() + 60 + i * 40;
        while (Date.now() < until) {
          // 短暂自旋退避，避免阻塞事件循环过久
        }
      }
    }
    throw lastErr;
  }

  private normalizeFilePath(p: string): string {
    return resolve(p).replace(/\//g, '\\').toLowerCase();
  }

  private inferToolKind(agentName: string, explicit?: string): ExternalToolKind | undefined {
    const s = `${explicit ?? ''} ${agentName}`.toLowerCase();
    if (s.includes('workbuddy') || s.includes('workwuddy') || s.includes('codebuddy') || /\bwb\b/.test(s)) return 'workbuddy';
    if (s.includes('grok') || s.includes('cursor-agent') || /\bcursor\b/.test(s)) return 'grok';
    if (s.includes('chatgpt')) return 'chatgpt';
    if (s.includes('codex') || s.includes('gpt')) return 'codex';
    if (s.includes('anti') || s.includes('agy') || s.includes('gemini')) return 'antigravity';
    if (s.includes('claude')) return 'claude';
    if (s.includes('opencode')) return 'opencode';
    if (s.includes('dsh') || s.includes('deepseek')) return 'dsh';
    return undefined;
  }

  private findRoomRow(roomRef: string): Record<string, unknown> | undefined {
    const clean = roomRef.trim();
    if (!clean) return undefined;
    const byId = this.hubDb.db.prepare('SELECT * FROM rooms WHERE room_id = ?').get(clean) as Record<string, unknown> | undefined;
    if (byId) return byId;
    const byName = this.hubDb.db
      .prepare(`SELECT * FROM rooms WHERE LOWER(TRIM(COALESCE(room_name, ''))) = LOWER(?) ORDER BY updated_at DESC LIMIT 1`)
      .get(clean) as Record<string, unknown> | undefined;
    if (byName) return byName;
    return this.hubDb.db
      .prepare('SELECT * FROM rooms WHERE LOWER(TRIM(topic)) = LOWER(?) ORDER BY updated_at DESC LIMIT 1')
      .get(clean) as Record<string, unknown> | undefined;
  }

  private queryTurns(roomId: string, afterCursor = 0, limit = 30): DirectRoomTurnView[] {
    const rows = this.hubDb.db
      .prepare(
        `SELECT rowid AS cursor, turn_id, round, speaker_run_id, speaker_label, node_id, content, evidence_refs_json, signal, meta_json, ts
         FROM room_turns
         WHERE room_id = ? AND rowid > ?
         ORDER BY rowid ASC
         LIMIT ?`
      )
      .all(roomId, afterCursor, limit) as Array<Record<string, unknown>>;

    return rows.map((r) => {
      let meta: RoomTurnMeta | undefined;
      try {
        meta = r.meta_json ? (JSON.parse(String(r.meta_json)) as RoomTurnMeta) : undefined;
      } catch {
        meta = undefined;
      }
      let refs: string[] = [];
      try {
        refs = JSON.parse(String(r.evidence_refs_json ?? '[]')) as string[];
      } catch {
        refs = [];
      }
      const isHuman = String(r.node_id) === 'hub' || String(r.speaker_run_id) === 'human:owner';
      return {
        cursor: Number(r.cursor),
        turnId: String(r.turn_id),
        round: Number(r.round),
        speaker: String(r.speaker_label),
        isHuman,
        signal: String(r.signal) as DialogueSignal,
        content: String(r.content),
        evidenceRefs: refs,
        model: meta?.model,
        tool: meta?.tool,
        ts: Number(r.ts),
      };
    });
  }

  private getLatestCursor(roomId: string): number {
    const row = this.hubDb.db
      .prepare('SELECT COALESCE(MAX(rowid), 0) AS c FROM room_turns WHERE room_id = ?')
      .get(roomId) as { c?: number } | undefined;
    return Number(row?.c ?? 0);
  }

  private getAgentLastCursor(roomId: string, agentName: string): number {
    const row = this.hubDb.db
      .prepare('SELECT COALESCE(MAX(rowid), 0) AS c FROM room_turns WHERE room_id = ? AND LOWER(TRIM(speaker_label)) = LOWER(?)')
      .get(roomId, agentName.trim()) as { c?: number } | undefined;
    return Number(row?.c ?? 0);
  }

  private isHubManagedGroupRoom(participants: RoomParticipant[]): boolean {
    return participants.some((p) => typeof p.runId === 'string' && p.runId.startsWith('grp_'));
  }

  private matchHubSeat(
    participants: RoomParticipant[],
    opts: { agentName?: string; seatRunId?: string; sessionId?: string }
  ): RoomParticipant | undefined {
    const sid = opts.seatRunId?.trim();
    if (sid) {
      const byRun = participants.find((p) => p.runId === sid);
      if (byRun) return byRun;
    }
    const sess = opts.sessionId?.trim();
    if (sess) {
      const bySess = participants.find((p) => p.sourceSessionId === sess || p.actualSessionId === sess || p.sessionId === sess);
      if (bySess) return bySess;
    }
    const name = opts.agentName?.trim().toLowerCase();
    if (name) {
      const byLabel = participants.find((p) => p.roleLabel.trim().toLowerCase() === name);
      if (byLabel) return byLabel;
      const byTitle = participants.find((p) => (p.sessionTitle ?? '').trim().toLowerCase() === name);
      if (byTitle) return byTitle;
      if (name === 'workbuddy' || name === 'wb') {
        const wbSeats = participants.filter((p) => p.tool === 'workbuddy');
        if (wbSeats.length === 1) return wbSeats[0];
      }
      if (name === 'chatgpt' || name === 'chatgpt-chat' || name === 'gpt-6.2') {
        const cgSeats = participants.filter((p) => p.tool === 'chatgpt');
        if (cgSeats.length === 1) return cgSeats[0];
      }
    }
    return undefined;
  }

  private queryOpenTurnRequest(roomId: string, speakerRunId?: string): Record<string, unknown> | undefined {
    const row = speakerRunId
      ? (this.hubDb.db
          .prepare(
            `SELECT * FROM room_turn_requests
             WHERE room_id = ? AND speaker_run_id = ? AND status IN ('pending', 'pending_verify')
             ORDER BY created_at DESC LIMIT 1`
          )
          .get(roomId, speakerRunId) as Record<string, unknown> | undefined)
      : (this.hubDb.db
          .prepare(
            `SELECT * FROM room_turn_requests
             WHERE room_id = ? AND status IN ('pending', 'pending_verify')
             ORDER BY created_at DESC LIMIT 1`
          )
          .get(roomId) as Record<string, unknown> | undefined);
    if (!row) return undefined;
    return {
      requestId: String(row.request_id),
      roomId: String(row.room_id),
      round: Number(row.round),
      proposalVersion: Number(row.proposal_version),
      speakerRunId: String(row.speaker_run_id),
      targetSessionId: row.target_session_id ? String(row.target_session_id) : undefined,
      verifyCode: String(row.verify_code),
      status: String(row.status),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  public joinOrCreateRoom(params: {
    roomName: string;
    agentName: string;
    seatRunId?: string;
    sessionId?: string;
    model?: string;
    topic?: string;
    maxRounds?: number;
    reopenIfEnded?: boolean;
  }): Record<string, unknown> {
    const roomName = redactText(params.roomName.trim());
    const agentName = redactText(params.agentName.trim());
    if (!roomName) throw new Error('roomName（房间短名）不能为空');
    if (!agentName) throw new Error('agentName（你的身份名，如 Antigravity 或 Codex）不能为空');

    const maxRounds = Math.min(20, Math.max(1, Number(params.maxRounds ?? 4) || 4));
    const model = params.model?.trim() ? redactText(params.model.trim()) : undefined;
    const now = Date.now();

    return this.withRetry(() =>
      this.hubDb.transaction(() => {
        let row = this.findRoomRow(roomName);
        let created = false;

        if (row) {
          const st = String(row.status);
          if (params.reopenIfEnded && ['consensus', 'escalated', 'capped', 'closed'].includes(st)) {
            this.hubDb.db
              .prepare(`UPDATE rooms SET status = 'active', max_rounds = ?, revision = revision + 1, updated_at = ? WHERE room_id = ?`)
              .run(Math.max(Number(row.max_rounds), Number(row.current_round) + 2), now, String(row.room_id));
            row = this.findRoomRow(String(row.room_id));
          }
        }

        if (!row) {
          created = true;
          const roomId = randomId('room', 6);
          const topic = redactText((params.topic || roomName).trim());
          // 注意：此处刻意不设置 participant.tool，防止 Web Hub 误用后台 CLI 进程抢答；真实工具记在 turn.meta.tool 中！
          const firstMember: RoomParticipant = {
            runId: `mcp_${roomId}_1`,
            taskId: `direct_${roomId}`,
            nodeId: 'desktop-mcp',
            profileId: 'mcp-direct',
            roleLabel: agentName,
            resumedOriginal: true,
            model,
          };
          this.hubDb.db
            .prepare(
              `INSERT INTO rooms (room_id, room_name, topic, question, playbook, artifact_revision, participants_json, current_round, max_rounds, active_speaker_run_id, sealed_round_one, status, budget_limit_usd, spent_usd, reserved_usd, deadline_at, conclusion, dissent_notes_json, revision, created_at, updated_at)
               VALUES (?, ?, ?, ?, 'roundtable', 'v1', ?, 1, ?, ?, 0, 'active', NULL, 0, 0, ?, NULL, '[]', 1, ?, ?)`
            )
            .run(roomId, roomName, topic, topic, JSON.stringify([firstMember]), maxRounds, firstMember.runId, now + 4 * 3600_000, now, now);

          this.hubDb.appendEvent({
            roomId,
            kind: 'room.status',
            body: { action: 'opened', source: 'agent-room-mcp', roomName, agentName },
            ts: now,
          });
          row = this.findRoomRow(roomId)!;
        } else {
          const roomId = String(row.room_id);
          const participants = JSON.parse(String(row.participants_json)) as RoomParticipant[];
          if (this.isHubManagedGroupRoom(participants)) {
            // 工作台托管群聊（grp_* 席位）：严禁自动追加额外第 6 席，仅允许绑定既有席位！
            const matched = this.matchHubSeat(participants, {
              agentName,
              seatRunId: params.seatRunId,
              sessionId: params.sessionId,
            });
            if (!matched) {
              throw new Error(
                `工作台托管讨论组「${roomId}」禁止新增额外席位：未匹配到既有成员（请传入精确 seatRunId、sessionId 或既有席位名：${participants.map((p) => p.roleLabel).join(' / ')}）`
              );
            }
          } else {
            const existing = participants.find((p) => p.roleLabel.trim().toLowerCase() === agentName.toLowerCase());
            if (!existing) {
              participants.push({
                runId: `mcp_${roomId}_${participants.length + 1}`,
                taskId: `direct_${roomId}`,
                nodeId: 'desktop-mcp',
                profileId: 'mcp-direct',
                roleLabel: agentName,
                resumedOriginal: true,
                model,
              });
              this.hubDb.db
                .prepare('UPDATE rooms SET participants_json = ?, updated_at = ? WHERE room_id = ?')
                .run(JSON.stringify(participants), now, roomId);
              this.hubDb.appendEvent({
                roomId,
                kind: 'room.status',
                body: { action: 'participant_joined', source: 'agent-room-mcp', agentName, model },
                ts: now,
              });
              row = this.findRoomRow(roomId)!;
            } else if (model && existing.model !== model) {
              existing.model = model;
              this.hubDb.db
                .prepare('UPDATE rooms SET participants_json = ?, updated_at = ? WHERE room_id = ?')
                .run(JSON.stringify(participants), now, roomId);
              row = this.findRoomRow(roomId)!;
            }
          }
        }

        const roomId = String(row.room_id);
        const participants = JSON.parse(String(row.participants_json)) as RoomParticipant[];
        const hubManaged = this.isHubManagedGroupRoom(participants);
        const boundSeat = hubManaged
          ? this.matchHubSeat(participants, { agentName, seatRunId: params.seatRunId, sessionId: params.sessionId })
          : undefined;
        const pendingRequest = boundSeat ? this.queryOpenTurnRequest(roomId, boundSeat.runId) : undefined;
        const recentTurns = this.queryTurns(roomId, 0, 20);
        const latestCursor = recentTurns.length > 0 ? recentTurns[recentTurns.length - 1]!.cursor : 0;

        return {
          created,
          roomId,
          roomName: String(row.room_name || row.topic),
          topic: String(row.topic),
          status: String(row.status),
          currentRound: Number(row.current_round),
          maxRounds: Number(row.max_rounds),
          activeSpeakerRunId: row.active_speaker_run_id ? String(row.active_speaker_run_id) : undefined,
          hubManagedGroup: hubManaged,
          boundSeatRunId: boundSeat?.runId,
          pendingRequest,
          participants: participants.map((p) => ({ runId: p.runId, name: p.roleLabel, tool: p.tool, model: p.model })),
          latestCursor,
          recentTurns,
          nextStepHint: pendingRequest
            ? `已匹配工作台既有席位 ${boundSeat?.runId}，当前有待办请求 ${String(pendingRequest.requestId)}（公开核对码 ${String(pendingRequest.verifyCode)}）：请审阅 recentTurns 后调用 room_post(roomName="${roomId}", agentName="${boundSeat?.roleLabel ?? agentName}", requestId="${String(pendingRequest.requestId)}", ...) 暂存回帖，并在本轮最终助手回复中明文输出 requestId、核对码、正文与表决。`
            : recentTurns.length === 0
              ? '房间当前尚无发言：如果你是先发方，请调用 room_post 提交核心观点与证据，然后调用 room_wait 等待对方回应；如果你是评审方，请直接调用 room_wait(afterCursor=0) 等待先发方发言。'
              : '房间已有发言记录，请直接审阅 recentTurns 后调用 room_post 回应对方，再调用 room_wait 等下一轮（或发出 AGREE 结束）。',
        };
      })
    );
  }

  public postTurn(params: {
    roomRef: string;
    agentName: string;
    seatRunId?: string;
    sessionId?: string;
    requestId?: string;
    content: string;
    signal?: DialogueSignal;
    model?: string;
    tool?: string;
    evidenceRefs?: string[];
  }): Record<string, unknown> {
    const agentName = redactText(params.agentName.trim());
    const rawContent = redactText(params.content.replace(/\r\n?/g, '\n'));
    if (!agentName) throw new Error('agentName 不能为空');
    if (!rawContent.trim()) throw new Error('content 发言内容不能为空');
    const signal: DialogueSignal =
      params.signal === 'AGREE' || params.signal === 'ESCALATE' ? params.signal : 'ASK_PEER';
    const evidenceRefs = Array.isArray(params.evidenceRefs)
      ? params.evidenceRefs.map((x) => redactText(String(x))).filter(Boolean).slice(0, 20)
      : [];
    const now = Date.now();

    return this.withRetry(() =>
      this.hubDb.transaction(() => {
        let row = this.findRoomRow(params.roomRef);
        if (!row) {
          // 若直接发消息还没调 join，自动创建该房间，最大程度防呆！
          this.joinOrCreateRoom({ roomName: params.roomRef, agentName, model: params.model });
          row = this.findRoomRow(params.roomRef)!;
        }
        const roomId = String(row.room_id);
        let status = String(row.status);
        let currentRound = Number(row.current_round);
        const maxRounds = Number(row.max_rounds);
        const participants = JSON.parse(String(row.participants_json)) as RoomParticipant[];

        // 工作台托管群聊（grp_* 席位）：严禁直写 room_turns 或覆盖 5 人轮转，统一收口到待办请求两段暂存（pending_verify）+ 幂等校验！
        if (this.isHubManagedGroupRoom(participants)) {
          const content = rawContent;
          const boundSeat = this.matchHubSeat(participants, {
            agentName,
            seatRunId: params.seatRunId,
            sessionId: params.sessionId,
          });
          if (!boundSeat) {
            throw new Error(
              `工作台托管群聊「${roomId}」禁止新增额外席位，请传入既有席位名/seatRunId（当前席位：${participants.map((p) => p.roleLabel).join(' / ')}）`
            );
          }
          const reqIdExplicit = params.requestId?.trim();
          const reqRow = (reqIdExplicit
            ? this.hubDb.db
                .prepare('SELECT * FROM room_turn_requests WHERE room_id = ? AND request_id = ?')
                .get(roomId, reqIdExplicit)
            : this.hubDb.db
                .prepare(
                  `SELECT * FROM room_turn_requests
                   WHERE room_id = ? AND speaker_run_id = ? AND status IN ('pending', 'pending_verify')
                   ORDER BY created_at DESC LIMIT 1`
                )
                .get(roomId, boundSeat.runId)) as Record<string, unknown> | undefined;
          if (!reqRow) {
            throw new Error(
              `未找到席位 ${boundSeat.runId} 的有效待办请求（请先调用 room_wait/room_read 领取 requestId，或在工作台确认签发新请求）`
            );
          }
          if (String(reqRow.speaker_run_id) !== boundSeat.runId) {
            throw new Error(`请求 ${String(reqRow.request_id)} 归属席位 ${String(reqRow.speaker_run_id)}，与当前席位 ${boundSeat.runId} 不匹配`);
          }
          const reqStatus = String(reqRow.status);
          const contentHash = sha256Hex(`${signal}\n${content}`);
          if (reqStatus === 'done') {
            if (String(reqRow.staged_content_hash ?? '') === contentHash) {
              return {
                ok: true,
                idempotent: true,
                hubManagedGroup: true,
                roomId,
                requestId: String(reqRow.request_id),
                verifyCode: String(reqRow.verify_code),
                status: 'done',
                turnId: reqRow.reply_turn_id ? String(reqRow.reply_turn_id) : undefined,
                round: Number(reqRow.round),
                nextStepHint: '该请求此前已核验入账，已幂等返回原回执（未重复入账或推进）。',
              };
            }
            throw new Error(`请求 ${String(reqRow.request_id)} 已提交且正文不一致，拒绝覆盖（409 冲突）`);
          }
          if (reqStatus === 'pending_verify') {
            if (String(reqRow.staged_content_hash ?? '') === contentHash) {
              return {
                ok: true,
                staged: true,
                idempotent: true,
                hubManagedGroup: true,
                roomId,
                requestId: String(reqRow.request_id),
                verifyCode: String(reqRow.verify_code),
                status: 'pending_verify',
                round: Number(reqRow.round),
              nextStepHint: `最终回复首行只写 ${reqRow.request_id}，第二行只写 ${reqRow.verify_code}，接着逐字输出暂存正文（保留空白），末行只写 [SIGNAL: ${signal}]。工作台将自动核验入账。`,
              };
            }
            throw new Error(`请求 ${String(reqRow.request_id)} 处于 pending_verify 且正文不一致，拒绝覆盖（409 冲突）`);
          }
          if (reqStatus !== 'pending') {
            throw new Error(`请求 ${String(reqRow.request_id)} 状态为 ${reqStatus}（原第 ${Number(reqRow.round)} 轮），不可再提交或推进`);
          }

          const stagedMeta: RoomTurnMeta = {
            tool: boundSeat.tool ?? this.inferToolKind(agentName, params.tool),
            model: params.model?.trim() ? redactText(params.model.trim()) : boundSeat.model,
            resumedOriginal: true,
            nativeDesktopDirect: true,
          };
          const cas = this.hubDb.db
            .prepare(
              `UPDATE room_turn_requests
               SET status = 'pending_verify', staged_content = ?, staged_signal = ?, staged_content_hash = ?, staged_meta_json = ?, updated_at = ?
               WHERE request_id = ? AND room_id = ? AND status = 'pending'`
            )
            .run(content, signal, contentHash, JSON.stringify(stagedMeta), now, String(reqRow.request_id), roomId);
          if (Number(cas.changes) !== 1) {
            throw new Error('待办状态已变更，请重新查询待办');
          }
          return {
            ok: true,
            staged: true,
            hubManagedGroup: true,
            roomId,
            roomName: String(row.room_name || row.topic),
            seatRunId: boundSeat.runId,
            requestId: String(reqRow.request_id),
            verifyCode: String(reqRow.verify_code),
            round: Number(reqRow.round),
            proposalVersion: Number(reqRow.proposal_version),
            status: 'pending_verify',
            shouldStop: false,
            nextStepHint: `最终回复首行只写 ${reqRow.request_id}，第二行只写 ${reqRow.verify_code}，接着逐字输出暂存正文（保留空白），末行只写 [SIGNAL: ${signal}]。工作台将自动核验入账。`,
          };
        }

        const content = rawContent.trim();
        let speaker = participants.find((p) => p.roleLabel.trim().toLowerCase() === agentName.toLowerCase());
        if (!speaker) {
          speaker = {
            runId: `mcp_${roomId}_${participants.length + 1}`,
            taskId: `direct_${roomId}`,
            nodeId: 'desktop-mcp',
            profileId: 'mcp-direct',
            roleLabel: agentName,
            resumedOriginal: true,
            model: params.model?.trim() || undefined,
          };
          participants.push(speaker);
        } else if (params.model?.trim()) {
          speaker.model = redactText(params.model.trim());
        }

        const turnId = randomId('turn', 6);
        const meta: RoomTurnMeta = {
          tool: this.inferToolKind(agentName, params.tool),
          resumedOriginal: true,
          nativeDesktopDirect: true,
          model: speaker.model || (params.model?.trim() ? redactText(params.model.trim()) : undefined),
        };

        this.hubDb.db
          .prepare(
            `INSERT INTO room_turns (turn_id, room_id, round, speaker_run_id, speaker_label, node_id, reply_to_turn_id, artifact_revision, content, compressed_content, compression_source, evidence_refs_json, signal, open_question, sealed, meta_json, ts)
             VALUES (?, ?, ?, ?, ?, 'desktop-mcp', NULL, ?, ?, NULL, NULL, ?, ?, NULL, 0, ?, ?)`
          )
          .run(
            turnId,
            roomId,
            currentRound,
            speaker.runId,
            agentName,
            String(row.artifact_revision || 'v1'),
            content,
            JSON.stringify(evidenceRefs),
            signal,
            JSON.stringify(meta),
            now
          );

        const cursor = this.getLatestCursor(roomId);

        // 检查收敛与轮次推进（仅对 AI 成员计算）
        const allTurns = this.queryTurns(roomId, 0, 200).filter((t) => !t.isHuman);
        const aiSpeakers = new Set<string>([
          ...participants.map((p) => p.roleLabel.trim().toLowerCase()),
          ...allTurns.map((t) => t.speaker.trim().toLowerCase()),
        ]);

        const latestSignalByAi = new Map<string, DialogueSignal>();
        for (const t of allTurns) {
          latestSignalByAi.set(t.speaker.trim().toLowerCase(), t.signal);
        }
        const spokeThisRound = new Set(
          allTurns.filter((t) => t.round === currentRound).map((t) => t.speaker.trim().toLowerCase())
        );

        let conclusion: string | null = row.conclusion ? String(row.conclusion) : null;
        const otherParticipant = participants.find((p) => p.runId !== speaker!.runId);
        let nextSpeakerRunId: string | null = otherParticipant?.runId ?? null;

        if (signal === 'ESCALATE') {
          status = 'escalated';
          conclusion = `${agentName} 于第 ${currentRound} 轮提请人类拍板裁决`;
          nextSpeakerRunId = null;
        } else if (
          aiSpeakers.size >= 2 &&
          latestSignalByAi.size >= 2 &&
          [...latestSignalByAi.values()].every((s) => s === 'AGREE')
        ) {
          status = 'consensus';
          conclusion = `双方已于第 ${currentRound} 轮在各自原生正式原对话中达成一致`;
          nextSpeakerRunId = null;
        } else if (aiSpeakers.size >= 2 && spokeThisRound.size >= Math.min(aiSpeakers.size, participants.length)) {
          if (currentRound >= maxRounds) {
            status = 'capped';
            conclusion = `已完成全部 ${maxRounds} 轮深度联调，请向人类汇总最终结论与剩余分歧`;
            nextSpeakerRunId = null;
          } else {
            currentRound += 1;
          }
        }

        this.hubDb.db
          .prepare(
            `UPDATE rooms
             SET participants_json = ?, current_round = ?, active_speaker_run_id = ?, status = ?, conclusion = ?, revision = revision + 1, updated_at = ?
             WHERE room_id = ?`
          )
          .run(JSON.stringify(participants), currentRound, nextSpeakerRunId, status, conclusion, now, roomId);

        this.hubDb.appendEvent({
          roomId,
          runId: speaker.runId,
          nodeId: 'desktop-mcp',
          kind: 'room.turn',
          body: {
            source: 'agent-room-mcp',
            turn: {
              turnId,
              roomId,
              round: Number(row.current_round),
              speakerRunId: speaker.runId,
              speakerLabel: agentName,
              nodeId: 'desktop-mcp',
              artifactRevision: String(row.artifact_revision || 'v1'),
              content,
              evidenceRefs,
              signal,
              sealed: false,
              meta,
              ts: now,
            },
          },
          ts: now,
        });

        const shouldStop = ['consensus', 'escalated', 'capped', 'closed'].includes(status);
        return {
          ok: true,
          roomId,
          roomName: String(row.room_name || row.topic),
          turnId,
          cursor,
          round: Number(row.current_round),
          nextRound: currentRound,
          maxRounds,
          roomStatus: status,
          conclusion,
          shouldStop,
          nextStepHint: shouldStop
            ? `讨论室已结束（状态：${status}）。请立即停止循环，并在当前对话窗口中向用户清晰汇报最终共识、关键证据与后续建议。`
            : `消息已实时送达对讲室。请立刻调用 room_wait(roomName="${String(row.room_name || roomId)}", agentName="${agentName}", afterCursor=${cursor}) 等待对方回复。`,
        };
      })
    );
  }

  public async waitForReply(params: {
    roomRef: string;
    agentName: string;
    seatRunId?: string;
    sessionId?: string;
    afterCursor?: number;
    timeoutSeconds?: number;
    onlyWhenMyTurn?: boolean;
  }): Promise<Record<string, unknown>> {
    const agentName = params.agentName.trim();
    if (!agentName) throw new Error('agentName 不能为空');
    const timeoutSec = Math.min(180, Math.max(5, Number(params.timeoutSeconds ?? 45) || 45));
    const deadline = Date.now() + timeoutSec * 1000;

    let row = this.withRetry(() => this.findRoomRow(params.roomRef));
    if (!row) {
      // 如果先等待的一方进房时对方还没建房，先帮忙建好并静待对方发消息！
      this.joinOrCreateRoom({ roomName: params.roomRef, agentName });
      row = this.withRetry(() => this.findRoomRow(params.roomRef))!;
    }
    const roomId = String(row.room_id);
    const roomName = String(row.room_name || row.topic);
    const initialParticipants = JSON.parse(String(row.participants_json)) as RoomParticipant[];
    const isHubGroup = this.isHubManagedGroupRoom(initialParticipants);
    const boundSeat = isHubGroup
      ? this.matchHubSeat(initialParticipants, { agentName, seatRunId: params.seatRunId, sessionId: params.sessionId })
      : undefined;
    const turnGated = isHubGroup && Boolean(boundSeat) && params.onlyWhenMyTurn !== false;

    const baselineCursor =
      typeof params.afterCursor === 'number' && Number.isFinite(params.afterCursor) && params.afterCursor >= 0
        ? params.afterCursor
        : this.withRetry(() => this.getAgentLastCursor(roomId, boundSeat?.roleLabel ?? agentName));

    // M25 / M26 核心规则：重连入口先查未完成待办（无视 afterCursor），有则立即返回，绝不漏单！
    if (boundSeat) {
      const immediatePending = this.withRetry(() => this.queryOpenTurnRequest(roomId, boundSeat.runId));
      if (immediatePending && immediatePending.status === 'pending') {
        const recentTurns = this.withRetry(() => this.queryTurns(roomId, 0, 20));
        const lastCur = recentTurns.length > 0 ? recentTurns[recentTurns.length - 1]!.cursor : baselineCursor;
        return {
          status: 'pending_turn',
          roomId,
          roomName,
          roomStatus: String(row.status),
          currentRound: Number(row.current_round),
          maxRounds: Number(row.max_rounds),
          seatRunId: boundSeat.runId,
          pendingRequest: immediatePending,
          shouldStop: false,
          latestCursor: lastCur,
          newMessages: recentTurns,
          nextStepHint: `已查到挂起待办 ${String(immediatePending.requestId)}（公开核对码 ${String(immediatePending.verifyCode)}）：请审阅发言后调用 room_post(roomName="${roomId}", agentName="${boundSeat.roleLabel}", requestId="${String(immediatePending.requestId)}", ...) 暂存回帖，并在本轮最终助手回复中明文包含 requestId、核对码、正文与表决。`,
        };
      }
    }

    while (Date.now() < deadline) {
      const check = this.withRetry(() => {
        const curRoom = this.findRoomRow(roomId);
        if (!curRoom) return { deleted: true as const };
        const st = String(curRoom.status);
        const ended = ['consensus', 'escalated', 'capped', 'closed'].includes(st);
        const pendingReq = boundSeat ? this.queryOpenTurnRequest(roomId, boundSeat.runId) : undefined;
        const fresh = turnGated
          ? []
          : this.queryTurns(roomId, baselineCursor, 20).filter(
              (t) => t.speaker.trim().toLowerCase() !== agentName.toLowerCase()
            );
        return {
          deleted: false as const,
          room: curRoom,
          fresh,
          pendingReq,
          ended,
          st,
        };
      });

      if (check.deleted) {
        return { status: 'deleted', roomId, roomName, shouldStop: true, hint: '该讨论室已被删除，请停止等待。' };
      }

      if (check.pendingReq && check.pendingReq.status === 'pending') {
        const recentTurns = this.withRetry(() => this.queryTurns(roomId, 0, 20));
        const lastCur = recentTurns.length > 0 ? recentTurns[recentTurns.length - 1]!.cursor : baselineCursor;
        return {
          status: 'pending_turn',
          roomId,
          roomName,
          roomStatus: check.st,
          currentRound: Number(check.room.current_round),
          maxRounds: Number(check.room.max_rounds),
          seatRunId: boundSeat?.runId,
          pendingRequest: check.pendingReq,
          shouldStop: false,
          latestCursor: lastCur,
          newMessages: recentTurns,
          nextStepHint: `轮到你的席位发言（请求 ${String(check.pendingReq.requestId)} · 公开核对码 ${String(check.pendingReq.verifyCode)}）。请调用 room_post 暂存回帖并在最终助手正文中明文附上 requestId、核对码、正文与表决。`,
        };
      }

      if (check.fresh.length > 0 || check.ended) {
        const lastCur =
          check.fresh.length > 0 ? check.fresh[check.fresh.length - 1]!.cursor : this.withRetry(() => this.getLatestCursor(roomId));
        return {
          status: check.fresh.length > 0 ? 'received' : 'room_ended',
          roomId,
          roomName,
          roomStatus: check.st,
          currentRound: Number(check.room.current_round),
          maxRounds: Number(check.room.max_rounds),
          conclusion: check.room.conclusion ? String(check.room.conclusion) : undefined,
          shouldStop: check.ended,
          latestCursor: lastCur,
          newMessages: check.fresh,
          nextStepHint: check.ended
            ? `讨论室已结束（${check.st}），请直接向用户总结双方达成的最终结论与关键分歧，不要再继续发言。`
            : '已收到对方最新消息（含可能的人类插话）。请结合你的项目上下文与只读文件核查做出高质量回应，然后调用 room_post 发送；若完全认同对方方案且无遗留问题，请设置 signal="AGREE"。',
        };
      }

      await new Promise((r) => setTimeout(r, 500));
    }

    return {
      status: 'timeout',
      roomId,
      roomName,
      waitedSeconds: timeoutSec,
      shouldStop: false,
      hint: `等待 ${timeoutSec} 秒暂未轮到己席/收到新消息（仅结束本次等待，未撤销待办且保留游标）。请再次调用 room_wait(roomName="${roomName}", agentName="${agentName}", afterCursor=${baselineCursor}) 继续等待（最多连续续等 15 次以覆盖他席长思考窗口）。`,
    };
  }

  public readRoom(params: { roomRef?: string; limit?: number }): Record<string, unknown> {
    const limit = Math.min(100, Math.max(1, Number(params.limit ?? 30) || 30));
    return this.withRetry(() => {
      if (!params.roomRef?.trim()) {
        const rows = this.hubDb.db
          .prepare('SELECT room_id, room_name, topic, status, current_round, max_rounds, participants_json, updated_at FROM rooms ORDER BY updated_at DESC LIMIT 12')
          .all() as Array<Record<string, unknown>>;
        return {
          rooms: rows.map((r) => ({
            roomId: String(r.room_id),
            roomName: String(r.room_name || r.topic),
            topic: String(r.topic),
            status: String(r.status),
            round: `${r.current_round}/${r.max_rounds}`,
            participants: (JSON.parse(String(r.participants_json)) as RoomParticipant[]).map((p) => p.roleLabel),
            updatedAt: new Date(Number(r.updated_at)).toLocaleString('zh-CN', { hour12: false }),
          })),
        };
      }
      const row = this.findRoomRow(params.roomRef);
      if (!row) throw new Error(`未找到讨论室: ${params.roomRef}`);
      const roomId = String(row.room_id);
      const turns = this.queryTurns(roomId, 0, limit);
      const now = Date.now();
      const leases = this.hubDb.db
        .prepare('SELECT file_path, holder_agent, reason, expires_at FROM room_file_leases WHERE room_id = ? AND expires_at > ?')
        .all(roomId, now) as Array<{ file_path: string; holder_agent: string; reason?: string; expires_at: number }>;
      const pendingRequests = this.hubDb.db
        .prepare(
          `SELECT request_id, round, proposal_version, speaker_run_id, verify_code, status, created_at
           FROM room_turn_requests
           WHERE room_id = ? AND status IN ('pending', 'pending_verify')
           ORDER BY created_at DESC LIMIT 10`
        )
        .all(roomId) as Array<Record<string, unknown>>;
      const relayRows = this.hubDb.db
        .prepare(
          `SELECT relay_id, from_label, to_label, kind, status, round_depth, max_depth, relay_turn_id, reply_turn_id, updated_at
           FROM room_relay_queue
           WHERE room_id = ?
           ORDER BY created_at DESC LIMIT 20`
        )
        .all(roomId) as Array<Record<string, unknown>>;
      return {
        roomId,
        roomName: String(row.room_name || row.topic),
        topic: String(row.topic),
        status: String(row.status),
        currentRound: Number(row.current_round),
        maxRounds: Number(row.max_rounds),
        activeSpeakerRunId: row.active_speaker_run_id ? String(row.active_speaker_run_id) : undefined,
        conclusion: row.conclusion ? String(row.conclusion) : undefined,
        participants: (JSON.parse(String(row.participants_json)) as RoomParticipant[]).map((p) => ({
          runId: p.runId,
          name: p.roleLabel,
          tool: p.tool,
          model: p.model,
        })),
        pendingRequests: pendingRequests.map((pr) => ({
          requestId: String(pr.request_id),
          round: Number(pr.round),
          proposalVersion: Number(pr.proposal_version),
          speakerRunId: String(pr.speaker_run_id),
          verifyCode: String(pr.verify_code),
          status: String(pr.status),
          createdAt: Number(pr.created_at),
        })),
        relays: relayRows,
        activeFileLeases: leases,
        turns,
      };
    });
  }

  public handleFileLease(params: {
    action: 'acquire' | 'release' | 'list';
    roomRef: string;
    agentName: string;
    filePath?: string;
    reason?: string;
    ttlSeconds?: number;
  }): Record<string, unknown> {
    const now = Date.now();
    return this.withRetry(() =>
      this.hubDb.transaction(() => {
        // 先清理已过期的锁
        this.hubDb.db.prepare('DELETE FROM room_file_leases WHERE expires_at <= ?').run(now);
        const row = this.findRoomRow(params.roomRef);
        const roomId = row ? String(row.room_id) : params.roomRef.trim() || 'global';

        if (params.action === 'list') {
          const rows = this.hubDb.db
            .prepare('SELECT file_path, holder_agent, reason, expires_at FROM room_file_leases WHERE room_id = ?')
            .all(roomId) as Array<{ file_path: string; holder_agent: string; reason?: string; expires_at: number }>;
          return {
            roomId,
            leases: rows.map((r) => ({
              filePath: r.file_path,
              holder: r.holder_agent,
              reason: r.reason,
              remainingSec: Math.max(0, Math.round((r.expires_at - now) / 1000)),
            })),
          };
        }

        if (!params.filePath?.trim()) throw new Error('filePath 不能为空');
        const norm = this.normalizeFilePath(params.filePath.trim());
        const existing = this.hubDb.db
          .prepare('SELECT file_path, holder_agent, reason, expires_at FROM room_file_leases WHERE file_path_norm = ?')
          .get(norm) as { file_path: string; holder_agent: string; reason?: string; expires_at: number } | undefined;

        if (params.action === 'release') {
          if (existing && existing.holder_agent.toLowerCase() === params.agentName.trim().toLowerCase()) {
            this.hubDb.db.prepare('DELETE FROM room_file_leases WHERE file_path_norm = ?').run(norm);
            return { ok: true, released: params.filePath.trim() };
          }
          return { ok: true, note: '未持有该文件锁或已释放' };
        }

        // acquire
        if (existing && existing.holder_agent.toLowerCase() !== params.agentName.trim().toLowerCase()) {
          return {
            ok: false,
            conflict: true,
            holder: existing.holder_agent,
            reason: existing.reason,
            remainingSec: Math.max(0, Math.round((existing.expires_at - now) / 1000)),
            message: `文件正被「${existing.holder_agent}」锁定编辑中，请先协商或等待释放，切勿并发覆写。`,
          };
        }

        const ttlSec = Math.min(3600, Math.max(30, Number(params.ttlSeconds ?? 600) || 600));
        this.hubDb.db
          .prepare(
            `INSERT INTO room_file_leases (file_path_norm, file_path, room_id, holder_agent, reason, acquired_at, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(file_path_norm) DO UPDATE SET
               room_id = excluded.room_id,
               holder_agent = excluded.holder_agent,
               reason = excluded.reason,
               acquired_at = excluded.acquired_at,
               expires_at = excluded.expires_at`
          )
          .run(norm, params.filePath.trim(), roomId, params.agentName.trim(), params.reason ? redactText(params.reason) : null, now, now + ttlSec * 1000);

        return { ok: true, locked: params.filePath.trim(), holder: params.agentName.trim(), ttlSeconds: ttlSec };
      })
    );
  }
}

function resolveLocalHubCreds(opts?: { hubUrl?: string; mcpToken?: string; dataDir?: string }): { hubUrl: string; token: string } {
  const envUrl = opts?.hubUrl || process.env.COCKPIT_HUB_URL;
  const envToken = opts?.mcpToken || process.env.COCKPIT_MCP_TOKEN;
  if (envUrl && envToken) {
    return { hubUrl: envUrl.replace(/\/$/, ''), token: envToken };
  }
  const baseDataDir = opts?.dataDir ? resolve(opts.dataDir) : defaultDataDir;
  const credPath = join(baseDataDir, 'bootstrap', 'local-credentials.json');
  if (!existsSync(credPath)) {
    throw new Error('未找到 solo-cockpit 本机凭据，请先启动 DeepSeek Harness 或 solo-cockpit 后台服务');
  }
  const creds = JSON.parse(readFileSync(credPath, 'utf8')) as { hubUrl?: string; mcpToken?: string };
  return {
    hubUrl: (envUrl || creds.hubUrl || 'http://127.0.0.1:3721').replace(/\/$/, ''),
    token: envToken || creds.mcpToken || '',
  };
}

async function callLocalHubApi(
  apiPath: string,
  body: Record<string, unknown>,
  opts?: { hubUrl?: string; mcpToken?: string; dataDir?: string; timeoutMs?: number }
): Promise<Record<string, unknown>> {
  const { hubUrl, token } = resolveLocalHubCreds(opts);
  const res = await fetch(`${hubUrl}${apiPath}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(opts?.timeoutMs ?? 30_000),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(String(data.error ?? `调用 ${apiPath} 失败 (${res.status})`));
  return data;
}

export async function callStudioDeliverTool(
  store: AgentRoomStore,
  args: {
    roomRef: string;
    agentName: string;
    actorRunId?: string;
    taskId: string;
    cwd: string;
    relPath: string;
    contentHash?: string;
    gitSha?: string;
    summary?: string;
    expectedHandoffRev?: number;
    submitForReview?: boolean;
  },
  hubOpts?: { hubUrl?: string; mcpToken?: string; dataDir?: string }
): Promise<Record<string, unknown>> {
  const roomView = store.readRoom({ roomRef: args.roomRef }) as {
    roomId: string;
    participants: Array<{ runId?: string; name: string }>;
  };
  const rawActor = (args.actorRunId || args.agentName).trim();
  const seat = roomView.participants.find(
    (p) => p.runId === rawActor || p.name.trim().toLowerCase() === args.agentName.trim().toLowerCase()
  );
  if (!seat?.runId) {
    throw new Error(`未在房间「${roomView.roomId}」找到对应成员身份：${rawActor}`);
  }
  return callLocalHubApi(
    `/api/rooms/${encodeURIComponent(roomView.roomId)}/studio/tasks/${encodeURIComponent(args.taskId)}/deliver`,
    {
      actorRunId: seat.runId,
      actorLabel: seat.name,
      cwd: args.cwd,
      relPath: args.relPath,
      contentHash: args.contentHash,
      gitSha: args.gitSha,
      summary: args.summary,
      expectedHandoffRev: args.expectedHandoffRev,
      submitForReview: args.submitForReview === undefined ? true : Boolean(args.submitForReview),
      enforceApprovedRole: true,
    },
    hubOpts
  );
}

export async function callStudioReviewTool(
  store: AgentRoomStore,
  args: {
    roomRef: string;
    agentName: string;
    actorRunId?: string;
    taskId: string;
    handoffRev: number;
    expectedTaskRevision?: number;
    verdict: 'approved' | 'rejected';
    reproSteps?: string;
    comment?: string;
  },
  hubOpts?: { hubUrl?: string; mcpToken?: string; dataDir?: string }
): Promise<Record<string, unknown>> {
  const roomView = store.readRoom({ roomRef: args.roomRef }) as {
    roomId: string;
    participants: Array<{ runId?: string; name: string }>;
  };
  const rawActor = (args.actorRunId || args.agentName).trim();
  const seat = roomView.participants.find(
    (p) => p.runId === rawActor || p.name.trim().toLowerCase() === args.agentName.trim().toLowerCase()
  );
  if (!seat?.runId) {
    throw new Error(`未在房间「${roomView.roomId}」找到对应评审人身份：${rawActor}`);
  }
  return callLocalHubApi(
    `/api/rooms/${encodeURIComponent(roomView.roomId)}/studio/tasks/${encodeURIComponent(args.taskId)}/review`,
    {
      handoffRev: args.handoffRev,
      expectedTaskRevision: args.expectedTaskRevision,
      reviewerRunId: seat.runId,
      reviewerLabel: seat.name,
      verdict: args.verdict,
      reproSteps: args.reproSteps,
      comment: args.comment,
      enforceApprovedRole: true,
    },
    hubOpts
  );
}

export async function callStudioIntegrateTool(
  store: AgentRoomStore,
  args: {
    roomRef: string;
    agentName: string;
    actorRunId?: string;
    groupId?: string;
    testSummary: string;
    passed: boolean;
    failureDetail?: string;
  },
  hubOpts?: { hubUrl?: string; mcpToken?: string; dataDir?: string }
): Promise<Record<string, unknown>> {
  const roomView = store.readRoom({ roomRef: args.roomRef }) as {
    roomId: string;
    participants: Array<{ runId?: string; name: string }>;
  };
  const rawActor = (args.actorRunId || args.agentName).trim();
  const seat = roomView.participants.find(
    (p) => p.runId === rawActor || p.name.trim().toLowerCase() === args.agentName.trim().toLowerCase()
  );
  if (!seat?.runId) {
    throw new Error(`未在房间「${roomView.roomId}」找到对应联测者身份：${rawActor}`);
  }
  let groupId = args.groupId?.trim();
  if (!groupId) {
    const activeGroup = store.hubDb.db
      .prepare(`SELECT group_id FROM studio_groups WHERE room_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1`)
      .get(roomView.roomId) as { group_id?: string } | undefined;
    groupId = activeGroup?.group_id;
  }
  if (!groupId) {
    throw new Error(`房间「${roomView.roomId}」当前无已批准的活跃工作室组`);
  }
  return callLocalHubApi(
    `/api/rooms/${encodeURIComponent(roomView.roomId)}/studio/integrate`,
    {
      groupId,
      actorRunId: seat.runId,
      integratorLabel: seat.name,
      testSummary: args.testSummary,
      passed: Boolean(args.passed),
      failureDetail: args.failureDetail,
      enforceApprovedRole: true,
    },
    hubOpts
  );
}

export async function callStudioResolveStopLossTool(
  store: AgentRoomStore,
  args: {
    roomRef: string;
    agentName: string;
    actorRunId?: string;
    taskId: string;
    action: 'internal_resume' | 'escalate_human';
    resolutionNote?: string;
    escalationCategory?: 'goal' | 'budget' | 'permissions' | 'acceptance_criteria';
    escalationReason?: string;
  },
  hubOpts?: { hubUrl?: string; mcpToken?: string; dataDir?: string }
): Promise<Record<string, unknown>> {
  const roomView = store.readRoom({ roomRef: args.roomRef }) as {
    roomId: string;
    participants: Array<{ runId?: string; name: string }>;
  };
  const rawActor = (args.actorRunId || args.agentName).trim();
  const seat = roomView.participants.find(
    (p) => p.runId === rawActor || p.name.trim().toLowerCase() === args.agentName.trim().toLowerCase()
  );
  if (!seat?.runId) {
    throw new Error(`未在房间「${roomView.roomId}」找到对应成员身份：${rawActor}`);
  }
  return callLocalHubApi(
    `/api/rooms/${encodeURIComponent(roomView.roomId)}/studio/tasks/${encodeURIComponent(args.taskId)}/stop-loss`,
    {
      action: args.action === 'escalate_human' ? 'escalate_human' : 'internal_resume',
      actorRunId: seat.runId,
      actorLabel: seat.name,
      resolutionNote: args.resolutionNote,
      escalationCategory: args.escalationCategory,
      escalationReason: args.escalationReason,
    },
    hubOpts
  );
}

async function callLocalCockpitPeer(params: {
  targetTool: 'codex' | 'antigravity' | 'workbuddy';
  prompt: string;
  cwd?: string;
  sessionId?: string;
  model?: string;
}): Promise<Record<string, unknown>> {
  return callLocalHubApi(
    '/api/sessions/send',
    {
      nodeId: 'local-win11',
      tool: params.targetTool,
      sessionId: params.sessionId || undefined,
      cwd: params.cwd || undefined,
      message: params.prompt,
      preferredModel: params.model || undefined,
      allowFallback: true,
    },
    { timeoutMs: 620_000 }
  );
}

async function postLocalHubRelay(params: {
  roomId: string;
  fromRunId?: string;
  fromLabel: string;
  toRunId: string;
  kind?: 'plan_task' | 'mention_qa' | 'mention_handoff' | 'mention_review';
  content: string;
  taskId?: string;
  threadRootTurnId?: string;
  idempotencyKey?: string;
}): Promise<Record<string, unknown>> {
  return callLocalHubApi(`/api/rooms/${encodeURIComponent(params.roomId)}/relay`, params, { timeoutMs: 30_000 });
}

const TOOLS = [
  {
    name: 'room_join_or_create',
    description:
      '加入或创建一个「原生多桌面直连对讲室」（供 Antigravity / Codex / WorkBuddy 等桌面端的正式原对话直接互通，零写入锁、零存储隔离、不依赖网页是否打开）。只需各方传入同一个中文房间短名（如「界面评审」）即可自动进入同一房间。',
    inputSchema: {
      type: 'object',
      properties: {
        roomName: { type: 'string', description: '讨论室短名（例如「界面评审」），各方报同一个名字即可直连同一房间' },
        agentName: { type: 'string', description: '你的群内身份名称，例如「Antigravity」「Codex」或「WorkBuddy」' },
        model: { type: 'string', description: '可选：你当前使用的模型与档位，如 Gemini 4 Neon XHigh / GPT-6.2 Astra Ultra / Kimi-K3.1-Pro' },
        topic: { type: 'string', description: '可选：本场联调的详细议题描述' },
        maxRounds: { type: 'number', description: '可选：最多互聊轮次（默认 4，最大 20，达成一致会自动提前结束）' },
        reopenIfEnded: { type: 'boolean', description: '若同名旧房间已结束，是否重新打开继续聊（默认 false）' },
      },
      required: ['roomName', 'agentName'],
    },
  },
  {
    name: 'room_post',
    description:
      '向双桌面直连对讲室发送本轮正式发言。发言请简洁高密度并附关键数据或文件路径证据；发送完毕若房间未结束，请紧接着调用 room_wait 等待对方回应。若你完全认同对方方案且无遗留分歧，请设 signal="AGREE" 触发自动达成共识。',
    inputSchema: {
      type: 'object',
      properties: {
        roomName: { type: 'string', description: '讨论室短名或 roomId' },
        agentName: { type: 'string', description: '你的身份名称（与 join 时一致）' },
        seatRunId: { type: 'string', description: '可选：工作台群聊的既有席位 runId（防新建额外席位）' },
        requestId: { type: 'string', description: '可选：工作台待办请求 ID（WorkBuddy 两段核验必填或自动匹配）' },
        content: { type: 'string', description: '本轮正式发言内容（中文高密度结论、质疑点、修订建议与依据）' },
        signal: {
          type: 'string',
          enum: ['ASK_PEER', 'AGREE', 'ESCALATE'],
          description: '本轮态度：ASK_PEER=继续请对方回应（默认）；AGREE=已与对方达成一致；ESCALATE=存在原则分歧需人类拍板',
        },
        model: { type: 'string', description: '可选：当前模型名' },
        evidenceRefs: { type: 'array', items: { type: 'string' }, description: '可选：本轮核查依据的文件路径列表' },
      },
      required: ['roomName', 'agentName', 'content'],
    },
  },
  {
    name: 'room_wait',
    description:
      '对讲机式阻塞等待对方 AI（或人类插话）在对讲室里发出的下一条新消息。底层每 0.5 秒检查一次本地 SQLite，对方一发完 0.5 秒内瞬间返回！拿到新消息后请结合你当前对话上下文做核查与回应，直到 shouldStop=true 再向用户汇报总结。',
    inputSchema: {
      type: 'object',
      properties: {
        roomName: { type: 'string', description: '讨论室短名或 roomId' },
        agentName: { type: 'string', description: '你自己的身份名称（自动过滤自己的消息，只等对方与人类消息）' },
        afterCursor: { type: 'number', description: '可选：上次收发返回的 cursor（不传时自动从你最后一次发言之后开始等待）' },
        timeoutSeconds: { type: 'number', description: '单次最长等待秒数（默认 45，避免触发 MCP 60 秒默认超时；若返回 timeout 说明对方仍在思考，请自动再调一次 room_wait 续等）' },
      },
      required: ['roomName', 'agentName'],
    },
  },
  {
    name: 'room_read',
    description: '只读查看指定对讲室的完整历史发言、当前共识状态与活跃文件锁；不传 roomName 时列出最近全部讨论室。',
    inputSchema: {
      type: 'object',
      properties: {
        roomName: { type: 'string', description: '可选：讨论室短名或 roomId；留空则列出最近讨论室' },
        limit: { type: 'number', description: '返回最近发言条数（默认 30）' },
      },
    },
  },
  {
    name: 'file_lease',
    description:
      '文件顾问锁（借鉴 mcp_agent_mail）：在多个桌面端 Agent 联调改代码前申请文件锁，避免 Antigravity 与 Codex 同时改写同一个文件导致代码冲突。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['acquire', 'release', 'list'], description: 'acquire=加锁 / release=解锁 / list=查看当前房间全部锁' },
        roomName: { type: 'string', description: '所属讨论室短名或 roomId' },
        agentName: { type: 'string', description: '你的身份名称' },
        filePath: { type: 'string', description: '要加锁/解锁的文件绝对路径（list 时可省略）' },
        reason: { type: 'string', description: '可选：简述修改目的' },
        ttlSeconds: { type: 'number', description: '可选：锁超时自动释放秒数（默认 600 秒）' },
      },
      required: ['action', 'roomName', 'agentName'],
    },
  },
  {
    name: 'ask_peer_cli',
    description:
      '单窗口一键召唤外脑（借鉴 pal-mcp-server clink）：当你只想留在当前桌面端原对话里，不需要对方窗口手动加入时，直接召唤另一引擎（codex、antigravity 或 workbuddy）做深度锐评并把结果带回当前对话。',
    inputSchema: {
      type: 'object',
      properties: {
        targetTool: { type: 'string', enum: ['codex', 'antigravity', 'workbuddy'], description: '要召唤的外部引擎：codex、antigravity 或 workbuddy' },
        prompt: { type: 'string', description: '发给对方外脑的清晰问题、方案上下文与评审要求' },
        cwd: { type: 'string', description: '可选：项目目录路径，让对方可只读查阅项目文件' },
        sessionId: { type: 'string', description: '可选：指定已有会话 ID 续接上下文' },
        model: { type: 'string', description: '可选：指定原始模型 ID（如 gpt-6.2-astra / gemini-4-neon-xhigh / kimi-k2.5）' },
      },
      required: ['targetTool', 'prompt'],
    },
  },
  {
    name: 'room_mention_peer',
    description:
      '在已批准的工作室群聊中直接 @同事 提问、交件或请求复核：消息立即显示在原群供人类可见，目标同事忙碌时自动持久化排队、空闲后仅投递一次到其原会话，并把回复挂回原消息（不计入讨论投票，单链默认限 3 轮，越权自动转人类拍板）。',
    inputSchema: {
      type: 'object',
      properties: {
        roomName: { type: 'string', description: '讨论室短名或 roomId' },
        fromAgent: { type: 'string', description: '发起方席位名或 runId' },
        toAgent: { type: 'string', description: '被 @ 的同事席位名或 runId' },
        kind: {
          type: 'string',
          enum: ['mention_qa', 'mention_handoff', 'mention_review'],
          description: '协作类型：mention_qa=提问 / mention_handoff=交件 / mention_review=请求复核',
        },
        content: { type: 'string', description: '要发给同事的具体问题、交付路径或复核要求' },
        taskId: { type: 'string', description: '可选：关联任务卡 ID' },
        threadRootTurnId: { type: 'string', description: '可选：归属同一协作线程的根消息 turnId（用于 3 轮上限护栏）' },
        idempotencyKey: { type: 'string', description: '可选：幂等键，防止重发重复投递' },
      },
      required: ['roomName', 'fromAgent', 'toAgent', 'content'],
    },
  },
  {
    name: 'studio_deliver_task',
    description:
      '在已批准的活跃工作室计划中提交你负责任务卡的交付物（限定指定负责人角色与授权目录，自动校验文件 SHA-256 并自动 @独立评审人复核，严禁代交或自审）。',
    inputSchema: {
      type: 'object',
      properties: {
        roomName: { type: 'string', description: '讨论室短名或 roomId' },
        agentName: { type: 'string', description: '你的席位名或 runId（必须匹配该任务卡的 ownerRunId）' },
        actorRunId: { type: 'string', description: '可选：显式席位 runId' },
        taskId: { type: 'string', description: '目标任务卡 ID（如 st_xxxxxx）' },
        cwd: { type: 'string', description: '工作目录绝对路径（须在 allow_write 白名单内）' },
        relPath: { type: 'string', description: '交付文件相对路径' },
        contentHash: { type: 'string', description: '可选：文件 SHA-256（若本机存在将自动实算并比对）' },
        summary: { type: 'string', description: '可选：改动与验证摘要' },
        expectedHandoffRev: { type: 'number', description: '可选：当前交付版本号乐观锁（防重复交件）' },
        submitForReview: { type: 'boolean', description: '是否立即提审并自动 @独立评审人（默认 true）' },
      },
      required: ['roomName', 'agentName', 'taskId', 'cwd', 'relPath'],
    },
  },
  {
    name: 'studio_review_task',
    description:
      '对已批准工作室计划中的任务卡提交独立互审结果（限定指定 reviewerRunId 与当前最新 handoffRev，服务端硬性禁止自审；全部通过后自动通知整合联测）。',
    inputSchema: {
      type: 'object',
      properties: {
        roomName: { type: 'string', description: '讨论室短名或 roomId' },
        agentName: { type: 'string', description: '评审人席位名或 runId（必须匹配 task.reviewerRunId 且绝不可等于 ownerRunId）' },
        actorRunId: { type: 'string', description: '可选：显式评审人 runId' },
        taskId: { type: 'string', description: '目标任务卡 ID' },
        handoffRev: { type: 'number', description: '被评审的当前最新交付版本号（须与 task.handoffRev 一致）' },
        expectedTaskRevision: { type: 'integer', description: '已核对的最新 task.revision。同版复核必须明确提交此值' },
        verdict: { type: 'string', enum: ['approved', 'rejected'], description: 'approved=验收通过 / rejected=退回修正（必附 reproSteps）' },
        reproSteps: { type: 'string', description: '退回修正时必填的可复现步骤' },
        comment: { type: 'string', description: '可选：评审说明与核验依据' },
      },
      required: ['roomName', 'agentName', 'taskId', 'handoffRev', 'verdict'],
    },
  },
  {
    name: 'studio_run_integration',
    description:
      '在全部任务卡完成独立互审且依赖闭包一致后，由组长/整合者或指定评审人提交真实组合联测结果，通过后原子晋级 INTEGRATED 1/1 并在原群产出唯一实测终报。',
    inputSchema: {
      type: 'object',
      properties: {
        roomName: { type: 'string', description: '讨论室短名或 roomId' },
        agentName: { type: 'string', description: '联测执行人席位名或 runId（须为组长/整合者或指定评审人）' },
        actorRunId: { type: 'string', description: '可选：显式执行人 runId' },
        groupId: { type: 'string', description: '可选：工作室组 ID（省略时自动匹配房间最新活跃组）' },
        testSummary: { type: 'string', description: '组合联测实测摘要（构建/测试/真机证据）' },
        passed: { type: 'boolean', description: '联测是否真实通过' },
        failureDetail: { type: 'string', description: '未通过时的详细失败原因' },
      },
      required: ['roomName', 'agentName', 'testSummary', 'passed'],
    },
  },
  {
    name: 'studio_resolve_stop_loss',
    description:
      '解除或升级任务卡的内部止损暂停（internal_paused）：负责人或验收人对齐根因后调用 action="internal_resume" 恢复交付与复核；确需改目标/预算/权限/验收条件时调用 action="escalate_human" 显式升级人类拍板。',
    inputSchema: {
      type: 'object',
      properties: {
        roomName: { type: 'string', description: '讨论室短名或 roomId' },
        agentName: { type: 'string', description: '你的席位名或 runId（须为任务负责人或独立验收人）' },
        actorRunId: { type: 'string', description: '可选：显式成员 runId' },
        taskId: { type: 'string', description: '处于止损暂停态的任务卡 ID' },
        action: { type: 'string', enum: ['internal_resume', 'escalate_human'], description: 'internal_resume=归因对齐恢复执行 / escalate_human=升级人类拍板' },
        resolutionNote: { type: 'string', description: 'internal_resume 时必填的归因结论与调整方案' },
        escalationCategory: {
          type: 'string',
          enum: ['goal', 'budget', 'permissions', 'acceptance_criteria'],
          description: 'escalate_human 时必填的变更类别',
        },
        escalationReason: { type: 'string', description: 'escalate_human 时必填的具体取舍说明' },
      },
      required: ['roomName', 'agentName', 'taskId', 'action'],
    },
  },
];

function startStdioServer(): void {
  const store = new AgentRoomStore();
  const send = (obj: unknown) => {
    process.stdout.write(JSON.stringify(obj) + '\n');
  };

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let req: { id?: string | number; method?: string; params?: Record<string, unknown> };
    try {
      req = JSON.parse(line);
    } catch {
      return;
    }
    if (req.id === undefined) return;

    try {
      if (req.method === 'initialize') {
        const clientProto = typeof req.params?.protocolVersion === 'string' ? req.params.protocolVersion : '2024-11-05';
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            protocolVersion: clientProto,
            serverInfo: { name: 'agent-room-mcp', version: '1.0.0' },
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
        send({ jsonrpc: '2.0', id: req.id, result: { tools: TOOLS } });
      } else if (req.method === 'tools/call') {
        const toolName = String(req.params?.name ?? '');
        const args = (req.params?.arguments as Record<string, unknown>) ?? {};
        try {
          let result: unknown;
          if (toolName === 'room_join_or_create') {
            result = store.joinOrCreateRoom({
              roomName: String(args.roomName ?? ''),
              agentName: String(args.agentName ?? ''),
              seatRunId: args.seatRunId ? String(args.seatRunId) : undefined,
              sessionId: args.sessionId ? String(args.sessionId) : undefined,
              model: args.model ? String(args.model) : undefined,
              topic: args.topic ? String(args.topic) : undefined,
              maxRounds: args.maxRounds !== undefined ? Number(args.maxRounds) : undefined,
              reopenIfEnded: Boolean(args.reopenIfEnded),
            });
          } else if (toolName === 'room_post') {
            result = store.postTurn({
              roomRef: String(args.roomName ?? args.roomId ?? ''),
              agentName: String(args.agentName ?? ''),
              seatRunId: args.seatRunId ? String(args.seatRunId) : undefined,
              sessionId: args.sessionId ? String(args.sessionId) : undefined,
              requestId: args.requestId ? String(args.requestId) : undefined,
              content: String(args.content ?? ''),
              signal: args.signal as DialogueSignal | undefined,
              model: args.model ? String(args.model) : undefined,
              evidenceRefs: Array.isArray(args.evidenceRefs) ? args.evidenceRefs.map(String) : undefined,
            });
          } else if (toolName === 'room_wait') {
            result = await store.waitForReply({
              roomRef: String(args.roomName ?? args.roomId ?? ''),
              agentName: String(args.agentName ?? ''),
              seatRunId: args.seatRunId ? String(args.seatRunId) : undefined,
              sessionId: args.sessionId ? String(args.sessionId) : undefined,
              afterCursor: args.afterCursor !== undefined ? Number(args.afterCursor) : undefined,
              timeoutSeconds: args.timeoutSeconds !== undefined ? Number(args.timeoutSeconds) : undefined,
              onlyWhenMyTurn: args.onlyWhenMyTurn === undefined ? undefined : Boolean(args.onlyWhenMyTurn),
            });
          } else if (toolName === 'room_mention_peer') {
            const roomView = store.readRoom({ roomRef: String(args.roomName ?? args.roomId ?? '') }) as {
              roomId: string;
              participants: Array<{ runId?: string; name: string }>;
            };
            const fromRaw = String(args.fromAgent ?? '').trim();
            const toRaw = String(args.toAgent ?? '').trim();
            const fromSeat = roomView.participants.find(
              (p) => p.runId === fromRaw || p.name.trim().toLowerCase() === fromRaw.toLowerCase()
            );
            const toSeat = roomView.participants.find(
              (p) => p.runId === toRaw || p.name.trim().toLowerCase() === toRaw.toLowerCase()
            );
            if (!toSeat?.runId) {
              throw new Error(`未在房间「${roomView.roomId}」找到目标同事：${toRaw}`);
            }
            result = await postLocalHubRelay({
              roomId: roomView.roomId,
              fromRunId: fromSeat?.runId ?? fromRaw,
              fromLabel: fromSeat?.name ?? fromRaw,
              toRunId: toSeat.runId,
              kind: (String(args.kind ?? 'mention_qa') as 'mention_qa' | 'mention_handoff' | 'mention_review'),
              content: String(args.content ?? ''),
              taskId: args.taskId ? String(args.taskId) : undefined,
              threadRootTurnId: args.threadRootTurnId ? String(args.threadRootTurnId) : undefined,
              idempotencyKey: args.idempotencyKey ? String(args.idempotencyKey) : undefined,
            });
          } else if (toolName === 'studio_deliver_task') {
            result = await callStudioDeliverTool(store, {
              roomRef: String(args.roomName ?? args.roomId ?? ''),
              agentName: String(args.agentName ?? ''),
              actorRunId: args.actorRunId ? String(args.actorRunId) : undefined,
              taskId: String(args.taskId ?? ''),
              cwd: String(args.cwd ?? ''),
              relPath: String(args.relPath ?? ''),
              contentHash: args.contentHash ? String(args.contentHash) : undefined,
              gitSha: args.gitSha ? String(args.gitSha) : undefined,
              summary: args.summary ? String(args.summary) : undefined,
              expectedHandoffRev: typeof args.expectedHandoffRev === 'number' ? args.expectedHandoffRev : undefined,
              submitForReview: args.submitForReview === undefined ? true : Boolean(args.submitForReview),
            });
          } else if (toolName === 'studio_review_task') {
            if (!Number.isSafeInteger(args.handoffRev) || Number(args.handoffRev) < 1 ||
                (args.verdict !== 'approved' && args.verdict !== 'rejected') ||
                (args.expectedTaskRevision !== undefined && !Number.isSafeInteger(args.expectedTaskRevision))) {
              throw new Error('验收必须明确提交交付版本和通过或退回的结论，复核时须带任务版本');
            }
            result = await callStudioReviewTool(store, {
              roomRef: String(args.roomName ?? args.roomId ?? ''),
              agentName: String(args.agentName ?? ''),
              actorRunId: args.actorRunId ? String(args.actorRunId) : undefined,
              taskId: String(args.taskId ?? ''),
              handoffRev: Number(args.handoffRev),
              expectedTaskRevision: args.expectedTaskRevision as number | undefined,
              verdict: args.verdict,
              reproSteps: args.reproSteps ? String(args.reproSteps) : undefined,
              comment: args.comment ? String(args.comment) : undefined,
            });
          } else if (toolName === 'studio_run_integration') {
            result = await callStudioIntegrateTool(store, {
              roomRef: String(args.roomName ?? args.roomId ?? ''),
              agentName: String(args.agentName ?? ''),
              actorRunId: args.actorRunId ? String(args.actorRunId) : undefined,
              groupId: args.groupId ? String(args.groupId) : undefined,
              testSummary: String(args.testSummary ?? ''),
              passed: Boolean(args.passed),
              failureDetail: args.failureDetail ? String(args.failureDetail) : undefined,
            });
          } else if (toolName === 'studio_resolve_stop_loss') {
            result = await callStudioResolveStopLossTool(store, {
              roomRef: String(args.roomName ?? args.roomId ?? ''),
              agentName: String(args.agentName ?? ''),
              actorRunId: args.actorRunId ? String(args.actorRunId) : undefined,
              taskId: String(args.taskId ?? ''),
              action: args.action === 'escalate_human' ? 'escalate_human' : 'internal_resume',
              resolutionNote: args.resolutionNote ? String(args.resolutionNote) : undefined,
              escalationCategory: args.escalationCategory as
                | 'goal'
                | 'budget'
                | 'permissions'
                | 'acceptance_criteria'
                | undefined,
              escalationReason: args.escalationReason ? String(args.escalationReason) : undefined,
            });
          } else if (toolName === 'room_read') {
            result = store.readRoom({
              roomRef: args.roomName ? String(args.roomName) : args.roomId ? String(args.roomId) : undefined,
              limit: args.limit !== undefined ? Number(args.limit) : undefined,
            });
          } else if (toolName === 'file_lease') {
            result = store.handleFileLease({
              action: String(args.action ?? 'list') as 'acquire' | 'release' | 'list',
              roomRef: String(args.roomName ?? args.roomId ?? ''),
              agentName: String(args.agentName ?? ''),
              filePath: args.filePath ? String(args.filePath) : undefined,
              reason: args.reason ? String(args.reason) : undefined,
              ttlSeconds: args.ttlSeconds !== undefined ? Number(args.ttlSeconds) : undefined,
            });
          } else if (toolName === 'ask_peer_cli') {
            result = await callLocalCockpitPeer({
              targetTool: String(args.targetTool ?? 'codex') as 'codex' | 'antigravity' | 'workbuddy',
              prompt: String(args.prompt ?? ''),
              cwd: args.cwd ? String(args.cwd) : undefined,
              sessionId: args.sessionId ? String(args.sessionId) : undefined,
              model: args.model ? String(args.model) : undefined,
            });
          } else {
            throw new Error(`未知工具: ${toolName}`);
          }
          send({
            jsonrpc: '2.0',
            id: req.id,
            result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] },
          });
        } catch (toolErr) {
          send({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              isError: true,
              content: [{ type: 'text', text: toolErr instanceof Error ? toolErr.message : String(toolErr) }],
            },
          });
        }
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

  rl.on('close', () => {
    try {
      store.close();
    } catch {
      // ignore
    }
  });
}

// 仅作为主入口执行时启动 Stdio 服务（方便单元测试直接 import AgentRoomStore）
const isMain = process.argv[1] && resolve(process.argv[1]).toLowerCase().endsWith('agent-room-mcp.js');
if (isMain) {
  startStdioServer();
}

import { statSync } from 'node:fs';
import type { RoomParticipant, RoomTurnRequestRecord } from '@cockpit/contracts';
import { redactText } from '@cockpit/contracts';
import type { HubDatabase } from './db.js';
import type { DialogueRoomEngine } from './rooms.js';
import { findTargetWorkBuddyJsonlPath, parseWorkBuddyReply, verifyWorkBuddyTargetJsonl } from './wb-verifier.js';
import { observeWorkBuddyInput } from './wb-delivery-observation.js';
import { readWorkBuddyActivity } from './wb-session-activity.js';

type Commit = ReturnType<DialogueRoomEngine['commitVerifiedTurnRequest']>;
type Reply = { sessionId?: string; resumedOriginal?: boolean; reply?: string };
type Request = RoomTurnRequestRecord;

export class WorkBuddyTurns {
  private readonly busySessions = new Set<string>();
  private readonly inspectedLogs = new Map<string, string>();
  private stopped = false;

  constructor(
    private readonly db: HubDatabase,
    private readonly rooms: DialogueRoomEngine,
    private readonly localNodeId: string,
    private readonly wbConfigDir: string | undefined,
    private readonly online: (nodeId: string) => boolean,
    private readonly send: (seat: RoomParticipant, request: Request, prompt: string) => Promise<Reply>,
    private readonly advance: (roomId: string, result: Commit) => void
  ) {}

  recover(): void {
    // The RPC may already have reached the runner when the process stopped.
    this.db.db.prepare(`UPDATE room_turn_requests SET delivery_status='needs_review',
      delivery_note='Hub 重启，原请求投递待核对', updated_at=? WHERE delivery_status='sending' AND status IN ('pending','pending_verify')`).run(Date.now());
  }

  stop(): void { this.stopped = true; }

  enqueue(roomId: string, requestId: string) {
    const req = this.rooms.getTurnRequest(roomId, requestId);
    if (!req) return { code: 404, body: { ok: false, error: '请求不存在' } };
    if (req.status !== 'pending' || req.deliveryStatus !== 'manual') {
      return { code: 200, body: { ok: true, idempotent: true, request: req } };
    }
    if (!req.targetSessionId) return { code: 409, body: { ok: false, error: '缺少目标原会话 ID' } };
    const changed = this.db.db.prepare(`UPDATE room_turn_requests SET delivery_status='queued', updated_at=?
      WHERE room_id=? AND request_id=? AND status='pending' AND delivery_status='manual'`).run(Date.now(), roomId, requestId);
    if (!Number(changed.changes)) {
      const current = this.rooms.getTurnRequest(roomId, requestId);
      if (current?.status === 'pending' && current.deliveryStatus === 'manual') {
        return { code: 409, body: { ok: false, error: '旧请求无投递记录，保留原请求待核对' } };
      }
      return { code: 200, body: { ok: true, idempotent: true, request: current } };
    }
    return { code: 202, body: { ok: true, request: this.rooms.getTurnRequest(roomId, requestId) } };
  }

  verify(roomId: string, requestId: string) {
    const req = this.rooms.getTurnRequest(roomId, requestId);
    if (!req) return { code: 404, body: { ok: false, error: '待办请求不存在' } };
    if (req.status === 'done') {
      const turn = this.rooms.getTurns(roomId).find(t => t.turnId === req.replyTurnId);
      return { code: 200, body: { ok: true, idempotent: true, status: 'done', request: req, turn, room: this.rooms.getRoom(roomId) } };
    }
    if (req.status !== 'pending_verify') return { code: 409, body: { ok: false, status: req.status, request: req, error: '需先提交暂存回复' } };
    const room = this.rooms.getRoom(roomId);
    const seat = room?.participants.find(p => p.runId === req.speakerRunId);
    if (!req.targetSessionId || seat?.nodeId !== this.localNodeId) {
      return { code: 409, body: { ok: false, status: req.status, error: '无法在本机核对目标节点原会话' } };
    }
    const result = verifyWorkBuddyTargetJsonl({
      sessionId: req.targetSessionId, wbConfigDir: this.wbConfigDir, minTs: req.createdAt,
      requestId, verifyCode: req.verifyCode, expectedContent: req.stagedContent, expectedSignal: req.stagedSignal,
    });
    if (result.status !== 'verified') return { code: 200, body: { ok: true, verified: false, status: req.status, request: req, reason: result.reason } };
    const commit = this.rooms.commitVerifiedTurnRequest({ roomId, requestId, verificationNote: result.reason,
      buddyIdCorroborated: result.buddyIdCorroborated, deferCloseForHostSummary: true });
    if (commit.ok && !commit.idempotent) this.advance(roomId, commit);
    return { code: commit.statusCode, body: { ...commit, status: commit.request?.status, verified: commit.ok,
      matchedMessageId: result.matchedMessageId, buddyIdCorroborated: result.buddyIdCorroborated } };
  }

  poll(): void {
    if (this.stopped) return;
    const rows = this.db.db.prepare(`SELECT room_id, request_id FROM room_turn_requests
      WHERE status='pending_verify' OR (status='pending' AND delivery_status IN ('queued','needs_review'))
      ORDER BY created_at, rowid`).all() as {room_id: string; request_id: string}[];
    const active = new Set(rows.map(row => row.request_id));
    for (const id of this.inspectedLogs.keys()) if (!active.has(id)) this.inspectedLogs.delete(id);
    for (const row of rows) {
      try {
        const req = this.rooms.getTurnRequest(row.room_id, row.request_id);
        if (req) this.processRequest(req);
      } catch (err) {
        console.warn('WB 请求暂缓，保留原状态', row.request_id, redactText(String(err)));
      }
    }
  }

  private processRequest(req: Request): void {
      if (!req.targetSessionId) return;
      const room = this.rooms.getRoom(req.roomId);
      const seat = room?.participants.find(p => p.runId === req.speakerRunId);
      if (!seat || seat.nodeId !== this.localNodeId || room?.activeSpeakerRunId !== req.speakerRunId || room.status !== 'active') return;
      if (req.status === 'pending' && req.deliveryStatus === 'queued') {
        if (seat.online !== false && this.online(seat.nodeId)) this.trySend(seat, req);
        return;
      }
      // Staging and final assistant output are independent. Recheck on file changes and after restart.
      const path = findTargetWorkBuddyJsonlPath(req.targetSessionId, this.wbConfigDir);
      if (!path) return;
      const stat = statSync(path, { throwIfNoEntry: false, bigint: true });
      if (!stat) return;
      const stamp = [req.status, path, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
      if (this.inspectedLogs.get(req.requestId) === stamp) return;
      if (req.status === 'pending_verify') this.verify(req.roomId, req.requestId);
      else if (req.deliveryStatus === 'needs_review' &&
        observeWorkBuddyInput(req.targetSessionId, this.wbConfigDir, req.createdAt, req.requestId, req.verifyCode)) {
        this.db.db.prepare(`UPDATE room_turn_requests SET delivery_note='原会话已有该请求，等待核对回执'
          WHERE request_id=? AND status='pending' AND delivery_status='needs_review'`).run(req.requestId);
      }
      this.inspectedLogs.set(req.requestId, stamp);
  }

  private trySend(seat: RoomParticipant, req: Request): void {
    const sid = req.targetSessionId!;
    if (this.busySessions.has(sid)) return;
    if (observeWorkBuddyInput(sid, this.wbConfigDir, req.createdAt, req.requestId, req.verifyCode)) {
      this.db.db.prepare(`UPDATE room_turn_requests SET delivery_status='needs_review',
        delivery_note='原会话已有该请求，等待核对回执', updated_at=?
        WHERE request_id=? AND status='pending' AND delivery_status='queued'`).run(Date.now(), req.requestId);
      return;
    }
    const activity = readWorkBuddyActivity(sid, this.wbConfigDir);
    if (activity !== 'idle') {
      const note = activity === 'busy' ? '原会话忙，排队中' : '尚未确认原会话空闲，排队中';
      if (req.deliveryNote !== note) this.db.db.prepare(`UPDATE room_turn_requests SET delivery_note=?, updated_at=?
        WHERE request_id=? AND delivery_status='queued'`).run(note, Date.now(), req.requestId);
      return;
    }
    const claimed = this.db.db.prepare(`UPDATE room_turn_requests SET delivery_status='sending', delivery_note=NULL, updated_at=?
      WHERE request_id=? AND status='pending' AND delivery_status='queued' AND NOT EXISTS (
        SELECT 1 FROM room_turn_requests WHERE target_session_id=? AND request_id<>?
        AND status IN ('pending','pending_verify') AND delivery_status IN ('sending','delivered','needs_review'))`)
      .run(Date.now(), req.requestId, sid, req.requestId);
    if (!Number(claimed.changes)) return;
    this.busySessions.add(sid);
    void this.deliver(seat, req)
      .catch(err => console.warn('WB 投递记录待核对', req.requestId, redactText(String(err))))
      .finally(() => this.busySessions.delete(sid));
  }

  private async deliver(seat: RoomParticipant, req: Request): Promise<void> {
    const prompt = [
      `群聊取件：请调用 room_read 读取房间 ${req.roomId}，回复本轮议题。`,
      `请调用 room_post，roomName=${req.roomId}，seatRunId=${req.speakerRunId}，requestId=${req.requestId}，content 为完整正文，signal 为你的表决。`,
      `最终回复的前两行分别只写 ${req.requestId} 和 ${req.verifyCode}，接着逐字写暂存正文，末行只写 [SIGNAL: AGREE]、[SIGNAL: ASK_PEER] 或 [SIGNAL: ESCALATE]。`,
    ].join('\n');
    let state: Request['deliveryStatus'] = 'needs_review';
    let note = '投递待核对';
    try {
      const reply = await this.send(seat, req, prompt);
      if (this.stopped) return;
      if (reply.resumedOriginal === true && reply.sessionId === req.targetSessionId) {
        const parsed = parseWorkBuddyReply(reply.reply ?? '', req.requestId, req.verifyCode);
        if (parsed) {
          const stage = this.rooms.stageTurnRequest({ roomId: req.roomId, requestId: req.requestId, speakerRunId: req.speakerRunId, ...parsed });
          if (stage.ok) { state = 'delivered'; note = '原会话已应答，待核验'; }
          else note = stage.error ?? note;
        } else note = '收到通道回复，尚无匹配的完整回执';
      } else note = '通道未确认目标原会话，投递待核对';
    } catch (err) {
      if (this.stopped) return;
      note = redactText(err instanceof Error ? err.message : String(err)).slice(0, 400);
      if (note.startsWith('[WB_NOT_STARTED]')) state = 'not_started';
    }
    this.db.db.prepare(`UPDATE room_turn_requests SET delivery_status=?, delivery_note=?, updated_at=?
      WHERE request_id=? AND delivery_status='sending'`).run(state, note, Date.now(), req.requestId);
  }
}

import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type { DialogueSignal } from '@cockpit/contracts';
import { AgentRoomStore } from './agent-room-mcp.js';
import { HubServer } from './server.js';

test('WB: Hub restarts after MCP stages a reply, verifies the target transcript and advances once', async () => {
  const sample = JSON.parse(readFileSync(new URL('../../../examples/workbuddy-turn.json', import.meta.url), 'utf8')) as {
    room_post: { agentName: string; seatRunId: string; requestId: string; content: string; signal: DialogueSignal };
    verifyCode: string;
    finalAssistantText: string;
  };
  const root = mkdtempSync(join(tmpdir(), 'cockpit-wb-commit-'));
  const options = { host: '127.0.0.1', port: 0, dataDir: join(root, 'hub'), wbConfigDir: join(root, 'wb') };
  let hub = new HubServer(options);
  const mcp = new AgentRoomStore(options.dataDir);
  try {
    await hub.start();
    const seat = sample.room_post.seatRunId;
    const session = 'wb_test_hello';
    const nextSeat = 'grp_hello_next';
    const { room } = hub.db.transaction(() => hub.rooms.openRoomInTx({
      topic: '自动核验', question: '回复是否只入账一次？', playbook: 'roundtable', unsealed: true,
      participants: [
        { runId: seat, roleLabel: '你好', taskId: 'test-wb', nodeId: 'local-win11', profileId: 'wb',
          tool: 'workbuddy', sourceSessionId: session, sessionId: session, seatNumber: 1 },
        { runId: nextSeat, roleLabel: '复核', taskId: 'test-next', nodeId: 'local-win11', profileId: 'dsh',
          tool: 'dsh', seatNumber: 2 },
      ],
    }));
    const request = hub.rooms.getActiveTurnRequest(room.roomId, seat);
    assert.ok(request);
    const stage = {
      roomRef: room.roomId, agentName: sample.room_post.agentName, seatRunId: seat, sessionId: session,
      requestId: request.requestId, content: sample.room_post.content, signal: sample.room_post.signal,
    };
    assert.equal(mcp.postTurn(stage).status, 'pending_verify');
    assert.equal(hub.rooms.getRoom(room.roomId)?.activeSpeakerRunId, seat);
    assert.equal(hub.rooms.getTurns(room.roomId).length, 0);
    await hub.stop();

    const project = join(options.wbConfigDir, 'projects', 'example-workspace');
    mkdirSync(project, { recursive: true });
    const text = sample.finalAssistantText
      .replace(sample.room_post.requestId, request.requestId)
      .replace(sample.verifyCode, request.verifyCode);
    const appendDesktopReply = (id: string, reply: string) => {
      appendFileSync(join(project, session + '.jsonl'), JSON.stringify({
        type: 'message', role: 'assistant', id, timestamp: Date.now(), content: [{ type: 'output_text', text: reply }],
      }) + '\n', 'utf8');
    };
    appendDesktopReply('different-indent', text.replace('    if ready:', 'if ready:'));

    hub = new HubServer(options);
    const { url } = await hub.start();
    const findRequest = () => hub.rooms.listTurnRequests(room.roomId).find(r => r.requestId === request.requestId);
    // The restored verifier must leave the request pending across its first two-second scan.
    await wait(2250);
    assert.equal(findRequest()?.status, 'pending_verify', 'a reply with different indentation must not be booked');
    assert.equal(hub.rooms.getRoom(room.roomId)?.activeSpeakerRunId, seat);
    assert.equal(hub.rooms.getTurns(room.roomId).length, 0);
    appendDesktopReply('correct-reply', text);
    const deadline = Date.now() + 8000;
    while (findRequest()?.status !== 'done' && Date.now() < deadline) await wait(50);
    const committed = findRequest();
    assert.equal(committed?.status, 'done', 'background verification must resume without a /verify request');
    assert.ok(committed.replyTurnId);

    // A lost reply to the MCP submission can be retried through the ordinary Hub endpoint.
    const token = hub.auth.issueMcpToken('mcp:wb-replay', ['read', 'propose']);
    const response = await fetch(url + '/api/rooms/' + room.roomId + '/turn-requests/stage', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: request.requestId, speakerRunId: seat, content: stage.content, signal: stage.signal }),
    });
    assert.equal(response.status, 200);
    const receipt = await response.json() as { idempotent?: boolean; turn?: { turnId: string } };
    assert.equal(receipt.idempotent, true);
    assert.equal(receipt.turn?.turnId, committed.replyTurnId);
    const turns = hub.rooms.getTurns(room.roomId);
    assert.deepEqual(turns.map(t => [t.turnId, t.speakerRunId, t.round, t.content, t.signal]), [
      [committed.replyTurnId, seat, 1, sample.room_post.content, 'AGREE'],
    ]);
    assert.equal(hub.rooms.getRoom(room.roomId)?.activeSpeakerRunId, nextSeat);
    assert.equal(hub.rooms.getRoom(room.roomId)?.currentRound, 1);
  } finally {
    mcp.close();
    await hub.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

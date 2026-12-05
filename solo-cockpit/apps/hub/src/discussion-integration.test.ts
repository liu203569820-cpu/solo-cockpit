import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HubServer } from './server.js';
import type { StudioDivisionDraft, StudioTaskRecord } from '@cockpit/contracts';

async function fixture(t: TestContext, host: 'dsh' | 'codex' = 'dsh') {
  const dir = mkdtempSync(join(tmpdir(), 'discussion-quality-'));
  const hub = new HubServer({ port: 0, dataDir: dir });
  const { url } = await hub.start();
  t.after(async () => { await hub.stop(); rmSync(dir, { recursive: true, force: true }); });
  hub.auth.setDesktopBridgeToken('cockpit_dsh_isolated-test-only');
  const headers = { 'x-cockpit-desktop-bridge': 'cockpit_dsh_isolated-test-only', 'content-type': 'application/json' };
  const members = [host, host === 'dsh' ? 'codex' : 'dsh'].map((tool, i) => ({
    runId: `seat${i}`, taskId: 'test', nodeId: 'isolated', profileId: tool, roleLabel: tool,
    tool: tool as 'dsh' | 'codex', cwd: dir, sessionId: `session${i}`, sourceSessionId: `session${i}`,
  }));
  const { room } = hub.db.transaction(() => hub.rooms.openRoomInTx({ topic: '讨论分工', question: '按采纳方案分工', playbook: 'roundtable', unsealed: true, maxRounds: 4, participants: members }));
  const post = (path: string, body: unknown) => fetch(`${url}/api/rooms/${room.roomId}/${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  return { hub, url, headers, room, members, post };
}

test('authoritative full dialogue prompt is authenticated and bound to speaker/revision', async (t) => {
  const f = await fixture(t);
  const tail = '深度证据'.repeat(200) + '尾部关键边界保留';
  f.hub.rooms.recordTurn({ roomId: f.room.roomId, speakerRunId: 'seat0', speakerLabel: 'dsh', nodeId: 'isolated', artifactRevision: 'v1', proposalVersion: 1, content: tail, signal: 'ASK_PEER' });
  const room = f.hub.rooms.getRoom(f.room.roomId)!;
  const path = `${f.url}/api/rooms/${room.roomId}/dialogue-prompt?speakerRunId=${room.activeSpeakerRunId}&revision=${room.revision}`;
  assert.equal((await fetch(path)).status, 401);
  const stale = await fetch(path.replace(`revision=${room.revision}`, 'revision=0'), { headers: f.headers });
  assert.equal(stale.status, 409);
  const res = await fetch(path, { headers: f.headers });
  assert.equal(res.status, 200);
  assert.ok((await res.json()).prompt.includes('尾部关键边界保留'));
});

test('DSH model summary uses one-shot persistent claim, grounded plan, and idempotent completion', async (t) => {
  const f = await fixture(t);
  const source = f.hub.rooms.recordTurn({ roomId: f.room.roomId, speakerRunId: 'seat0', speakerLabel: 'dsh', nodeId: 'isolated', artifactRevision: 'v1', proposalVersion: 1, content: '我提出按原话引用生成动态分工，验收时交换席位也不能改变归属。', signal: 'AGREE', deferCloseForHostSummary: true }).turn;
  const adoption = f.hub.rooms.recordTurn({ roomId: f.room.roomId, speakerRunId: 'seat1', speakerLabel: 'codex', nodeId: 'isolated', artifactRevision: 'v1', proposalVersion: 1, replyToTurnId: source.turnId, content: '同意采纳动态分工方案，我负责独立验收。', signal: 'AGREE', deferCloseForHostSummary: true }).turn;
  await (f.hub as any).runHostAutoSummary(f.room.roomId, 'consensus');
  assert.equal(f.hub.rooms.getRoom(f.room.roomId)!.pinnedSummary?.status, 'host_timeout_fallback');
  const request = await (await fetch(`${f.url}/api/rooms/${f.room.roomId}/host-summary`, { headers: f.headers })).json();
  assert.equal(request.pending, true);
  assert.ok(request.prompt.includes(source.turnId));
  assert.equal((await (await f.post('host-summary/claim', { requestId: request.requestId })).json()).claimed, true);
  const again = await (await f.post('host-summary/claim', { requestId: request.requestId })).json();
  assert.equal(again.claimed, false);
  assert.equal(again.resumeOnly, true);
  assert.equal((await f.post('host-summary/target', { requestId: request.requestId, targetSessionId: 'session0' })).status, 200);
  assert.equal((await f.post('host-summary/target', { requestId: request.requestId, targetSessionId: 'session0' })).status, 409);
  const tracked = await (await f.post('host-summary/claim', { requestId: request.requestId })).json();
  assert.equal(tracked.resumeOnly, true);
  assert.equal(tracked.targetSessionId, 'session0');
  assert.equal((await f.post('host-summary/complete', { requestId: request.requestId, rawSummary: '已决定：完成' })).status, 400);
  const rawSummary = '标题：动态分工\n已决定：dsh提出并负责动态分工，codex独立验收；真机未验证\n分歧：无\n下一步：客户确认后开工\n```studio-plan\n' + JSON.stringify({ tasks: [{ title: '动态分工', deliverable: '按原作者分工', acceptanceCriteria: '交换席位归属不变', source: { turnId: source.turnId, quote: source.content }, adoption: { turnId: adoption.turnId, quote: adoption.content } }] }) + '\n```';
  const completed = await f.post('host-summary/complete', { requestId: request.requestId, rawSummary });
  assert.equal(completed.status, 200, await completed.clone().text());
  assert.equal(f.hub.rooms.getRoom(f.room.roomId)!.pinnedSummary?.status, 'final');
  const draft = f.hub.studio.getRoomDrafts(f.room.roomId)[0]!;
  assert.equal(draft.tasks[0]!.ownerRunId, 'seat0');
  assert.equal(draft.tasks[0]!.reviewerRunId, 'seat1');
  const before = f.hub.rooms.getTurns(f.room.roomId).length;
  const duplicate = await (await f.post('host-summary/complete', { requestId: request.requestId, rawSummary })).json();
  assert.equal(duplicate.duplicate, true);
  assert.equal(f.hub.rooms.getTurns(f.room.roomId).length, before);
  assert.equal(f.hub.studio.listGroups(f.room.roomId).length, 0, 'model summary cannot approve execution');
});

test('late summary work and a historical ghost draft cannot reopen an approved and delivered proposal', async (t) => {
  const f = await fixture(t);
  const { roomId } = f.room;
  const room = () => f.hub.rooms.getRoom(roomId)!;
  const snapshotRoom = async () => {
    const response = await fetch(`${f.url}/api/snapshot`, { headers: f.headers });
    assert.equal(response.status, 200);
    const snapshot = await response.json() as { rooms: Array<ReturnType<typeof room>> };
    return snapshot.rooms.find(item => item.roomId === roomId)!;
  };
  const backgroundSummary = () => (f.hub as any).runHostAutoSummary(roomId, 'closed');
  const watermark = f.hub.rooms.beginHostSummary(roomId);
  await backgroundSummary();
  assert.equal(room().pinnedSummary?.status, 'host_timeout_fallback', 'unfinished discussion may still have a provisional fallback');
  const final = f.hub.rooms.commitHostSummary({
    roomId, watermark, triggerReason: 'closed', decided: 'DSH 正式定稿', dissent: '无', nextStep: '按稿开工',
  });
  assert.equal(final.committed, true);
  const pinned = final.room.pinnedSummary!;
  const tasks = [{ title: '结果', deliverable: 'result.txt', ownerRunId: 'seat0', reviewerRunId: 'seat1' }];
  const { draft } = await (await f.post('studio/drafts', { tasks })).json() as { draft: StudioDivisionDraft };
  assert.equal((await f.post('studio/dispatch-plan', { draftId: draft.draftId })).status, 200);
  assert.equal(room().topicStage, 'executing');
  f.hub.db.db.prepare('UPDATE rooms SET deadline_at=? WHERE room_id=?').run(Date.now() - 1, roomId);

  async function assertFrozen() {
    const before = f.hub.rooms.getTurns(roomId).length;
    await backgroundSummary();
    const late = { roomId, watermark: f.hub.rooms.beginHostSummary(roomId), triggerReason: 'closed' as const };
    assert.throws(() => f.hub.rooms.commitHostSummary({ ...late, decided: '迟到', dissent: '无', nextStep: '重开' }), /讨论已停止/);
    assert.throws(() => f.hub.rooms.recordHostSummaryTimeout(late), /讨论已停止/);
    assert.equal((await f.post('studio/drafts', { tasks })).status, 409);
    assert.equal((await f.post('studio/start', { tasks })).status, 409);
    assert.deepEqual(room().pinnedSummary, pinned);
    assert.equal(f.hub.rooms.getTurns(roomId).length, before);
  }
  await assertFrozen();

  const task = f.hub.studio.listTasks(roomId)[0] as StudioTaskRecord;
  const cwd = f.members[0]!.cwd;
  writeFileSync(join(cwd, 'result.txt'), '交付证据', 'utf8');
  const delivered = f.hub.studio.deliverTask({
    roomId, taskId: task.taskId, actorRunId: 'seat0', actorLabel: 'dsh', cwd, relPath: 'result.txt',
    submitForReview: true, enforceApprovedRole: true,
  });
  f.hub.studio.reviewTask({ roomId, taskId: task.taskId, handoffRev: delivered.task.handoffRev,
    reviewerRunId: 'seat1', reviewerLabel: 'codex', verdict: 'approved', enforceApprovedRole: true });
  const integrated = f.hub.studio.runGroupIntegration({ roomId, groupId: task.groupId, integratorLabel: '联测',
    testSummary: '验证交付物', passed: true });
  assert.equal(integrated.ok, true);
  assert.equal(room().topicStage, 'delivered');
  await assertFrozen();

  // Reproduce the two existing bad projections without mutating production history.
  const ghost = { ...draft, draftId: 'draft_late_legacy', draftDigest: 'digest_late_legacy' };
  f.hub.db.db.prepare(`INSERT INTO studio_drafts (draft_id,room_id,host_term,draft_digest,status,state_json,created_at,updated_at)
    VALUES (?, ?, ?, ?, 'pending_review', ?, ?, ?)`).run(ghost.draftId, roomId, ghost.hostTerm, ghost.draftDigest, JSON.stringify(ghost), Date.now(), Date.now());
  const fallback = { ...pinned, status: 'host_timeout_fallback', triggerReason: 'host_timeout', decided: '超时覆盖',
    watermarkShortId: 'M999' };
  f.hub.db.db.prepare(`UPDATE rooms SET status='consensus', state_json=json_set(state_json,
    '$.pinnedSummary', json(?), '$.statusBanner', '主持总结待补') WHERE room_id=?`).run(JSON.stringify(fallback), roomId);
  assert.deepEqual(room().pinnedSummary, pinned);
  assert.deepEqual((await snapshotRoom()).pinnedSummary, pinned);
  const studio = await (await fetch(`${f.url}/api/rooms/${roomId}/studio`, { headers: f.headers })).json();
  assert.equal(studio.drafts.find((item: StudioDivisionDraft) => item.draftId === ghost.draftId).status, 'superseded');
  assert.equal(studio.drafts.some((item: StudioDivisionDraft) => item.status === 'pending_review'), false);
  assert.equal((await f.post(`studio/drafts/${ghost.draftId}/approve`, {})).status, 409);
  assert.equal((await f.post('studio/dispatch-plan', { draftId: ghost.draftId })).status, 409);
  assert.equal(f.hub.studio.listGroups(roomId).length, 1);
  assert.equal(f.hub.db.db.prepare('SELECT status FROM studio_drafts WHERE draft_id=?').get(ghost.draftId)?.status, 'pending_review');

  f.hub.rooms.updateProposal({ roomId, proposalText: '用户明确发起新版本', baseVersion: 1,
    actorKind: 'human', actorLabel: '操作者' });
  assert.equal(room().topicStage, 'discussing');
  assert.equal((await snapshotRoom()).topicStage, 'discussing');
  const versionTwo = room();
  for (const replay of [{ draftId: draft.draftId }, { groupId: task.groupId }]) {
    const repeated = await f.post('studio/dispatch-plan', replay);
    assert.equal(repeated.status, 200);
    const receipt = await repeated.json();
    assert.equal(receipt.duplicate, true);
    assert.equal(receipt.groupId, task.groupId);
    assert.deepEqual(receipt.dispatched, []);
    assert.deepEqual(room(), versionTwo);
  }
  const newPlan = await f.post('studio/drafts', { proposalVersion: 2, tasks });
  assert.equal(newPlan.status, 200);
  const nextDraft = (await newPlan.json()).draft as StudioDivisionDraft;
  assert.equal((await f.post('studio/dispatch-plan', { draftId: nextDraft.draftId })).status, 200);
  assert.equal(room().topicStage, 'executing');
});

test('pending DSH summary and draft generation are suspended when discussion is paused or withdrawn', async (t) => {
  for (const action of ['pause', 'withdraw'] as const) {
    const f = await fixture(t);
    await (f.hub as any).runHostAutoSummary(f.room.roomId, 'closed');
    const getSummary = () => fetch(`${f.url}/api/rooms/${f.room.roomId}/host-summary`, { headers: f.headers }).then(reply => reply.json());
    assert.equal((await getSummary()).pending, true);
    f.hub.db.transaction(() => f.hub.rooms.applyRoomActionInTx({
      roomId: f.room.roomId, actorId: 'human:owner', actorLabel: '操作者', action,
    }));
    assert.equal((await getSummary()).pending, false);
    assert.equal((await f.post('studio/drafts', { tasks: [] })).status, 409);
  }
});

test('an explicit new proposal can start after legacy execution with no approved draft', async (t) => {
  const f = await fixture(t);
  const { roomId } = f.room;
  const tasks = [{ title: '旧工作室任务', deliverable: 'result.txt', ownerRunId: 'seat0', reviewerRunId: 'seat1' }];
  const started = await f.post('studio/start', { tasks });
  assert.equal(started.status, 200);
  const [task] = (await started.json()).tasks as StudioTaskRecord[];
  assert.equal((await f.post('studio/dispatch-plan', { groupId: task!.groupId })).status, 200);
  assert.deepEqual(f.hub.studio.getRoomDrafts(roomId), []);
  f.hub.db.db.prepare("UPDATE rooms SET state_json=json_remove(state_json, '$.executionProposalVersion') WHERE room_id=?").run(roomId);
  assert.equal(f.hub.rooms.getRoom(roomId)?.topicStage, 'executing');
  f.hub.rooms.updateProposal({ roomId, proposalText: '明确立项 V2', baseVersion: 1,
    actorKind: 'human', actorLabel: '操作者' });
  assert.equal(f.hub.rooms.getRoom(roomId)?.topicStage, 'discussing');
  const proposed = await f.post('studio/drafts', { proposalVersion: 2, tasks });
  assert.equal(proposed.status, 200);
  const draft = (await proposed.json()).draft as StudioDivisionDraft;
  const dispatched = await f.post('studio/dispatch-plan', {});
  assert.equal(dispatched.status, 200);
  assert.equal((await dispatched.json()).approvedDraftId, draft.draftId);
  assert.equal(f.hub.rooms.getRoom(roomId)?.topicStage, 'executing');

  f.hub.rooms.updateProposal({ roomId, proposalText: '明确立项 V3', baseVersion: 2,
    actorKind: 'human', actorLabel: '操作者' });
  const versionThree = f.hub.rooms.getRoom(roomId)!;
  assert.equal(versionThree.topicStage, 'discussing');
  const replay = await f.post('studio/dispatch-plan', { groupId: task!.groupId });
  assert.equal(replay.status, 200);
  assert.deepEqual(f.hub.rooms.getRoom(roomId), versionThree);
  assert.equal((await replay.json()).duplicate, true);
  const proposedThird = await f.post('studio/drafts', { proposalVersion: 3, tasks });
  assert.equal(proposedThird.status, 200);
  const thirdDraft = (await proposedThird.json()).draft as StudioDivisionDraft;
  const third = await f.post('studio/dispatch-plan', {});
  assert.equal(third.status, 200);
  assert.equal((await third.json()).approvedDraftId, thirdDraft.draftId);
  assert.equal(f.hub.rooms.getRoom(roomId)?.topicStage, 'executing');
  assert.equal(f.hub.rooms.getRoom(roomId)?.proposalVersion, 3);
});

test('missing real task plan cannot enter execution or create fabricated task groups', async (t) => {
  const f = await fixture(t);
  const res = await f.post('studio/dispatch-plan', {});
  assert.equal(res.status, 409);
  assert.equal(f.hub.studio.listGroups(f.room.roomId).length, 0);
  assert.notEqual(f.hub.rooms.getRoom(f.room.roomId)!.status, 'executing');
});

test('ordinary DSH claims retain the SQL target and completed turn across replay', async (t) => {
  const f = await fixture(t);
  t.mock.method(f.hub as any, 'driveGroupChatNextSpeaker', async () => {});
  const payload = { revision: f.room.revision, speakerRunId: 'seat0' };
  const first = await (await f.post('claim-dsh-turn', payload)).json();
  assert.equal(first.claimed, true);
  const recovered = await (await f.post('claim-dsh-turn', payload)).json();
  assert.equal(recovered.claimed, false);
  assert.equal(recovered.resumeOnly, true);
  assert.equal((await f.post('claim-dsh-turn/target', { claimKey: first.claimKey, targetSessionId: 'native-handoff' })).status, 200);
  const rebound = await (await f.post('claim-dsh-turn', payload)).json();
  assert.equal(rebound.targetSessionId, 'native-handoff');
  assert.equal((await f.post('claim-dsh-turn/target', { claimKey: first.claimKey, targetSessionId: 'other-target' })).status, 409);
  assert.equal((await f.post('claim-dsh-turn/target', { claimKey: first.claimKey, targetSessionId: 'replacement', previousTargetSessionId: 'wrong' })).status, 409);
  const handoff = { claimKey: first.claimKey, targetSessionId: 'replacement', previousTargetSessionId: 'native-handoff' };
  const handoffResults = await Promise.all([
    f.post('claim-dsh-turn/target', handoff),
    f.post('claim-dsh-turn/target', handoff),
  ]);
  assert.deepEqual(handoffResults.map(res => res.status).sort(), [200, 409]);
  const receipt = { claimKey: first.claimKey, speakerRunId: 'seat0', speakerLabel: 'dsh', nodeId: 'isolated', artifactRevision: 'v1', content: '原会话完成的讨论回复', signal: 'AGREE', sessionId: handoff.targetSessionId };
  assert.equal((await f.post('turns', { ...receipt, sessionId: handoff.previousTargetSessionId, signal: 'ESCALATE' })).status, 409);
  const saved = await f.post('turns', receipt);
  assert.equal(saved.status, 200, await saved.clone().text());
  const peer = f.members[1]!;
  const agreement = f.hub.rooms.recordTurn({ roomId: f.room.roomId, speakerRunId: peer.runId, speakerLabel: peer.roleLabel,
    nodeId: peer.nodeId, artifactRevision: 'v1', content: '同意方案', signal: 'AGREE', deferCloseForHostSummary: true });
  assert.equal(agreement.readyForHostSummary, 'consensus');
  await (f.hub as any).runHostAutoSummary(f.room.roomId, 'consensus');
  const { requestId } = await (await fetch(`${f.url}/api/rooms/${f.room.roomId}/host-summary`, { headers: f.headers })).json();
  assert.equal((await f.post('host-summary/claim', { requestId })).status, 200);
  assert.equal((await f.post('host-summary/target', { requestId, targetSessionId: 'session0' })).status, 200);
  assert.equal((await f.post('host-summary/complete', { requestId, rawSummary: '标题：验收方案\n已决定：采纳\n分歧：无\n下一步：核对分工依据' })).status, 200);
  assert.equal(f.hub.rooms.getRoom(f.room.roomId)?.status, 'consensus');
  const count = f.hub.rooms.getTurns(f.room.roomId).filter(t => t.speakerRunId === 'seat0').length;
  const duplicate = await (await f.post('turns', receipt)).json();
  assert.equal(duplicate.duplicate, true);
  assert.equal(f.hub.rooms.getTurns(f.room.roomId).filter(t => t.speakerRunId === 'seat0').length, count);
  assert.equal((await f.post('turns', { ...receipt, content: '更换回执正文' })).status, 409);
  const finishedClaim = await (await f.post('claim-dsh-turn', payload)).json();
  assert.equal(finishedClaim.resumeOnly, false);
  assert.equal(finishedClaim.turnId, duplicate.turn.turnId);
});

test('a current DSH host summary gates ordinary dialogue after the pending pin is written', async (t) => {
  const f = await fixture(t);
  await (f.hub as any).runHostAutoSummary(f.room.roomId, 'consensus');
  const room = f.hub.rooms.getRoom(f.room.roomId)!;
  assert.equal(room.status, 'active');
  assert.equal(room.activeSpeakerRunId, 'seat0');
  const claim = { revision: room.revision, speakerRunId: 'seat0' };
  const prompt = `${f.url}/api/rooms/${f.room.roomId}/dialogue-prompt?speakerRunId=seat0&revision=${room.revision}`;
  assert.equal((await fetch(prompt, { headers: f.headers })).status, 409);
  assert.equal((await f.post('claim-dsh-turn', claim)).status, 409);
  const summaryUrl = `${f.url}/api/rooms/${f.room.roomId}/host-summary`;
  const request = await (await fetch(summaryUrl, { headers: f.headers })).json();
  assert.equal(request.pending, true);
  assert.equal((await (await f.post('host-summary/claim', { requestId: request.requestId })).json()).claimed, true);
  assert.equal((await f.post('claim-dsh-turn', claim)).status, 409);
  f.hub.rooms.updateProposal({
    roomId: room.roomId, proposalText: '新的证据需要讨论', baseVersion: 1, actorKind: 'human', actorLabel: '操作者',
  });
  const replacement = f.hub.rooms.getRoom(room.roomId)!;
  const newPrompt = `${f.url}/api/rooms/${room.roomId}/dialogue-prompt?speakerRunId=${replacement.activeSpeakerRunId}&revision=${replacement.revision}`;
  assert.equal((await fetch(newPrompt, { headers: f.headers })).status, 200);
  assert.equal((await (await fetch(summaryUrl, { headers: f.headers })).json()).pending, false);
});

test('ordinary DSH writeback rolls back delivery, turn, quota and events if claim completion fails', async (t) => {
  const f = await fixture(t);
  const { claimKey } = await (await f.post('claim-dsh-turn', { revision: f.room.revision, speakerRunId: 'seat0' })).json();
  const target = { claimKey, targetSessionId: 'native-handoff' };
  assert.equal((await f.post('claim-dsh-turn/target', target)).status, 200);
  const receipt = {
    claimKey, speakerRunId: 'seat0', sessionId: target.targetSessionId, content: '原生讨论回复', signal: 'AGREE',
    meta: { tool: 'dsh', requestUsages: [{ requestId: 'isolated-request', tokens: 42, model: 'deepseek-flash' }] },
  };
  const before = f.hub.rooms.getRoom(f.room.roomId);
  const seq = f.hub.db.getLatestGlobalSeq();
  const events = t.mock.method(f.hub, 'broadcastEvents');
  f.hub.db.db.exec(`CREATE TRIGGER fail_dialogue_completion BEFORE UPDATE OF status ON room_dialogue_claims
    WHEN NEW.status = 'complete' BEGIN SELECT RAISE(ABORT, 'injected dialogue ledger failure'); END`);
  assert.equal((await f.post('turns', receipt)).status, 500);
  assert.deepEqual(f.hub.rooms.getRoom(f.room.roomId), before);
  assert.equal(f.hub.rooms.getTurns(f.room.roomId).length, 0);
  assert.equal(f.hub.db.getLatestGlobalSeq(), seq);
  assert.equal(events.mock.callCount(), 0);
  assert.equal(f.hub.quotaLedger.listBuckets().length, 0);
  f.hub.db.db.exec('DROP TRIGGER fail_dialogue_completion');
  const retry = await f.post('turns', receipt);
  assert.equal(retry.status, 200, await retry.clone().text());
  const saved = await retry.json();
  await (f.hub as any).runHostAutoSummary(f.room.roomId, 'closed');
  const duplicate = await (await f.post('turns', receipt)).json();
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.turn.turnId, saved.turn.turnId);
  assert.equal(f.hub.rooms.getTurns(f.room.roomId).filter(turn => turn.speakerRunId === 'seat0').length, 1);
});

test('a first DSH writeback stays uncommitted when the room closes, pauses, withdraws or awaits its current summary', async (t) => {
  for (const stateChange of ['converge', 'pause', 'withdraw', 'summary'] as const) {
    await t.test(stateChange, async (subtest) => {
      const f = await fixture(subtest);
      const { claimKey } = await (await f.post('claim-dsh-turn', { revision: f.room.revision, speakerRunId: 'seat0' })).json();
      assert.equal((await f.post('claim-dsh-turn/target', { claimKey, targetSessionId: 'native' })).status, 200);
      if (stateChange === 'summary') await (f.hub as any).runHostAutoSummary(f.room.roomId, 'consensus');
      else f.hub.db.transaction(() => f.hub.rooms.applyRoomActionInTx({
        roomId: f.room.roomId, action: stateChange, actorId: 'human:test', actorLabel: '测试操作者',
      }));
      const before = f.hub.rooms.getRoom(f.room.roomId);
      const turns = f.hub.rooms.getTurns(f.room.roomId);
      const events = f.hub.db.getLatestGlobalSeq();
      assert.equal((await f.post('turns', { claimKey, speakerRunId: 'seat0', sessionId: 'native', content: '迟到的原生回执' })).status, 409);
      assert.deepEqual(f.hub.rooms.getRoom(f.room.roomId), before);
      assert.deepEqual(f.hub.rooms.getTurns(f.room.roomId), turns);
      assert.equal(f.hub.db.getLatestGlobalSeq(), events);
      const claim = f.hub.db.db.prepare('SELECT status, turn_id FROM room_dialogue_claims WHERE claim_key = ?').get(claimKey);
      assert.equal(claim?.status, 'claimed');
      assert.equal(claim?.turn_id, null);
    });
  }
});

test('DSH summary request, summary and needs-input draft commit together or leave no events', async (t) => {
  const f = await fixture(t);
  for (const member of f.members) {
    f.hub.rooms.recordTurn({ roomId: f.room.roomId, speakerRunId: member.runId, speakerLabel: member.roleLabel,
      nodeId: member.nodeId, artifactRevision: 'v1', proposalVersion: 1, content: '采纳验证方案',
      signal: 'AGREE', deferCloseForHostSummary: true });
  }
  await (f.hub as any).runHostAutoSummary(f.room.roomId, 'consensus');
  const request = await (await fetch(`${f.url}/api/rooms/${f.room.roomId}/host-summary`, { headers: f.headers })).json();
  await f.post('host-summary/claim', { requestId: request.requestId });
  await f.post('host-summary/target', { requestId: request.requestId, targetSessionId: 'session0' });
  const receipt = { requestId: request.requestId, rawSummary: '标题：验收方案\n已决定：采纳\n分歧：无\n下一步：核对分工依据' };
  const before = f.hub.rooms.getRoom(f.room.roomId);
  const seq = f.hub.db.getLatestGlobalSeq();
  const events = t.mock.method(f.hub, 'broadcastEvents');
  f.hub.db.db.exec(`CREATE TRIGGER fail_summary_completion BEFORE UPDATE OF status ON room_summary_requests
    WHEN NEW.status = 'complete' BEGIN SELECT RAISE(ABORT, 'injected summary ledger failure'); END`);
  assert.equal((await f.post('host-summary/complete', receipt)).status, 500);
  assert.deepEqual(f.hub.rooms.getRoom(f.room.roomId), before);
  assert.equal(f.hub.studio.getRoomDrafts(f.room.roomId).length, 0);
  assert.equal(f.hub.db.getLatestGlobalSeq(), seq);
  assert.equal(events.mock.callCount(), 0);
  f.hub.db.db.exec('DROP TRIGGER fail_summary_completion');
  const retry = await f.post('host-summary/complete', receipt);
  assert.equal(retry.status, 200, await retry.clone().text());
  assert.equal(f.hub.rooms.getRoom(f.room.roomId)?.pinnedSummary?.status, 'final');
  const drafts = f.hub.studio.getRoomDrafts(f.room.roomId);
  assert.equal(drafts.length, 1);
  assert.ok(drafts[0]?.blockedReason);
  assert.equal((await (await f.post('host-summary/complete', receipt)).json()).duplicate, true);
});

test('node host summary also rolls back its final pin when draft persistence fails', async (t) => {
  const f = await fixture(t, 'codex');
  for (const member of f.members) {
    f.hub.rooms.recordTurn({ roomId: f.room.roomId, speakerRunId: member.runId, speakerLabel: member.roleLabel,
      nodeId: member.nodeId, artifactRevision: 'v1', proposalVersion: 1, content: '采纳验证方案',
      signal: 'AGREE', deferCloseForHostSummary: true });
  }
  const mocked = f.hub as any;
  t.mock.method(mocked, 'callNodeRpc', async () => ({ reply: '标题：验收方案\n已决定：采纳\n分歧：无\n下一步：核对分工依据' }));
  f.hub.db.db.exec(`CREATE TRIGGER fail_summary_draft BEFORE INSERT ON studio_drafts
    BEGIN SELECT RAISE(ABORT, 'injected draft failure'); END`);
  mocked.connectedNodes.set('isolated', {});
  try {
    await mocked.runHostAutoSummary(f.room.roomId, 'consensus');
    assert.equal(f.hub.rooms.getRoom(f.room.roomId)?.pinnedSummary?.status, 'host_timeout_fallback');
    assert.equal(f.hub.studio.getRoomDrafts(f.room.roomId).length, 0);
    assert.equal(f.hub.rooms.getTurns(f.room.roomId).filter(turn => turn.meta?.cardType === 'conclusion_card').length, 0);
    f.hub.db.db.exec('DROP TRIGGER fail_summary_draft');
    await mocked.runHostAutoSummary(f.room.roomId, 'consensus');
    assert.equal(f.hub.rooms.getRoom(f.room.roomId)?.pinnedSummary?.status, 'final');
    assert.equal(f.hub.studio.getRoomDrafts(f.room.roomId).length, 1);
  } finally {
    mocked.connectedNodes.delete('isolated');
  }
});

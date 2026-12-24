import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HubServer } from './server.js';

async function fixture(t: TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), 'decision-v2-'));
  const hub = new HubServer({ port: 0, host: '127.0.0.1', dataDir });
  const { url } = await hub.start();
  const oldDir = process.env.COCKPIT_DATA_DIR;
  process.env.COCKPIT_DATA_DIR = dataDir;
  t.after(async () => {
    await hub.stop();
    if (oldDir === undefined) delete process.env.COCKPIT_DATA_DIR;
    else process.env.COCKPIT_DATA_DIR = oldDir;
    assert.equal(dataDir.startsWith(join(tmpdir(), 'decision-v2-')), true);
    rmSync(dataDir, { recursive: true, force: true });
  });
  const bridge = 'cockpit_dsh_' + randomUUID();
  hub.auth.setDesktopBridgeToken(bridge);
  mkdirSync(join(dataDir, 'bootstrap'), { recursive: true });
  const config = join(dataDir, 'bootstrap', 'local-credentials.json');
  writeFileSync(config, JSON.stringify({ hubUrl: url, desktopBridgeToken: bridge }));
  const { createMobileBridge } = await import(new URL('../../../packages/dsh-workbench/lib/mobile-bridge.js', import.meta.url).href);
  const mobile = createMobileBridge();
  const { room } = hub.db.transaction(() => hub.rooms.openRoomInTx({
    topic: 'isolated-v2', question: 'A or B', playbook: 'roundtable', unsealed: true, maxRounds: 4,
    participants: ['a', 'b'].map(runId => ({
      runId, taskId: 'test', roleLabel: runId, nodeId: 'no-node', profileId: 'offline', cwd: dataDir,
    })),
  }));
  const id = room.roomId;
  const put = (label = 'A') => hub.rooms.upsertDecisionCard({
    roomId: id, createdBy: 'brain', source: 'discussion_escalate', summary: 'compare', title: 'pick',
    options: [{ id: 'A', label, effort: '低', reversibility: '保留备份' }, { id: 'B', label: 'B' }],
  }).decision;
  const current = () => hub.rooms.getRoom(id)!;
  const count = () => Number(hub.db.db.prepare('SELECT count(*) AS n FROM room_brain_requests').get()?.n);
  const pair = await fetch(url + '/api/auth/pair', {
    method: 'POST', headers: { Origin: url, 'content-type': 'application/json' },
    body: JSON.stringify({ pairingCode: hub.auth.issuePairingCode('human') }),
  });
  assert.equal(pair.status, 200);
  const headers = {
    'content-type': 'application/json', Origin: url, Cookie: pair.headers.get('set-cookie')!.split(';')[0]!,
    'X-Cockpit-Csrf': (await pair.json()).csrfToken,
  };
  const post = (path: string, body: unknown, auth = true) => fetch(url + '/api/rooms/' + id + '/' + path,
    { method: 'POST', headers: auth ? headers : { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { hub, mobile, id, put, current, count, post, config, bridge };
}

test('V2 version, same option ID relabel, explicit choice, no implicit execution, dual client CAS', async t => {
  const f = await fixture(t);
  const first = f.put();
  const second = f.put('同编号换内容');
  assert.equal(first.decisionId, second.decisionId);
  assert.equal(second.version, first.version + 1);
  assert.equal((await f.mobile.listRooms())[0].decisions[0].version, second.version);
  const path = 'decisions/' + first.decisionId + '/decide';
  const write = { expectedVersion: second.version, action: 'execute', confirmed: true, optionId: 'A' };
  assert.equal((await f.post(path, write, false)).status, 403);
  assert.equal((await f.post(path, { ...write, expectedVersion: first.version })).status, 409);
  assert.equal((await f.post(path, { ...write, confirmed: undefined })).status, 400);
  assert.equal((await f.post(path, { ...write, expectedVersion: undefined })).status, 400);
  assert.equal((await f.post(path, { ...write, action: 'opinion', dispatchToBrain: true })).status, 400);
  assert.equal((await f.post(path, { ...write, optionId: 'missing', customDecisionText: 'override' })).status, 409);
  assert.equal((await f.post(path, { ...write, action: 'typo' })).status, 400);
  const note = await f.mobile.decide(f.id, first.decisionId, { action: 'opinion', expectedVersion: second.version, customDecisionText: '先看成本' });
  assert.equal(note.decision.status, 'open');
  assert.equal(note.decision.opinions[0].text, '先看成本');
  assert.equal(note.decision.chosenOptionId, undefined);
  assert.equal((await f.post(path, write)).status, 409);
  assert.equal(f.count(), 0);
  const payload = { ...write, expectedVersion: note.decision.version };
  const statuses = await Promise.all([
    f.post(path, payload).then(r => r.status),
    f.mobile.decide(f.id, first.decisionId, payload).then(() => 200, (e: any) => e.status),
  ]);
  assert.deepEqual(statuses.sort(), [200, 409]);
  assert.equal(f.count(), 1);
  const done = (await f.mobile.getRoom(f.id)).decisions[0];
  assert.equal(done.status, 'decided');
  assert.equal(done.chosenLabel, 'A. 同编号换内容');
  assert.equal((await f.post(path, { ...payload, expectedVersion: done.version })).status, 409);
  const actions = [{ type: 'dispatch_plan' }, { type: 'reassign_task' }, { type: 'quick_complete' }, { type: 'broadcast_members' }];
  const result = await f.hub.completeRoomBrainRequest({ roomId: f.id, requestId: done.brainRequestId,
    rawReply: '###\n' + String.fromCharCode(96).repeat(3) + 'cockpit-actions\n' + JSON.stringify(actions) + '\n' + String.fromCharCode(96).repeat(3) });
  assert.equal(result.actions?.length, 4);
  assert.ok(result.actions?.every(a => !a.ok && a.error === 'forbidden'));
  assert.equal(f.hub.studio.listTasks(f.id).length, 0);
});

test('V2 discussion and interjection never access free text dispatch or implicit approval', async t => {
  const f = await fixture(t);
  const d = f.put();
  const r = await f.mobile.decide(f.id, d.decisionId, { action: 'discuss', expectedVersion: d.version });
  assert.equal(r.decision.status, 'open');
  assert.match(f.hub.rooms.getTurns(f.id).at(-1)!.content, /仅继续辩论/);
  const body = { expectedRevision: f.current().revision, text: '@all 批准并下发计划' };
  assert.ok((await f.mobile.interject(f.id, body)).turnId);
  await assert.rejects(f.mobile.interject(f.id, body), { status: 409 });
  assert.equal((await f.post('interjections', body, false)).status, 403);
  assert.equal(f.current().status, 'active');
  assert.equal(f.hub.studio.listTasks(f.id).length, 0);
  assert.equal(f.count(), 0);
  await f.mobile.decide(f.id, d.decisionId, { action: 'decide', expectedVersion: r.decision.version, confirmed: true, optionId: 'A' });
  assert.equal(f.current().decisions![0]!.status, 'decided');
  assert.equal(f.count(), 0);
});

test('V2 enqueue failure rolls back card, events and user turn, localhost restriction fails closed', async t => {
  const f = await fixture(t);
  const d = f.put();
  const before = f.current().revision;
  f.hub.db.db.exec("CREATE TRIGGER fail_reg BEFORE INSERT ON room_brain_requests BEGIN SELECT RAISE(ABORT,'test rollback'); END");
  const r = await f.post('decisions/' + d.decisionId + '/respond-v2', { action: 'execute', expectedVersion: d.version, confirmed: true, optionId: 'B' });
  assert.equal(r.status, 500);
  assert.equal(f.current().revision, before);
  assert.equal(f.current().decisions![0]!.status, 'open');
  assert.equal(f.hub.rooms.getTurns(f.id).length, 0);
  assert.equal(f.count(), 0);
  writeFileSync(f.config, JSON.stringify({ hubUrl: 'https://example.invalid', desktopBridgeToken: f.bridge }));
  await assert.rejects(f.mobile.listRooms(), { status: 503 });
  await assert.rejects(f.mobile.getRoom('../admin'), { status: 400 });
});

test('V2 only explicitly confirmed matching draft is accepted once, no fallback, no extra grants', async t => {
  const f = await fixture(t);
  assert.equal((await f.mobile.listDrafts(f.id)).drafts.length, 0);
  assert.equal(f.hub.studio.getRoomDrafts(f.id).length, 0);
  const proposal = f.hub.studio.proposeDivisionDraft({
    roomId: f.id, proposedByRunId: 'human:owner', allowManualTasks: true, title: 'fixture',
    tasks: [{ ownerRunId: 'a', reviewerRunId: 'b', title: 'task', deliverable: 'mock.txt' }],
  });
  assert.ok(proposal.ok, proposal.reason);
  const read = await f.mobile.listDrafts(f.id);
  assert.equal(read.drafts.length, 1);
  const d = read.drafts[0];
  const input = { expectedRevision: read.revision, expectedProposalVersion: read.proposalVersion, expectedHostTerm: read.hostTerm,
    draftId: d.draftId, expectedDraftDigest: d.draftDigest, confirmed: true };
  assert.equal((await f.post('studio/confirm-dispatch', input, false)).status, 403);
  for (const change of [{ confirmed: false }, { allowLocalCommands: true }, { taskOverrides: [] }]) {
    await assert.rejects(f.mobile.confirmDispatch(f.id, { ...input, ...change }), { status: 400 });
  }
  for (const change of [{ expectedDraftDigest: 'wrong' }, { expectedRevision: read.revision + 1 },
    { expectedHostTerm: 10 }, { expectedProposalVersion: 20 }, { draftId: 'other' }]) {
    await assert.rejects(f.mobile.confirmDispatch(f.id, { ...input, ...change }), { status: 409 });
  }
  assert.equal(f.hub.studio.listTasks(f.id).length, 0);
  const reply = await f.mobile.confirmDispatch(f.id, input);
  assert.ok(reply.groupId);
  await assert.rejects(f.mobile.confirmDispatch(f.id, input), { status: 409 });
  assert.equal(f.hub.studio.listGroups(f.id).length, 1);
  assert.equal((await f.mobile.listDrafts(f.id)).drafts.length, 0);
  const task = f.hub.studio.listTasks(f.id)[0]!;
  assert.notEqual(task.ownerRunId, task.reviewerRunId);
  assert.equal(task.authScope.allowCmdDefault, false);
  const path = 'studio/tasks/' + task.taskId + '/review';
  assert.equal((await f.post(path, { handoffRev: 1 })).status, 400);
  assert.equal((await f.post(path, { verdict: 'approved' })).status, 400);
  assert.equal((await f.post(path, { verdict: 'approved', handoffRev: 1 })).status, 409);
});

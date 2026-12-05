import test from 'node:test';
import assert from 'node:assert/strict';
import { buildHostSummaryPrompt, parseHostSummary, reportedTurnModel } from './discussion-summary.js';
import type { RoomRecord, RoomSummaryWatermark, RoomTurnRecord } from '@cockpit/contracts';

test('summary carries complete current evidence through the captured watermark', () => {
  const room = { roomId: 'room', topic: '动态分工', proposalVersion: 2 } as RoomRecord;
  const watermark = { proposalVersion: 2, watermarkTurnSeq: 11, watermarkShortId: 'M11' } as RoomSummaryWatermark;
  const turn = (seq: number, version: number, content: string): RoomTurnRecord => ({
    roomId: 'room', turnId: `turn${seq}`, shortId: `M${seq}`, turnSeq: seq, round: 4,
    speakerRunId: 'anti', speakerLabel: 'Anti', nodeId: 'node', artifactRevision: `v${version}`,
    meta: { proposalVersion: version }, content, evidenceRefs: [], signal: 'AGREE', ts: seq,
  });
  const tail = '方案'.repeat(400) + '验收条件：不能遗漏原作者；风险：独立复核未跑。';
  const prompt = buildHostSummaryPrompt(room, watermark, 'consensus', [turn(9, 1, '过期结论'), turn(10, 2, tail), turn(12, 2, '水位线后新消息')]);
  assert.ok(prompt.includes(tail));
  assert.ok(prompt.includes('turn10'));
  assert.ok(!prompt.includes('过期结论'));
  assert.ok(!prompt.includes('水位线后新消息'));
  assert.ok(prompt.includes('studio-plan'));
  assert.ok(prompt.includes('负责人'));
  assert.ok(prompt.includes('风险'));
});

test('incomplete summaries never become synthetic final summaries', () => {
  assert.equal(parseHostSummary('已决定：完成\n下一步：执行').ok, false);
  assert.equal(parseHostSummary('标题：分工\n已决定：方案A\n已决定：方案B\n分歧：无\n下一步：执行').ok, false);
  const r = parseHostSummary('标题：动态分工\n已决定：Anti负责、Codex验收；风险：真机待验\n分歧：无\n下一步：补真机证据\n```studio-plan\n{"tasks":[]}\n```');
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.decided, 'Anti负责、Codex验收；风险：真机待验');
});

test('configured model and effort cannot masquerade as reported execution', () => {
  const unknown = reportedTurnModel({ model: 'selected-only', reasoningEffort: 'high' }, {});
  assert.equal(unknown.selectedModel, 'selected-only');
  assert.equal(unknown.model, 'unknown');
  assert.equal(unknown.modelSource, 'unknown');
  assert.equal(unknown.reasoningEffort, undefined);
  const receipt = reportedTurnModel({ model: 'selected-only' }, { model: 'reported', reasoningEffort: 'medium' });
  assert.equal(receipt.model, 'reported');
  assert.equal(receipt.modelSource, 'response_receipt');
  assert.equal(receipt.reasoningEffort, 'medium');
});

test('summary keeps continuation lines within their evidence fields and excludes the plan block', () => {
  const raw = [
    '标题：动态分工', '已决定：Anti 实现', '- 验收条件：交换席位后任务归属不变', '- 风险：真实桌面尚未复测',
    '分歧：', '等待用户决定是否使用原会话。', '下一步：Codex 复核', '- 对照原始 M12 回执',
    '```studio-plan', '{"tasks":[]}', '```',
  ].join('\r\n');
  assert.deepEqual(parseHostSummary(raw), {
    ok: true, suggestedTitle: '动态分工',
    decided: 'Anti 实现\n- 验收条件：交换席位后任务归属不变\n- 风险：真实桌面尚未复测',
    dissent: '等待用户决定是否使用原会话。', nextStep: 'Codex 复核\n- 对照原始 M12 回执',
  });
});

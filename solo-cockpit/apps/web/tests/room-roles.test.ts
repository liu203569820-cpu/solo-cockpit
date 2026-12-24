import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SQUAD_PRESET_LIST,
  SQUAD_PRESETS,
  TACTICAL_ROLES,
  TACTICAL_ROLE_LIST,
  assignRolesForSquadPreset,
  inferDefaultTacticalRole,
} from '../../../packages/contracts/src/room-roles.ts';

test('room tactical roles and squad presets expose 5 specialist roles + 4 presets', () => {
  const specialistIds = TACTICAL_ROLE_LIST.filter((r) => r.id !== 'general').map((r) => r.id);
  assert.deepEqual(specialistIds, ['red_team', 'builder', 'ux_designer', 'reviewer', 'integrator']);
  assert.deepEqual(
    SQUAD_PRESET_LIST.map((p) => p.id),
    ['breakthrough_debate', 'dev_triangle', 'fast_review', 'free_chat']
  );

  // 2.0 认知算子与防平庸护栏校验
  assert.match(TACTICAL_ROLES.red_team.promptDirective, /第一性原理/);
  assert.match(TACTICAL_ROLES.red_team.promptDirective, /硬红线/);
  assert.match(TACTICAL_ROLES.red_team.promptDirective, /软惯性/);
  assert.match(TACTICAL_ROLES.red_team.promptDirective, /合规边界内的非对称野路子/);
  assert.match(TACTICAL_ROLES.red_team.promptDirective, /减法\/归零/);
  assert.match(TACTICAL_ROLES.red_team.promptDirective, /逆向翻转/);
  assert.match(TACTICAL_ROLES.red_team.promptDirective, /跨界机制迁移/);
  assert.match(TACTICAL_ROLES.red_team.promptDirective, /双门禁自检/);
  assert.match(TACTICAL_ROLES.builder.promptDirective, /复用优先/);
  assert.match(TACTICAL_ROLES.builder.promptDirective, /全路径故障推演/);
  assert.match(TACTICAL_ROLES.ux_designer.promptDirective, /反 AI 味/);
  assert.match(TACTICAL_ROLES.ux_designer.promptDirective, /默认做减法/);
  assert.match(TACTICAL_ROLES.reviewer.promptDirective, /新鲜证据铁律/);
  assert.match(TACTICAL_ROLES.reviewer.promptDirective, /需求沉默≠允许摆烂/);
  assert.match(TACTICAL_ROLES.reviewer.promptDirective, /合规刹车/);
  assert.match(TACTICAL_ROLES.integrator.promptDirective, /二阶后果推演/);
  assert.match(TACTICAL_ROLES.integrator.promptDirective, /拒绝平庸折中/);
  assert.match(SQUAD_PRESETS.breakthrough_debate.roomDirective, /单\/双向门/);
});

test('inferDefaultTacticalRole fills squad preset slots first and falls back to tool/model affinity in free_chat', () => {
  const r1 = inferDefaultTacticalRole({ tool: 'codex', preset: 'breakthrough_debate', existingRoles: [] });
  const r2 = inferDefaultTacticalRole({ tool: 'antigravity', preset: 'breakthrough_debate', existingRoles: [r1] });
  const r3 = inferDefaultTacticalRole({ tool: 'claude', preset: 'breakthrough_debate', existingRoles: [r1, r2] });
  assert.deepEqual([r1, r2, r3], ['red_team', 'builder', 'integrator']);

  assert.equal(inferDefaultTacticalRole({ tool: 'opencode', model: 'grok-4.7', preset: 'free_chat' }), 'red_team');
  assert.equal(inferDefaultTacticalRole({ tool: 'claude', preset: 'free_chat' }), 'ux_designer');
  assert.equal(inferDefaultTacticalRole({ tool: 'codex', preset: 'free_chat', existingRoles: [] }), 'builder');
  assert.equal(inferDefaultTacticalRole({ tool: 'codex', preset: 'free_chat', existingRoles: ['builder'] }), 'reviewer');
  assert.equal(inferDefaultTacticalRole({ tool: 'antigravity', preset: 'free_chat' }), 'integrator');
});

test('assignRolesForSquadPreset remaps members cleanly across presets and resets on free_chat', () => {
  const members = [{ id: '1' }, { id: '2' }, { id: '3' }];
  const tri = assignRolesForSquadPreset(members, 'dev_triangle');
  assert.deepEqual(
    tri.map((m) => m.tacticalRole),
    ['builder', 'ux_designer', 'reviewer']
  );
  const free = assignRolesForSquadPreset(tri, 'free_chat');
  assert.deepEqual(
    free.map((m) => m.tacticalRole),
    ['general', 'general', 'general']
  );
});

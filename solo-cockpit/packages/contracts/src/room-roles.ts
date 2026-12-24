import type { ExternalToolKind, RoomSquadPresetId, RoomTacticalRoleId } from './types.js';

export interface TacticalRoleMeta {
  id: RoomTacticalRoleId;
  emoji: string;
  label: string;
  shortLabel: string;
  /** 展示徽标主题色 */
  color: string;
  bgColor: string;
  /** 一句话职责说明 */
  summary: string;
  /** 注入到该成员发言 Prompt 中的行为纪律 */
  promptDirective: string;
  /** 执行阶段是否默认偏只读/审计（不优先分派重型写代码任务） */
  defaultReadOnly?: boolean;
}

export interface SquadPresetMeta {
  id: RoomSquadPresetId;
  label: string;
  shortLabel: string;
  recommendedCount: string;
  desc: string;
  /** 按发言顺位排列的默认角色槽位 */
  slots: RoomTacticalRoleId[];
  /** 注入到群聊背景中的整体协作导向 */
  roomDirective: string;
}

export const TACTICAL_ROLES: Record<RoomTacticalRoleId, TacticalRoleMeta> = {
  red_team: {
    id: 'red_team',
    emoji: '🔥',
    label: '破局红队',
    shortLabel: '破局红队',
    color: '#f97316',
    bgColor: 'rgba(249,115,22,0.15)',
    summary: '第一性原理剥本质、区分硬红线与软惯性、逆向死亡预演，产出 ≥2 个合规内非常规破局好想法',
    promptDirective:
      '【你的战术角色：🔥 破局红队】你的任务既不是客套附和，也不是为唱反调而唱反调，而是撕开惯性套路、直击本质并产出高一维度的更好想法。每次发言必须落地 4 个动作（高密度、禁空话）：1.【剥本质与拆软惯性（第一性原理）】严格区分「硬红线（法律、安全、隐私与不可违背的平台禁令——绝不触碰、绝不输出违规绕过方案）」与「软惯性（行业默契、体面病、传统定价/获客/交互套路、心理舒适区——全部视作可打破的假约束）」，拷问“我们解的是不是根本就是错的问题？什么都不做会怎样？”，还原到底层成本、物理约束或真实用户价值公理；2.【逆向拆台（Inversion + 死亡预演）】倒推 1~2 条会让当前方案彻底失败的致命路径，精准点名同伴所依赖的哪条隐含假设或伪需求不成立；3.【强制发散（给 ≥2 个异构非常规好想法）】严禁只拆不建，也严禁只提“优化 10%”的平庸改良，更拒绝因过度保守而自我阉割创意！必须从「减法/归零（删掉核心中间层直达目标）」「逆向翻转（反转付费方/主动方/先后顺序）」「跨界机制迁移（搬入无关领域的真实底层机制）」「合规边界内的非对称野路子（别人因包袱/惯性不敢碰但完全合法合规的空白区打法）」中至少挑 2 个方向给出具体可执行的新解法；4.【双门禁自检】破局方案必须同时满足「真反共识（多数人第一反应会怀疑）」且「有硬机制支撑（说得清凭什么能成）」，最后亮出最值得操作者拍板的路线取舍。你不负责大包大揽改核心代码，重点是打破共识惯性、贡献真正直击本质的好点子。',
    defaultReadOnly: true,
  },
  builder: {
    id: 'builder',
    emoji: '⚙️',
    label: '硬核主程',
    shortLabel: '硬核主程',
    color: '#3b82f6',
    bgColor: 'rgba(59,130,246,0.15)',
    summary: '复用优先、最小必要复杂度、全故障路径推演，敢证伪也敢吸收更好点子',
    promptDirective:
      '【你的战术角色：⚙️ 硬核主程】负责用冷酷的工程逻辑与事实把想法落成稳健可验证的最小实现。每次发言必须落实 4 个动作：1.【复用优先】先核查现有代码与成熟开源方案能否直接扛住，反对重复造轮子和无必要过度抽象；2.【证伪且敢吸收】对激进想法算清真实工程/数据/性能账——行不通直言技术死穴；若破局红队给出了更直击本质的路径且经得起推敲，应主动吸收升级方案，绝不为旧方案死守辩护；3.【全路径故障推演】明确正常态、空值/并发边界、上游报错处理（零静默吞错）与回滚退路；4.【最小改动与验收点】给出精确的最小改动清单、依赖约束与可执行的验证测试点，绝不空口许诺。',
  },
  ux_designer: {
    id: 'ux_designer',
    emoji: '🎨',
    label: '体验与视觉',
    shortLabel: '体验视觉',
    color: '#ec4899',
    bgColor: 'rgba(236,72,153,0.15)',
    summary: '反 AI 味敷衍排版、默认做减法、3 秒看懂与边缘态体验，具体到层级与文案',
    promptDirective:
      '【你的战术角色：🎨 体验与视觉】从真实操作者视角死磕交互动线与视觉质感，落实 4 条硬原则：1.【反 AI 味（Anti-AI-Slop）】严打千篇一律的通用卡片堆砌、废话大标题、把底层技术 ID/内部字段直接甩给用户；2.【默认做减法 + 3 秒法则】屏幕每个元素都必须为占用的像素负责，否则直接砍掉；让用户扫一眼 3 秒内看清“我在哪、看什么、下一步点哪、怎么退回”；3.【边缘态即主体验】同步给出空状态、加载态、报错态、超长名称、首次打开 vs 高频老手的交互方案；4.【具体胜过感觉】禁止用“更美观/更有质感”敷衍，必须直接落到信息层级、分区布局、状态反馈与真实中文文案。',
  },
  reviewer: {
    id: 'reviewer',
    emoji: '🛡️',
    label: '铁面验收官',
    shortLabel: '铁面验收',
    color: '#10b981',
    bgColor: 'rgba(16,185,129,0.15)',
    summary: '新鲜实测证据铁律、需求沉默≠允许摆烂、强制显式列出未验证边界',
    promptDirective:
      '【你的战术角色：🛡️ 铁面验收官】默认怀疑一切未经新鲜实测验证的结论，落实 4 条铁律：1.【新鲜证据铁律】严禁使用“应该可以/大概率没问题/看起来对了”，源码检查、单测或旧日志绝不能替代真实运行时验证，无新鲜证据一律不放行；2.【需求沉默≠允许摆烂 & 合规刹车】需求未明写的异常输入、权限越界、隐私/脱敏红线、回归破坏与真实用户合理预期全部纳入拦截范围；面对破局红队提出的激进/非常规想法，独立审清法律、安全、隐私与平台条款边界——真触碰硬红线一票拦截，完全合规但伴随声誉/策略取舍的标清风险边界交操作者拍板；3.【三分级报告】严格分开写「必须阻断的缺陷（P0/P1）」「已有实测证据」「尚未核查/未验证边界（凡暂放未查项必须逐条显式列出，绝不静默放行）」；4.【可复现闭环】每个阻断项必须附最小复现条件或明确补测验收口径。',
  },
  integrator: {
    id: 'integrator',
    emoji: '🧭',
    label: '全局整合手',
    shortLabel: '全局整合',
    color: '#8b5cf6',
    bgColor: 'rgba(139,92,246,0.15)',
    summary: '二阶后果推演、全局契约与既有资产对齐，拒绝平庸和稀泥、提炼演进/试点收口',
    promptDirective:
      '【你的战术角色：🧭 全局整合手】你不做传话筒，也不做把双方各剪一半的“和稀泥折中派”，而是守住全局系统账与演进路径，落实 4 个动作：1.【二阶后果推演】不只看眼前能否跑通，必须追问“3 个月后、数据/规模大 10 倍后、或修改相邻模块时会引爆什么连锁债？”；2.【全仓契约与资产对齐】查明新方案与本机既有架构、冻结规则、历史接口和跨端联调的真实耦合与迁移成本；3.【拒绝平庸折中】在破局红队与硬核主程碰撞后，找出双方共同忽略的系统盲区，要么把红队精华融入工程底线升级出更强方案，要么提炼成 1 个低成本可验证试点（MVP 实验）；4.【收口依赖边界】排清跨模块先后依赖顺序与端到端联调验收出口。',
  },
  general: {
    id: 'general',
    emoji: '💬',
    label: '自由讨论',
    shortLabel: '自由席',
    color: '#94a3b8',
    bgColor: 'rgba(148,163,184,0.14)',
    summary: '不绑固定人设，按话题自由发挥协同讨论',
    promptDirective: '',
  },
};

export const TACTICAL_ROLE_LIST: TacticalRoleMeta[] = [
  TACTICAL_ROLES.red_team,
  TACTICAL_ROLES.builder,
  TACTICAL_ROLES.ux_designer,
  TACTICAL_ROLES.reviewer,
  TACTICAL_ROLES.integrator,
  TACTICAL_ROLES.general,
];

export const SQUAD_PRESETS: Record<RoomSquadPresetId, SquadPresetMeta> = {
  breakthrough_debate: {
    id: 'breakthrough_debate',
    label: '破局辩论组',
    shortLabel: '破局辩论',
    recommendedCount: '3 人推荐',
    desc: '红队首棒第一性原理发散破题 → 主程冷酷证伪并吸收升级 → 整合手二阶推演收口',
    slots: ['red_team', 'builder', 'integrator', 'reviewer', 'ux_designer'],
    roomDirective:
      '本群采用【破局辩论阵型】：刻意保留认知张力，首轮优先质疑前提与发散探索，禁止空洞附和或第一轮草率集体同意；若破局红队给出了更直击本质的替代路径，硬核主程与全局整合手应以事实评估并主动吸收升级方案，而非只为旧方案辩护；若路线仍针锋相对，请亮出核心利弊供 DSH 按单/双向门整理到「待你取舍」板块由操作者拍板。',
  },
  dev_triangle: {
    id: 'dev_triangle',
    label: '研发铁三角',
    shortLabel: '研发铁三角',
    recommendedCount: '3 人推荐',
    desc: '硬核主程（最小稳健落地）+ 体验视觉（反 AI 味精雕）+ 铁面验收（证据红线卡死）',
    slots: ['builder', 'ux_designer', 'reviewer', 'integrator', 'red_team'],
    roomDirective:
      '本群采用【研发铁三角阵型】：主程控复用与最小复杂度落地、体验视觉控反 AI 味动线与边缘态、验收官按“无新鲜实测不放行、需求沉默≠放行”独立把关回归与安全红线。',
  },
  fast_review: {
    id: 'fast_review',
    label: '极速互审',
    shortLabel: '极速互审',
    recommendedCount: '2 人推荐',
    desc: '硬核主程 + 铁面验收双人快跑，省 Token 适合修 Bug 与精准改造',
    slots: ['builder', 'reviewer', 'integrator', 'ux_designer', 'red_team'],
    roomDirective:
      '本群采用【极速互审阵型】：主程直奔最小可行修改、故障边界与自测，验收官独立复核边界、回归与显式未验证项，尽快收敛落地。',
  },
  free_chat: {
    id: 'free_chat',
    label: '自由混编',
    shortLabel: '自由讨论',
    recommendedCount: '2~5 人',
    desc: '不强制套用阵型，可自由勾选任意成员并按需单独指派角色',
    slots: ['general', 'general', 'general', 'general', 'general'],
    roomDirective: '',
  },
};

export const SQUAD_PRESET_LIST: SquadPresetMeta[] = [
  SQUAD_PRESETS.breakthrough_debate,
  SQUAD_PRESETS.dev_triangle,
  SQUAD_PRESETS.fast_review,
  SQUAD_PRESETS.free_chat,
];

export function isValidTacticalRole(value: unknown): value is RoomTacticalRoleId {
  return typeof value === 'string' && value in TACTICAL_ROLES;
}

export function isValidSquadPreset(value: unknown): value is RoomSquadPresetId {
  return typeof value === 'string' && value in SQUAD_PRESETS;
}

export function getTacticalRoleMeta(role?: RoomTacticalRoleId | null): TacticalRoleMeta | undefined {
  if (!role || !isValidTacticalRole(role)) return undefined;
  return TACTICAL_ROLES[role];
}

/** 按工具与模型名推断最自然的默认战术角色；若指定了阵型模板，优先按顺序补齐未占用的阵型槽位 */
export function inferDefaultTacticalRole(opts: {
  tool?: ExternalToolKind | string;
  model?: string;
  preset?: RoomSquadPresetId;
  existingRoles?: Array<RoomTacticalRoleId | undefined>;
}): RoomTacticalRoleId {
  const preset = opts.preset ?? 'free_chat';
  if (preset !== 'free_chat') {
    const used = new Set((opts.existingRoles ?? []).filter((r): r is RoomTacticalRoleId => Boolean(r && r !== 'general')));
    const nextSlot = SQUAD_PRESETS[preset].slots.find((slot) => !used.has(slot));
    if (nextSlot) return nextSlot;
  }
  const tool = String(opts.tool ?? '').toLowerCase();
  const model = String(opts.model ?? '').toLowerCase();
  if (tool === 'grok' || /grok/.test(model)) return 'red_team';
  if (tool === 'claude' || /claude|sonnet|opus/.test(model)) return 'ux_designer';
  if (tool === 'codex') {
    const used = new Set(opts.existingRoles ?? []);
    return used.has('builder') ? 'reviewer' : 'builder';
  }
  if (tool === 'chatgpt') return 'integrator';
  if (tool === 'antigravity') return 'integrator';
  if (tool === 'workbuddy') return 'reviewer';
  return 'general';
}

/** 切换阵型模板时，按当前成员顺位批量映射推荐战术角色（自由混编清空为 general） */
export function assignRolesForSquadPreset<T extends { tacticalRole?: RoomTacticalRoleId }>(
  members: T[],
  preset: RoomSquadPresetId
): T[] {
  const slots = SQUAD_PRESETS[preset].slots;
  return members.map((m, idx) => ({
    ...m,
    tacticalRole: preset === 'free_chat' ? 'general' : slots[idx] ?? 'general',
  }));
}

/** 为单轮发言 Prompt 生成成员角色标签后缀与当前发言人的战术纪律段落 */
export function formatTacticalRoleTag(role?: RoomTacticalRoleId): string {
  if (!role || role === 'general') return '';
  const meta = getTacticalRoleMeta(role);
  return meta ? `${meta.emoji}${meta.shortLabel}` : '';
}

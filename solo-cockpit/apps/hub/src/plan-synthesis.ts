import { z } from 'zod';

const MAX_PLAN_LENGTH = 32_768;
const MAX_SUMMARY_LENGTH = 65_536;
export const MAX_STUDIO_PLAN_TASKS = 12;
const turnId = z.string().trim().min(1).max(128);
const quote = z.string().min(1).max(1_200).refine(value => value.trim().length > 0);
const citation = z.union([
  z.object({ turnId, quote }).strict(),
  z.object({ shortId: turnId, quote }).strict(),
]);

export const studioPlanTaskSchema = z.object({
  title: z.string().trim().min(1).max(160),
  deliverable: z.string().trim().min(1).max(1_000),
  acceptanceCriteria: z.string().trim().min(1).max(1_500),
  source: citation,
  adoption: citation,
}).strict();

export type StudioPlanCitationInput = z.infer<typeof citation>;
export type StudioPlanTaskInput = z.infer<typeof studioPlanTaskSchema>;

const studioPlanSchema = z.object({
  tasks: z.array(studioPlanTaskSchema).min(1).max(MAX_STUDIO_PLAN_TASKS),
}).strict();

export function parseStudioPlan(raw: string): { tasks?: StudioPlanTaskInput[]; error?: string } {
  if (raw.length > MAX_SUMMARY_LENGTH) return { error: '主持总结过长，无法读取分工草案' };
  const start = /^[ \t]*```studio-plan[ \t]*\r?$/gm;
  const headers = [...raw.matchAll(start)];
  if (headers.length === 0) return {};
  if (headers.length !== 1) return { error: '主持总结只能包含一个 studio-plan 块' };

  const header = headers[0]!;
  const rest = raw.slice(header.index + header[0].length + 1);
  const footer = /^[ \t]*```[ \t]*\r?$/m.exec(rest);
  if (!footer || footer.index > MAX_PLAN_LENGTH) return { error: 'studio-plan 块未闭合或超过长度上限' };

  try {
    const plan = studioPlanSchema.safeParse(JSON.parse(rest.slice(0, footer.index)));
    return plan.success ? { tasks: plan.data.tasks } : { error: 'studio-plan 任务字段或引用格式不合规' };
  } catch {
    return { error: 'studio-plan 块不是有效的 JSON' };
  }
}

export function buildStudioPlanInstructions(): string {
  return [
    '仅当当前提案已有可交付且明确采纳的任务点，在总结正文之后追加一个 studio-plan JSON 代码块。证据或验收条件不明确时省略该块。',
    '```studio-plan',
    '{"tasks":[{"title":"任务标题","deliverable":"可交付产物","acceptanceCriteria":"可核验的验收条件","source":{"turnId":"M7","quote":"成员提出本任务的连续原话"},"adoption":{"turnId":"M8","quote":"后续讨论明确采纳同一任务的连续原话"}}]}',
    '```',
    `任务最多 ${MAX_STUDIO_PLAN_TASKS} 项。每项使用同房间、当前提案版本的不同发言。turnId 可用原始 ID 或展示短编号 M 号，quote 从已脱敏原文逐字复制。`,
    '使用真实成员提议作为 source。adoption 必须是另一位成员明确采纳此任务的后续 AGREE 发言：直接回复提议，或在正文写出提议的完整 M 短编号。讨论中采纳任务时，请明确引用原提议 M 号及采纳内容。',
    '避免只引用同意标签。成员身份和负责人由 Hub 根据发言核验，JSON 中省略负责人、验收人和权限字段。草案由人类审批后才能开工。',
  ].join('\n');
}

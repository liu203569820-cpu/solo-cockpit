import type { ExternalToolKind } from '@cockpit/contracts';

export interface ToolBadgeMeta {
  short: string;
  label: string;
  color: string;
  bg: string;
  border: string;
}

export const TOOL_BADGE_META: Record<ExternalToolKind, ToolBadgeMeta> = {
  codex: {
    short: 'Codex',
    label: 'Codex',
    color: '#2da44e',
    bg: 'rgba(45, 164, 78, 0.13)',
    border: 'rgba(45, 164, 78, 0.52)',
  },
  chatgpt: {
    short: 'ChatGPT',
    label: 'ChatGPT 聊天',
    color: '#10a37f',
    bg: 'rgba(16, 163, 127, 0.14)',
    border: 'rgba(16, 163, 127, 0.55)',
  },
  antigravity: {
    short: 'Anti',
    label: 'Antigravity',
    color: '#06b6d4',
    bg: 'rgba(6, 182, 212, 0.13)',
    border: 'rgba(6, 182, 212, 0.55)',
  },
  workbuddy: {
    short: 'WB',
    label: 'WorkBuddy',
    color: '#ec4899',
    bg: 'rgba(236, 72, 153, 0.14)',
    border: 'rgba(236, 72, 153, 0.55)',
  },
  grok: {
    short: 'Grok',
    label: 'Grok Build',
    color: '#f97316',
    bg: 'rgba(249, 115, 22, 0.15)',
    border: 'rgba(249, 115, 22, 0.58)',
  },
  dsh: {
    short: 'DSH',
    label: 'DeepSeek Harness',
    color: '#9366f9',
    bg: 'rgba(147, 102, 249, 0.14)',
    border: 'rgba(147, 102, 249, 0.55)',
  },
  claude: {
    short: 'Claude',
    label: 'Claude Code',
    color: '#e68a17',
    bg: 'rgba(230, 138, 23, 0.14)',
    border: 'rgba(230, 138, 23, 0.55)',
  },
  opencode: {
    short: 'OpenCode',
    label: 'OpenCode',
    color: '#3b82f6',
    bg: 'rgba(59, 130, 246, 0.14)',
    border: 'rgba(59, 130, 246, 0.55)',
  },
};

export function ToolBadge({
  tool,
  size = 'xs',
  className = '',
  title,
}: {
  tool?: ExternalToolKind;
  size?: 'xs' | 'sm';
  className?: string;
  title?: string;
}) {
  const meta = tool ? TOOL_BADGE_META[tool] : null;
  const sizeCls =
    size === 'sm'
      ? 'px-1.5 py-[2px] text-[10.5px] rounded-[5px]'
      : 'px-1 py-[1.5px] text-[9.5px] rounded-[4px]';

  if (!meta) {
    return (
      <span
        className={`inline-flex items-center justify-center border font-semibold leading-none tracking-tight shrink-0 select-none ${sizeCls} ${className}`}
        style={{
          color: 'var(--muted)',
          background: 'var(--panel-2)',
          borderColor: 'var(--border)',
        }}
        title={title ?? 'AI'}
      >
        AI
      </span>
    );
  }

  return (
    <span
      className={`inline-flex items-center justify-center border font-semibold leading-none tracking-tight shrink-0 select-none ${sizeCls} ${className}`}
      style={{
        color: meta.color,
        background: meta.bg,
        borderColor: meta.border,
      }}
      title={title ?? meta.label}
    >
      {meta.short}
    </span>
  );
}

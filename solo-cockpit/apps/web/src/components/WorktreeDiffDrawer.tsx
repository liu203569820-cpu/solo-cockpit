import type { WorktreeInspectResult } from '@cockpit/contracts';

export interface FileConflictPeer {
  taskId: string;
  title: string;
  ownerLabel: string;
  files: string[];
}

export function formatWorktreeStateLabel(state?: string): { text: string; color: string; bg: string } {
  switch (state) {
    case 'active':
      return { text: 'Worktree 已就绪', color: '#2da44e', bg: 'rgba(45,164,78,0.14)' };
    case 'rework_reused':
      return { text: '返工复用原分支', color: 'var(--appr)', bg: 'rgba(240,160,32,0.16)' };
    case 'primary_tampered':
      return { text: '主仓防串写告警', color: '#e5534b', bg: 'rgba(229,83,75,0.16)' };
    case 'checked_out_handoff':
      return { text: '候选合并待人工合入', color: '#2da44e', bg: 'rgba(45,164,78,0.16)' };
    case 'merged':
      return { text: '已原子合入目标分支', color: '#2da44e', bg: 'rgba(45,164,78,0.18)' };
    case 'discarded':
      return { text: '已清理', color: 'var(--muted)', bg: 'var(--panel-2)' };
    default:
      return { text: '未准备 Worktree', color: 'var(--muted)', bg: 'var(--panel-2)' };
  }
}

export function formatWorkBuddyStageLabel(stage?: string): { text: string; color: string; bg: string } {
  if (stage === 'semi_auto_manual_cwd') {
    return { text: 'WB 阶段2·人工切目录', color: 'var(--appr)', bg: 'rgba(240,160,32,0.16)' };
  }
  if (stage === 'isolated_auto') {
    return { text: 'WB 阶段3·隔离全自动', color: '#2da44e', bg: 'rgba(45,164,78,0.15)' };
  }
  return { text: 'WB 阶段1·只读评审', color: 'var(--muted)', bg: 'var(--panel-2)' };
}

export function WorktreeDiffDrawer({
  inspection,
  conflicts,
  onClose,
}: {
  inspection: WorktreeInspectResult;
  conflicts: FileConflictPeer[];
  onClose?: () => void;
}) {
  const diffLines = inspection.diffPreview ? inspection.diffPreview.split(/\r?\n/) : [];
  return (
    <div
      data-testid="worktree-diff-drawer"
      className="rounded-xl border p-2.5 space-y-2 text-[11px]"
      style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
    >
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="font-semibold" style={{ color: 'var(--text)' }}>
            实时 Diff 审查（{inspection.branch}）
          </span>
          <span className="font-mono text-[10.5px]" style={{ color: 'var(--muted)' }}>
            {inspection.baseSha.slice(0, 8)}..{inspection.headSha.slice(0, 8)} · 共 {inspection.changedFiles.length} 个改动文件
          </span>
          {!inspection.ancestorOk && (
            <span className="px-1.5 py-0.5 rounded font-semibold" style={{ background: 'rgba(229,83,75,0.16)', color: '#e5534b' }}>
              基线谱系异常
            </span>
          )}
        </div>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            className="px-1.5 py-0.5 rounded border text-[10.5px] cursor-pointer"
            style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}
          >
            收起 Diff
          </button>
        )}
      </div>

      {inspection.suspiciousSecrets.length > 0 && (
        <div
          data-testid="worktree-secret-warning"
          className="rounded-lg border px-2 py-1.5"
          style={{ borderColor: '#e5534b', background: 'rgba(229,83,75,0.12)', color: '#e5534b' }}
        >
          检测到疑似密钥/凭据文件（交付将自动拦截防外泄）：{inspection.suspiciousSecrets.join('、')}
        </div>
      )}

      {conflicts.length > 0 && (
        <div
          data-testid="worktree-conflict-warning"
          className="rounded-lg border px-2 py-1.5 space-y-1"
          style={{ borderColor: 'var(--appr)', background: 'rgba(240,160,32,0.14)', color: 'var(--appr)' }}
        >
          <div className="font-semibold">Conflict Guard · 跨任务同文件冲突预警</div>
          {conflicts.map((peer) => (
            <div key={peer.taskId}>
              与「{peer.title}」（{peer.ownerLabel}）同时修改了：{peer.files.join('、')}
            </div>
          ))}
        </div>
      )}

      {inspection.changedFiles.length > 0 && (
        <div className="flex items-center gap-1 flex-wrap">
          {inspection.changedFiles.map((f) => (
            <span
              key={f}
              className="px-1.5 py-0.5 rounded font-mono text-[10.5px] border"
              style={{ borderColor: 'var(--border)', background: 'var(--panel-2)', color: 'var(--text)' }}
            >
              {f}
            </span>
          ))}
        </div>
      )}

      {inspection.diffStat && (
        <pre
          className="rounded-lg p-2 overflow-x-auto font-mono text-[10.5px] whitespace-pre-wrap"
          style={{ background: 'var(--panel)', color: 'var(--muted)' }}
        >
          {inspection.diffStat}
        </pre>
      )}

      <div
        className="rounded-lg border overflow-auto max-h-72 p-2 font-mono text-[10.5px] leading-relaxed"
        style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
      >
        {diffLines.length === 0 ? (
          <div style={{ color: 'var(--muted)' }}>当前 Worktree 相对基线提交暂无文件改动。</div>
        ) : (
          diffLines.map((line, i) => {
            let color = 'var(--text)';
            let bg = 'transparent';
            if (line.startsWith('+') && !line.startsWith('+++')) {
              color = '#2da44e';
              bg = 'rgba(45,164,78,0.10)';
            } else if (line.startsWith('-') && !line.startsWith('---')) {
              color = '#e5534b';
              bg = 'rgba(229,83,75,0.10)';
            } else if (line.startsWith('@@')) {
              color = 'var(--accent)';
              bg = 'rgba(88,166,255,0.10)';
            } else if (line.startsWith('diff --git')) {
              color = 'var(--text)';
              bg = 'var(--panel-2)';
            }
            return (
              <div key={i} className="whitespace-pre-wrap break-all px-1" style={{ color, background: bg }}>
                {line || ' '}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

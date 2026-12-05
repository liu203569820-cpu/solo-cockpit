import { digestObject, randomId } from '@cockpit/contracts';
import type { ActiveAdapterSession, HarnessAdapter, RunStartContext } from './types.js';

/**
 * M0 合成回放驱动（0 Token，完整演练思考/工具/编辑/审批/插话/取消/8路高频压测）
 * 每次事件均明确标明 synthetic 来源，绝不伪造真实引擎结果。
 */
export class MockHarnessAdapter implements HarnessAdapter {
  public readonly architecture = 'mock' as const;

  public async start(ctx: RunStartContext): Promise<ActiveAdapterSession> {
    let cancelled = false;
    let pendingApprovalResolve: ((decision: { decision: string; reason?: string }) => void) | null = null;
    const timers: Array<ReturnType<typeof setTimeout>> = [];

    const wait = (ms: number) =>
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, ms);
        timers.push(t);
      });

    const runScript = async () => {
      try {
        const scenario = ctx.scenario ?? 'approval_and_diff';

        if (scenario.startsWith('dialogue_peer:')) {
          // 自动互聊模拟脚本（0 Token，演示 AI-A 与 AI-B 自动来回讨论并在第 2 轮达成共识）
          const parts = scenario.split(':');
          const turnIdx = Number(parts[2] ?? 0);
          ctx.emit('thought.delta', { text: `[模拟互聊·第${turnIdx + 1}次发言] 正在阅读对方观点并组织回复…` });
          await wait(350);
          if (cancelled) return;
          const replyText =
            turnIdx === 0
              ? '我先给首版方案：建议接口空值统一返回 null、错误码采用 401/403 分离，且跨机中转只传加密后的轻量摘要。你觉得边界有没有漏掉？\n[SIGNAL: ASK_PEER]'
              : turnIdx === 1
                ? '主方案我认可，补充 1 个边界：断线重连后必须校验 commandId 幂等，防止同一轮对话被重复发送两次。如果加上这条我就完全同意。\n[SIGNAL: ASK_PEER]'
                : turnIdx === 2
                  ? '好主意，已把 commandId 幂等校验纳入契约，无其他遗留问题。\n[SIGNAL: AGREE]'
                  : '确认双方已完全对齐，结束讨论。\n[SIGNAL: AGREE]';
          ctx.emit('message.completed', { text: replyText });
          ctx.emit('usage.reported', { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0, usageStatus: 'reported' });
          ctx.emit('run.completed', { stopReason: 'completed', costUsd: 0, summary: replyText.slice(0, 120) });
          return;
        }

        if (scenario === 'flood_8x') {
          // 8 路高频流式压测（每秒约 35 个增量，持续 6 秒，用于验证前端 rAF 合并与 60fps）
          ctx.emit('thought.delta', { text: '[模拟压测] 正在执行高频流式输出测试…' });
          for (let i = 1; i <= 180; i++) {
            if (cancelled) break;
            ctx.emit('message.delta', { text: `段#${i}：检查模块 auth/session.ts 行 ${i * 2}，校验幂等与锁边界。\n` });
            if (i % 30 === 0) {
              ctx.emit('tool.started', { callId: `tc_${i}`, tool: 'read_file', args: { path: `src/mod_${i}.ts` } });
              ctx.emit('tool.completed', { callId: `tc_${i}`, tool: 'read_file', ok: true, summary: `已读取 src/mod_${i}.ts` });
            }
            await wait(30);
          }
          if (!cancelled) {
            ctx.emit('message.completed', { text: '[模拟压测] 高频流回放完成（180 增量，0 Token）。' });
            ctx.emit('run.completed', { stopReason: 'completed', costUsd: 0, summary: '模拟压测完成' });
          }
          return;
        }

        if (scenario === 'review_fast') {
          ctx.emit('thought.delta', { text: '[模拟审阅] 正在核对登录接口空值约定与边界用例…' });
          await wait(400);
          if (cancelled) return;
          ctx.emit('tool.started', { callId: 'r1', tool: 'read_file', args: { path: 'src/auth/login.ts' } });
          await wait(300);
          ctx.emit('tool.completed', { callId: 'r1', tool: 'read_file', ok: true, summary: '已读取 src/auth/login.ts (86行)' });
          ctx.emit('message.delta', { text: '### [模拟] 独立审阅结论\n\n1. `avatarUrl` 为空时建议显式返回 `null` 与 OpenAPI v1 对齐。\n2. 发现第 48 行异常分支未释放刷新锁。\n' });
          await wait(400);
          if (cancelled) return;
          ctx.emit('message.completed', {
            text: '### [模拟] 独立审阅结论\n\n1. `avatarUrl` 为空时建议显式返回 `null` 与 OpenAPI v1 对齐。\n2. 发现第 48 行异常分支未释放刷新锁。\n\n（来源：模拟回放，未消耗真实模型额度）',
          });
          ctx.emit('usage.reported', { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0, usageStatus: 'reported' });
          ctx.emit('run.completed', { stopReason: 'completed', costUsd: 0, summary: '模拟审阅完成' });
          return;
        }

        // 默认场景：完整演练思考 -> 读文件 -> 真实待审批阻塞 -> 改文件 Diff -> 门禁结果 -> 完成
        ctx.emit('thought.delta', { text: `[模拟] 收到目标「${ctx.objective.slice(0, 48)}」，先扫描关联文件并核查空值边界…` });
        await wait(350);
        if (cancelled) return;

        for (const p of ['src/auth/login.ts', 'src/auth/types.ts', 'tests/auth.test.ts']) {
          const cid = randomId('tc', 4);
          ctx.emit('tool.started', { callId: cid, tool: 'read_file', args: { path: p } });
          await wait(160);
          if (cancelled) return;
          ctx.emit('tool.completed', { callId: cid, tool: 'read_file', ok: true, summary: `已读取 ${p}` });
        }

        // 发起一次真实阻塞的审批请求（必须等待人类在 UI 点击批准或拒绝）
        const nativeRequestId = randomId('natreq', 5);
        const approvalId = randomId('appr', 6);
        const cmdText = 'pnpm test auth --runInBand';
        ctx.emit('approval.required', {
          approvalId,
          nativeRequestId,
          actionCategory: 'shell_command',
          actionSummary: `[模拟] 执行测试命令：${cmdText}`,
          actionDetail: cmdText,
          workingDir: ctx.cwd,
          reason: '验证登录接口空值约定修改前后的单元测试行为',
          actionDigest: digestObject({ runId: ctx.runId, nativeRequestId, actionSummary: `[模拟] 执行测试命令：${cmdText}`, actionDetail: cmdText, workingDir: ctx.cwd }),
          supportsTaskRule: true,
          expiresAt: Date.now() + 10 * 60_000,
        });

        const decision = await new Promise<{ decision: string; reason?: string }>((resolve) => {
          pendingApprovalResolve = resolve;
        });
        pendingApprovalResolve = null;
        if (cancelled) return;

        if (decision.decision === 'deny') {
          ctx.emit('message.completed', {
            text: `[模拟] 审批已被操作者拒绝${decision.reason ? `（原因：${decision.reason}）` : ''}，未执行外部命令，已安全中止该步骤。`,
          });
          ctx.emit('run.completed', { stopReason: 'approval_denied', costUsd: 0, summary: '命令被拒绝，任务安全暂停' });
          return;
        }

        // 审批通过：展示代码修改与门禁结果
        ctx.emit('file.edited', {
          path: 'src/auth/login.ts',
          added: 6,
          deleted: 2,
          diffPreview: [
            '@@ -41,6 +41,10 @@ export async function login(userId: string) {',
            '-  return { id: user.id, avatarUrl: user.avatar };',
            '+  try {',
            '+    return { id: user.id, avatarUrl: user.avatar ?? null };',
            '+  } finally {',
            '+    releaseRefreshLock(userId);',
            '+  }',
          ].join('\n'),
        });
        await wait(300);
        if (cancelled) return;

        const cmdId = randomId('cmd', 4);
        ctx.emit('tool.started', { callId: cmdId, tool: 'shell', args: { command: cmdText } });
        await wait(450);
        if (cancelled) return;
        ctx.emit('tool.completed', { callId: cmdId, tool: 'shell', ok: true, summary: '✓ 14 passed, 0 failed (0.45s)' });

        ctx.emit('gate.completed', {
          gateId: 'default-gate',
          gateDigest: 'mock-v1',
          candidateSha: 'mock_sha_' + ctx.runId.slice(-6),
          targetOldSha: 'mock_base_main',
          exitCode: 0,
          passed: true,
          protectedChanges: [],
          testFilesChanged: [],
          durationMs: 450,
        });

        ctx.emit('message.completed', {
          text: '[模拟] 已修复 `src/auth/login.ts` 空值约定并在 finally 中释放刷新锁，14 条测试全部通过，待审阅合并。',
        });
        ctx.emit('usage.reported', { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0, usageStatus: 'reported' });
        ctx.emit('run.completed', {
          stopReason: 'completed',
          candidateSha: 'mock_sha_' + ctx.runId.slice(-6),
          costUsd: 0,
          summary: '模拟修改与门禁完成',
        });
      } catch (err) {
        if (!cancelled) {
          ctx.emit('run.failed', { message: err instanceof Error ? err.message : String(err) });
        }
      }
    };

    void runScript();

    return {
      runId: ctx.runId,
      steer: async (instruction: string) => {
        ctx.emit('message.delta', { text: `\n[模拟·已原生采纳插话] 收到新指令：「${instruction}」\n` });
        return { mode: 'native' };
      },
      decideApproval: async (_nativeRequestId, decision, reason) => {
        if (pendingApprovalResolve) {
          pendingApprovalResolve({ decision, reason });
        }
      },
      cancel: async () => {
        cancelled = true;
        for (const t of timers) clearTimeout(t);
        if (pendingApprovalResolve) pendingApprovalResolve({ decision: 'deny', reason: '任务已取消' });
      },
    };
  }
}

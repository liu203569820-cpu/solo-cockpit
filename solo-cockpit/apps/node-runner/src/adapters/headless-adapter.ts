import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { redactText } from '@cockpit/contracts';
import {
  type ActiveAdapterSession,
  type HarnessAdapter,
  type RunStartContext,
  getWorkBuddyConfigDir,
  resolveSafeSpawn,
} from './types.js';

/**
 * D 类：无头流式 CLI 适配器（如 `claude -p --output-format stream-json --verbose` / WorkBuddy 内置 CLI）
 * 一轮一进程，跑完即退出释放全部内存，尤其适合 4C8G 云机做一次性审阅或快修。
 */
export class HeadlessStreamAdapter implements HarnessAdapter {
  public readonly architecture = 'headless-stream' as const;

  public async start(ctx: RunStartContext): Promise<ActiveAdapterSession> {
    const cmd = ctx.profile.commandRef ?? 'claude';
    const args =
      cmd === 'claude' || cmd === 'workbuddy'
        ? ['-p', ctx.objective, '--output-format', 'stream-json', '--verbose']
        : cmd === 'codex'
          ? ['exec', '--json', ctx.objective]
          : ['-p', ctx.objective, '--output-format', 'stream-json'];

    const resolved = resolveSafeSpawn(cmd, args);
    if (!resolved) throw new Error(`本机未找到无头流式命令: ${cmd}`);

    const wbEnv: Record<string, string> =
      cmd === 'workbuddy'
        ? { CODEBUDDY_CONFIG_DIR: getWorkBuddyConfigDir(), WORKBUDDY_CONFIG_DIR: getWorkBuddyConfigDir() }
        : {};

    const child: ChildProcess = spawn(resolved.executable, resolved.args, {
      cwd: ctx.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', ...wbEnv },
    });
    ctx.onSpawnedProcess?.(child, resolved.executable);

    let nativeSessionId: string | undefined;
    let stderrTail = '';
    let finished = false;
    let fullText = '';

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + redactText(chunk.toString('utf8'))).slice(-4096);
    });

    const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }

      if (ev.type === 'system' && ev.session_id) {
        nativeSessionId = String(ev.session_id);
      } else if (ev.event === 'init') {
        const init = (ev.init as Record<string, unknown>) ?? ev;
        if (typeof ev.conversation_id === 'string') nativeSessionId = ev.conversation_id;
        else if (typeof init.conversation_id === 'string') nativeSessionId = init.conversation_id;
      } else if (ev.event === 'step_update') {
        const su = (ev.step_update as Record<string, unknown>) ?? ev;
        if (typeof su.conversation_id === 'string') nativeSessionId = su.conversation_id;
        if (typeof su.text_delta === 'string' && su.text_delta) {
          if (su.step_type === 'thinking' || su.step_type === 'thought') {
            ctx.emit('thought.delta', { text: su.text_delta });
          } else {
            fullText += su.text_delta;
            ctx.emit('message.delta', { text: su.text_delta });
          }
        }
      } else if (ev.event === 'result') {
        finished = true;
        const r = (ev.result as Record<string, unknown>) ?? ev;
        if (typeof r.conversation_id === 'string') nativeSessionId = r.conversation_id;
        const usage = (r.usage as Record<string, unknown>) ?? {};
        ctx.emit('usage.reported', {
          inputTokens: Number(usage.input_tokens ?? 0),
          outputTokens: Number(usage.output_tokens ?? 0),
          cachedTokens: Number(usage.cache_read_tokens ?? 0),
          usageStatus: 'subscription',
        });
        const respText = typeof r.response === 'string' && r.response ? r.response : fullText;
        if (respText) ctx.emit('message.completed', { text: respText });
        if (r.error) {
          ctx.emit('run.failed', { message: redactText(String(r.error)) });
        } else {
          ctx.emit('run.completed', {
            stopReason: String(r.status ?? 'completed'),
            nativeSessionId,
            summary: String(respText || 'Antigravity 回合结束').slice(0, 200),
          });
        }
      } else if (ev.type === 'assistant') {
        const message = (ev.message as Record<string, unknown>) ?? {};
        const content = Array.isArray(message.content) ? message.content : [];
        for (const block of content) {
          const b = block as Record<string, unknown>;
          if (b.type === 'text' && typeof b.text === 'string') {
            fullText += b.text;
            ctx.emit('message.delta', { text: b.text });
          } else if (b.type === 'tool_use') {
            ctx.emit('tool.started', { callId: String(b.id ?? 'tc'), tool: String(b.name ?? 'tool'), args: b.input ?? {} });
          }
        }
      } else if (ev.type === 'result') {
        finished = true;
        const usage = (ev.usage as Record<string, unknown>) ?? {};
        const costUsd = typeof ev.total_cost_usd === 'number' ? ev.total_cost_usd : undefined;
        ctx.emit('usage.reported', {
          inputTokens: Number(usage.input_tokens ?? 0),
          outputTokens: Number(usage.output_tokens ?? 0),
          cachedTokens: Number(usage.cache_read_input_tokens ?? 0),
          costUsd,
          usageStatus: costUsd !== undefined ? 'reported' : 'unknown',
        });
        if (fullText) ctx.emit('message.completed', { text: fullText });
        ctx.emit('run.completed', {
          stopReason: String(ev.subtype ?? 'completed'),
          nativeSessionId,
          costUsd,
          summary: String(ev.result ?? '无头流式回合结束').slice(0, 200),
        });
      }
    });

    child.on('exit', (code) => {
      if (!finished) {
        if (code === 0) {
          if (fullText) ctx.emit('message.completed', { text: fullText });
          ctx.emit('run.completed', { stopReason: 'completed', nativeSessionId, summary: '进程正常结束' });
        } else {
          ctx.emit('run.failed', { message: `无头 CLI 异常退出 (code=${code}) ${stderrTail.slice(-300)}` });
        }
      }
    });

    return {
      runId: ctx.runId,
      steer: async () => ({ mode: 'unsupported' }),
      decideApproval: async () => {
        // 无头单轮 CLI 不支持运行中交互审批（已由能力矩阵诚实标注 preset-only）
      },
      cancel: async () => {
        if (!finished) child.kill();
      },
    };
  }
}

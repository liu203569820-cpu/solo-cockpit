import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { digestObject, randomId, redactText } from '@cockpit/contracts';
import { type ActiveAdapterSession, type HarnessAdapter, type RunStartContext, resolveSafeSpawn } from './types.js';

interface RpcPending {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
}

/**
 * A 类：通用 ACP v1 适配器（JSON-RPC 2.0 over stdio）
 * 严格遵循修复清单：
 * 1. Windows 经 resolveSafeSpawn 直接用 node.exe / .exe 启动（避开 .cmd EINVAL）；
 * 2. initialize 仅对已实际实现的客户端代理声明能力（未实现时诚实声明 false）；
 * 3. session/cancel 作为 Notification 发送（不带 id），避免 Promise 永久挂起；
 * 4. 持续消费 stderr 写入有界缓冲，防止 Windows 管道满导致子进程假死；
 * 5. 每行 stdout 严格 try/catch，非 JSON 警告日志不会炸掉 Runner。
 */
export class AcpHarnessAdapter implements HarnessAdapter {
  public readonly architecture = 'acp' as const;

  public async start(ctx: RunStartContext): Promise<ActiveAdapterSession> {
    const cmd = ctx.profile.commandRef ?? 'opencode';
    const baseArgs = cmd === 'dsh' ? ['--profile', 'acp'] : cmd === 'gemini' ? ['--acp'] : ['acp'];
    const resolved = resolveSafeSpawn(cmd, baseArgs);
    if (!resolved) {
      throw new Error(`本机未找到 ACP 可执行命令: ${cmd}`);
    }

    const child: ChildProcess = spawn(resolved.executable, resolved.args, {
      cwd: ctx.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        PYTHONUTF8: '1',
        PYTHONIOENCODING: 'utf-8',
        ...(ctx.portBase ? { PORT: String(ctx.portBase) } : {}),
      },
    });
    ctx.onSpawnedProcess?.(child, resolved.executable);

    let nextId = 1;
    const pending = new Map<number, RpcPending>();
    const pendingPermissions = new Map<string, number | string>();
    let sessionId: string | undefined;
    let stderrTail = '';
    let fullText = '';
    let closed = false;

    const cleanupChild = () => {
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (!closed) child.kill();
      }, 300);
    };

    const sendRaw = (obj: unknown) => {
      if (closed || !child.stdin?.writable) return;
      child.stdin.write(JSON.stringify(obj) + '\n');
    };

    const callRpc = (method: string, params: unknown, timeoutMs = 60_000): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`ACP 请求 ${method} 超时 (${timeoutMs}ms)`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
        sendRaw({ jsonrpc: '2.0', id, method, params });
      });

    // 必须持续消费 stderr，防 Windows 管道阻塞
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + redactText(chunk.toString('utf8'))).slice(-4096);
    });

    const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        // 非 JSON 诊断输出不崩溃，记录尾部诊断
        stderrTail = (stderrTail + '\n[stdout-diag] ' + redactText(line)).slice(-4096);
        return;
      }

      // 1. 响应我方发起的 RPC
      if (msg.id !== undefined && msg.method === undefined) {
        const p = pending.get(Number(msg.id));
        if (p) {
          pending.delete(Number(msg.id));
          if (msg.error) {
            const errObj = msg.error as { message?: string };
            p.reject(new Error(errObj.message ?? JSON.stringify(msg.error)));
          } else {
            p.resolve(msg.result);
          }
        }
        return;
      }

      // 2. 服务端发起的权限请求 session/request_permission -> 映射为 Hub 审批
      if (msg.method === 'session/request_permission' && msg.id !== undefined) {
        const params = (msg.params as Record<string, unknown>) ?? {};
        const nativeRequestId = `acp_perm_${String(msg.id)}`;
        pendingPermissions.set(nativeRequestId, msg.id as number | string);
        const toolCall = (params.toolCall as Record<string, unknown>) ?? {};
        const summary = redactText(String(toolCall.title ?? toolCall.kind ?? 'ACP 请求执行权限'));
        const detail = redactText(JSON.stringify(toolCall.rawInput ?? params, null, 2).slice(0, 1200));
        ctx.emit('approval.required', {
          approvalId: randomId('appr', 6),
          nativeRequestId,
          actionCategory: String(toolCall.kind ?? 'tool'),
          actionSummary: summary,
          actionDetail: detail,
          workingDir: ctx.cwd,
          actionDigest: digestObject({ runId: ctx.runId, nativeRequestId, summary, detail }),
          supportsTaskRule: false,
          expiresAt: Date.now() + 10 * 60_000,
        });
        return;
      }

      // 3. 服务端通知 session/update -> 归一化为 UnifiedEvent
      if (msg.method === 'session/update') {
        const params = (msg.params as Record<string, unknown>) ?? {};
        const update = (params.update as Record<string, unknown>) ?? params;
        const kind = String(update.sessionUpdate ?? update.type ?? '');
        if (kind === 'agent_thought_chunk' || kind === 'thought') {
          const text = extractContentText(update.content ?? update.text);
          if (text) ctx.emit('thought.delta', { text });
        } else if (kind === 'agent_message_chunk' || kind === 'message') {
          const text = extractContentText(update.content ?? update.text);
          if (text) {
            fullText += text;
            ctx.emit('message.delta', { text });
          }
        } else if (kind === 'tool_call') {
          ctx.emit('tool.started', {
            callId: String(update.toolCallId ?? randomId('tc', 4)),
            tool: String(update.title ?? update.kind ?? 'tool'),
            args: update.rawInput ?? {},
          });
        } else if (kind === 'tool_call_update') {
          const status = String(update.status ?? '');
          if (status === 'completed' || status === 'failed') {
            ctx.emit('tool.completed', {
              callId: String(update.toolCallId ?? 'tc'),
              tool: String(update.title ?? 'tool'),
              ok: status === 'completed',
              summary: redactText(JSON.stringify(update.rawOutput ?? update.status).slice(0, 300)),
            });
          }
        }
      }
    });

    child.on('exit', (code, signal) => {
      closed = true;
      for (const [, p] of pending) p.reject(new Error(`ACP 子进程已退出 (code=${code}, signal=${signal})`));
      pending.clear();
    });

    // 启动握手（异步推进首轮 prompt）
    const initResult = (await callRpc('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    })) as Record<string, unknown>;

    const sessRes = (await callRpc('session/new', { cwd: ctx.cwd, mcpServers: [] })) as { sessionId?: string };
    sessionId = sessRes?.sessionId;
    if (!sessionId) throw new Error(`ACP session/new 未返回 sessionId (init=${JSON.stringify(initResult).slice(0, 120)})`);

    const sendPromptTurn = (text: string) => {
      void callRpc(
        'session/prompt',
        { sessionId, prompt: [{ type: 'text', text }] },
        15 * 60_000
      )
        .then((res) => {
          const r = (res as Record<string, unknown>) ?? {};
          if (fullText) ctx.emit('message.completed', { text: fullText });
          ctx.emit('run.completed', {
            stopReason: String(r.stopReason ?? 'completed'),
            nativeSessionId: sessionId,
            summary: (fullText.trim() || `ACP 回合结束 (${String(r.stopReason ?? 'end_turn')})`).slice(0, 200),
          });
          cleanupChild();
        })
        .catch((err) => {
          ctx.emit('run.failed', {
            message: `${err instanceof Error ? err.message : String(err)}${stderrTail ? `\n[stderr] ${stderrTail.slice(-400)}` : ''}`,
          });
          cleanupChild();
        });
    };

    sendPromptTurn(ctx.objective);

    return {
      runId: ctx.runId,
      steer: async (instruction: string) => {
        if (!sessionId) return { mode: 'unsupported' };
        // ACP v1 无原生中途插话：先发 session/cancel 通知，再带新指令重发
        sendRaw({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
        setTimeout(() => sendPromptTurn(instruction), 400);
        return { mode: 'interrupt_resend' };
      },
      decideApproval: async (nativeRequestId, decision) => {
        const reqId = pendingPermissions.get(nativeRequestId);
        if (reqId === undefined) return;
        pendingPermissions.delete(nativeRequestId);
        const outcome =
          decision === 'deny'
            ? { outcome: 'cancelled' }
            : { outcome: 'selected', optionId: decision === 'allow_task' ? 'allow_always' : 'allow_once' };
        sendRaw({ jsonrpc: '2.0', id: reqId, result: { outcome } });
      },
      cancel: async () => {
        if (sessionId) {
          // 必须发 Notification（无 id）
          sendRaw({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
        }
        setTimeout(() => {
          if (!closed) child.kill();
        }, 1500);
      },
    };
  }
}

function extractContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object') {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    if (Array.isArray(content)) return content.map(extractContentText).join('');
  }
  return '';
}

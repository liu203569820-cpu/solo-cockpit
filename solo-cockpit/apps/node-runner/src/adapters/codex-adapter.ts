import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { digestObject, randomId, redactText } from '@cockpit/contracts';
import { type ActiveAdapterSession, type HarnessAdapter, type RunStartContext, resolveSafeSpawn } from './types.js';

/**
 * B 类：OpenAI Codex 原生 `codex app-server` 适配器
 * 支持 initialize 握手、thread/start、turn/start、原生热插话 turn/steer 与 turn/interrupt。
 */
export class CodexAppServerAdapter implements HarnessAdapter {
  public readonly architecture = 'jsonrpc-service' as const;

  public async start(ctx: RunStartContext): Promise<ActiveAdapterSession> {
    const resolved = resolveSafeSpawn(ctx.profile.commandRef ?? 'codex', ['app-server']);
    if (!resolved) throw new Error('本机未找到 codex 命令');

    const child: ChildProcess = spawn(resolved.executable, resolved.args, {
      cwd: ctx.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    });
    ctx.onSpawnedProcess?.(child, resolved.executable);

    let nextId = 1;
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    const pendingApprovals = new Map<string, number | string>();
    let threadId = '';
    let activeTurnId = '';
    let stderrTail = '';
    let fullText = '';
    let lastError = '';
    let closed = false;
    let finished = false;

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
      if (!closed && child.stdin?.writable) child.stdin.write(JSON.stringify(obj) + '\n');
    };

    const callRpc = (method: string, params: unknown, timeoutMs = 45_000): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Codex RPC ${method} 超时`));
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
        return;
      }

      if (msg.id !== undefined && msg.method === undefined) {
        const p = pending.get(Number(msg.id));
        if (p) {
          pending.delete(Number(msg.id));
          if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
        return;
      }

      const method = String(msg.method ?? '');
      const params = (msg.params as Record<string, unknown>) ?? {};
      const notifTid =
        typeof params.threadId === 'string'
          ? params.threadId.trim()
          : typeof (params.turn as Record<string, unknown> | undefined)?.threadId === 'string'
            ? String((params.turn as Record<string, unknown>).threadId).trim()
            : '';
      const isOtherThread = Boolean(threadId && notifTid && notifTid !== threadId);

      // 服务端反向审批请求（命令或文件变更审批）
      if (msg.id !== undefined && /approval|requestApproval/i.test(method)) {
        const nativeRequestId = `codex_appr_${String(msg.id)}`;
        pendingApprovals.set(nativeRequestId, msg.id as number | string);
        const summary = redactText(String(params.command ?? params.reason ?? method));
        const detail = redactText(JSON.stringify(params, null, 2).slice(0, 1200));
        ctx.emit('approval.required', {
          approvalId: randomId('appr', 6),
          nativeRequestId,
          actionCategory: method,
          actionSummary: summary,
          actionDetail: detail,
          workingDir: ctx.cwd,
          actionDigest: digestObject({ runId: ctx.runId, nativeRequestId, summary, detail }),
          supportsTaskRule: false,
          expiresAt: Date.now() + 10 * 60_000,
        });
        return;
      }

      if (isOtherThread) return;

      if (method === 'turn/started') {
        const turn = (params.turn as Record<string, unknown>) ?? {};
        activeTurnId = String(turn.id ?? params.turnId ?? activeTurnId);
      } else if (method === 'item/agentMessage/delta' || method === 'item/output/delta') {
        const delta = String(params.delta ?? params.text ?? '');
        if (delta) {
          fullText += delta;
          ctx.emit('message.delta', { text: delta });
        }
      } else if (
        method === 'item/reasoning/summaryTextDelta' ||
        method === 'item/reasoning/textDelta' ||
        method === 'item/reasoning/delta'
      ) {
        const delta = String(params.delta ?? params.text ?? '');
        if (delta) ctx.emit('thought.delta', { text: delta });
      } else if (method === 'item/started') {
        const item = (params.item as Record<string, unknown>) ?? params;
        const itemType = String(item.type ?? '');
        if (itemType && !['userMessage', 'agentMessage', 'reasoning', 'hookPrompt'].includes(itemType)) {
          ctx.emit('tool.started', {
            callId: String(item.id ?? randomId('tc', 4)),
            tool: itemType,
            args: item,
          });
        }
      } else if (method === 'item/completed') {
        const item = (params.item as Record<string, unknown>) ?? params;
        const itemType = String(item.type ?? '');
        if (itemType === 'agentMessage' && typeof item.text === 'string' && item.text.trim()) {
          if (!fullText) {
            fullText = item.text;
            ctx.emit('message.delta', { text: item.text });
          } else {
            fullText = item.text;
          }
        } else if (itemType && !['userMessage', 'agentMessage', 'reasoning', 'hookPrompt'].includes(itemType)) {
          ctx.emit('tool.completed', {
            callId: String(item.id ?? 'tc'),
            tool: itemType,
            ok: item.status !== 'failed',
            summary: redactText(String(item.aggregatedOutput ?? item.status ?? 'completed').slice(0, 300)),
          });
        }
      } else if (method === 'thread/tokenUsage/updated') {
        const usage = ((params.tokenUsage as Record<string, unknown>)?.last ??
          (params.tokenUsage as Record<string, unknown>)?.total) as Record<string, unknown> | undefined;
        if (usage) {
          ctx.emit('usage.reported', {
            inputTokens: Number(usage.inputTokens ?? 0),
            outputTokens: Number(usage.outputTokens ?? 0),
            cachedTokens: Number(usage.cachedInputTokens ?? 0),
            usageStatus: 'unknown',
          });
        }
      } else if (method === 'error') {
        const errObj = (params.error as Record<string, unknown>) ?? {};
        const errMsg = String(errObj.message ?? params.message ?? 'Codex 服务端错误');
        lastError = redactText(errMsg);
      } else if (method === 'turn/completed') {
        const turn = (params.turn as Record<string, unknown>) ?? {};
        const completedTurnId = String(turn.id ?? params.turnId ?? '');
        if (activeTurnId && completedTurnId && completedTurnId !== activeTurnId) return;
        finished = true;
        const status = String(turn.status ?? params.status ?? 'completed');
        if (status === 'failed' || status === 'interrupted') {
          const turnErr = (turn.error as Record<string, unknown>) ?? {};
          const detail = redactText(
            String(turnErr.message ?? lastError ?? `Codex 回合${status === 'failed' ? '失败' : '中断'}`)
          );
          ctx.emit('run.failed', { message: detail, nativeSessionId: threadId });
        } else {
          if (!fullText && Array.isArray(turn.items)) {
            const msgItem = [...(turn.items as Array<Record<string, unknown>>)]
              .reverse()
              .find((it) => it.type === 'agentMessage' && typeof it.text === 'string');
            if (msgItem?.text) fullText = String(msgItem.text);
          }
          if (fullText) ctx.emit('message.completed', { text: fullText });
          ctx.emit('run.completed', {
            stopReason: status,
            nativeSessionId: threadId,
            summary: (fullText.trim() || 'Codex 回合结束').slice(0, 200),
          });
        }
        cleanupChild();
      }
    });

    child.on('exit', (code) => {
      closed = true;
      for (const [, p] of pending) p.reject(new Error(`Codex app-server 退出 (code=${code}) ${stderrTail.slice(-200)}`));
      pending.clear();
      if (!finished && threadId) {
        finished = true;
        ctx.emit('run.failed', { message: `Codex app-server 意外退出 (code=${code}) ${lastError || stderrTail.slice(-200)}` });
      }
    });

    await callRpc('initialize', { clientInfo: { name: 'solo-cockpit', version: '0.1.0' } });
    sendRaw({ jsonrpc: '2.0', method: 'initialized', params: {} });

    // 自动向本机 Codex 账号查询当前可用默认模型，避免 ~/.codex/config.toml 残留旧模型名导致 400 失败
    let selectedModel: string | undefined = process.env.COCKPIT_CODEX_MODEL?.trim() || undefined;
    let defaultEffort: string | undefined;
    if (!selectedModel) {
      try {
        const modelList = (await callRpc('model/list', {}, 8_000)) as {
          data?: Array<{ id?: string; model?: string; isDefault?: boolean; hidden?: boolean; defaultReasoningEffort?: string }>;
        };
        const items = modelList?.data ?? [];
        const picked = items.find((m) => m.isDefault && !m.hidden) ?? items.find((m) => !m.hidden) ?? items[0];
        if (picked) {
          selectedModel = picked.model || picked.id;
          defaultEffort = picked.defaultReasoningEffort;
        }
      } catch {
        // 若旧版本不支持 model/list 则回退使用用户默认配置
      }
    }

    const threadRes = (await callRpc('thread/start', {
      cwd: ctx.cwd,
      model: selectedModel ?? null,
      sandbox: ctx.mode === 'chat' ? 'read-only' : 'workspace-write',
      ephemeral: ctx.mode === 'chat',
    })) as { thread?: { id?: string }; threadId?: string };
    threadId = threadRes.thread?.id ?? threadRes.threadId ?? '';
    if (!threadId) throw new Error('Codex thread/start 未返回 threadId');

    const turnRes = (await callRpc('turn/start', {
      threadId,
      model: selectedModel ?? null,
      effort: ctx.mode === 'chat' ? 'low' : defaultEffort ?? null,
      input: [{ type: 'text', text: ctx.objective }],
    })) as { turn?: { id?: string }; turnId?: string };
    activeTurnId = turnRes.turn?.id ?? turnRes.turnId ?? '';

    return {
      runId: ctx.runId,
      steer: async (instruction: string) => {
        if (!threadId) return { mode: 'unsupported' };
        await callRpc('turn/steer', {
          threadId,
          expectedTurnId: activeTurnId || undefined,
          input: [{ type: 'text', text: instruction }],
        });
        return { mode: 'native' };
      },
      decideApproval: async (nativeRequestId, decision) => {
        const id = pendingApprovals.get(nativeRequestId);
        if (id === undefined) return;
        pendingApprovals.delete(nativeRequestId);
        sendRaw({
          jsonrpc: '2.0',
          id,
          result: { decision: decision === 'deny' ? 'decline' : 'accept' },
        });
      },
      cancel: async () => {
        if (threadId && activeTurnId) {
          try {
            await callRpc('turn/interrupt', { threadId, turnId: activeTurnId }, 5000);
          } catch {
            // fallback kill
          }
        }
        setTimeout(() => {
          if (!closed) child.kill();
        }, 1200);
      },
    };
  }
}

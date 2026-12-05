import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ActiveAdapterSession, HarnessAdapter, RunStartContext } from './types.js';

function loadLocalApiSettings(): { baseUrl?: string; apiKey?: string; model?: string } {
  const hubDir = process.env.COCKPIT_DATA_DIR ?? join(resolve(import.meta.dirname, '..', '..', '..', '..'), '.cockpit-data', 'hub');
  const p = join(hubDir, 'settings.json');
  if (!existsSync(p)) return {};
  try {
    const s = JSON.parse(readFileSync(p, 'utf8')) as { apiBaseUrl?: string; apiKey?: string; workerApiModel?: string };
    return { baseUrl: s.apiBaseUrl, apiKey: s.apiKey, model: s.workerApiModel };
  } catch {
    return {};
  }
}

/**
 * G 类：裸模型 API 适配器（DeepSeek / OpenAI 兼容 SSE 流式）
 * 本地内存占用近乎 0 MB，支持精确用量回执与 AbortController 立即取消，最适合 4C8G 云机和纯对话/审阅任务。
 */
export class ModelApiAdapter implements HarnessAdapter {
  public readonly architecture = 'model-api' as const;

  public async start(ctx: RunStartContext): Promise<ActiveAdapterSession> {
    const local = loadLocalApiSettings();
    const baseUrl = (local.baseUrl || process.env.COCKPIT_API_BASE_URL || process.env.COCKPIT_BRAIN_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/$/, '');
    const apiKey = local.apiKey || process.env.COCKPIT_API_KEY || process.env.COCKPIT_BRAIN_API_KEY || '';
    const model = local.model || process.env.COCKPIT_API_MODEL || process.env.COCKPIT_BRAIN_MODEL || 'deepseek-chat';
    if (!apiKey) {
      throw new Error('未配置 API Key，请点击网页顶栏「⚙ 设置」填入 DeepSeek/OpenAI API Key');
    }

    const controller = new AbortController();
    const history: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
      { role: 'system', content: '你是 solo-cockpit 中的协作专家 Agent。请简洁、结构化、基于证据作答，禁止空泛客套。' },
      { role: 'user', content: ctx.objective },
    ];

    const runTurn = async () => {
      try {
        const res = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({ model, stream: true, stream_options: { include_usage: true }, messages: history }),
          signal: controller.signal,
        });
        if (!res.ok || !res.body) {
          throw new Error(`模型 API 返回 ${res.status}: ${await res.text()}`);
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let fullText = '';
        let inTok = 0;
        let outTok = 0;
        let cachedTok = 0;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line.startsWith('data:')) continue;
            const dataStr = line.slice(5).trim();
            if (dataStr === '[DONE]') continue;
            try {
              const json = JSON.parse(dataStr) as {
                choices?: Array<{ delta?: { content?: string; reasoning_content?: string } }>;
                usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_cache_hit_tokens?: number };
              };
              const delta = json.choices?.[0]?.delta;
              if (delta?.reasoning_content) ctx.emit('thought.delta', { text: delta.reasoning_content });
              if (delta?.content) {
                fullText += delta.content;
                ctx.emit('message.delta', { text: delta.content });
              }
              if (json.usage) {
                inTok = json.usage.prompt_tokens ?? inTok;
                outTok = json.usage.completion_tokens ?? outTok;
                cachedTok = json.usage.prompt_cache_hit_tokens ?? cachedTok;
              }
            } catch {
              // 忽略半包
            }
          }
        }

        history.push({ role: 'assistant', content: fullText });
        ctx.emit('message.completed', { text: fullText });
        ctx.emit('usage.reported', {
          inputTokens: inTok,
          outputTokens: outTok,
          cachedTokens: cachedTok,
          usageStatus: inTok > 0 || outTok > 0 ? 'reported' : 'unknown',
        });
        ctx.emit('run.completed', { stopReason: 'completed', summary: fullText.slice(0, 140) });
      } catch (err) {
        if (!controller.signal.aborted) {
          ctx.emit('run.failed', { message: err instanceof Error ? err.message : String(err) });
        }
      }
    };

    void runTurn();

    return {
      runId: ctx.runId,
      steer: async (instruction: string) => {
        history.push({ role: 'user', content: instruction });
        void runTurn();
        return { mode: 'queued' };
      },
      decideApproval: async () => {},
      cancel: async () => {
        controller.abort();
      },
    };
  }
}

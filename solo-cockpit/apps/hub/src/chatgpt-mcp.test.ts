import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HubServer } from './server.js';
import { resolveMemberDefaults, resolveProviderGroup } from './rooms.js';
import { resolveQuotaPoolKey } from './quota-ledger.js';

async function setupHub() {
  const dir = mkdtempSync(join(tmpdir(), 'cockpit-chatgpt-mcp-'));
  const hub = new HubServer({ host: '127.0.0.1', port: 0, dataDir: dir });
  const info = await hub.start();
  const pairingCode = hub.auth.issuePairingCode('human');
  const pairRes = await fetch(`${info.url}/api/auth/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: info.url },
    body: JSON.stringify({ pairingCode }),
  });
  assert.equal(pairRes.status, 200);
  const cookie = pairRes.headers.get('set-cookie')?.split(';')[0] ?? '';
  const { csrfToken } = (await pairRes.json()) as { csrfToken: string };
  return { dir, hub, url: info.url, cookie, csrfToken };
}

test('ChatGPT 聊天模式席位（GPT-6.2 · Extra High）建群、配额隔离、远程 MCP 读写与令牌轮换全闭环', async () => {
  const { dir, hub, url, cookie, csrfToken } = await setupHub();
  try {
    // 1. 服务商组与配额池严格隔离于 Codex（确保 Codex 100% 耗尽不阻塞 ChatGPT 聊天）
    assert.equal(resolveProviderGroup({ tool: 'chatgpt', profileId: 'chatgpt-web-mcp' }), 'openai-chatgpt');
    const cgPool = resolveQuotaPoolKey({ tool: 'chatgpt', model: 'GPT-6.2', profileId: 'chatgpt-web-mcp' });
    const codexPool = resolveQuotaPoolKey({ tool: 'codex', model: 'GPT-6.2', profileId: 'codex-app-server' });
    assert.equal(cgPool.poolKey, 'openai-chatgpt:chatgpt-chat');
    assert.notEqual(cgPool.poolKey, codexPool.poolKey);

    const defaults = resolveMemberDefaults({
      runId: 'r1',
      taskId: 't1',
      nodeId: 'local-win11',
      profileId: 'chatgpt-web-mcp',
      roleLabel: 'ChatGPT',
      tool: 'chatgpt',
      model: 'GPT-6.2',
      reasoningEffort: 'Extra High',
    });
    assert.equal(defaults.allowWriteDefault, false);
    assert.equal(defaults.allowCmdDefault, false);

    // 2. 拉群包含 ChatGPT 聊天席位，未显式传 model/effort 时自动锁定 GPT-6.2 · Extra High
    const groupRes = await fetch(`${url}/api/rooms/group`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: url,
        Cookie: cookie,
        'X-Cockpit-Csrf': csrfToken,
      },
      body: JSON.stringify({
        topic: '评审零额度 ChatGPT 6.2 Extra High 接入方案',
        maxRounds: 4,
        members: [
          { nodeId: 'local-win11', tool: 'chatgpt', roleLabel: 'ChatGPT · 破局红队', tacticalRole: 'red_team' },
          { nodeId: 'local-win11', tool: 'dsh', roleLabel: 'DSH · 主程', tacticalRole: 'builder' },
        ],
      }),
    });
    assert.equal(groupRes.status, 200);
    const { room } = (await groupRes.json()) as {
      room: {
        roomId: string;
        activeSpeakerRunId: string;
        participants: Array<{ runId: string; tool?: string; model?: string; reasoningEffort?: string }>;
      };
    };
    const cgSeat = room.participants.find((p) => p.tool === 'chatgpt')!;
    const dshSeat = room.participants.find((p) => p.tool === 'dsh')!;
    assert.equal(cgSeat.model, 'GPT-6.2');
    assert.equal(cgSeat.reasoningEffort, 'Extra High');
    assert.equal(room.activeSpeakerRunId, cgSeat.runId);

    // 3. 查询受限远程 MCP 配置（仅人类已登录可读）
    const cfgRes = await fetch(`${url}/api/settings/chatgpt-mcp`, { headers: { Cookie: cookie } });
    assert.equal(cfgRes.status, 200);
    const cfg = (await cfgRes.json()) as {
      endpointPath: string;
      localUrl: string;
      defaultModel: string;
      defaultReasoningEffort: string;
      tools: string[];
    };
    assert.equal(cfg.defaultModel, 'GPT-6.2');
    assert.equal(cfg.defaultReasoningEffort, 'Extra High');
    assert.deepEqual(cfg.tools, ['probe_ping', 'room_read', 'room_post']);

    // 错误路径令牌必须 404，GET 必须 405（无状态 Streamable HTTP）
    const badRes = await fetch(`${url}/mcp/chatgpt/${'0'.repeat(48)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(badRes.status, 404);
    const getRes = await fetch(`${url}${cfg.endpointPath}`, { method: 'GET' });
    assert.equal(getRes.status, 405);

    const mcpCall = async (body: Record<string, unknown>, endpoint = cfg.endpointPath) => {
      const r = await fetch(`${url}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify(body),
      });
      return { status: r.status, json: (await r.json()) as Record<string, unknown> };
    };

    // 4. initialize + tools/list + room_read
    const init = await mcpCall({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', clientInfo: { name: 'openai-mcp', version: '1.0.0' }, capabilities: {} },
    });
    assert.equal(init.status, 200);

    const readRes = await mcpCall({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'room_read', arguments: { roomName: room.roomId } },
    });
    assert.equal(readRes.status, 200);
    const readText = ((readRes.json.result as { content: Array<{ text: string }> }).content[0]!).text;
    const readObj = JSON.parse(readText) as {
      waitingForChatGpt: boolean;
      expectedModel: string;
      expectedReasoningEffort: string;
      turnPrompt?: string;
    };
    assert.equal(readObj.waitingForChatGpt, true);
    assert.equal(readObj.expectedModel, 'GPT-6.2');
    assert.equal(readObj.expectedReasoningEffort, 'Extra High');
    assert.ok(readObj.turnPrompt && readObj.turnPrompt.includes('评审零额度 ChatGPT 6.2 Extra High 接入方案'));

    // 5. room_post 回帖后立即落盘并把发言权推进到下一位 DSH 成员
    const postRes = await mcpCall({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'room_post',
        arguments: {
          roomName: room.roomId,
          content: '我支持采用受限远程 MCP + 零隧道回填双通道方案。\n[SIGNAL: ASK_PEER]',
        },
      },
    });
    assert.equal(postRes.status, 200);
    const postText = ((postRes.json.result as { content: Array<{ text: string }> }).content[0]!).text;
    const postObj = JSON.parse(postText) as { ok: boolean; nextSpeaker: string; signal: string };
    assert.equal(postObj.ok, true);
    assert.equal(postObj.signal, 'ASK_PEER');
    assert.equal(postObj.nextSpeaker, 'DSH · 主程');

    const updatedRoom = hub.rooms.getRoom(room.roomId)!;
    assert.equal(updatedRoom.activeSpeakerRunId, dshSeat.runId);
    const turns = hub.rooms.getTurns(room.roomId);
    assert.equal(turns.length, 1);
    assert.equal(turns[0]!.meta?.tool, 'chatgpt');
    assert.equal(turns[0]!.meta?.selectedModel, 'GPT-6.2');
    assert.equal(turns[0]!.meta?.selectedReasoningEffort, 'Extra High');

    // 6. 重置令牌后旧链接立刻 404，新链接立即可用
    const rotRes = await fetch(`${url}/api/settings/chatgpt-mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url, Cookie: cookie, 'X-Cockpit-Csrf': csrfToken },
      body: JSON.stringify({}),
    });
    assert.equal(rotRes.status, 200);
    const cfg2 = (await rotRes.json()) as { endpointPath: string };
    assert.notEqual(cfg2.endpointPath, cfg.endpointPath);

    const oldAfterRotate = await mcpCall({ jsonrpc: '2.0', id: 4, method: 'ping' }, cfg.endpointPath);
    assert.equal(oldAfterRotate.status, 404);
    const newAfterRotate = await mcpCall({ jsonrpc: '2.0', id: 5, method: 'ping' }, cfg2.endpointPath);
    assert.equal(newAfterRotate.status, 200);
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

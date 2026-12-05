/**
 * 端到端全链路实测脚本（0 Token）：
 * 验证 Hub + NodeRunner + 静态 Web 托管 + 阻塞审批放行 + 联调房 + MCP Stdio 桥全链闭环
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { HubServer } from '../apps/hub/dist/server.js';
import { NodeRunner } from '../apps/node-runner/dist/runner.js';

const root = resolve(import.meta.dirname, '..');
const dir = mkdtempSync(join(tmpdir(), 'cockpit-e2e-'));
const hub = new HubServer({
  host: '127.0.0.1',
  port: 0,
  dataDir: join(dir, 'hub'),
  webDistDir: join(root, 'apps', 'web', 'dist'),
});

let runner;
try {
  const info = await hub.start();

  // 1. 验证 Hub 正确托管预构建 React + Dockview 前端
  const htmlRes = await fetch(info.url);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.ok(html.includes('solo-cockpit'), '前端入口 HTML 加载异常');

  // 2. 启动真实 NodeRunner 并主动出站连入 Hub /node-ws
  const nodeToken = hub.auth.issueNodeToken('win11-local', '本机主力 Win11');
  runner = new NodeRunner({
    nodeId: 'win11-local',
    label: '本机主力 Win11',
    osKind: 'win11',
    hubWsUrl: info.url.replace('http', 'ws') + '/node-ws',
    hubHttpUrl: info.url,
    nodeToken,
    dataDir: join(dir, 'runner'),
    tags: ['local', 'heavy-code'],
  });
  runner.start();

  // 3. 人类一次性配对码登录
  const pairCode = hub.auth.issuePairingCode('human');
  const pairRes = await fetch(`${info.url}/api/auth/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: info.url },
    body: JSON.stringify({ pairingCode: pairCode }),
  });
  const cookie = pairRes.headers.get('set-cookie').split(';')[0];
  const { csrfToken } = await pairRes.json();

  // 等待 Runner 注册在线
  let snap;
  for (let i = 0; i < 30; i++) {
    snap = await (await fetch(`${info.url}/api/snapshot`, { headers: { Cookie: cookie } })).json();
    if (snap.nodes.some((n) => n.nodeId === 'win11-local' && n.status === 'online')) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  const node = snap.nodes.find((n) => n.nodeId === 'win11-local');
  assert.ok(node && node.status === 'online', 'NodeRunner 未上线');

  // 4. 触发 0 Token 模拟回放（含真实阻塞审批与联调房）
  const demoRes = await fetch(`${info.url}/api/commands`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: info.url, Cookie: cookie, 'X-Cockpit-Csrf': csrfToken },
    body: JSON.stringify({ commandId: 'cmd_e2e_demo_1', kind: 'demo.replay', targetId: 'demo', payload: { streams: 2 } }),
  });
  assert.equal(demoRes.status, 202);

  // 等待出现待审批项
  let pendingAppr;
  for (let i = 0; i < 40; i++) {
    snap = await (await fetch(`${info.url}/api/snapshot`, { headers: { Cookie: cookie } })).json();
    pendingAppr = snap.approvals.find((a) => a.status === 'pending');
    if (pendingAppr) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(pendingAppr, '未收到模拟阻塞审批请求');

  // 5. 人类点击批准一次，验证审批送达节点并跑通门禁与完工
  const apprRes = await fetch(`${info.url}/api/commands`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: info.url, Cookie: cookie, 'X-Cockpit-Csrf': csrfToken },
    body: JSON.stringify({
      commandId: 'cmd_e2e_appr_1',
      kind: 'approval.decide',
      targetId: pendingAppr.approvalId,
      expectedRevision: pendingAppr.revision,
      payload: { decision: 'allow_once', actionDigest: pendingAppr.actionDigest },
    }),
  });
  assert.equal(apprRes.status, 202);

  let finished = false;
  for (let i = 0; i < 40; i++) {
    snap = await (await fetch(`${info.url}/api/snapshot`, { headers: { Cookie: cookie } })).json();
    const targetTask = snap.tasks.find((t) => t.taskId === pendingAppr.taskId);
    if (targetTask && targetTask.status === 'ready_for_review') {
      finished = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(finished, true, '审批放行后任务未进入 ready_for_review');
  assert.ok(snap.gateResults.some((g) => g.passed), '未产生通过的门禁证据');
  assert.ok(snap.rooms.length >= 1, '未自动创建受控联调房');

  // 6. 验证外部 MCP Stdio 桥：能列 10 个工具且绝不包含审批工具，且能读取节点列表
  const mcpToken = hub.auth.issueMcpToken('mcp:e2e-brain', ['read', 'propose']);
  const mcpProc = spawn(process.execPath, [join(root, 'apps', 'hub', 'dist', 'mcp-bridge.js')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, COCKPIT_HUB_URL: info.url, COCKPIT_MCP_TOKEN: mcpToken },
  });
  const mcpReplies = [];
  mcpProc.stdout.on('data', (d) => {
    for (const line of String(d).split(/\r?\n/).filter(Boolean)) mcpReplies.push(JSON.parse(line));
  });
  mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) + '\n');
  mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_nodes_and_engines', arguments: {} } }) + '\n');
  for (let i = 0; i < 30 && mcpReplies.length < 2; i++) await new Promise((r) => setTimeout(r, 100));
  mcpProc.kill();

  const toolsList = mcpReplies.find((r) => r.id === 1)?.result?.tools ?? [];
  assert.equal(toolsList.length, 12, 'MCP 工具数应为 12（含 start_ai_dialogue 与 get_dialogue_transcript）');
  assert.equal(toolsList.some((t) => /approve/i.test(t.name)), false, 'MCP 绝不允许暴露审批工具');
  assert.ok(mcpReplies.find((r) => r.id === 2)?.result?.content?.[0]?.text.includes('win11-local'), 'MCP 读取节点失败');

  // 7. 实测 Hermes MCP 一句话触发「双 AI 自动来回直接互聊」直至自动达成共识（0 Token）
  const mcpProc2 = spawn(process.execPath, [join(root, 'apps', 'hub', 'dist', 'mcp-bridge.js')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, COCKPIT_HUB_URL: info.url, COCKPIT_MCP_TOKEN: mcpToken },
  });
  const dialogueReplies = [];
  mcpProc2.stdout.on('data', (d) => {
    for (const line of String(d).split(/\r?\n/).filter(Boolean)) dialogueReplies.push(JSON.parse(line));
  });
  mcpProc2.stdin.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'start_ai_dialogue',
        arguments: {
          topic: '跨机中转与幂等校验方案互审',
          maxRounds: 3,
          agentA: { nodeId: 'win11-local', profileId: 'mock-harness', roleLabel: '架构师A' },
          agentB: { nodeId: 'win11-local', profileId: 'mock-harness', roleLabel: '审阅者B' },
        },
      },
    }) + '\n'
  );
  for (let i = 0; i < 30 && dialogueReplies.length < 1; i++) await new Promise((r) => setTimeout(r, 100));
  const startPayload = JSON.parse(dialogueReplies[0].result.content[0].text);
  const autoRoomId = startPayload.data.room.roomId;
  assert.ok(autoRoomId, 'MCP 启动双 AI 自动互聊未返回 roomId');

  // 等待两个 AI 自动你一句我一句互聊 4 次并自动达成 consensus！
  let autoTranscript;
  for (let i = 0; i < 40; i++) {
    const r = await (await fetch(`${info.url}/api/rooms/${autoRoomId}`, { headers: { Cookie: cookie } })).json();
    autoTranscript = r;
    if (r.room.status === 'consensus') break;
    await new Promise((res) => setTimeout(res, 200));
  }
  mcpProc2.kill();
  assert.equal(autoTranscript.room.status, 'consensus', `双 AI 自动互聊未收敛，当前状态=${autoTranscript?.room?.status}`);
  assert.ok(autoTranscript.turns.length >= 4, `自动互聊轮次不足: ${autoTranscript.turns.length}`);

  console.log('E2E_ALL_PASSED (含 Hermes MCP + 双AI自动来回直接互聊收敛)');
  console.log('AUTO_DIALOGUE_TURNS:', autoTranscript.turns.map((t) => `${t.speakerLabel}[${t.signal}]`).join(' -> '));
  console.log('DISCOVERED_PROFILES:', node.profiles.map((p) => `${p.profileId}[${p.architecture}:${p.version}]`).join(' | '));
} finally {
  if (runner) await runner.stop();
  await hub.stop();
  rmSync(dir, { recursive: true, force: true });
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HubServer } from './server.js';
import { buildRoomBrainPrompt, evaluateRoomStallWatchdog } from './room-brain.js';
import { buildAutoDialoguePrompt, classifyChannelFailure, resolveProviderGroup } from './rooms.js';
import { resolveQuotaPoolKey } from './quota-ledger.js';

interface NodeRunnerInstance {
  start(): void;
  stop(): Promise<void>;
}

async function loadNodeRunnerHelpers(): Promise<{
  NodeRunner: new (opts: Record<string, unknown>) => NodeRunnerInstance;
  runGit: (cwd: string, args: string[], extraEnv?: Record<string, string>) => Promise<{ stdout: string; stderr: string }>;
}> {
  const runnerMod = (await import(
    pathToFileURL(resolve(import.meta.dirname, '../../node-runner/dist/runner.js')).href
  )) as { NodeRunner: new (opts: Record<string, unknown>) => NodeRunnerInstance };
  const gitOpsMod = (await import(
    pathToFileURL(resolve(import.meta.dirname, '../../node-runner/dist/git-ops.js')).href
  )) as {
    runGit: (cwd: string, args: string[], extraEnv?: Record<string, string>) => Promise<{ stdout: string; stderr: string }>;
  };
  return { NodeRunner: runnerMod.NodeRunner, runGit: gitOpsMod.runGit };
}

async function initTempGitRepo(
  runGit: (cwd: string, args: string[], extraEnv?: Record<string, string>) => Promise<{ stdout: string; stderr: string }>,
  prefix: string
): Promise<string> {
  const repo = mkdtempSync(join(tmpdir(), prefix));
  await runGit(repo, ['init', '-b', 'main']);
  await runGit(repo, ['config', 'user.name', 'cockpit-test']);
  await runGit(repo, ['config', 'user.email', 'test@local']);
  writeFileSync(join(repo, 'app.ts'), 'export const appVersion = 1;\n', 'utf8');
  writeFileSync(join(repo, 'shared.ts'), 'export const sharedFlag = "init";\n', 'utf8');
  writeFileSync(join(repo, 'primary-dirty.ts'), 'export const baseline = "clean";\n', 'utf8');
  await runGit(repo, ['add', '.']);
  await runGit(repo, ['commit', '-m', 'init']);
  return repo;
}

async function setupHubWithRunner() {
  const { NodeRunner, runGit } = await loadNodeRunnerHelpers();
  const dir = mkdtempSync(join(tmpdir(), 'cockpit-wt-e2e-'));
  const hubDir = join(dir, 'hub');
  const runnerDir = join(dir, 'runner');
  const hub = new HubServer({ host: '127.0.0.1', port: 0, dataDir: hubDir });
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
  const humanHdrs = {
    'Content-Type': 'application/json',
    Origin: info.url,
    Cookie: cookie,
    'X-Cockpit-Csrf': csrfToken,
  };
  const mcpToken = hub.auth.issueMcpToken('mcp:tester', ['read', 'propose']);
  const mcpHdrs = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${mcpToken}`,
  };

  // 注册并连接真实 NodeRunner
  const nodeId = 'node-wt-test';
  const nodeToken = hub.auth.issueNodeToken(nodeId, '测试节点');
  const wsUrl = info.url.replace(/^http/, 'ws') + '/node-ws';
  const runner = new NodeRunner({
    nodeId,
    label: '测试节点',
    hubWsUrl: wsUrl,
    hubHttpUrl: info.url,
    nodeToken,
    dataDir: runnerDir,
  });
  runner.start();

  // 等待 NodeRunner 完成 node.hello 注册上线（NodeRecord 使用 status === 'online'）
  try {
    const deadline = Date.now() + 8_000;
    let online = false;
    while (Date.now() < deadline) {
      const snap = await fetch(`${info.url}/api/snapshot`, { headers: { Cookie: cookie } });
      const state = (await snap.json()) as { nodes?: Array<{ nodeId: string; status?: string; online?: boolean }> };
      if (state.nodes?.some((n) => n.nodeId === nodeId && (n.status === 'online' || n.online === true))) {
        online = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.equal(online, true, 'NodeRunner 必须通过 /node-ws 成功上线');
  } catch (err) {
    await runner.stop();
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }

  return { dir, hub, runner, runGit, url: info.url, nodeId, humanHdrs, mcpHdrs };
}

test('E2E-1: 真实 Git Worktree 准备、Conflict Guard 同文件冲突预警、敏感文件拦截、返工复用与可信串行试合并', async () => {
  const { dir, hub, runner, runGit, url, nodeId, humanHdrs } = await setupHubWithRunner();
  const repo = await initTempGitRepo(runGit, 'cockpit-wt-repo1-');

  try {
    const { room } = hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic: 'Worktree 联调闭环验收',
        question: '验证 Worktree 准备、Conflict Guard、返工复用与安全合并',
        playbook: 'roundtable',
        unsealed: true,
        maxRounds: 4,
        participants: [
          {
            runId: 'seat_codex',
            taskId: 't_codex',
            nodeId,
            profileId: 'codex-app-server',
            roleLabel: 'Codex 主程',
            seatNumber: 1,
            tool: 'codex',
            cwd: repo,
          },
          {
            runId: 'seat_anti',
            taskId: 't_anti',
            nodeId,
            profileId: 'antigravity-acp',
            roleLabel: 'Anti 联调',
            seatNumber: 2,
            tool: 'antigravity',
            cwd: repo,
          },
        ],
      })
    );

    const started = hub.studio.startStudioGroup({
      roomId: room.roomId,
      actorId: 'human',
      tasks: [
        { title: '模块 A 改造', deliverable: 'shared.ts', ownerRunId: 'seat_codex', reviewerRunId: 'seat_anti' },
        { title: '模块 B 改造', deliverable: 'shared.ts', ownerRunId: 'seat_anti', reviewerRunId: 'seat_codex' },
      ],
    });
    const [taskA, taskB] = started.tasks;
    assert.ok(taskA && taskB);

    // 1. 两个并发任务分别准备独立 Worktree（-b 建独立分支 + 端口租约互不冲突 + allowWrite 收敛至 worktreePath）
    const [prepARes, prepBRes] = await Promise.all([
      fetch(`${url}/api/rooms/${room.roomId}/studio/tasks/${taskA.taskId}/worktree/prepare`, {
        method: 'POST',
        headers: humanHdrs,
        body: JSON.stringify({ repoPath: repo }),
      }),
      fetch(`${url}/api/rooms/${room.roomId}/studio/tasks/${taskB.taskId}/worktree/prepare`, {
        method: 'POST',
        headers: humanHdrs,
        body: JSON.stringify({ repoPath: repo }),
      }),
    ]);
    assert.equal(prepARes.status, 200);
    assert.equal(prepBRes.status, 200);
    const prepA = (await prepARes.json()) as {
      ok: boolean;
      task: { authScope: { allowWrite: string[] }; worktree: { worktreePath: string; branch: string; portBase: number; baseSha: string } };
      worktree: { reused: boolean };
    };
    const prepB = (await prepBRes.json()) as {
      ok: boolean;
      task: { authScope: { allowWrite: string[] }; worktree: { worktreePath: string; branch: string; portBase: number; baseSha: string } };
    };
    assert.equal(prepA.worktree.reused, false);
    assert.notEqual(prepA.task.worktree.branch, prepB.task.worktree.branch);
    assert.notEqual(prepA.task.worktree.portBase, prepB.task.worktree.portBase);
    assert.deepEqual(prepA.task.authScope.allowWrite, [prepA.task.worktree.worktreePath], 'allowWrite 必须收敛为独立 Worktree 目录');

    const wtA = prepA.task.worktree.worktreePath;
    const wtB = prepB.task.worktree.worktreePath;

    // 2. 两任务同时修改 shared.ts -> 触发实时 Diff 与轻量 Conflict Guard 同文件冲突预警
    writeFileSync(join(wtA, 'shared.ts'), 'export const sharedFlag = "task-A-v1";\n', 'utf8');
    writeFileSync(join(wtB, 'shared.ts'), 'export const sharedFlag = "task-B-v1";\n', 'utf8');

    const diffARes = await fetch(`${url}/api/rooms/${room.roomId}/studio/tasks/${taskA.taskId}/worktree/diff`, {
      headers: humanHdrs,
    });
    assert.equal(diffARes.status, 200);
    const diffBRes = await fetch(`${url}/api/rooms/${room.roomId}/studio/tasks/${taskB.taskId}/worktree/diff`, {
      headers: humanHdrs,
    });
    assert.equal(diffBRes.status, 200);
    const diffB = (await diffBRes.json()) as {
      inspection: { changedFiles: string[]; diffPreview: string };
      conflicts: Array<{ taskId: string; files: string[] }>;
    };
    assert.ok(diffB.inspection.changedFiles.includes('shared.ts'));
    assert.ok(diffB.inspection.diffPreview.includes('task-B-v1'));
    assert.ok(
      diffB.conflicts.some((c) => c.taskId === taskA.taskId && c.files.includes('shared.ts')),
      'Conflict Guard 必须预警 taskA 与 taskB 同时改动 shared.ts'
    );

    // 验证 workflow-graph 投影同样露出 Conflict Guard 与 Worktree 信息
    const graphRes = await fetch(`${url}/api/rooms/${room.roomId}/workflow-graph`, { headers: humanHdrs });
    assert.equal(graphRes.status, 200);
    const graphJson = (await graphRes.json()) as {
      graph: {
        nodes: Array<{
          taskId: string;
          worktreeBranch?: string;
          worktreeState?: string;
          fileConflictPeers?: Array<{ taskId: string; files: string[] }>;
          lastEvidencedAction?: string;
          verifierLabel?: string;
        }>;
      };
    };
    const nodeA = graphJson.graph.nodes.find((n) => n.taskId === taskA.taskId)!;
    assert.equal(nodeA.worktreeBranch, prepA.task.worktree.branch);
    assert.equal(nodeA.worktreeState, 'active');
    assert.equal(nodeA.verifierLabel, 'Anti 联调');
    assert.ok(nodeA.lastEvidencedAction);
    assert.ok(nodeA.fileConflictPeers?.some((p) => p.taskId === taskB.taskId && p.files.includes('shared.ts')));

    // 3. 在 taskA 的 Worktree 放入 .npmrc 敏感文件 -> 交付自动三重校验拦截防外泄
    writeFileSync(join(wtA, '.npmrc'), '//registry.npmjs.org/:_authToken=secret\n', 'utf8');
    const secretDeliverRes = await fetch(`${url}/api/rooms/${room.roomId}/studio/tasks/${taskA.taskId}/deliver`, {
      method: 'POST',
      headers: humanHdrs,
      body: JSON.stringify({ cwd: wtA, relPath: 'shared.ts', summary: '尝试带敏感文件交付', autoNotifyReviewer: false }),
    });
    assert.equal(secretDeliverRes.status, 400);
    const secretErr = (await secretDeliverRes.json()) as { error: string };
    assert.match(secretErr.error, /\.npmrc|密钥|凭据/);

    // 清理 .npmrc 并提交 V1，再正常交付
    unlinkSync(join(wtA, '.npmrc'));
    await runGit(wtA, ['add', 'shared.ts']);
    await runGit(wtA, ['commit', '-m', 'taskA v1']);
    const deliverV1Res = await fetch(`${url}/api/rooms/${room.roomId}/studio/tasks/${taskA.taskId}/deliver`, {
      method: 'POST',
      headers: humanHdrs,
      body: JSON.stringify({ cwd: wtA, relPath: 'shared.ts', summary: 'V1 交付', autoNotifyReviewer: false }),
    });
    assert.equal(deliverV1Res.status, 200);

    // 4. 独立验收人退回 V1 -> 锁定原 Worktree 为 rework_reused，返工准备时复用原分支保留 V1 提交
    const rejectRes = await fetch(`${url}/api/rooms/${room.roomId}/studio/tasks/${taskA.taskId}/review`, {
      method: 'POST',
      headers: humanHdrs,
      body: JSON.stringify({
        handoffRev: 1,
        reviewerRunId: 'seat_anti',
        reviewerLabel: 'Anti 联调',
        verdict: 'rejected',
        reproSteps: 'sharedFlag 需要补齐 V2 标记',
        autoNotifyOwner: false,
      }),
    });
    assert.equal(rejectRes.status, 200);
    const rejected = (await rejectRes.json()) as { task: { worktree?: { state: string } } };
    assert.equal(rejected.task.worktree?.state, 'rework_reused');

    const reuseRes = await fetch(`${url}/api/rooms/${room.roomId}/studio/tasks/${taskA.taskId}/worktree/prepare`, {
      method: 'POST',
      headers: humanHdrs,
      body: JSON.stringify({ repoPath: repo }),
    });
    assert.equal(reuseRes.status, 200);
    const reused = (await reuseRes.json()) as { worktree: { reused: boolean; branch: string } };
    assert.equal(reused.worktree.reused, true, '返工准备必须复用原 Worktree，绝不用 -B 覆盖');
    assert.equal(reused.worktree.branch, prepA.task.worktree.branch);
    const { stdout: logOut } = await runGit(wtA, ['log', '--oneline', '-n', '2']);
    assert.match(logOut, /taskA v1/, '返工复用必须保留 V1 提交历史');

    // 5. 提交 V2 -> 交付 -> 验收通过 -> 人类触发可信串行试合并（主分支已检出，产出 checked_out_handoff 绝不破坏主仓）
    writeFileSync(join(wtA, 'shared.ts'), 'export const sharedFlag = "task-A-v2";\n', 'utf8');
    await runGit(wtA, ['add', 'shared.ts']);
    await runGit(wtA, ['commit', '-m', 'taskA v2']);
    const deliverV2Res = await fetch(`${url}/api/rooms/${room.roomId}/studio/tasks/${taskA.taskId}/deliver`, {
      method: 'POST',
      headers: humanHdrs,
      body: JSON.stringify({ cwd: wtA, relPath: 'shared.ts', summary: 'V2 交付', autoNotifyReviewer: false }),
    });
    assert.equal(deliverV2Res.status, 200);

    const approveRes = await fetch(`${url}/api/rooms/${room.roomId}/studio/tasks/${taskA.taskId}/review`, {
      method: 'POST',
      headers: humanHdrs,
      body: JSON.stringify({
        handoffRev: 2,
        reviewerRunId: 'seat_anti',
        reviewerLabel: 'Anti 联调',
        verdict: 'approved',
        comment: 'V2 验收通过',
        autoNotifyIntegration: false,
      }),
    });
    assert.equal(approveRes.status, 200);

    const mergeRes = await fetch(`${url}/api/rooms/${room.roomId}/studio/tasks/${taskA.taskId}/worktree/merge`, {
      method: 'POST',
      headers: humanHdrs,
      body: JSON.stringify({}),
    });
    assert.equal(mergeRes.status, 200);
    const mergeJson = (await mergeRes.json()) as {
      ok: boolean;
      merged: { mergedSha: string; deliveryMode: string };
      task: { worktree: { state: string; mergedSha: string } };
    };
    assert.equal(mergeJson.merged.deliveryMode, 'checked_out_handoff');
    assert.equal(mergeJson.task.worktree.state, 'checked_out_handoff');
    const { stdout: readyRef } = await runGit(repo, ['rev-parse', 'refs/cockpit/ready/main']);
    assert.equal(readyRef, mergeJson.merged.mergedSha);
  } finally {
    await runner.stop();
    await hub.stop();
    rmSync(repo, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('E2E-2: WorkBuddy 三阶段门禁（阶段1只读阻写 / 阶段2三重校验拦截主仓既有脏文件SHA-256串写 / 阶段3无实测证据锁定）', async () => {
  const { dir, hub, runner, runGit, url, nodeId, humanHdrs, mcpHdrs } = await setupHubWithRunner();
  const repo = await initTempGitRepo(runGit, 'cockpit-wb-repo2-');

  try {
    const { room } = hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic: 'WorkBuddy 三阶段门禁实测',
        question: '验证 WorkBuddy 阶段 1/2/3 与主仓 SHA-256 防串写校验',
        playbook: 'roundtable',
        unsealed: true,
        maxRounds: 4,
        participants: [
          {
            runId: 'seat_wb',
            taskId: 't_wb',
            nodeId,
            profileId: 'workbuddy-headless',
            roleLabel: 'WorkBuddy',
            seatNumber: 1,
            tool: 'workbuddy',
            cwd: repo,
          },
          {
            runId: 'seat_codex',
            taskId: 't_codex',
            nodeId,
            profileId: 'codex-app-server',
            roleLabel: 'Codex 审核',
            seatNumber: 2,
            tool: 'codex',
            cwd: repo,
          },
        ],
      })
    );

    const started = hub.studio.startStudioGroup({
      roomId: room.roomId,
      actorId: 'human',
      tasks: [{ title: 'WorkBuddy 代码任务', deliverable: 'wb.ts', ownerRunId: 'seat_wb', reviewerRunId: 'seat_codex' }],
    });
    const wbTask = started.tasks[0]!;

    // 1. 默认强制进入阶段 1（readonly_review）：无写目录、禁建 Worktree、禁代码交付
    assert.equal(wbTask.authScope.workbuddyStage, 'readonly_review');
    assert.equal(wbTask.authScope.allowWriteDefault, false);
    assert.deepEqual(wbTask.authScope.allowWrite, []);

    const stage1Prep = await fetch(`${url}/api/rooms/${room.roomId}/studio/tasks/${wbTask.taskId}/worktree/prepare`, {
      method: 'POST',
      headers: humanHdrs,
      body: JSON.stringify({ repoPath: repo }),
    });
    assert.equal(stage1Prep.status, 400);

    const stage1Deliver = await fetch(`${url}/api/rooms/${room.roomId}/studio/tasks/${wbTask.taskId}/deliver`, {
      method: 'POST',
      headers: humanHdrs,
      body: JSON.stringify({ cwd: repo, relPath: 'app.ts', summary: '阶段1越权交付' }),
    });
    assert.equal(stage1Deliver.status, 400);
    const stage1Err = (await stage1Deliver.json()) as { error: string };
    assert.match(stage1Err.error, /阶段 1|只读评审/);

    // 2. 非人类 MCP 禁止切换阶段（403）；人类无四项本地实测证据强开阶段 3 被 fail-closed 拦截（400）
    const mcpToggle = await fetch(`${url}/api/rooms/${room.roomId}/studio/tasks/${wbTask.taskId}/workbuddy-stage`, {
      method: 'POST',
      headers: mcpHdrs,
      body: JSON.stringify({ stage: 'semi_auto_manual_cwd' }),
    });
    assert.equal(mcpToggle.status, 403);

    const stage3NoEvidence = await fetch(`${url}/api/rooms/${room.roomId}/studio/tasks/${wbTask.taskId}/workbuddy-stage`, {
      method: 'POST',
      headers: humanHdrs,
      body: JSON.stringify({ stage: 'isolated_auto' }),
    });
    assert.equal(stage3NoEvidence.status, 400);
    const s3Err = (await stage3NoEvidence.json()) as { error: string };
    assert.match(s3Err.error, /阶段 3|NOT_RUN/);

    // 3. 人工切至阶段 2（semi_auto_manual_cwd），并在主仓人为制造既有脏文件 primary-dirty.ts
    const stage2Res = await fetch(`${url}/api/rooms/${room.roomId}/studio/tasks/${wbTask.taskId}/workbuddy-stage`, {
      method: 'POST',
      headers: humanHdrs,
      body: JSON.stringify({ stage: 'semi_auto_manual_cwd' }),
    });
    assert.equal(stage2Res.status, 200);

    const primaryDirtyPath = join(repo, 'primary-dirty.ts');
    writeFileSync(primaryDirtyPath, 'export const baseline = "human-wip-v1";\n', 'utf8');

    const prepRes = await fetch(`${url}/api/rooms/${room.roomId}/studio/tasks/${wbTask.taskId}/worktree/prepare`, {
      method: 'POST',
      headers: humanHdrs,
      body: JSON.stringify({ repoPath: repo }),
    });
    assert.equal(prepRes.status, 200);
    const prepJson = (await prepRes.json()) as {
      task: { worktree: { worktreePath: string; primaryBaseline?: { dirtyFiles: string[] } } };
    };
    const wbWt = prepJson.task.worktree.worktreePath;
    assert.ok(prepJson.task.worktree.primaryBaseline?.dirtyFiles.includes('primary-dirty.ts'));

    // 4. 模拟 WorkBuddy 在 worktree 改 wb.ts 的同时，又误改了主仓原本已脏的 primary-dirty.ts
    writeFileSync(join(wbWt, 'wb.ts'), 'export const wbFeature = true;\n', 'utf8');
    writeFileSync(primaryDirtyPath, 'export const baseline = "WORKBUDDY-CROSS-WRITE";\n', 'utf8');

    // 交付自动触发三重校验 -> 必须识别 SHA-256 漂移拦截交付，并完整保留主仓现场绝不自动回滚！
    const tamperedDeliver = await fetch(`${url}/api/rooms/${room.roomId}/studio/tasks/${wbTask.taskId}/deliver`, {
      method: 'POST',
      headers: humanHdrs,
      body: JSON.stringify({ cwd: wbWt, relPath: 'wb.ts', summary: '带主仓串写交付', autoNotifyReviewer: false }),
    });
    assert.equal(tamperedDeliver.status, 400);
    const tamperedErr = (await tamperedDeliver.json()) as { error: string };
    assert.match(tamperedErr.error, /主仓防串写|SHA-256|primary-dirty\.ts/);
    assert.equal(
      readFileSync(primaryDirtyPath, 'utf8'),
      'export const baseline = "WORKBUDDY-CROSS-WRITE";\n',
      '防串写告警必须保留主仓现场，绝不自动回滚'
    );
    assert.equal(hub.studio.getTask(wbTask.taskId)?.worktree?.state, 'primary_tampered');

    // 5. 人工将主仓恢复到基线后，再次交付应放行并恢复 active 状态
    writeFileSync(primaryDirtyPath, 'export const baseline = "human-wip-v1";\n', 'utf8');
    const cleanDeliver = await fetch(`${url}/api/rooms/${room.roomId}/studio/tasks/${wbTask.taskId}/deliver`, {
      method: 'POST',
      headers: humanHdrs,
      body: JSON.stringify({ cwd: wbWt, relPath: 'wb.ts', summary: '主仓复核干净后交付', autoNotifyReviewer: false }),
    });
    assert.equal(cleanDeliver.status, 200);
    assert.equal(hub.studio.getTask(wbTask.taskId)?.worktree?.state, 'active');
    assert.ok(existsSync(join(wbWt, 'wb.ts')));
  } finally {
    await runner.stop();
    await hub.stop();
    rmSync(repo, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('E2E-3: M12/M14 “派发后回执丢失”验收剧本——保留原请求不盲目重发，任务卡显示负责人/核验人/最后有证据动作，独立任务照常推进', async () => {
  const { dir, hub, runner, url, nodeId, humanHdrs } = await setupHubWithRunner();
  try {
    const { room } = hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic: 'M14 回执丢失验收剧本',
        question: '验证回执超时保留原请求且独立任务照常推进',
        playbook: 'roundtable',
        unsealed: true,
        maxRounds: 4,
        participants: [
          {
            runId: 'seat_a',
            taskId: 't_a',
            nodeId,
            profileId: 'codex-app-server',
            roleLabel: 'Codex A',
            seatNumber: 1,
            tool: 'codex',
          },
          {
            runId: 'seat_b',
            taskId: 't_b',
            nodeId,
            profileId: 'antigravity-acp',
            roleLabel: 'Anti B',
            seatNumber: 2,
            tool: 'antigravity',
          },
        ],
      })
    );

    const started = hub.studio.startStudioGroup({
      roomId: room.roomId,
      actorId: 'human',
      tasks: [
        { title: '任务 A（回执超时）', deliverable: 'a.ts', ownerRunId: 'seat_a', reviewerRunId: 'seat_b' },
        { title: '任务 B（独立并行）', deliverable: 'b.ts', ownerRunId: 'seat_b', reviewerRunId: 'seat_a' },
      ],
    });
    const [taskA, taskB] = started.tasks;

    // 写入一条与 taskA 绑定的 timeout_needs_review 待核对原单（模拟派发后回执丢失）
    const now = Date.now();
    hub.db.db
      .prepare(
        `INSERT INTO room_relay_queue (
          relay_id, room_id, group_id, task_id, from_run_id, from_label, to_run_id, to_label,
          target_node_id, target_tool, target_session_id, kind, status, idempotency_key,
          content, error_reason, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        'rly_lost_receipt_01',
        room.roomId,
        started.group.groupId,
        taskA!.taskId,
        'human',
        '你（操作者）',
        'seat_a',
        'Codex A',
        nodeId,
        'codex',
        'sess_a',
        'dispatch_task',
        'timeout_needs_review',
        'idem_lost_01',
        '执行任务 A',
        '派发后 180s 未收到终态回执，已保留原单并锁该席位防盲目重发',
        now,
        now
      );

    const graphRes = await fetch(`${url}/api/rooms/${room.roomId}/workflow-graph`, { headers: humanHdrs });
    assert.equal(graphRes.status, 200);
    const { graph } = (await graphRes.json()) as {
      graph: {
        nodes: Array<{
          taskId: string;
          ownerLabel: string;
          verifierLabel?: string;
          needsReviewRelayId?: string;
          lastEvidencedAction?: string;
          state: string;
        }>;
        customerDigest: {
          activeBlockers: Array<{ targetId: string; scope: string }>;
        };
      };
    };

    const nA = graph.nodes.find((n) => n.taskId === taskA!.taskId)!;
    const nB = graph.nodes.find((n) => n.taskId === taskB!.taskId)!;

    assert.equal(nA.ownerLabel, 'Codex A');
    assert.equal(nA.verifierLabel, 'Anti B');
    assert.equal(nA.needsReviewRelayId, 'rly_lost_receipt_01');
    assert.match(nA.lastEvidencedAction ?? '', /rly_lost_receipt_01/);
    assert.ok(graph.customerDigest.activeBlockers.some((b) => b.targetId === 'rly_lost_receipt_01' && b.scope === 'seat_lock'));
    // 独立任务 B 不受任何牵连，保持 running 照常推进
    assert.equal(nB.state, 'running');
    assert.equal(nB.needsReviewRelayId, undefined);
  } finally {
    await runner.stop();
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('E2E-4: 结案房间看门狗不再空响 + DSH 主脑提示词包含参谋长/原意保真/禁过早硬拆题红线', () => {
  const now = Date.now();
  const baseRoom = {
    roomId: 'room_delivered_test',
    topic: '已交付测试房',
    question: '大家发散讨论一下',
    playbook: 'roundtable' as const,
    status: 'active' as const,
    topicStage: 'delivered' as const,
    maxRounds: 6,
    currentRound: 2,
    artifactRevision: 'v1',
    activeSpeakerRunId: 'seat_1',
    participants: [
      {
        runId: 'seat_1',
        taskId: 't1',
        nodeId: 'local-win11',
        profileId: 'codex-app-server',
        roleLabel: 'Codex',
        tool: 'codex' as const,
      },
    ],
    dissentNotes: [],
    sealedRoundOne: false,
    spentUsd: 0,
    reservedUsd: 0,
    deadlineAt: now + 600_000,
    revision: 1,
    createdAt: now - 300_000,
    updatedAt: now - 180_000,
  };

  const decision = evaluateRoomStallWatchdog({
    room: baseRoom,
    now,
    thresholdMs: 90_000,
    cooldownMs: 300_000,
    maxConsecutive: 2,
    isDrivingDiscussion: false,
    hasInFlightOrQueuedRelay: false,
    hasPendingTurnRequest: false,
    hasPendingBrainRequest: false,
    hasPendingHumanApproval: false,
    tasks: [],
    closureReady: false,
    lastActivityAt: now - 180_000,
    lastWorkerProgressAt: now - 180_000,
    recentWatchdogRequests: [],
    alreadyEscalatedAfterProgress: false,
  });
  assert.equal(decision.shouldTrigger, false, 'topicStage=delivered 时看门狗绝不能空唤醒主脑');

  const prompt = buildRoomBrainPrompt({
    room: { ...baseRoom, topicStage: 'discussing' },
    triggerKind: 'human_chat',
    userMessage: '方向反了吧，大家讨论一下，思维发散点',
    tasks: [],
    relays: [],
    turns: [],
    hasPendingDraft: false,
  });
  assert.match(prompt, /参谋长 \/ 场控管家/);
  assert.match(prompt, /原意保真红线/);
  assert.match(prompt, /禁止过早硬拆题/);
});

test('E2E-5: 方案 B 安全重启 Codex 释放锁——HTTP 人工鉴权 + 防抢锁延迟重试 + DSH 显式指令守卫', async () => {
  const { dir, hub, runner, url, nodeId, humanHdrs } = await setupHubWithRunner();
  try {
    const { room } = hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic: 'Codex 静态锁释放验证',
        question: '验证安全释放 Codex 桌面端写锁',
        playbook: 'roundtable',
        unsealed: true,
        maxRounds: 4,
        participants: [
          {
            runId: 'seat_codex',
            taskId: 't_c',
            nodeId,
            profileId: 'codex-app-server',
            roleLabel: 'Codex 主程',
            seatNumber: 1,
            tool: 'codex',
            sourceSessionId: 'sess_codex_lock_1',
            actualSessionId: 'sess_codex_lock_1',
          },
          {
            runId: 'seat_anti',
            taskId: 't_a',
            nodeId,
            profileId: 'antigravity-acp',
            roleLabel: 'Anti 联调',
            seatNumber: 2,
            tool: 'antigravity',
          },
        ],
      })
    );

    // 写入一条预检阶段被 [SESSION_LOCKED] 卡在 timeout_needs_review 的 Codex 单（无 native_request_id）
    const now = Date.now();
    hub.db.db
      .prepare(
        `INSERT INTO room_relay_queue (
          relay_id, room_id, from_run_id, from_label, to_run_id, to_label,
          target_node_id, target_tool, target_session_id, kind, status, idempotency_key,
          content, error_reason, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        'rly_codex_locked_1',
        room.roomId,
        'human',
        '你（操作者）',
        'seat_codex',
        'Codex 主程',
        nodeId,
        'codex',
        'sess_codex_lock_1',
        'mention_handoff',
        'timeout_needs_review',
        'idem_codex_lock_1',
        '请检查配置文件',
        '[CODEX_SCOPE_NOT_STARTED] [SESSION_LOCKED] 目标 Codex 桌面端会话已被占用',
        now,
        now
      );

    // 1. 非人工请求必须 403 拒绝
    const unauthRes = await fetch(`${url}/api/rooms/${room.roomId}/codex/release-locks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ relayId: 'rly_codex_locked_1' }),
    });
    assert.equal(unauthRes.status, 403);

    // 2. Stub callNodeRpc 捕获参数与返回，不触碰真实桌面进程
    const capturedCalls: Array<{ nodeId: string; method: string; params: Record<string, unknown> }> = [];
    const origCallNodeRpc = hub.callNodeRpc.bind(hub);
    (hub as unknown as { callNodeRpc: typeof hub.callNodeRpc }).callNodeRpc = (async (
      nId: string,
      method: Parameters<typeof hub.callNodeRpc>[1],
      params: Record<string, unknown>,
      timeoutMs?: number,
      binding?: Parameters<typeof hub.callNodeRpc>[4]
    ) => {
      capturedCalls.push({ nodeId: nId, method, params });
      if (method === 'codex.restartDesktop') {
        return {
          ok: true,
          lockedBefore: 5,
          lockedAfter: 0,
          releasedLockCount: 5,
          targetUnlocked: true,
          stoppedPids: [12345],
          relaunched: false,
          relaunchScheduled: Boolean(params.relaunchDelayMs),
          appId: 'OpenAI.Codex_2p2nqsd0c76g0!App',
        };
      }
      if (method === 'sessions.send') {
        return { ok: true, reply: '重试已送达' };
      }
      return origCallNodeRpc(nId, method, params, timeoutMs, binding);
    }) as typeof hub.callNodeRpc;

    // 3. 人工点击「重启 Codex 释放锁并重试」
    const okRes = await fetch(`${url}/api/rooms/${room.roomId}/codex/release-locks`, {
      method: 'POST',
      headers: { ...humanHdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ relayId: 'rly_codex_locked_1' }),
    });
    assert.equal(okRes.status, 200);
    const body = (await okRes.json()) as {
      ok: boolean;
      summary: string;
      retriedRelayId?: string;
      result?: { releasedLockCount: number; relaunchScheduled: boolean };
    };
    assert.equal(body.ok, true);
    assert.ok(body.retriedRelayId, '预检写锁旧单应自动核清并创建重试新单');
    assert.equal(body.result?.releasedLockCount, 5);
    assert.equal(body.result?.relaunchScheduled, true);

    const restartCall = capturedCalls.find((c) => c.method === 'codex.restartDesktop');
    assert.ok(restartCall);
    assert.equal(restartCall.params.targetSessionId, 'sess_codex_lock_1');
    assert.equal(restartCall.params.relaunchDelayMs, 2200, '存在重试任务时必须启用 2.2s 防抢锁延迟重开');

    const oldRow = hub.db.db
      .prepare('SELECT status FROM room_relay_queue WHERE relay_id = ?')
      .get('rly_codex_locked_1') as { status?: string } | undefined;
    assert.equal(oldRow?.status, 'failed', '旧单应保留记录并核清为 failed');

    const turns = hub.rooms.getTurns(room.roomId);
    assert.ok(
      turns.some((t) => t.speakerRunId === 'system:codex_unlock' && t.content.includes('已安全释放 Codex 桌面端缓存锁')),
      '群聊时间线应记录释放锁回执'
    );

    // 4. DSH 主脑动作守卫：watchdog 或无明确重启语句必须被拒，仅人工明确下令才放行
    const execAction = (
      hub as unknown as {
        executeBrainAction: (
          rm: typeof room,
          req: { triggerKind: string; userMessage?: string },
          action: { type: 'restart_codex_desktop'; targetSessionId?: string }
        ) => Promise<{ ok: boolean; error?: string }>;
      }
    ).executeBrainAction.bind(hub);

    const watchdogReceipt = await execAction(
      room,
      { triggerKind: 'watchdog_stall', userMessage: '重启 Codex 释放锁' },
      { type: 'restart_codex_desktop' }
    );
    assert.equal(watchdogReceipt.ok, false);
    assert.equal(watchdogReceipt.error, 'forbidden');

    const ambiguousHuman = await execAction(
      room,
      { triggerKind: 'human_chat', userMessage: 'Codex 好像又卡住了，怎么回事？' },
      { type: 'restart_codex_desktop' }
    );
    assert.equal(ambiguousHuman.ok, false);
    assert.equal(ambiguousHuman.error, 'forbidden');

    const explicitHuman = await execAction(
      room,
      { triggerKind: 'human_chat', userMessage: '帮我重启 Codex 释放锁' },
      { type: 'restart_codex_desktop', targetSessionId: 'sess_codex_lock_1' }
    );
    assert.equal(explicitHuman.ok, true);
  } finally {
    await runner.stop();
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('E2E-6: 任务改派全联动——改派负责人自动避让自审切验收人、保留任务已有授权、支持单独改验收人并广播泳道刷新事件', async () => {
  const { dir, hub, runner, url, nodeId, humanHdrs, mcpHdrs } = await setupHubWithRunner();
  try {
    const repoCwd = join(dir, 'project-repo');
    mkdirSync(repoCwd, { recursive: true });
    const { room } = hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic: '改派联动验证',
        question: '验证改派负责人自动联动验收人与写目录',
        playbook: 'roundtable',
        unsealed: true,
        maxRounds: 4,
        participants: [
          {
            runId: 'seat_host',
            taskId: 't_1',
            nodeId,
            profileId: 'antigravity-acp',
            roleLabel: '① 主持人',
            seatNumber: 1,
            tool: 'antigravity',
            cwd: repoCwd,
          },
          {
            runId: 'seat_codex',
            taskId: 't_2',
            nodeId,
            profileId: 'codex-app-server',
            roleLabel: '② Codex',
            seatNumber: 2,
            tool: 'codex',
            cwd: repoCwd,
          },
          {
            runId: 'seat_readonly',
            taskId: 't_3',
            nodeId,
            profileId: 'antigravity-acp',
            roleLabel: '③ 只读轻评审',
            seatNumber: 3,
            tool: 'antigravity',
          },
        ],
      })
    );

    const started = hub.studio.startStudioGroup({
      roomId: room.roomId,
      actorId: 'human',
      tasks: [
        {
          title: '交互细则（原为只读席位，验收人为主持人）',
          deliverable: 'spec.md',
          ownerRunId: 'seat_readonly',
          reviewerRunId: 'seat_host',
          authScope: { allowWrite: [], allowWriteDefault: false },
        },
      ],
    });
    const task = started.tasks[0]!;
    assert.equal(task.ownerRunId, 'seat_readonly');
    assert.equal(task.reviewerRunId, 'seat_host');
    assert.deepEqual(task.authScope.allowWrite, []);

    // 将原只读任务改派给原验收人 seat_host：必须自动联动切换验收人为 seat_codex（防自审），并保留本任务的只读权限
    for (const update of [{ ownerRunId: 'seat_host' }, { reviewerRunId: 'seat_codex' }, { allowWrite: [repoCwd] }]) {
      const denied = await fetch(`${url}/api/rooms/${room.roomId}/studio/tasks/${task.taskId}/reassign`, {
        method: 'POST', headers: mcpHdrs, body: JSON.stringify(update),
      });
      assert.equal(denied.status, 403);
    }
    const res1 = await fetch(`${url}/api/rooms/${room.roomId}/studio/tasks/${task.taskId}/reassign`, {
      method: 'POST',
      headers: { ...humanHdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ ownerRunId: 'seat_host' }),
    });
    assert.equal(res1.status, 200);
    const body1 = (await res1.json()) as {
      ok: boolean;
      task: { ownerRunId: string; reviewerRunId?: string; reviewerLabel?: string; authScope: { allowWrite: string[]; allowWriteDefault: boolean } };
    };
    assert.equal(body1.task.ownerRunId, 'seat_host');
    assert.equal(body1.task.reviewerRunId, 'seat_codex', '改派给原验收人时必须自动避让自审，切换为其他在线成员');
    assert.deepEqual(body1.task.authScope.allowWrite, []);
    assert.equal(body1.task.authScope.allowWriteDefault, false);

    // 验证发射了带 studioTaskUpdated 的通知事件以驱动前端泳道即时刷新
    const evRow = hub.db.db
      .prepare("SELECT body_json FROM events WHERE room_id = ? AND kind = 'system.notice' ORDER BY global_seq DESC LIMIT 1")
      .get(room.roomId) as { body_json?: string } | undefined;
    const evBody = JSON.parse(evRow?.body_json ?? '{}') as { studioTaskUpdated?: boolean; reviewerRunId?: string };
    assert.equal(evBody.studioTaskUpdated, true);
    assert.equal(evBody.reviewerRunId, 'seat_codex');

    // 支持单独改派独立验收人（且禁止改派为当前负责人）
    const selfReviewRes = await fetch(`${url}/api/rooms/${room.roomId}/studio/tasks/${task.taskId}/reassign`, {
      method: 'POST',
      headers: { ...humanHdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ reviewerRunId: 'seat_host' }),
    });
    assert.notEqual(selfReviewRes.status, 200, '显式把验收人改成与负责人相同时必须拒绝自审');

    const res2 = await fetch(`${url}/api/rooms/${room.roomId}/studio/tasks/${task.taskId}/reassign`, {
      method: 'POST',
      headers: { ...humanHdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ reviewerRunId: 'seat_readonly' }),
    });
    assert.equal(res2.status, 200);
    const body2 = (await res2.json()) as { task: { ownerRunId: string; reviewerRunId?: string } };
    assert.equal(body2.task.ownerRunId, 'seat_host');
    assert.equal(body2.task.reviewerRunId, 'seat_readonly');
    const reassignUrl = `${url}/api/rooms/${room.roomId}/studio/tasks/${task.taskId}/reassign`;
    for (const dirs of [[repoCwd], []]) {
      const scopeChange = await fetch(reassignUrl, {
        method: 'POST', headers: { ...humanHdrs, 'content-type': 'application/json' },
        body: JSON.stringify({ allowWrite: dirs }),
      });
      assert.equal(scopeChange.status, 200);
      const update = await scopeChange.json() as { task: { authScope: { allowWrite: string[]; allowWriteDefault: boolean } } };
      assert.deepEqual(update.task.authScope.allowWrite, dirs);
      assert.equal(update.task.authScope.allowWriteDefault, dirs.length > 0);
    }

  } finally {
    await runner.stop();
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('E2E-7: 独立「待你取舍 / 拍板」板块——DSH 提炼结构化选项、去重、人工鉴权、一键总结与一键拍板回流主脑', async () => {
  const { dir, hub, runner, url, nodeId, humanHdrs } = await setupHubWithRunner();
  try {
    const { room } = hub.db.transaction(() =>
      hub.rooms.openRoomInTx({
        topic: '取舍拍板专属板块验证',
        question: '架构选型存在路线分歧，请 DSH 提炼结构化取舍供人工选择',
        playbook: 'roundtable',
        unsealed: true,
        maxRounds: 10,
        participants: [
          {
            runId: 'seat_a',
            taskId: 't_a',
            nodeId,
            profileId: 'antigravity-acp',
            roleLabel: '① 架构师',
            seatNumber: 1,
            tool: 'antigravity',
          },
          {
            runId: 'seat_b',
            taskId: 't_b',
            nodeId,
            profileId: 'codex-app-server',
            roleLabel: '② 主程',
            seatNumber: 2,
            tool: 'codex',
          },
        ],
      })
    );

    const execAction = (
      hub as unknown as {
        executeBrainAction: (
          rm: typeof room,
          req: { requestId?: string; triggerKind: string; userMessage?: string },
          action: Record<string, unknown>
        ) => Promise<{ ok: boolean; detail?: string }>;
      }
    ).executeBrainAction.bind(hub);

    // 1. DSH 主脑通过 escalate_human 写入结构化取舍卡片（带利弊与推荐项）
    const r1 = await execAction(
      room,
      { requestId: 'brq_dec_1', triggerKind: 'human_chat', userMessage: '请总结取舍项' },
      {
        type: 'escalate_human',
        doorType: 'one_way',
        irreversibleNote: '一旦引入 Redis 常驻依赖，后续离线迁移与 Windows 单机打包成本不可逆上升',
        title: '缓存层技术路线取舍',
        reason: '成员对本机内存开销与吞吐有分歧，需要操作者拍板路线',
        recommendedOptionId: 'B',
        recommendationReason: '本机 16GB RAM 约束下，SQLite WAL 零额外部署成本且最稳',
        netOutcome: '零新增常驻进程，直接复用现有 SQLite 稳步上线',
        options: [
          {
            id: 'A',
            label: '引入 Redis 独立进程',
            summary: '读写延迟最低，但增加本地常驻进程',
            pros: '高并发吞吐更强',
            cons: 'Windows 维护复杂且占用常驻内存',
            effort: '高代价',
            completeness: '9/10',
            supporters: '🔥破局红队',
          },
          {
            id: 'B',
            label: '继续使用 SQLite WAL + 内存 LRU',
            summary: '零新增依赖，完全本地轻量可控',
            pros: '零额外依赖、省内存',
            cons: '极端并发写入上限略低',
            effort: '低代价',
            completeness: '8/10',
            supporters: '⚙️硬核主程',
            recommended: true,
          },
        ],
      }
    );
    assert.equal(r1.ok, true);

    const roomAfter1 = hub.rooms.getRoom(room.roomId)!;
    assert.equal(roomAfter1.decisions?.length, 1);
    const card1 = roomAfter1.decisions![0]!;
    assert.equal(card1.title, '缓存层技术路线取舍');
    assert.equal(card1.status, 'open');
    assert.equal(card1.options.length, 2);
    assert.equal(card1.recommendedOptionId, 'B');
    assert.equal(card1.doorType, 'one_way');
    assert.match(card1.irreversibleNote ?? '', /不可逆/);
    assert.match(card1.netOutcome ?? '', /零新增常驻进程/);
    assert.equal(card1.options[1]?.recommended, true);
    assert.equal(card1.options[1]?.effort, '低代价');
    assert.equal(card1.options[1]?.supporters, '⚙️硬核主程');

    // 2. 同标题重复 escalate_human 应就地更新去重，不刷屏重复卡片
    const r1Dup = await execAction(
      roomAfter1,
      { requestId: 'brq_dec_2', triggerKind: 'human_chat' },
      {
        type: 'escalate_human',
        title: '缓存层技术路线取舍',
        reason: '补充说明：已核实本机可用内存余量',
        options: card1.options,
        recommendedOptionId: 'B',
      }
    );
    assert.equal(r1Dup.ok, true);
    const roomAfterDup = hub.rooms.getRoom(room.roomId)!;
    assert.equal(roomAfterDup.decisions?.length, 1, '同标题未决卡片必须去重更新');
    assert.equal(roomAfterDup.decisions![0]!.decisionId, card1.decisionId);
    assert.match(roomAfterDup.decisions![0]!.summary, /补充说明/);

    // 3. 主脑 Prompt 必须注入当前 open 取舍项，防止反复问同一问题
    const promptWithDec = buildRoomBrainPrompt({
      room: roomAfterDup,
      triggerKind: 'human_chat',
      userMessage: '现在还有什么需要我定？',
      turns: [],
      relays: [],
      tasks: [],
      hasPendingDraft: false,
    });
    assert.match(promptWithDec, /当前待操作者取舍\/拍板卡片/);
    assert.match(promptWithDec, /单向门·不可逆/);
    assert.match(promptWithDec, /缓存层技术路线取舍/);
    assert.match(promptWithDec, /金字塔 BLUF 原则/);
    assert.match(promptWithDec, /单\/双向门铁律/);

    // 4. 非人工鉴权访问 /decisions/summarize 与 /decisions/:id/decide 必须 403
    const unauthSum = await fetch(`${url}/api/rooms/${room.roomId}/decisions/summarize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(unauthSum.status, 403);

    const unauthDec = await fetch(`${url}/api/rooms/${room.roomId}/decisions/${card1.decisionId}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'decide', optionId: 'B' }),
    });
    assert.equal(unauthDec.status, 403);

    // 5. 人工一键「让 DSH 总结取舍项」应入队主脑请求
    const sumRes = await fetch(`${url}/api/rooms/${room.roomId}/decisions/summarize`, {
      method: 'POST',
      headers: { ...humanHdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ focus: '性能与内存取舍' }),
    });
    assert.equal(sumRes.status, 200);
    const sumBody = (await sumRes.json()) as { ok: boolean; request?: { requestId: string; userMessage?: string } };
    assert.equal(sumBody.ok, true);
    assert.ok(sumBody.request?.requestId);
    assert.match(sumBody.request?.userMessage ?? '', /escalate_human/);

    // 6. 人工确认执行当前版本的方案 B，并附补充要求。
    const decRes = await fetch(`${url}/api/rooms/${room.roomId}/decisions/${card1.decisionId}/decide`, {
      method: 'POST',
      headers: { ...humanHdrs, 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'execute', confirmed: true, expectedVersion: roomAfterDup.decisions![0]!.version,
        optionId: 'B',
        customDecisionText: '优先控制本机 16GB 内存，LRU 上限设为 500 条',
      }),
    });
    assert.equal(decRes.status, 200);
    const decBody = (await decRes.json()) as {
      ok: boolean;
      decision: { status: string; chosenOptionId?: string; chosenLabel?: string; customDecisionText?: string };
      brainRequest?: { requestId: string; userMessage?: string };
    };
    assert.equal(decBody.ok, true);
    assert.equal(decBody.decision.status, 'decided');
    assert.equal(decBody.decision.chosenOptionId, 'B');
    assert.match(decBody.decision.chosenLabel ?? '', /SQLite WAL/);
    assert.match(decBody.decision.customDecisionText ?? '', /500 条/);
    assert.ok(decBody.brainRequest?.requestId, '拍板确认后必须自动入队主脑执行请求');
    const req = hub.db.db.prepare('SELECT trigger_kind, user_message FROM room_brain_requests WHERE request_id = ?')
      .get(decBody.brainRequest!.requestId) as { trigger_kind: string; user_message: string };
    assert.equal(req.trigger_kind, 'decision_execute');
    assert.match(req.user_message, /缓存层技术路线取舍/);

    // 7. 关闭（dismiss）另一张卡片时不触发主脑唤醒
    const second = hub.rooms.upsertDecisionCard({
      roomId: room.roomId,
      source: 'discussion_escalate',
      title: '次要命名风格取舍',
      summary: '纯命名偏好，可暂不处理',
      options: [
        { id: 'A', label: '短横线命名' },
        { id: 'B', label: '驼峰命名' },
      ],
      createdBy: 'brain',
    });
    const dismissRes = await fetch(`${url}/api/rooms/${room.roomId}/decisions/${second.decision.decisionId}/decide`, {
      method: 'POST',
      headers: { ...humanHdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'dismiss', expectedVersion: second.decision.version }),
    });
    assert.equal(dismissRes.status, 200);
    const dismissBody = (await dismissRes.json()) as {
      ok: boolean;
      decision: { status: string };
      brainRequest?: unknown;
    };
    assert.equal(dismissBody.decision.status, 'dismissed');
    assert.equal(dismissBody.brainRequest, undefined);
  } finally {
    await runner.stop();
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('E2E-8: 工作台本地图片直出端点 GET /api/sessions/image——强制人工鉴权、扩展名白名单、PNG 字节直出、ETag 304 与 SVG 沙箱头', async () => {
  const { dir, hub, runner, url, nodeId, humanHdrs } = await setupHubWithRunner();
  try {
    const imgDir = join(dir, 'codex-imgs');
    mkdirSync(imgDir, { recursive: true });
    const png1x1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    );
    const pngPath = join(imgDir, 'codex-out.png');
    const svgPath = join(imgDir, 'logo.svg');
    const secretPath = join(imgDir, '.env');
    writeFileSync(pngPath, png1x1);
    writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>');
    writeFileSync(secretPath, 'TOKEN=secret');

    // 1. 未认证必须 401
    const unauth = await fetch(
      `${url}/api/sessions/image?nodeId=${encodeURIComponent(nodeId)}&path=${encodeURIComponent(pngPath)}`
    );
    assert.equal(unauth.status, 401);

    // 2. 非图片敏感文件（.env）必须 400 拒绝
    const badExt = await fetch(
      `${url}/api/sessions/image?nodeId=${encodeURIComponent(nodeId)}&path=${encodeURIComponent(secretPath)}`,
      { headers: humanHdrs }
    );
    assert.equal(badExt.status, 400);

    // 3. 合法 PNG（支持尖括号 <C:/...> 写法）返回 200 + image/png + nosniff + 逐字节一致
    const wrappedPath = `<${pngPath.replace(/\\/g, '/')}>`;
    const okPng = await fetch(
      `${url}/api/sessions/image?nodeId=${encodeURIComponent(nodeId)}&path=${encodeURIComponent(wrappedPath)}`,
      { headers: humanHdrs }
    );
    assert.equal(okPng.status, 200);
    assert.equal(okPng.headers.get('content-type'), 'image/png');
    assert.equal(okPng.headers.get('x-content-type-options'), 'nosniff');
    const etag = okPng.headers.get('etag');
    assert.ok(etag);
    const gotBuf = Buffer.from(await okPng.arrayBuffer());
    assert.equal(gotBuf.equals(png1x1), true, '返回的 PNG 二进制必须与落盘文件逐字节一致');

    // 4. 带相同 ETag 命中 304 缓存
    const cached = await fetch(
      `${url}/api/sessions/image?nodeId=${encodeURIComponent(nodeId)}&path=${encodeURIComponent(wrappedPath)}`,
      { headers: { ...humanHdrs, 'If-None-Match': etag! } }
    );
    assert.equal(cached.status, 304);

    // 5. SVG 必须附带严格 CSP sandbox 头防止脚本执行
    const okSvg = await fetch(
      `${url}/api/sessions/image?nodeId=${encodeURIComponent(nodeId)}&path=${encodeURIComponent(svgPath)}`,
      { headers: humanHdrs }
    );
    assert.equal(okSvg.status, 200);
    assert.equal(okSvg.headers.get('content-type'), 'image/svg+xml');
    assert.match(okSvg.headers.get('content-security-policy') ?? '', /sandbox/);
  } finally {
    await runner.stop();
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('E2E-9: 战术角色与一键阵型建群——持久化、破局红队只读防误派、每轮 Prompt 纪律注入、主脑感知与同群新话题继承', async () => {
  const { dir, hub, runner, url, nodeId, humanHdrs } = await setupHubWithRunner();
  try {
    // 屏蔽真实外部工具调度，专注验证建群落盘、Prompt 注入、主脑感知与同群继承
    (hub as unknown as { driveGroupChatNextSpeaker: () => Promise<void> }).driveGroupChatNextSpeaker = async () => {};

    const createRes = await fetch(`${url}/api/rooms/group`, {
      method: 'POST',
      headers: { ...humanHdrs, 'content-type': 'application/json' },
      body: JSON.stringify({
        topic: '新商业模式破局辩论',
        squadPreset: 'breakthrough_debate',
        maxRounds: 10,
        members: [
          {
            nodeId,
            tool: 'opencode',
            roleLabel: 'Grok 破局席',
            tacticalRole: 'red_team',
            roleBrief: '专攻冷启动商业模式死穴',
            model: 'grok-4.7',
          },
          {
            nodeId,
            tool: 'codex',
            roleLabel: 'Codex 主程席',
            tacticalRole: 'builder',
          },
          {
            nodeId,
            tool: 'antigravity',
            roleLabel: 'Anti 整合席',
            tacticalRole: 'integrator',
          },
        ],
      }),
    });
    assert.equal(createRes.status, 200);
    const created = (await createRes.json()) as {
      room: {
        roomId: string;
        squadPreset?: string;
        participants: Array<{
          runId: string;
          roleLabel: string;
          tacticalRole?: string;
          roleBrief?: string;
          memberDefaults?: { allowWriteDefault: boolean; roleKind: string };
        }>;
      };
    };
    const rm = hub.rooms.getRoom(created.room.roomId)!;
    assert.equal(rm.squadPreset, 'breakthrough_debate');
    assert.equal(rm.participants.length, 3);
    assert.equal(rm.participants[0]?.tacticalRole, 'red_team');
    assert.equal(rm.participants[0]?.roleBrief, '专攻冷启动商业模式死穴');
    assert.equal(
      rm.participants[0]?.memberDefaults?.allowWriteDefault,
      false,
      '破局红队默认应为只读审计权限，防止主脑误派重型写代码活'
    );
    assert.equal(rm.participants[1]?.tacticalRole, 'builder');
    assert.equal(rm.participants[1]?.memberDefaults?.allowWriteDefault, true);
    assert.equal(rm.participants[2]?.tacticalRole, 'integrator');

    // 2. 验证第 1 席（破局红队）的自动发言 Prompt 注入了阵型导向、红队纪律与附加职责说明
    const turnPrompt = buildAutoDialoguePrompt({
      room: rm,
      speakerLabel: rm.participants[0]!.roleLabel,
      peerLabel: rm.participants[1]!.roleLabel,
      historyTurns: [],
    });
    assert.match(turnPrompt, /破局辩论阵型/);
    assert.match(turnPrompt, /你的战术角色：🔥 破局红队/);
    assert.match(turnPrompt, /死亡预演/);
    assert.match(turnPrompt, /专攻冷启动商业模式死穴/);

    // 3. 验证 DSH 主脑 Prompt 完整感知阵型与每位成员的战术角色
    const brainPrompt = buildRoomBrainPrompt({
      room: rm,
      triggerKind: 'human_chat',
      userMessage: '总结一下红队和主程的分歧',
      turns: [],
      relays: [],
      tasks: [],
      hasPendingDraft: false,
    });
    assert.match(brainPrompt, /阵型: 破局辩论组/);
    assert.match(brainPrompt, /战术角色=🔥破局红队/);
    assert.match(brainPrompt, /战术角色=⚙️硬核主程/);
    assert.match(brainPrompt, /战术角色=🧭全局整合手/);

    // 4. 同群开新话题（仅传 sourceRoomId，不重传 members 与 squadPreset）必须自动继承阵型与战术角色
    const followRes = await fetch(`${url}/api/rooms/group`, {
      method: 'POST',
      headers: { ...humanHdrs, 'content-type': 'application/json' },
      body: JSON.stringify({
        topic: '二期定价策略复盘',
        sourceRoomId: rm.roomId,
      }),
    });
    assert.equal(followRes.status, 200);
    const followBody = (await followRes.json()) as { room: { roomId: string } };
    const rm2 = hub.rooms.getRoom(followBody.room.roomId)!;
    assert.equal(rm2.squadPreset, 'breakthrough_debate');
    assert.deepEqual(
      rm2.participants.map((p) => p.tacticalRole),
      ['red_team', 'builder', 'integrator']
    );
  } finally {
    await runner.stop();
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('E2E-10: Grok Build 一等席位建群（默认破局红队/只读权限/grok-build-acp/xai-cursor 池）与 Free 额度/鉴权报错分档', async () => {
  const { dir, hub, runner, url, nodeId, humanHdrs } = await setupHubWithRunner();
  try {
    (hub as unknown as { driveGroupChatNextSpeaker: () => Promise<void> }).driveGroupChatNextSpeaker = async () => {};

    const createRes = await fetch(`${url}/api/rooms/group`, {
      method: 'POST',
      headers: { ...humanHdrs, 'content-type': 'application/json' },
      body: JSON.stringify({
        topic: 'Grok Build 红队接入验证',
        members: [
          { nodeId, tool: 'grok', roleLabel: 'Grok Build 红队', model: 'grok-4.7' },
          { nodeId, tool: 'codex', roleLabel: 'Codex 主程' },
        ],
      }),
    });
    assert.equal(createRes.status, 200);
    const created = (await createRes.json()) as { room: { roomId: string } };
    const rm = hub.rooms.getRoom(created.room.roomId)!;
    const grokSeat = rm.participants[0]!;
    assert.equal(grokSeat.tool, 'grok');
    assert.equal(grokSeat.profileId, 'grok-build-acp');
    assert.equal(grokSeat.tacticalRole, 'red_team', '未显式传 tacticalRole 时 Grok 成员应自动归位破局红队');
    assert.equal(grokSeat.memberDefaults?.allowWriteDefault, false, 'Grok 默认破局红队应锁定只读审计权限');
    assert.equal(resolveProviderGroup(grokSeat), 'xai-cursor');
    assert.deepEqual(resolveQuotaPoolKey(grokSeat), {
      poolKey: 'xai-cursor:grok',
      providerGroup: 'xai-cursor',
      modelFamily: 'grok',
    });

    const freeLimit = classifyChannelFailure(
      "ActionRequiredError: You've hit your usage limit. Get Cursor Pro for more Agent usage, unlimited Tab, and more."
    );
    assert.equal(freeLimit.reason, 'quota_exhausted');
    assert.equal(freeLimit.maxRetries, 0);
    assert.match(freeLimit.label, /额度用尽/);

    const freeModelGate = classifyChannelFailure(
      'Model unavailable on Free. Free includes Grok 4.7, Grok 4.6, and Auto with fixed settings.'
    );
    assert.equal(freeModelGate.reason, 'quota_exhausted');
    assert.equal(freeModelGate.maxRetries, 0);

    const grokAuth = classifyChannelFailure("Authentication required. Run 'agent login' or set CURSOR_API_KEY.");
    assert.equal(grokAuth.reason, 'disconnected');
    assert.equal(grokAuth.maxRetries, 0);
    assert.match(grokAuth.label, /Grok Build 未登录/);
  } finally {
    await runner.stop();
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

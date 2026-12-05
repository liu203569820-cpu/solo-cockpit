import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PortLeaseAllocator,
  capturePrimaryRepoBaseline,
  createCheckpointAndBundle,
  createIsolatedWorktree,
  inspectWorktreeChanges,
  isSuspiciousSecretPath,
  removeWorktreeSafe,
  reuseBoundWorktree,
  runGit,
  verifyPrimaryRepoUntouched,
} from './git-ops.js';

async function initTempRepo(root: string, name = 'repo'): Promise<{ repoPath: string; baseSha: string }> {
  const repoPath = join(root, name);
  mkdirSync(repoPath, { recursive: true });
  await runGit(repoPath, ['init', '-b', 'main']);
  await runGit(repoPath, ['config', 'user.name', 'tester']);
  await runGit(repoPath, ['config', 'user.email', 'tester@local']);
  writeFileSync(join(repoPath, 'app.ts'), 'export const v = 1;\n', 'utf8');
  writeFileSync(join(repoPath, 'already-dirty.ts'), 'export const dirty = 0;\n', 'utf8');
  await runGit(repoPath, ['add', '-A']);
  await runGit(repoPath, ['commit', '-m', 'init']);
  const { stdout: baseSha } = await runGit(repoPath, ['rev-parse', 'HEAD']);
  return { repoPath, baseSha };
}

test('git-ops 风险①: PortLeaseAllocator 并发分配互不冲突且按 leaseKey 幂等复用', async () => {
  const allocator = new PortLeaseAllocator();
  const keys = ['task-a', 'task-b', 'task-c', 'task-d', 'task-e', 'task-f'];
  const ports = await Promise.all(keys.map((k) => allocator.allocate(k)));
  assert.equal(new Set(ports).size, keys.length, '并发任务绝不能抢到相同端口');
  for (const p of ports) assert.ok(p > 0);

  // 同 leaseKey 返工复用必须稳定返回同一端口
  const reused = await allocator.allocate('task-a');
  assert.equal(reused, ports[0]);

  allocator.release('task-a');
  assert.equal(allocator.getReserved('task-a'), undefined);
});

test('git-ops 风险②: 新建 worktree 使用 -b 拒绝覆写已有分支，返工通过 reuseBoundWorktree 保留提交与现场', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-gitops-r2-'));
  try {
    const { repoPath, baseSha } = await initTempRepo(root);
    const wt1 = join(repoPath, '.worktrees', 'wt-1');
    const wtDup = join(repoPath, '.worktrees', 'wt-1-dup');
    const allocator = new PortLeaseAllocator();

    const created = await createIsolatedWorktree({
      repoPath,
      worktreePath: wt1,
      branch: 'studio/wt-1',
      baseRef: baseSha,
      leaseKey: 'st_1',
      allocator,
    });
    assert.equal(created.baseSha, baseSha);

    // 在 wt1 产生真实提交 + 未提交修改（模拟返工前现场）
    writeFileSync(join(wt1, 'app.ts'), 'export const v = 2;\n', 'utf8');
    await runGit(wt1, ['add', 'app.ts']);
    await runGit(wt1, ['commit', '-m', 'v1 attempt']);
    const { stdout: v1CommitSha } = await runGit(wt1, ['rev-parse', 'HEAD']);
    writeFileSync(join(wt1, 'wip.txt'), 'uncommitted rework context\n', 'utf8');

    // 同名分支再次调用 createIsolatedWorktree 必须 fail-closed 拒绝（绝不用 -B 冲掉 v1CommitSha）
    await assert.rejects(
      () =>
        createIsolatedWorktree({
          repoPath,
          worktreePath: wtDup,
          branch: 'studio/wt-1',
          baseRef: baseSha,
          leaseKey: 'st_1_dup',
          allocator,
        }),
      /已存在.*禁止使用 -B/
    );

    // 返工走 reuseBoundWorktree：完整保留提交历史与未提交现场，端口复用
    const reused = await reuseBoundWorktree({
      repoPath,
      worktreePath: wt1,
      branch: 'studio/wt-1',
      expectedBaseSha: baseSha,
      leaseKey: 'st_1',
      allocator,
    });
    assert.equal(reused.reused, true);
    assert.equal(reused.headSha, v1CommitSha);
    assert.equal(reused.portBase, created.portBase);
    assert.equal(readFileSync(join(wt1, 'wip.txt'), 'utf8'), 'uncommitted rework context\n');

    await removeWorktreeSafe(repoPath, wt1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('git-ops 风险③: 扩展密钥正则拦截 .npmrc / *.p12 / *.pfx / credentials.json 并回显在审查视图', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-gitops-r3-'));
  try {
    const { repoPath, baseSha } = await initTempRepo(root);
    const wt = join(root, 'wt-secrets');
    const tmpBundle = join(root, 'bundle-tmp');
    await createIsolatedWorktree({ repoPath, worktreePath: wt, branch: 'studio/secrets', baseRef: baseSha });

    writeFileSync(join(wt, 'app.ts'), 'export const v = 3;\n', 'utf8');
    writeFileSync(join(wt, '.npmrc'), '//registry.npmjs.org/:_authToken=fake\n', 'utf8');
    writeFileSync(join(wt, 'client.p12'), 'p12-binary', 'utf8');
    writeFileSync(join(wt, 'cert.pfx'), 'pfx-binary', 'utf8');
    writeFileSync(join(wt, 'credentials.json'), '{"token":"secret"}\n', 'utf8');
    mkdirSync(join(wt, 'config'), { recursive: true });
    writeFileSync(join(wt, 'config', 'service-account-prod.json'), '{"private_key":"x"}\n', 'utf8');

    assert.equal(isSuspiciousSecretPath('.npmrc'), true);
    assert.equal(isSuspiciousSecretPath('certs/client.p12'), true);
    assert.equal(isSuspiciousSecretPath('certs/cert.pfx'), true);
    assert.equal(isSuspiciousSecretPath('credentials.json'), true);
    assert.equal(isSuspiciousSecretPath('src/app.ts'), false);

    const inspected = await inspectWorktreeChanges({ worktreePath: wt, baseSha, protectedPaths: ['app.ts'] });
    assert.equal(inspected.ancestorOk, true);
    assert.ok(inspected.suspiciousSecrets.includes('.npmrc'));
    assert.ok(inspected.suspiciousSecrets.includes('client.p12'));
    assert.ok(inspected.suspiciousSecrets.includes('cert.pfx'));
    assert.ok(inspected.suspiciousSecrets.includes('credentials.json'));
    assert.ok(inspected.suspiciousSecrets.includes('config/service-account-prod.json'));
    assert.ok(inspected.protectedChanges.includes('app.ts'));
    assert.ok(inspected.diffPreview.includes('export const v = 3;'));

    const cp = await createCheckpointAndBundle({ worktreePath: wt, baseSha, handoffId: 'hof_sec', tempDir: tmpBundle });
    assert.ok(cp.excludedSuspicious.includes('.npmrc'));
    assert.ok(cp.excludedSuspicious.includes('client.p12'));
    assert.ok(cp.excludedSuspicious.includes('cert.pfx'));
    assert.ok(cp.excludedSuspicious.includes('credentials.json'));
    assert.deepEqual(cp.changedPaths, ['app.ts']);

    await removeWorktreeSafe(repoPath, wt);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('git-ops 风险④: 主仓既有脏文件 SHA-256 开工前后比对能检出“改 A 同时误改主仓原已脏文件 B”', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-gitops-r4-'));
  try {
    const { repoPath, baseSha } = await initTempRepo(root);

    // 开工前主仓已经存在一个脏文件 already-dirty.ts
    writeFileSync(join(repoPath, 'already-dirty.ts'), 'export const dirty = 1;\n', 'utf8');
    const baseline = await capturePrimaryRepoBaseline(repoPath);
    assert.ok(baseline.dirtyFiles.includes('already-dirty.ts'));
    assert.ok(baseline.fileHashes['already-dirty.ts']);

    // 在主仓 .worktrees/ 下创建任务 worktree 并修改文件 A（.worktrees 目录不能触发主仓误报）
    const wt = join(repoPath, '.worktrees', 'wt-wb');
    await createIsolatedWorktree({ repoPath, worktreePath: wt, branch: 'studio/wt-wb', baseRef: baseSha });
    writeFileSync(join(wt, 'app.ts'), 'export const v = 9;\n', 'utf8');

    const cleanCheck = await verifyPrimaryRepoUntouched(repoPath, baseline);
    assert.equal(cleanCheck.ok, true, '仅改动 worktree 内文件时主仓校验应通过');

    // 模拟 M5+M7 盲区：成员在主仓二次误改了“原本就在脏名单里的” already-dirty.ts
    writeFileSync(join(repoPath, 'already-dirty.ts'), 'export const dirty = 999;\n', 'utf8');
    const tamperedCheck = await verifyPrimaryRepoUntouched(repoPath, baseline);
    assert.equal(tamperedCheck.ok, false);
    assert.deepEqual(tamperedCheck.modifiedBaselineFiles, ['already-dirty.ts']);
    assert.match(tamperedCheck.reason ?? '', /SHA-256/);

    // 再额外在主仓新增一个未授权新文件
    writeFileSync(join(repoPath, 'accidental.ts'), 'oops\n', 'utf8');
    const addedCheck = await verifyPrimaryRepoUntouched(repoPath, baseline);
    assert.equal(addedCheck.ok, false);
    assert.ok(addedCheck.addedDirtyFiles.includes('accidental.ts'));
    assert.ok(addedCheck.modifiedBaselineFiles.includes('already-dirty.ts'));

    await removeWorktreeSafe(repoPath, wt);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

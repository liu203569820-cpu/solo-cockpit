import test from 'node:test';
import assert from 'node:assert/strict';
import { autoReleaseCodexStaticLocks, restartCodexDesktopToReleaseLocks } from './codex-lock-release.js';

test('codex-lock-release: 存在正在运行的 Codex 对话时 fail-closed 拒绝重启，绝不打断干活中的会话', async () => {
  let stopped = false;
  let launched = false;
  const res = await restartCodexDesktopToReleaseLocks(
    { targetSessionId: 'sid-1', relaunch: true },
    {
      platform: 'win32',
      inspectLocks: () => ({ totalLockFiles: 5, lockedSessionIds: ['sid-1', 'sid-2'] }),
      findActiveThreads: () => [{ sessionId: 'sid-running', title: '正在写代码的对话' }],
      stopCodexDesktopProcesses: async () => {
        stopped = true;
        return [1234];
      },
      launchCodexDesktop: async () => {
        launched = true;
        return true;
      },
    }
  );
  assert.equal(res.ok, false);
  assert.equal(stopped, false, '有运行中会话绝不能停止进程');
  assert.equal(launched, false);
  assert.equal(res.activeThreads?.length, 1);
  assert.match(res.error ?? '', /正在运行中|拒绝重启/);
});

test('codex-lock-release: 全部空闲时精准停进程验证锁清零，并按 relaunchDelayMs 支持防抢锁延迟重开', async () => {
  let lockPhase = 0;
  const launchedIds: string[] = [];

  const resImmediate = await restartCodexDesktopToReleaseLocks(
    { targetSessionId: 'sid-1', relaunch: true, relaunchDelayMs: 0 },
    {
      platform: 'win32',
      inspectLocks: () => {
        lockPhase += 1;
        return lockPhase === 1
          ? { totalLockFiles: 13, lockedSessionIds: ['sid-1', 'sid-2', 'sid-3'] }
          : { totalLockFiles: 13, lockedSessionIds: [] };
      },
      findActiveThreads: () => [],
      stopCodexDesktopProcesses: async () => [31088, 28716],
      resolveAppId: async () => 'OpenAI.Codex_2p2nqsd0c76g0!App',
      launchCodexDesktop: async (id) => {
        launchedIds.push(id);
        return true;
      },
      sleep: async () => {},
    }
  );

  assert.equal(resImmediate.ok, true);
  assert.equal(resImmediate.lockedBefore, 3);
  assert.equal(resImmediate.lockedAfter, 0);
  assert.equal(resImmediate.releasedLockCount, 3);
  assert.equal(resImmediate.targetUnlocked, true);
  assert.equal(resImmediate.relaunched, true);
  assert.equal(resImmediate.relaunchScheduled, false);
  assert.deepEqual(launchedIds, ['OpenAI.Codex_2p2nqsd0c76g0!App']);

  // 验证 relaunchDelayMs > 0：先立刻返回让 Hub 抢先重派，随后后台延迟拉起桌面端
  let delayedLaunched = false;
  let phase2 = 0;
  const resDelayed = await restartCodexDesktopToReleaseLocks(
    { targetSessionId: 'sid-1', relaunch: true, relaunchDelayMs: 30 },
    {
      platform: 'win32',
      inspectLocks: () => {
        phase2 += 1;
        return phase2 === 1
          ? { totalLockFiles: 2, lockedSessionIds: ['sid-1'] }
          : { totalLockFiles: 2, lockedSessionIds: [] };
      },
      findActiveThreads: () => [],
      stopCodexDesktopProcesses: async () => [31088],
      resolveAppId: async () => 'OpenAI.Codex_2p2nqsd0c76g0!App',
      launchCodexDesktop: async () => {
        delayedLaunched = true;
        return true;
      },
      sleep: async () => {},
    }
  );
  assert.equal(resDelayed.ok, true);
  assert.equal(resDelayed.relaunched, false);
  assert.equal(resDelayed.relaunchScheduled, true);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(delayedLaunched, true, '延迟重开计时器必须成功拉起 Codex 桌面端');
});

test('自动恢复遇到未能核实的写锁时保留桌面进程', async () => {
  const result = await autoReleaseCodexStaticLocks({ targetSessionId: 'target' }, {
    platform: 'win32',
    inspectLocks: () => ({ totalLockFiles: 2, lockedSessionIds: ['target', 'unverified'] }),
    confirmLockedThreadsFinished: ids => { assert.deepEqual(ids, ['target', 'unverified']); return false; },
    stopCodexDesktopProcesses: async () => assert.fail('未核实状态时不得停止进程'),
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.stoppedPids, []);
});

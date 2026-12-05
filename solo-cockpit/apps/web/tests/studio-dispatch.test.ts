import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

async function loadWorkbenchApi() {
  const apiUrl = new URL('../src/core/api.ts', import.meta.url);
  // Source tests run without a Vite build. Resolve the API's two emitted-JS imports to their TS sources.
  const hooks = registerHooks({
    resolve(specifier, context, resolveNext) {
      if (context.parentURL === apiUrl.href && (specifier === './topic-workflow.js' || specifier === './dsh-room-turn.js')) {
        return resolveNext(specifier.replace(/\.js$/, '.ts'), context);
      }
      return resolveNext(specifier, context);
    },
  });
  try {
    return await import('../src/core/api.ts');
  } finally {
    hooks.deregister();
  }
}

test('unbound master-brain placeholder produces no native history request but real IDs still load', async (t) => {
  const api = await loadWorkbenchApi();
  const load = (api as unknown as { fetchMasterBrainHistory?: (sessionId: string) => Promise<unknown> }).fetchMasterBrainHistory;
  assert.equal(typeof load, 'function', 'master-brain history must distinguish an unbound placeholder from a native session');
  const requests: string[] = [];
  const detail = { messages: [{ role: 'assistant', text: 'real history' }] };
  t.mock.method(globalThis, 'fetch', async (url: string) => { requests.push(String(url)); return Response.json(detail); });
  assert.equal(await load!('session-solo-cockpit-master-brain'), null);
  assert.equal(await load!('  '), null);
  assert.deepEqual(requests, []);
  assert.deepEqual(await load!('real-native-dsh-id'), detail);
  assert.deepEqual(requests, ['/api/sessions/local-win11/dsh/real-native-dsh-id?limit=80']);
});

test('draft dispatch sends granted and declined command consent explicitly while group retries carry no permission change', async (t) => {
  const { dispatchStudioPlan } = await loadWorkbenchApi();
  const sent: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/rooms/room-1/studio/dispatch-plan');
    assert.equal(init.method, 'POST');
    sent.push(JSON.parse(String(init.body)));
    if (sent.length === 2) return Response.json({ error: 'test dispatch error' }, { status: 409 });
    return Response.json({ ok: true, report: {} });
  });
  const draft = {
    draftId: 'draft-1',
    expectedHostTerm: 2,
    taskOverrides: [{ draftTaskKey: 'task-1', ownerRunId: 'other', rationale: '操作者在分工卡改派' }],
  };
  await dispatchStudioPlan('room-1', { ...draft, allowLocalCommands: true });
  await assert.rejects(dispatchStudioPlan('room-1', { ...draft, allowLocalCommands: false }), /test dispatch error/);
  await dispatchStudioPlan('room-1', { ...draft, allowLocalCommands: false });
  await dispatchStudioPlan('room-1', { groupId: 'approved-group' });
  assert.deepEqual(sent, [
    { ...draft, allowLocalCommands: true },
    { ...draft, allowLocalCommands: false },
    { ...draft, allowLocalCommands: false },
    { groupId: 'approved-group' },
  ]);
});

test('relay resolution sends an explicit sandbox-restoration acknowledgement only for the reviewed relay', async (t) => {
  const { resolveRoomRelay } = await loadWorkbenchApi();
  const sent: Array<{ url: string; body: unknown }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.method, 'POST');
    sent.push({ url, body: JSON.parse(String(init.body)) });
    return Response.json({ ok: true });
  });
  const normal = { action: 'mark_failed' as const, reason: '原会话中断' };
  const reviewed = {
    ...normal,
    confirmSandboxRestored: true,
    sandboxRestoreReason: '操作者已在原软件核实会话权限恢复。',
  };
  await resolveRoomRelay('current', 'normal', normal);
  await resolveRoomRelay('earlier', 'blocked', reviewed);
  assert.deepEqual(sent, [
    { url: '/api/rooms/current/relays/normal/resolve', body: normal },
    { url: '/api/rooms/earlier/relays/blocked/resolve', body: reviewed },
  ]);
});

test('only an explicit relay retry confirmation sends the task-scoped command approval', async (t) => {
  const { retryRoomRelay, approveStudioDivisionDraft } = await loadWorkbenchApi();
  const sent: Array<{ url: string; body: unknown }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.method, 'POST');
    sent.push({ url, body: JSON.parse(String(init.body)) });
    return Response.json({ ok: true });
  });
  const commandScopeApproval = {
    allowSandboxedCommands: true as const,
    expectedTaskRevision: 8,
    expectedActivePlanDispatchKey: 'approved-plan-1',
  };
  await retryRoomRelay('room', 'failed');
  await retryRoomRelay('room', 'failed', { commandScopeApproval });
  await approveStudioDivisionDraft('room', 'draft', { expectedHostTerm: 2, allowLocalCommands: false });
  assert.deepEqual(sent, [
    { url: '/api/rooms/room/relays/failed/retry', body: {} },
    { url: '/api/rooms/room/relays/failed/retry', body: { commandScopeApproval } },
    { url: '/api/rooms/room/studio/drafts/draft/approve', body: { expectedHostTerm: 2, allowLocalCommands: false } },
  ]);
});

test('unsent command approval posts directly to the selected task and reports dependency waiting', async (t) => {
  const { approveStudioTaskCommands } = await loadWorkbenchApi();
  const confirmation = { allowSandboxedCommands: true, expectedTaskRevision: 3, expectedActivePlanDispatchKey: 'plan-1' };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/rooms/room/studio/tasks/task%2F1/command-scope');
    assert.equal(init.method, 'POST');
    assert.deepEqual(JSON.parse(String(init.body)), confirmation);
    return Response.json({ ok: true, task: { taskId: 'task/1' }, waitingDependency: true });
  });
  const result = await approveStudioTaskCommands('room', 'task/1', confirmation);
  assert.equal(result.waitingDependency, true);
  assert.equal(result.task.taskId, 'task/1');
});

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { RoomRelayRecord } from '@cockpit/contracts';
import { readAntiRelayReceipt } from './relay-native-receipt.js';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'cockpit-anti-receipt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const relay: RoomRelayRecord = {
    relayId: 'relay_test_1', roomId: 'room_test', fromRunId: 'codex', fromLabel: 'Codex',
    toRunId: 'anti', toLabel: 'Anti', toTool: 'antigravity', targetNodeId: 'local-win11',
    targetSessionId: 'native-conversation', nativeRequestId: 'dshreq_1000_fixture',
    rpcReqId: 'rpc_fixture', kind: 'mention_qa', content: 'Check this task',
    roundDepth: 1, maxDepth: 3, idempotencyKey: 'receipt-test', status: 'timeout_needs_review',
    createdAt: 1000, updatedAt: 1300,
  };
  const receipt = {
    requestId: 'dshreq_1000_fixture', conversationId: 'native-conversation',
    terminationReason: 'NO_TOOL_CALL', fullyIdle: true, dispatchedAt: 1100, completedAt: 1200,
    status: 'ok', reply: '    if ready:\n        publish_once()\n',
  };
  const write = (value: unknown) => writeFileSync(join(dir, 'dshreq_1000_fixture.json'), JSON.stringify(value));
  return { dir, relay, receipt, write };
}

test('Anti receipt recovers the exact original conversation response without stripping indentation', t => {
  const f = fixture(t);
  f.write(f.receipt);
  assert.deepEqual(readAntiRelayReceipt(f.relay, f.dir), {
    reply: '    if ready:\n        publish_once()\n', sessionId: 'native-conversation', resumedOriginal: true,
  });
});

test('Anti receipt requires exact persisted request and conversation binding', t => {
  const f = fixture(t);
  f.write(f.receipt);
  for (const relay of [
    { ...f.relay, toTool: 'codex' as const },
    { ...f.relay, nativeRequestId: undefined },
    { ...f.relay, nativeRequestId: '../dshreq_1000_fixture' },
    { ...f.relay, nativeRequestId: 'dshreq_1000_fixture.json' },
    { ...f.relay, targetSessionId: undefined },
    { ...f.relay, targetSessionId: 'other-conversation' },
  ]) assert.equal(readAntiRelayReceipt(relay, f.dir), undefined);
  f.write({ ...f.receipt, requestId: 'dshreq_1000_other' });
  assert.equal(readAntiRelayReceipt(f.relay, f.dir), undefined);
  // A neighboring receipt never substitutes for the designated native request.
  writeFileSync(join(f.dir, 'dshreq_other.json'), JSON.stringify(f.receipt));
  rmSync(join(f.dir, 'dshreq_1000_fixture.json'));
  assert.equal(readAntiRelayReceipt(f.relay, f.dir), undefined);
});

test('Anti receipt leaves failed, unfinished and stale responses under review', t => {
  const f = fixture(t);
  for (const receipt of [
    { ...f.receipt, status: 'error' },
    { ...f.receipt, fullyIdle: false },
    { ...f.receipt, fullyIdle: 'true' },
    { ...f.receipt, terminationReason: 'ERROR' },
    { ...f.receipt, terminationReason: 'USER_CANCELLED' },
    { ...f.receipt, terminationReason: undefined },
    { ...f.receipt, dispatchedAt: 999 },
    { ...f.receipt, dispatchedAt: '1100' },
    { ...f.receipt, completedAt: 1099 },
    { ...f.receipt, completedAt: null },
    { ...f.receipt, reply: '  \n\t' },
    { ...f.receipt, reply: undefined },
    null,
    [],
  ]) {
    f.write(receipt);
    assert.equal(readAntiRelayReceipt(f.relay, f.dir), undefined, JSON.stringify(receipt));
  }
  f.write(f.receipt);
  assert.equal(readAntiRelayReceipt({ ...f.relay, createdAt: NaN }, f.dir), undefined);
});

test('Anti receipt tolerates a missing, partially written or unreadable designated file', t => {
  const f = fixture(t);
  assert.equal(readAntiRelayReceipt(f.relay, f.dir), undefined);
  writeFileSync(join(f.dir, 'dshreq_1000_fixture.json'), '{"status":"ok"');
  assert.equal(readAntiRelayReceipt(f.relay, f.dir), undefined);
  rmSync(join(f.dir, 'dshreq_1000_fixture.json'));
  mkdirSync(join(f.dir, 'dshreq_1000_fixture.json'));
  assert.equal(readAntiRelayReceipt(f.relay, f.dir), undefined);
});

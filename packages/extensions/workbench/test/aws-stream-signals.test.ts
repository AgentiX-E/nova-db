import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  WorkbenchAwsStreamSignalHub,
  type WorkbenchAwsStreamSignal,
} from '../src/index.ts';

test('aws stream signal hub broadcasts, coalesces and releases per subscriber', () => {
  const hub = new WorkbenchAwsStreamSignalHub();
  assert.equal(hub.subscriberCount, 0);
  assert.equal(hub.publish(), 0);

  const receivedA: WorkbenchAwsStreamSignal[] = [];
  const receivedB: WorkbenchAwsStreamSignal[] = [];
  const detachA = hub.subscribe((signal) => receivedA.push(signal));
  const detachB = hub.subscribe((signal) => receivedB.push(signal));
  assert.equal(hub.subscriberCount, 2);

  assert.equal(hub.publish(), 2);
  assert.equal(receivedA.length, 1);
  assert.equal(receivedB.length, 1);
  assert.equal(receivedA[0]?.coalesced, 0);
  assert.equal(receivedB[0]?.coalesced, 0);

  // Both subscribers still hold an unreleased pending slot: signals coalesce.
  assert.equal(hub.publish(), 0);
  assert.equal(receivedA.length, 1);
  assert.equal(receivedA[0]?.coalesced, 1);
  assert.equal(receivedB[0]?.coalesced, 1);
  assert.equal(hub.publish(), 0);
  assert.equal(receivedA[0]?.coalesced, 2);

  // Releasing A wakes only A on the next signal while B keeps coalescing.
  receivedA[0]?.release();
  receivedA[0]?.release();
  assert.equal(hub.publish(), 1);
  assert.equal(receivedA.length, 2);
  assert.equal(receivedA[1]?.coalesced, 0);
  assert.equal(receivedB[0]?.coalesced, 3);

  // A late release of an older signal never clears a newer pending slot.
  receivedA[0]?.release();
  assert.equal(hub.publish(), 0);
  assert.equal(receivedA[1]?.coalesced, 1);

  // Detaching is idempotent and drops the detached subscriber's pending slot.
  receivedB[0]?.release();
  detachA();
  detachA();
  assert.equal(hub.subscriberCount, 1);
  assert.equal(hub.publish(), 1);
  assert.equal(receivedA.length, 2);
  assert.equal(receivedB.length, 2);
  assert.equal(receivedB[1]?.coalesced, 0);
  detachB();
  assert.equal(hub.subscriberCount, 0);
  assert.equal(hub.publish(), 0);
});

test('aws stream signal hub is reentrant and skips subscribers detached mid-publish', () => {
  const hub = new WorkbenchAwsStreamSignalHub();
  const order: string[] = [];
  let detachB: () => void = () => {};
  let nestedWoke = -1;
  let nestedCoalesced = -1;
  hub.subscribe((signal) => {
    order.push('a');
    // Publishing from inside a signal handler coalesces into the caller's own
    // pending slot and wakes the remaining ready subscribers once.
    nestedWoke = hub.publish();
    nestedCoalesced = signal.coalesced;
    signal.release();
    detachB();
  });
  detachB = hub.subscribe((signal) => {
    order.push('b');
    signal.release();
  });

  // Outer publish wakes A, A's nested publish wakes B and coalesces into A,
  // and the outer loop then skips B because it was detached mid-publish.
  assert.equal(hub.publish(), 1);
  assert.equal(nestedWoke, 1);
  assert.equal(nestedCoalesced, 1);
  assert.deepEqual(order, ['a', 'b']);
  assert.equal(hub.subscriberCount, 1);

  // A released its slot after the nested publish, so it wakes again.
  assert.equal(hub.publish(), 1);
  assert.deepEqual(order, ['a', 'b', 'a']);
  assert.equal(hub.subscriberCount, 1);
});

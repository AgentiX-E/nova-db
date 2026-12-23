import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createMqsKafkaListener,
  createMqsStore,
  type MqsKafkaListener,
  type MqsKafkaListenerOptions,
  type MqsStore,
} from '../src/index.ts';
import {
  createKafkaGroupCoordinator,
  KAFKA_ILLEGAL_GENERATION,
  KAFKA_INCONSISTENT_GROUP_PROTOCOL,
  KAFKA_NONE,
  KAFKA_REBALANCE_IN_PROGRESS,
  KAFKA_UNKNOWN_MEMBER_ID,
  type KafkaGroupCoordinator,
  type KafkaJoinRequest,
  type KafkaJoinResult,
} from '../src/groups.ts';

const EMPTY = Buffer.alloc(0);

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function joinRequest(overrides: Partial<KafkaJoinRequest> = {}): KafkaJoinRequest {
  return {
    groupId: 'grp',
    clientId: 'client',
    clientHost: '127.0.0.1:5000',
    sessionTimeoutMs: 10_000,
    rebalanceTimeoutMs: 10_000,
    memberId: '',
    protocolType: 'consumer',
    protocols: [{ name: 'range', metadata: Buffer.from('meta-1') }],
    ...overrides,
  };
}

test('group coordinator joins, syncs, heartbeats, describes and lists a single member group', async () => {
  const coordinator = createKafkaGroupCoordinator();
  const joined = await coordinator.join('tenant', joinRequest());
  assert.equal(joined.errorCode, KAFKA_NONE);
  assert.equal(joined.generationId, 1);
  assert.equal(joined.protocolName, 'range');
  assert.equal(joined.leaderId, joined.memberId);
  assert.match(joined.memberId, /^client-[0-9a-f]{16}$/);
  assert.deepEqual(joined.members, [
    { memberId: joined.memberId, metadata: Buffer.from('meta-1') },
  ]);

  const synced = await coordinator.sync('tenant', {
    groupId: 'grp',
    generationId: 1,
    memberId: joined.memberId,
    assignments: [
      { memberId: joined.memberId, assignment: Buffer.from('assign-a') },
      { memberId: 'phantom', assignment: Buffer.from('ignored') },
    ],
  });
  assert.equal(synced.errorCode, KAFKA_NONE);
  assert.equal(synced.assignment.toString(), 'assign-a');
  const resync = await coordinator.sync('tenant', {
    groupId: 'grp',
    generationId: 1,
    memberId: joined.memberId,
    assignments: [],
  });
  assert.equal(resync.assignment.toString(), 'assign-a');

  assert.equal(
    coordinator.heartbeat('tenant', { groupId: 'grp', generationId: 1, memberId: joined.memberId }),
    KAFKA_NONE,
  );
  assert.equal(
    coordinator.heartbeat('tenant', { groupId: 'grp', generationId: 2, memberId: joined.memberId }),
    KAFKA_ILLEGAL_GENERATION,
  );
  assert.equal(
    coordinator.heartbeat('tenant', { groupId: 'grp', generationId: 1, memberId: 'ghost' }),
    KAFKA_UNKNOWN_MEMBER_ID,
  );
  assert.equal(
    coordinator.heartbeat('tenant', { groupId: 'missing', generationId: 1, memberId: 'x' }),
    KAFKA_UNKNOWN_MEMBER_ID,
  );

  const described = coordinator.describe('tenant', 'grp');
  assert.equal(described.state, 'Stable');
  assert.equal(described.protocolType, 'consumer');
  assert.equal(described.protocol, 'range');
  assert.deepEqual(described.members, [
    {
      memberId: joined.memberId,
      clientId: 'client',
      clientHost: '127.0.0.1:5000',
      metadata: Buffer.from('meta-1'),
      assignment: Buffer.from('assign-a'),
    },
  ]);
  const missing = coordinator.describe('tenant', 'missing');
  assert.deepEqual(missing, {
    errorCode: KAFKA_NONE,
    groupId: 'missing',
    state: 'Dead',
    protocolType: '',
    protocol: '',
    members: [],
  });
  assert.deepEqual(coordinator.list('tenant'), [{ groupId: 'grp', protocolType: 'consumer' }]);
  assert.deepEqual(coordinator.list('other-tenant'), []);

  assert.equal(coordinator.validateCommit('tenant', 'grp', '', -1), KAFKA_NONE);
  assert.equal(coordinator.validateCommit('tenant', 'grp', 'member', -1), KAFKA_ILLEGAL_GENERATION);
  assert.equal(
    coordinator.validateCommit('tenant', 'missing', joined.memberId, 1),
    KAFKA_ILLEGAL_GENERATION,
  );
  assert.equal(
    coordinator.validateCommit('tenant', 'grp', 'ghost', 1),
    KAFKA_UNKNOWN_MEMBER_ID,
  );
  assert.equal(
    coordinator.validateCommit('tenant', 'grp', joined.memberId, 9),
    KAFKA_ILLEGAL_GENERATION,
  );
  assert.equal(coordinator.validateCommit('tenant', 'grp', joined.memberId, 1), KAFKA_NONE);

  assert.equal(coordinator.leave('tenant', { groupId: 'missing', memberId: 'x' }), KAFKA_NONE);
  assert.equal(
    coordinator.leave('tenant', { groupId: 'grp', memberId: 'ghost' }),
    KAFKA_UNKNOWN_MEMBER_ID,
  );
  assert.equal(
    coordinator.leave('tenant', { groupId: 'grp', memberId: joined.memberId }),
    KAFKA_NONE,
  );
  assert.equal(coordinator.describe('tenant', 'grp').state, 'Empty');
  assert.equal(coordinator.describe('tenant', 'grp').protocolType, '');
  assert.deepEqual(coordinator.list('tenant'), [{ groupId: 'grp', protocolType: '' }]);
  assert.equal(
    coordinator.heartbeat('tenant', { groupId: 'grp', generationId: 1, memberId: joined.memberId }),
    KAFKA_UNKNOWN_MEMBER_ID,
  );
  coordinator.close();
});

test('group coordinator rejects empty protocols, unknown members and mismatched protocol types', async () => {
  const coordinator = createKafkaGroupCoordinator();
  const noProtocols = await coordinator.join('tenant', joinRequest({ protocols: [], memberId: 'm0' }));
  assert.equal(noProtocols.errorCode, KAFKA_INCONSISTENT_GROUP_PROTOCOL);
  assert.equal(noProtocols.memberId, 'm0');

  const unknown = await coordinator.join('tenant', joinRequest({ groupId: 'other', memberId: 'stale' }));
  assert.equal(unknown.errorCode, KAFKA_UNKNOWN_MEMBER_ID);

  const anonymous = await coordinator.join('tenant', joinRequest({ groupId: 'anon', clientId: '' }));
  assert.equal(anonymous.errorCode, KAFKA_NONE);
  assert.match(anonymous.memberId, /^member-[0-9a-f]{16}$/);

  const mismatch = await coordinator.join(
    'tenant',
    joinRequest({ groupId: 'anon', protocolType: 'connect', memberId: '' }),
  );
  assert.equal(mismatch.errorCode, KAFKA_INCONSISTENT_GROUP_PROTOCOL);
  coordinator.close();
});

test('group coordinator rebalances on a second member and relays leader assignments', async () => {
  const coordinator = createKafkaGroupCoordinator();
  const metaA = Buffer.from('meta-a');
  const metaA2 = Buffer.from('meta-a2');
  const metaB = Buffer.from('meta-b');
  const metaRoundRobin = Buffer.from('meta-rr');
  const first = await coordinator.join(
    'tenant',
    joinRequest({ protocols: [{ name: 'range', metadata: metaA }] }),
  );
  assert.equal(first.generationId, 1);
  await coordinator.sync('tenant', {
    groupId: 'grp',
    generationId: 1,
    memberId: first.memberId,
    assignments: [{ memberId: first.memberId, assignment: Buffer.from('a1') }],
  });

  const pendingB = coordinator.join(
    'tenant',
    joinRequest({
      clientId: 'client-b',
      protocols: [
        { name: 'range', metadata: metaB },
        { name: 'roundrobin', metadata: metaRoundRobin },
      ],
    }),
  );
  assert.equal(
    coordinator.heartbeat('tenant', { groupId: 'grp', generationId: 1, memberId: first.memberId }),
    KAFKA_REBALANCE_IN_PROGRESS,
  );
  const rejoinA = coordinator.join(
    'tenant',
    joinRequest({
      memberId: first.memberId,
      protocols: [
        { name: 'roundrobin', metadata: metaRoundRobin },
        { name: 'range', metadata: metaA2 },
      ],
    }),
  );
  const second = await pendingB;
  const rejoined = await rejoinA;
  assert.equal(second.errorCode, KAFKA_NONE);
  assert.equal(rejoined.errorCode, KAFKA_NONE);
  assert.equal(second.generationId, 2);
  assert.equal(second.leaderId, second.memberId);
  assert.equal(second.protocolName, 'range');
  assert.deepEqual(second.members, [
    { memberId: second.memberId, metadata: metaB },
    { memberId: first.memberId, metadata: metaA2 },
  ]);
  assert.equal(rejoined.leaderId, second.memberId);
  assert.deepEqual(rejoined.members, []);

  const followerSync = coordinator.sync('tenant', {
    groupId: 'grp',
    generationId: 2,
    memberId: first.memberId,
    assignments: [],
  });
  const duplicateSync = coordinator.sync('tenant', {
    groupId: 'grp',
    generationId: 2,
    memberId: first.memberId,
    assignments: [],
  });
  assert.equal((await followerSync).errorCode, KAFKA_REBALANCE_IN_PROGRESS);

  const leaderSync = await coordinator.sync('tenant', {
    groupId: 'grp',
    generationId: 2,
    memberId: second.memberId,
    assignments: [
      { memberId: first.memberId, assignment: Buffer.from('assign-a') },
      { memberId: second.memberId, assignment: Buffer.from('assign-b') },
    ],
  });
  assert.equal(leaderSync.errorCode, KAFKA_NONE);
  assert.equal(leaderSync.assignment.toString(), 'assign-b');
  const duplicateResult = await duplicateSync;
  assert.equal(duplicateResult.errorCode, KAFKA_NONE);
  assert.equal(duplicateResult.assignment.toString(), 'assign-a');
  const followerResult = await coordinator.sync('tenant', {
    groupId: 'grp',
    generationId: 2,
    memberId: first.memberId,
    assignments: [],
  });
  assert.equal(followerResult.errorCode, KAFKA_NONE);
  assert.equal(followerResult.assignment.toString(), 'assign-a');
  assert.equal(coordinator.validateCommit('tenant', 'grp', first.memberId, 2), KAFKA_NONE);

  const thirdPromise = coordinator.join(
    'tenant',
    joinRequest({ clientId: 'client-c', protocols: [{ name: 'range', metadata: Buffer.from('meta-c') }] }),
  );
  const rejoinAgainA = coordinator.join('tenant', joinRequest({ memberId: first.memberId }));
  const rejoinAgainB = coordinator.join(
    'tenant',
    joinRequest({ clientId: 'client-b', memberId: second.memberId }),
  );
  const third = await thirdPromise;
  assert.equal(third.generationId, 3);
  assert.equal(third.leaderId, third.memberId);
  const rejoinedAgainA = await rejoinAgainA;
  assert.equal(rejoinedAgainA.leaderId, third.memberId);
  assert.deepEqual(rejoinedAgainA.members, []);
  const rejoinedAgainB = await rejoinAgainB;
  assert.equal(rejoinedAgainB.leaderId, third.memberId);
  assert.deepEqual(rejoinedAgainB.members, []);

  const lateSync = coordinator.sync('tenant', {
    groupId: 'grp',
    generationId: 3,
    memberId: first.memberId,
    assignments: [],
  });
  const fourthPromise = coordinator.join('tenant', joinRequest({ clientId: 'client-d' }));
  assert.equal((await lateSync).errorCode, KAFKA_REBALANCE_IN_PROGRESS);
  const pendingDescription = coordinator.describe('tenant', 'grp');
  assert.equal(pendingDescription.state, 'PreparingRebalance');

  const changedRejoin = coordinator.join(
    'tenant',
    joinRequest({
      memberId: first.memberId,
      protocols: [{ name: 'roundrobin', metadata: metaRoundRobin }],
    }),
  );
  const changedDescription = coordinator.describe('tenant', 'grp');
  const changedMember = changedDescription.members.find(
    (member) => member.memberId === first.memberId,
  );
  assert.deepEqual(changedMember?.metadata, EMPTY);
  assert.equal(
    coordinator.leave('tenant', { groupId: 'grp', memberId: first.memberId }),
    KAFKA_NONE,
  );
  assert.equal((await changedRejoin).errorCode, KAFKA_UNKNOWN_MEMBER_ID);

  const stragglers = coordinator
    .describe('tenant', 'grp')
    .members.map((member) => member.memberId)
    .filter((memberId) => !memberId.startsWith('client-d-'));
  for (const memberId of stragglers) {
    assert.equal(coordinator.leave('tenant', { groupId: 'grp', memberId }), KAFKA_NONE);
  }
  const fourth = await fourthPromise;
  assert.equal(fourth.errorCode, KAFKA_NONE);
  assert.equal(fourth.generationId, 4);
  assert.equal(fourth.leaderId, fourth.memberId);
  assert.equal(coordinator.leave('tenant', { groupId: 'grp', memberId: fourth.memberId }), KAFKA_NONE);
  assert.equal(coordinator.describe('tenant', 'grp').state, 'Empty');
  coordinator.close();
});

test('group coordinator enforces sync errors and resolves follower sync timeouts', async () => {
  const coordinator = createKafkaGroupCoordinator();
  const missingGroup = await coordinator.sync('tenant', {
    groupId: 'nothing',
    generationId: 1,
    memberId: 'm',
    assignments: [],
  });
  assert.equal(missingGroup.errorCode, KAFKA_UNKNOWN_MEMBER_ID);
  const first = await coordinator.join('tenant', joinRequest());
  const wrongMember = await coordinator.sync('tenant', {
    groupId: 'grp',
    generationId: 1,
    memberId: 'ghost',
    assignments: [],
  });
  assert.equal(wrongMember.errorCode, KAFKA_UNKNOWN_MEMBER_ID);
  const wrongGeneration = await coordinator.sync('tenant', {
    groupId: 'grp',
    generationId: 99,
    memberId: first.memberId,
    assignments: [],
  });
  assert.equal(wrongGeneration.errorCode, KAFKA_ILLEGAL_GENERATION);
  const ready = await coordinator.sync('tenant', {
    groupId: 'grp',
    generationId: 1,
    memberId: first.memberId,
    assignments: [{ memberId: first.memberId, assignment: Buffer.from('a') }],
  });
  assert.equal(ready.errorCode, KAFKA_NONE);
  assert.equal(ready.assignment.toString(), 'a');

  const pendingB = coordinator.join('tenant', joinRequest({ clientId: 'b' }));
  const rebalancingSync = await coordinator.sync('tenant', {
    groupId: 'grp',
    generationId: 1,
    memberId: first.memberId,
    assignments: [],
  });
  assert.equal(rebalancingSync.errorCode, KAFKA_REBALANCE_IN_PROGRESS);
  const pendingA = coordinator.join(
    'tenant',
    joinRequest({ memberId: first.memberId, rebalanceTimeoutMs: 20 }),
  );
  const b = await pendingB;
  await pendingA;
  const timedOut = await coordinator.sync('tenant', {
    groupId: 'grp',
    generationId: b.generationId,
    memberId: first.memberId,
    assignments: [],
  });
  assert.equal(timedOut.errorCode, KAFKA_REBALANCE_IN_PROGRESS);
  coordinator.close();
});

test('group coordinator drops straggling members when the grace window elapses', async () => {
  let clock = 0;
  const coordinator = createKafkaGroupCoordinator({ now: () => clock, rebalanceGraceMs: 5000 });
  const a = await coordinator.join(
    'tenant',
    joinRequest({
      sessionTimeoutMs: 1_000_000,
      protocols: [{ name: 'range', metadata: Buffer.from('a') }],
    }),
  );
  await coordinator.sync('tenant', {
    groupId: 'grp',
    generationId: 1,
    memberId: a.memberId,
    assignments: [{ memberId: a.memberId, assignment: Buffer.from('x') }],
  });
  const pendingB = coordinator.join('tenant', joinRequest({ clientId: 'b' }));
  clock = 5001;
  assert.equal(
    coordinator.heartbeat('tenant', { groupId: 'grp', generationId: 1, memberId: a.memberId }),
    KAFKA_UNKNOWN_MEMBER_ID,
  );
  const b = await pendingB;
  assert.equal(b.errorCode, KAFKA_NONE);
  assert.equal(b.generationId, 2);
  assert.equal(b.leaderId, b.memberId);
  assert.deepEqual(
    b.members.map((member) => member.memberId),
    [b.memberId],
  );
  assert.equal(coordinator.describe('tenant', 'grp').state, 'CompletingRebalance');
  coordinator.close();

  const timed = createKafkaGroupCoordinator({ rebalanceGraceMs: 25 });
  const first = await timed.join('tenant', joinRequest());
  await timed.sync('tenant', {
    groupId: 'grp',
    generationId: 1,
    memberId: first.memberId,
    assignments: [],
  });
  const second = await timed.join('tenant', joinRequest({ clientId: 'second' }));
  assert.equal(second.generationId, 2);
  assert.equal(second.leaderId, second.memberId);
  timed.close();
});

test('group coordinator sweeps expired members during stable and rebalancing rounds', async () => {
  let clock = 0;
  const coordinator = createKafkaGroupCoordinator({ now: () => clock, rebalanceGraceMs: 1000 });
  const a = await coordinator.join('tenant', joinRequest({ sessionTimeoutMs: 1_000_000 }));
  await coordinator.sync('tenant', {
    groupId: 'grp',
    generationId: 1,
    memberId: a.memberId,
    assignments: [],
  });
  const bPromise = coordinator.join('tenant', joinRequest({ clientId: 'b', sessionTimeoutMs: 10_000 }));
  const rejoinA = coordinator.join(
    'tenant',
    joinRequest({ memberId: a.memberId, sessionTimeoutMs: 1_000_000 }),
  );
  const b = await bPromise;
  await rejoinA;
  await coordinator.sync('tenant', {
    groupId: 'grp',
    generationId: 2,
    memberId: b.memberId,
    assignments: [
      { memberId: a.memberId, assignment: Buffer.from('a') },
      { memberId: b.memberId, assignment: Buffer.from('b') },
    ],
  });
  clock = 20_000;
  const described = coordinator.describe('tenant', 'grp');
  assert.equal(described.state, 'PreparingRebalance');
  assert.equal(
    coordinator.heartbeat('tenant', { groupId: 'grp', generationId: 2, memberId: a.memberId }),
    KAFKA_REBALANCE_IN_PROGRESS,
  );
  const aRejoin = await coordinator.join('tenant', joinRequest({ memberId: a.memberId }));
  assert.equal(aRejoin.generationId, 3);
  assert.equal(aRejoin.leaderId, a.memberId);
  assert.equal(aRejoin.members.length, 1);
  await coordinator.sync('tenant', {
    groupId: 'grp',
    generationId: 3,
    memberId: a.memberId,
    assignments: [{ memberId: a.memberId, assignment: Buffer.from('a') }],
  });
  clock = 2_000_000_000;
  assert.equal(
    coordinator.heartbeat('tenant', { groupId: 'grp', generationId: 3, memberId: a.memberId }),
    KAFKA_UNKNOWN_MEMBER_ID,
  );
  assert.equal(coordinator.describe('tenant', 'grp').state, 'Empty');

  const expiring = await coordinator.join(
    'tenant',
    joinRequest({ groupId: 'expiry-round', sessionTimeoutMs: 1_000_000 }),
  );
  await coordinator.sync('tenant', {
    groupId: 'expiry-round',
    generationId: 1,
    memberId: expiring.memberId,
    assignments: [],
  });
  clock = 2_000_000_000;
  const stragglerPromise = coordinator.join(
    'tenant',
    joinRequest({ groupId: 'expiry-round', clientId: 'b', sessionTimeoutMs: 10 }),
  );
  clock = 2_000_000_005;
  assert.equal(
    coordinator.heartbeat('tenant', {
      groupId: 'expiry-round',
      generationId: 1,
      memberId: expiring.memberId,
    }),
    KAFKA_REBALANCE_IN_PROGRESS,
  );
  clock = 2_000_000_020;
  const recoveredPromise = coordinator.join(
    'tenant',
    joinRequest({ groupId: 'expiry-round', memberId: expiring.memberId }),
  );
  const straggler = await stragglerPromise;
  assert.equal(straggler.errorCode, KAFKA_UNKNOWN_MEMBER_ID);
  const recovered = await recoveredPromise;
  assert.equal(recovered.errorCode, KAFKA_NONE);
  assert.equal(recovered.generationId, 2);
  assert.equal(recovered.leaderId, expiring.memberId);
  assert.deepEqual(
    recovered.members.map((member) => member.memberId),
    [expiring.memberId],
  );
  coordinator.close();
});

test('group coordinator fails a rebalance with no common protocol and resets the group', async () => {
  const coordinator = createKafkaGroupCoordinator();
  const first = await coordinator.join(
    'tenant',
    joinRequest({ protocols: [{ name: 'range', metadata: Buffer.from('a') }] }),
  );
  await coordinator.sync('tenant', {
    groupId: 'grp',
    generationId: first.generationId,
    memberId: first.memberId,
    assignments: [],
  });
  const pendingB = coordinator.join(
    'tenant',
    joinRequest({ clientId: 'b', protocols: [{ name: 'roundrobin', metadata: Buffer.from('b') }] }),
  );
  const pendingA = coordinator.join(
    'tenant',
    joinRequest({
      memberId: first.memberId,
      protocols: [{ name: 'range', metadata: Buffer.from('a') }],
    }),
  );
  const [a, b] = await Promise.all([pendingA, pendingB]);
  assert.equal(a.errorCode, KAFKA_INCONSISTENT_GROUP_PROTOCOL);
  assert.equal(b.errorCode, KAFKA_INCONSISTENT_GROUP_PROTOCOL);
  const description = coordinator.describe('tenant', 'grp');
  assert.equal(description.state, 'Empty');
  assert.deepEqual(description.members, []);
  const later = await coordinator.join(
    'tenant',
    joinRequest({ protocolType: 'connect', protocols: [{ name: 'range', metadata: Buffer.from('c') }] }),
  );
  assert.equal(later.errorCode, KAFKA_NONE);
  coordinator.close();
});

test('group coordinator leave during a rebalance resolves pending joiners and empties groups', async () => {
  const clock = 0;
  const coordinator = createKafkaGroupCoordinator({ now: () => clock, rebalanceGraceMs: 500 });
  const a = await coordinator.join('tenant', joinRequest({ sessionTimeoutMs: 1_000_000 }));
  await coordinator.sync('tenant', {
    groupId: 'grp',
    generationId: 1,
    memberId: a.memberId,
    assignments: [{ memberId: a.memberId, assignment: Buffer.from('a') }],
  });
  const bPromise = coordinator.join('tenant', joinRequest({ clientId: 'b' }));
  const members = coordinator.describe('tenant', 'grp').members;
  assert.equal(members.length, 2);
  const bMember = members.find((member) => member.memberId !== a.memberId);
  assert.ok(bMember !== undefined);
  assert.equal(
    coordinator.leave('tenant', { groupId: 'grp', memberId: bMember.memberId }),
    KAFKA_NONE,
  );
  assert.equal((await bPromise).errorCode, KAFKA_UNKNOWN_MEMBER_ID);
  assert.equal(coordinator.describe('tenant', 'grp').state, 'PreparingRebalance');
  assert.equal(coordinator.leave('tenant', { groupId: 'grp', memberId: a.memberId }), KAFKA_NONE);
  assert.equal(coordinator.describe('tenant', 'grp').state, 'Empty');
  coordinator.close();
});

test('group coordinator leaves stable members, interrupts syncs and clears state on close', async () => {
  const coordinator = createKafkaGroupCoordinator();
  const a = await coordinator.join('tenant', joinRequest());
  await coordinator.sync('tenant', {
    groupId: 'grp',
    generationId: 1,
    memberId: a.memberId,
    assignments: [{ memberId: a.memberId, assignment: Buffer.from('a') }],
  });
  const bPromise = coordinator.join('tenant', joinRequest({ clientId: 'b' }));
  const aRejoin = coordinator.join('tenant', joinRequest({ memberId: a.memberId }));
  const b = await bPromise;
  await aRejoin;
  assert.equal(b.generationId, 2);
  const leaderSync = await coordinator.sync('tenant', {
    groupId: 'grp',
    generationId: 2,
    memberId: b.memberId,
    assignments: [
      { memberId: a.memberId, assignment: Buffer.from('a2') },
      { memberId: b.memberId, assignment: Buffer.from('b2') },
    ],
  });
  assert.equal(leaderSync.errorCode, KAFKA_NONE);
  const followerSync = await coordinator.sync('tenant', {
    groupId: 'grp',
    generationId: 2,
    memberId: a.memberId,
    assignments: [],
  });
  assert.equal(followerSync.assignment.toString(), 'a2');

  assert.equal(coordinator.leave('tenant', { groupId: 'grp', memberId: a.memberId }), KAFKA_NONE);
  assert.equal(
    coordinator.heartbeat('tenant', { groupId: 'grp', generationId: 2, memberId: b.memberId }),
    KAFKA_REBALANCE_IN_PROGRESS,
  );

  const cPromise = coordinator.join('tenant', joinRequest({ clientId: 'c' }));
  const bRejoin = coordinator.join('tenant', joinRequest({ memberId: b.memberId }));
  const c = await cPromise;
  const bBack = await bRejoin;
  assert.equal(bBack.leaderId, c.memberId);

  const pendingSync = coordinator.sync('tenant', {
    groupId: 'grp',
    generationId: 3,
    memberId: bBack.memberId,
    assignments: [],
  });
  const dPromise = coordinator.join('tenant', joinRequest({ clientId: 'd' }));
  assert.equal((await pendingSync).errorCode, KAFKA_REBALANCE_IN_PROGRESS);
  const ePromise = coordinator.join('tenant', joinRequest({ clientId: 'e' }));
  coordinator.close();
  assert.equal((await dPromise).errorCode, KAFKA_UNKNOWN_MEMBER_ID);
  assert.equal((await ePromise).errorCode, KAFKA_UNKNOWN_MEMBER_ID);
  coordinator.close();
});

test('group coordinator closes pending follower syncs with unknown member', async () => {
  const coordinator = createKafkaGroupCoordinator();
  const pendingA = coordinator.join('tenant', joinRequest());
  const a = await pendingA;
  const bPromise = coordinator.join('tenant', joinRequest({ clientId: 'b' }));
  const aRejoin = coordinator.join('tenant', joinRequest({ memberId: a.memberId }));
  const b = await bPromise;
  await aRejoin;
  const pendingFollower = coordinator.sync('tenant', {
    groupId: 'grp',
    generationId: b.generationId,
    memberId: a.memberId,
    assignments: [],
  });
  coordinator.close();
  assert.equal((await pendingFollower).errorCode, KAFKA_UNKNOWN_MEMBER_ID);
  coordinator.close();
});

function storeWithQueue(topic = 'orders'): MqsStore {
  const store = createMqsStore();
  store.addQueue('acme', 'default', topic, false, new Map(), new Map(), 1000);
  return store;
}

function startListener(
  store: MqsStore,
  options: Partial<MqsKafkaListenerOptions> = {},
): Promise<{ readonly listener: MqsKafkaListener; readonly port: number }> {
  const listener = createMqsKafkaListener(store, {
    host: '127.0.0.1',
    port: 0,
    tenant: 'acme',
    requireSasl: false,
    users: [],
    tls: null,
    ...options,
  });
  return listener.listen().then((bound) => ({ listener, port: bound.port }));
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

class WireWriter {
  readonly #parts: Buffer[] = [];

  i8(value: number): this {
    const buffer = Buffer.alloc(1);
    buffer.writeInt8(value, 0);
    this.#parts.push(buffer);
    return this;
  }

  i16(value: number): this {
    const buffer = Buffer.alloc(2);
    buffer.writeInt16BE(value, 0);
    this.#parts.push(buffer);
    return this;
  }

  i32(value: number): this {
    const buffer = Buffer.alloc(4);
    buffer.writeInt32BE(value, 0);
    this.#parts.push(buffer);
    return this;
  }

  i64(value: number): this {
    const buffer = Buffer.alloc(8);
    buffer.writeBigInt64BE(BigInt(value), 0);
    this.#parts.push(buffer);
    return this;
  }

  str(value: string | null): this {
    if (value === null) return this.i16(-1);
    const encoded = Buffer.from(value, 'utf8');
    return this.i16(encoded.length).raw(encoded);
  }

  bytes(value: Buffer | null): this {
    if (value === null) return this.i32(-1);
    return this.i32(value.length).raw(value);
  }

  raw(value: Buffer): this {
    this.#parts.push(value);
    return this;
  }

  build(): Buffer {
    return Buffer.concat(this.#parts);
  }
}

class WireReader {
  readonly #buffer: Buffer;
  #offset = 0;

  constructor(buffer: Buffer) {
    this.#buffer = buffer;
  }

  i16(): number {
    const value = this.#buffer.readInt16BE(this.#offset);
    this.#offset += 2;
    return value;
  }

  i32(): number {
    const value = this.#buffer.readInt32BE(this.#offset);
    this.#offset += 4;
    return value;
  }

  i64(): number {
    const value = this.#buffer.readBigInt64BE(this.#offset);
    this.#offset += 8;
    return Number(value);
  }

  str(): string | null {
    const length = this.i16();
    if (length < 0) return null;
    const value = this.#buffer.subarray(this.#offset, this.#offset + length).toString('utf8');
    this.#offset += length;
    return value;
  }

  bytes(): Buffer | null {
    const length = this.i32();
    if (length < 0) return null;
    const value = this.#buffer.subarray(this.#offset, this.#offset + length);
    this.#offset += length;
    return value;
  }
}

class WireClient {
  readonly #socket: Socket;
  #buffer: Buffer = Buffer.alloc(0);
  readonly #pending = new Map<number, (reader: WireReader) => void>();
  readonly #closedWaiters: (() => void)[] = [];

  private constructor(socket: Socket) {
    this.#socket = socket;
    socket.on('data', (chunk: Buffer) => {
      this.#buffer = Buffer.concat([this.#buffer, chunk]);
      while (this.#buffer.length >= 4) {
        const length = this.#buffer.readInt32BE(0);
        if (this.#buffer.length < 4 + length) return;
        const frame = this.#buffer.subarray(4, 4 + length);
        this.#buffer = this.#buffer.subarray(4 + length);
        const reader = new WireReader(frame);
        const correlationId = reader.i32();
        const resolve = this.#pending.get(correlationId);
        if (resolve !== undefined) {
          this.#pending.delete(correlationId);
          resolve(reader);
        }
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      for (const waiter of this.#closedWaiters) waiter();
    });
  }

  static connect(port: number): Promise<WireClient> {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port }, () => {
        resolve(new WireClient(socket));
      });
      socket.once('error', reject);
    });
  }

  send(
    apiKey: number,
    apiVersion: number,
    correlationId: number,
    body: Buffer,
    clientId: string | null = 'wire-test',
  ): void {
    const header = new WireWriter()
      .i16(apiKey)
      .i16(apiVersion)
      .i32(correlationId)
      .str(clientId)
      .build();
    const payload = Buffer.concat([header, body]);
    this.#socket.write(new WireWriter().i32(payload.length).raw(payload).build());
  }

  request(
    apiKey: number,
    apiVersion: number,
    correlationId: number,
    body: Buffer,
    clientId: string | null = 'wire-test',
  ): Promise<WireReader> {
    const promise = new Promise<WireReader>((resolve) => {
      this.#pending.set(correlationId, resolve);
    });
    this.send(apiKey, apiVersion, correlationId, body, clientId);
    return promise;
  }

  closed(): Promise<void> {
    return new Promise((resolve) => {
      this.#closedWaiters.push(resolve);
    });
  }

  close(): void {
    this.#socket.destroy();
  }
}

function joinBody(
  version: number,
  options: {
    readonly groupId: string;
    readonly sessionTimeoutMs: number;
    readonly rebalanceTimeoutMs: number;
    readonly memberId: string;
    readonly protocolType: string;
    readonly protocols: readonly { readonly name: string; readonly metadata: Buffer | null }[];
  },
): Buffer {
  const writer = new WireWriter().str(options.groupId).i32(options.sessionTimeoutMs);
  if (version >= 1) writer.i32(options.rebalanceTimeoutMs);
  writer.str(options.memberId).str(options.protocolType).i32(options.protocols.length);
  for (const protocol of options.protocols) {
    writer.str(protocol.name).bytes(protocol.metadata);
  }
  return writer.build();
}

interface CommitEntry {
  readonly topic: string;
  readonly partition: number;
  readonly offset: number;
  readonly metadata: string | null;
}

function offsetCommitBody(
  version: number,
  options: {
    readonly groupId: string;
    readonly generationId: number;
    readonly memberId: string;
    readonly entries: readonly CommitEntry[];
  },
): Buffer {
  const writer = new WireWriter().str(options.groupId);
  if (version >= 1) writer.i32(options.generationId).str(options.memberId);
  if (version >= 2) writer.i64(-1);
  const topics = new Map<string, CommitEntry[]>();
  for (const entry of options.entries) {
    const list = topics.get(entry.topic) ?? [];
    list.push(entry);
    topics.set(entry.topic, list);
  }
  writer.i32(topics.size);
  for (const [topic, entries] of topics) {
    writer.str(topic).i32(entries.length);
    for (const entry of entries) {
      writer.i32(entry.partition).i64(entry.offset);
      if (version === 1) writer.i64(1234);
      writer.str(entry.metadata);
    }
  }
  return writer.build();
}

function offsetFetchBody(
  groupId: string,
  topics: readonly { readonly topic: string; readonly partitions: readonly number[] }[] | null,
): Buffer {
  const writer = new WireWriter().str(groupId);
  if (topics === null) return writer.i32(-1).build();
  writer.i32(topics.length);
  for (const topic of topics) {
    writer.str(topic.topic).i32(topic.partitions.length);
    for (const partition of topic.partitions) writer.i32(partition);
  }
  return writer.build();
}

function describeGroupsBody(groupIds: readonly string[]): Buffer {
  const writer = new WireWriter().i32(groupIds.length);
  for (const groupId of groupIds) writer.str(groupId);
  return writer.build();
}

function joinPayload(
  version: number,
  overrides: Partial<Parameters<typeof joinBody>[1]> = {},
): Buffer {
  return joinBody(version, {
    groupId: 'grp',
    sessionTimeoutMs: 30_000,
    rebalanceTimeoutMs: 30_000,
    memberId: '',
    protocolType: 'consumer',
    protocols: [{ name: 'range', metadata: Buffer.from('meta') }],
    ...overrides,
  });
}

test('kafka wire serves coordinators, group lifecycle and offsets end to end', async () => {
  const store = storeWithQueue();
  const { listener, port } = await startListener(store, { rebalanceGraceMs: 1000 });
  const client = await WireClient.connect(port);
  try {
    const coordinatorV1 = await client.request(10, 1, 1, new WireWriter().str('grp').i8(0).build());
    assert.equal(coordinatorV1.i32(), 0);
    assert.equal(coordinatorV1.i16(), 0);
    assert.equal(coordinatorV1.str(), null);
    assert.equal(coordinatorV1.i32(), 0);
    assert.equal(coordinatorV1.str(), '127.0.0.1');
    assert.ok(coordinatorV1.i32() > 0);

    const coordinatorV0 = await client.request(10, 0, 2, new WireWriter().str('grp').build());
    assert.equal(coordinatorV0.i16(), 0);
    assert.equal(coordinatorV0.i32(), 0);
    assert.equal(coordinatorV0.str(), '127.0.0.1');
    assert.ok(coordinatorV0.i32() > 0);

    const invalidV1 = await client.request(10, 1, 3, new WireWriter().str('').i8(0).build());
    assert.equal(invalidV1.i32(), 0);
    assert.equal(invalidV1.i16(), 24);
    assert.equal(invalidV1.str(), 'invalid group id');
    assert.equal(invalidV1.i32(), -1);
    assert.equal(invalidV1.str(), '');
    assert.equal(invalidV1.i32(), 0);

    const invalidV0 = await client.request(10, 0, 4, new WireWriter().str('').build());
    assert.equal(invalidV0.i16(), 24);
    assert.equal(invalidV0.i32(), -1);

    const metaA = Buffer.from('meta-a');
    const joinA = await client.request(11, 2, 5, joinPayload(2, { protocols: [{ name: 'range', metadata: metaA }] }), 'client-a');
    assert.equal(joinA.i32(), 0);
    assert.equal(joinA.i16(), 0);
    assert.equal(joinA.i32(), 1);
    assert.equal(joinA.str(), 'range');
    const memberA = joinA.str() as string;
    assert.equal(joinA.str(), memberA);
    assert.equal(joinA.i32(), 1);
    assert.equal(joinA.str(), memberA);
    assert.deepEqual(joinA.bytes(), metaA);

    const syncA = await client.request(
      14,
      2,
      6,
      new WireWriter()
        .str('grp')
        .i32(1)
        .str(memberA)
        .i32(1)
        .str(memberA)
        .bytes(Buffer.from('assign-a'))
        .build(),
    );
    assert.equal(syncA.i32(), 0);
    assert.equal(syncA.i16(), 0);
    assert.equal(syncA.bytes()?.toString(), 'assign-a');

    const described = await client.request(15, 1, 7, describeGroupsBody(['grp', 'missing']));
    assert.equal(described.i32(), 0);
    assert.equal(described.i32(), 2);
    assert.equal(described.i16(), 0);
    assert.equal(described.str(), 'grp');
    assert.equal(described.str(), 'Stable');
    assert.equal(described.str(), 'consumer');
    assert.equal(described.str(), 'range');
    assert.equal(described.i32(), 1);
    assert.equal(described.str(), memberA);
    assert.equal(described.str(), 'client-a');
    assert.match(described.str() ?? '', /^127\.0\.0\.1:\d+$/);
    assert.deepEqual(described.bytes(), metaA);
    assert.equal(described.bytes()?.toString(), 'assign-a');
    assert.equal(described.i16(), 0);
    assert.equal(described.str(), 'missing');
    assert.equal(described.str(), 'Dead');
    assert.equal(described.str(), '');
    assert.equal(described.str(), '');
    assert.equal(described.i32(), 0);

    const groups = await client.request(16, 1, 8, Buffer.alloc(0));
    assert.equal(groups.i32(), 0);
    assert.equal(groups.i16(), 0);
    assert.equal(groups.i32(), 1);
    assert.equal(groups.str(), 'grp');
    assert.equal(groups.str(), 'consumer');

    const heartbeatOk = await client.request(
      12,
      2,
      9,
      new WireWriter().str('grp').i32(1).str(memberA).build(),
    );
    assert.equal(heartbeatOk.i32(), 0);
    assert.equal(heartbeatOk.i16(), 0);
    const staleHeartbeat = await client.request(
      12,
      0,
      10,
      new WireWriter().str('grp').i32(4).str(memberA).build(),
    );
    assert.equal(staleHeartbeat.i16(), KAFKA_ILLEGAL_GENERATION);

    const memberBPromise = client.request(
      11,
      1,
      11,
      joinPayload(1, {
        protocols: [{ name: 'range', metadata: Buffer.from('meta-b') }],
      }),
      'client-b',
    );
    await delay(5);
    const rebalancingHeartbeat = await client.request(
      12,
      1,
      12,
      new WireWriter().str('grp').i32(1).str(memberA).build(),
    );
    assert.equal(rebalancingHeartbeat.i32(), 0);
    assert.equal(rebalancingHeartbeat.i16(), KAFKA_REBALANCE_IN_PROGRESS);
    const rejoinA = client.request(
      11,
      0,
      13,
      joinPayload(0, {
        memberId: memberA,
        protocols: [{ name: 'range', metadata: Buffer.from('meta-a2') }],
      }),
    );
    const [memberBReply, memberAReply] = await Promise.all([memberBPromise, rejoinA]);
    assert.equal(memberBReply.i16(), 0);
    assert.equal(memberBReply.i32(), 2);
    assert.equal(memberBReply.str(), 'range');
    const memberB = memberBReply.str() as string;
    assert.equal(memberBReply.str(), memberB);
    assert.equal(memberBReply.i32(), 2);
    assert.equal(memberBReply.str(), memberB);
    assert.equal(memberBReply.bytes()?.toString(), 'meta-b');
    assert.equal(memberBReply.str(), memberA);
    assert.equal(memberBReply.bytes()?.toString(), 'meta-a2');
    assert.equal(memberAReply.i16(), 0);
    assert.equal(memberAReply.i32(), 2);
    assert.equal(memberAReply.str(), 'range');
    assert.equal(memberAReply.str(), memberB);
    assert.equal(memberAReply.str(), memberA);
    assert.equal(memberAReply.i32(), 0);

    const memberASyncPromise = client.request(
      14,
      1,
      14,
      new WireWriter().str('grp').i32(2).str(memberA).i32(0).build(),
    );
    const leaderSync = await client.request(
      14,
      0,
      15,
      new WireWriter()
        .str('grp')
        .i32(2)
        .str(memberB)
        .i32(2)
        .str(memberB)
        .bytes(Buffer.from('assign-b'))
        .str(memberA)
        .bytes(Buffer.from('assign-a'))
        .build(),
    );
    assert.equal(leaderSync.i16(), 0);
    assert.equal(leaderSync.bytes()?.toString(), 'assign-b');
    const memberASync = await memberASyncPromise;
    assert.equal(memberASync.i32(), 0);
    assert.equal(memberASync.i16(), 0);
    assert.equal(memberASync.bytes()?.toString(), 'assign-a');

    const leaveA = await client.request(
      13,
      0,
      16,
      new WireWriter().str('grp').str(memberA).build(),
    );
    assert.equal(leaveA.i16(), 0);
    const leaveAgain = await client.request(
      13,
      1,
      17,
      new WireWriter().str('grp').str(memberA).build(),
    );
    assert.equal(leaveAgain.i32(), 0);
    assert.equal(leaveAgain.i16(), KAFKA_UNKNOWN_MEMBER_ID);
    const leaveB = await client.request(
      13,
      1,
      18,
      new WireWriter().str('grp').str(memberB).build(),
    );
    assert.equal(leaveB.i16(), 0);
    const describedEmpty = await client.request(15, 0, 19, describeGroupsBody(['grp']));
    assert.equal(describedEmpty.i32(), 1);
    assert.equal(describedEmpty.i16(), 0);
    assert.equal(describedEmpty.str(), 'grp');
    assert.equal(describedEmpty.str(), 'Empty');
    assert.equal(describedEmpty.str(), '');
    assert.equal(describedEmpty.str(), '');
    assert.equal(describedEmpty.i32(), 0);

    const names = await client.request(
      11,
      2,
      20,
      joinPayload(2, {
        groupId: 'anonymous',
        sessionTimeoutMs: 1000,
        rebalanceTimeoutMs: 1000,
        protocols: [{ name: 'range', metadata: null }],
      }),
      null,
    );
    assert.equal(names.i32(), 0);
    assert.equal(names.i16(), 0);
    assert.equal(names.i32(), 1);
    assert.equal(names.str(), 'range');
    const anonymousId = names.str() as string;
    assert.match(anonymousId, /^member-[0-9a-f]{16}$/);
    assert.equal(names.str(), anonymousId);
    assert.equal(names.i32(), 1);
    assert.equal(names.str(), anonymousId);
    assert.equal(names.bytes()?.length, 0);

    const unsupported = await client.request(8, 3, 21, Buffer.alloc(0));
    assert.equal(unsupported.i16(), 35);
  } finally {
    client.close();
    await listener.close();
  }
});

test('kafka wire validates and persists consumer offsets across protocol versions', async () => {
  const store = storeWithQueue();
  const { listener, port } = await startListener(store);
  const client = await WireClient.connect(port);
  try {
    const join = await client.request(11, 1, 90, joinPayload(1, { groupId: 'workers', protocols: [{ name: 'range', metadata: Buffer.from('meta') }] }));
    assert.equal(join.i16(), 0);
    assert.equal(join.i32(), 1);
    assert.equal(join.str(), 'range');
    join.str();
    const member = join.str() as string;
    join.i32();
    await client.request(
      14,
      1,
      91,
      new WireWriter().str('workers').i32(1).str(member).i32(0).build(),
    );

    const commitV1 = await client.request(
      8,
      1,
      100,
      offsetCommitBody(1, {
        groupId: 'workers',
        generationId: 1,
        memberId: member,
        entries: [{ topic: 'orders', partition: 0, offset: 7, metadata: 'note' }],
      }),
    );
    assert.equal(commitV1.i32(), 1);
    assert.equal(commitV1.str(), 'orders');
    assert.equal(commitV1.i32(), 1);
    assert.equal(commitV1.i32(), 0);
    assert.equal(commitV1.i16(), 0);

    const commitV2 = await client.request(
      8,
      2,
      101,
      offsetCommitBody(2, {
        groupId: 'workers',
        generationId: 1,
        memberId: member,
        entries: [{ topic: 'orders', partition: 0, offset: 8, metadata: null }],
      }),
    );
    assert.equal(commitV2.i32(), 1);
    commitV2.str();
    commitV2.i32();
    commitV2.i32();
    assert.equal(commitV2.i16(), 0);
    const committed = store.groupOffsets('acme', 'workers');
    assert.equal(committed.length, 1);
    assert.equal(committed[0]?.topic, 'orders');
    assert.equal(committed[0]?.partition, 0);
    assert.equal(committed[0]?.offset, 8);
    assert.equal(committed[0]?.metadata, '');

    const badGeneration = await client.request(
      8,
      2,
      102,
      offsetCommitBody(2, {
        groupId: 'workers',
        generationId: 9,
        memberId: member,
        entries: [{ topic: 'orders', partition: 0, offset: 9, metadata: null }],
      }),
    );
    badGeneration.i32();
    badGeneration.str();
    badGeneration.i32();
    badGeneration.i32();
    assert.equal(badGeneration.i16(), KAFKA_ILLEGAL_GENERATION);

    const unknownMember = await client.request(
      8,
      1,
      103,
      offsetCommitBody(1, {
        groupId: 'workers',
        generationId: 1,
        memberId: 'ghost',
        entries: [{ topic: 'orders', partition: 0, offset: 9, metadata: null }],
      }),
    );
    unknownMember.i32();
    unknownMember.str();
    unknownMember.i32();
    unknownMember.i32();
    assert.equal(unknownMember.i16(), KAFKA_UNKNOWN_MEMBER_ID);

    const missingTopic = await client.request(
      8,
      2,
      104,
      offsetCommitBody(2, {
        groupId: 'workers',
        generationId: 1,
        memberId: member,
        entries: [
          { topic: 'absent', partition: 0, offset: 1, metadata: null },
          { topic: 'orders', partition: 1, offset: 1, metadata: null },
        ],
      }),
    );
    assert.equal(missingTopic.i32(), 2);
    assert.equal(missingTopic.str(), 'absent');
    assert.equal(missingTopic.i32(), 1);
    assert.equal(missingTopic.i32(), 0);
    assert.equal(missingTopic.i16(), 3);
    assert.equal(missingTopic.str(), 'orders');
    assert.equal(missingTopic.i32(), 1);
    assert.equal(missingTopic.i32(), 1);
    assert.equal(missingTopic.i16(), 3);

    const simpleCommit = await client.request(
      8,
      1,
      105,
      offsetCommitBody(1, {
        groupId: 'simple',
        generationId: -1,
        memberId: '',
        entries: [{ topic: 'orders', partition: 0, offset: 4, metadata: 'simple' }],
      }),
    );
    assert.equal(simpleCommit.i32(), 1);
    simpleCommit.str();
    simpleCommit.i32();
    simpleCommit.i32();
    assert.equal(simpleCommit.i16(), 0);

    const fetchV0 = await client.request(
      9,
      0,
      106,
      offsetFetchBody('workers', [{ topic: 'orders', partitions: [0, 1] }]),
    );
    assert.equal(fetchV0.i32(), 1);
    assert.equal(fetchV0.str(), 'orders');
    assert.equal(fetchV0.i32(), 2);
    assert.equal(fetchV0.i32(), 0);
    assert.equal(fetchV0.i64(), 8);
    assert.equal(fetchV0.str(), '');
    assert.equal(fetchV0.i32(), 1);
    assert.equal(fetchV0.i64(), -1);
    assert.equal(fetchV0.str(), '');

    const fetchV1 = await client.request(
      9,
      1,
      107,
      offsetFetchBody('workers', [{ topic: 'orders', partitions: [0, 1] }]),
    );
    assert.equal(fetchV1.i32(), 1);
    assert.equal(fetchV1.str(), 'orders');
    assert.equal(fetchV1.i32(), 2);
    assert.equal(fetchV1.i32(), 0);
    assert.equal(fetchV1.i64(), 8);
    assert.equal(fetchV1.str(), '');
    assert.equal(fetchV1.i16(), 0);
    assert.equal(fetchV1.i32(), 1);
    assert.equal(fetchV1.i64(), -1);
    assert.equal(fetchV1.i16(), 0);

    const fetchV2 = await client.request(9, 2, 108, offsetFetchBody('workers', null));
    assert.equal(fetchV2.i32(), 1);
    assert.equal(fetchV2.str(), 'orders');
    assert.equal(fetchV2.i32(), 1);
    assert.equal(fetchV2.i32(), 0);
    assert.equal(fetchV2.i64(), 8);
    assert.equal(fetchV2.str(), '');
    assert.equal(fetchV2.i16(), 0);
    assert.equal(fetchV2.i16(), 0);

    const fetchMissing = await client.request(
      9,
      2,
      109,
      offsetFetchBody('nobody', [{ topic: 'orders', partitions: [0] }]),
    );
    assert.equal(fetchMissing.i32(), 1);
    fetchMissing.str();
    fetchMissing.i32();
    fetchMissing.i32();
    assert.equal(fetchMissing.i64(), -1);
    fetchMissing.str();
    assert.equal(fetchMissing.i16(), 0);
    assert.equal(fetchMissing.i16(), 0);

    const uncommitted = await client.request(
      8,
      0,
      110,
      new WireWriter()
        .str('v0-group')
        .i32(1)
        .str('orders')
        .i32(1)
        .i32(0)
        .i64(3)
        .str('v0')
        .build(),
    );
    assert.equal(uncommitted.i32(), 1);
    uncommitted.str();
    uncommitted.i32();
    uncommitted.i32();
    assert.equal(uncommitted.i16(), 0);
    assert.deepEqual(
      store.groupOffsets('acme', 'v0-group').map((entry) => [entry.offset, entry.metadata]),
      [[3, 'v0']],
    );
  } finally {
    client.close();
    await listener.close();
  }
});

test('kafka wire group mutations reject unauthenticated requests with every group API shape', async () => {
  const store = storeWithQueue();
  const { listener, port } = await startListener(store, {
    requireSasl: true,
    users: [{ username: 'alice', tenant: 'acme', passwordSha256: sha256('secret') }],
  });
  const client = await WireClient.connect(port);
  try {
    const commitV0 = offsetCommitBody(0, {
      groupId: 'g',
      generationId: 1,
      memberId: 'm',
      entries: [{ topic: 'orders', partition: 0, offset: 1, metadata: null }],
    });
    const commitV1 = offsetCommitBody(1, {
      groupId: 'g',
      generationId: 1,
      memberId: 'm',
      entries: [{ topic: 'orders', partition: 0, offset: 1, metadata: null }],
    });
    const commitV2 = offsetCommitBody(2, {
      groupId: 'g',
      generationId: 1,
      memberId: 'm',
      entries: [{ topic: 'orders', partition: 0, offset: 1, metadata: null }],
    });
    const cases: readonly {
      readonly apiKey: number;
      readonly version: number;
      readonly correlationId: number;
      readonly body: Buffer;
      readonly read: (reader: WireReader) => number;
    }[] = [
      {
        apiKey: 8,
        version: 0,
        correlationId: 300,
        body: commitV0,
        read: (reader) => {
          assert.equal(reader.i32(), 1);
          assert.equal(reader.str(), 'orders');
          assert.equal(reader.i32(), 1);
          assert.equal(reader.i32(), 0);
          return reader.i16();
        },
      },
      {
        apiKey: 8,
        version: 1,
        correlationId: 301,
        body: commitV1,
        read: (reader) => {
          reader.i32();
          reader.str();
          reader.i32();
          reader.i32();
          return reader.i16();
        },
      },
      {
        apiKey: 8,
        version: 2,
        correlationId: 302,
        body: commitV2,
        read: (reader) => {
          reader.i32();
          reader.str();
          reader.i32();
          reader.i32();
          return reader.i16();
        },
      },
      {
        apiKey: 9,
        version: 0,
        correlationId: 306,
        body: offsetFetchBody('g', [{ topic: 'orders', partitions: [0] }]),
        read: (reader) => {
          reader.i32();
          reader.str();
          reader.i32();
          reader.i32();
          assert.equal(reader.i64(), -1);
          assert.equal(reader.str(), null);
          return 34;
        },
      },
      {
        apiKey: 9,
        version: 1,
        correlationId: 303,
        body: offsetFetchBody('g', [{ topic: 'orders', partitions: [0] }]),
        read: (reader) => {
          reader.i32();
          reader.str();
          reader.i32();
          reader.i32();
          assert.equal(reader.i64(), -1);
          assert.equal(reader.str(), null);
          return reader.i16();
        },
      },
      {
        apiKey: 9,
        version: 2,
        correlationId: 304,
        body: offsetFetchBody('g', [{ topic: 'orders', partitions: [0] }]),
        read: (reader) => {
          reader.i32();
          reader.str();
          reader.i32();
          reader.i32();
          reader.i64();
          reader.str();
          assert.equal(reader.i16(), 34);
          return reader.i16();
        },
      },
      {
        apiKey: 9,
        version: 2,
        correlationId: 305,
        body: offsetFetchBody('g', null),
        read: (reader) => {
          assert.equal(reader.i32(), 0);
          return reader.i16();
        },
      },
      {
        apiKey: 10,
        version: 0,
        correlationId: 307,
        body: new WireWriter().str('g').build(),
        read: (reader) => {
          const code = reader.i16();
          assert.equal(reader.i32(), -1);
          assert.equal(reader.str(), '');
          assert.equal(reader.i32(), 0);
          return code;
        },
      },
      {
        apiKey: 10,
        version: 1,
        correlationId: 308,
        body: new WireWriter().str('g').i8(0).build(),
        read: (reader) => {
          assert.equal(reader.i32(), 0);
          const code = reader.i16();
          assert.equal(reader.str(), 'authentication required');
          assert.equal(reader.i32(), -1);
          reader.str();
          reader.i32();
          return code;
        },
      },
      {
        apiKey: 11,
        version: 0,
        correlationId: 309,
        body: joinPayload(0, { groupId: 'g', memberId: 'm', protocols: [] }),
        read: (reader) => {
          const code = reader.i16();
          assert.equal(reader.i32(), -1);
          assert.equal(reader.str(), '');
          assert.equal(reader.str(), '');
          assert.equal(reader.str(), 'm');
          assert.equal(reader.i32(), 0);
          return code;
        },
      },
      {
        apiKey: 11,
        version: 1,
        correlationId: 310,
        body: joinPayload(1, { groupId: 'g', memberId: 'm', protocols: [] }),
        read: (reader) => {
          const code = reader.i16();
          assert.equal(reader.i32(), -1);
          assert.equal(reader.str(), '');
          assert.equal(reader.str(), '');
          assert.equal(reader.str(), 'm');
          assert.equal(reader.i32(), 0);
          return code;
        },
      },
      {
        apiKey: 11,
        version: 2,
        correlationId: 311,
        body: joinPayload(2, { groupId: 'g', memberId: 'm', protocols: [] }),
        read: (reader) => {
          assert.equal(reader.i32(), 0);
          const code = reader.i16();
          assert.equal(reader.i32(), -1);
          reader.str();
          reader.str();
          assert.equal(reader.str(), 'm');
          assert.equal(reader.i32(), 0);
          return code;
        },
      },
      {
        apiKey: 14,
        version: 0,
        correlationId: 312,
        body: new WireWriter().str('g').i32(1).str('m').i32(0).build(),
        read: (reader) => {
          const code = reader.i16();
          assert.equal(reader.bytes()?.length, 0);
          return code;
        },
      },
      {
        apiKey: 14,
        version: 1,
        correlationId: 313,
        body: new WireWriter().str('g').i32(1).str('m').i32(0).build(),
        read: (reader) => {
          assert.equal(reader.i32(), 0);
          const code = reader.i16();
          assert.equal(reader.bytes()?.length, 0);
          return code;
        },
      },
      {
        apiKey: 12,
        version: 0,
        correlationId: 314,
        body: new WireWriter().str('g').i32(1).str('m').build(),
        read: (reader) => reader.i16(),
      },
      {
        apiKey: 12,
        version: 1,
        correlationId: 315,
        body: new WireWriter().str('g').i32(1).str('m').build(),
        read: (reader) => {
          assert.equal(reader.i32(), 0);
          return reader.i16();
        },
      },
      {
        apiKey: 13,
        version: 0,
        correlationId: 316,
        body: new WireWriter().str('g').str('m').build(),
        read: (reader) => reader.i16(),
      },
      {
        apiKey: 13,
        version: 1,
        correlationId: 317,
        body: new WireWriter().str('g').str('m').build(),
        read: (reader) => {
          assert.equal(reader.i32(), 0);
          return reader.i16();
        },
      },
      {
        apiKey: 15,
        version: 0,
        correlationId: 318,
        body: describeGroupsBody(['g']),
        read: (reader) => {
          assert.equal(reader.i32(), 1);
          const code = reader.i16();
          assert.equal(reader.str(), 'g');
          assert.equal(reader.str(), 'Dead');
          reader.str();
          reader.str();
          assert.equal(reader.i32(), 0);
          return code;
        },
      },
      {
        apiKey: 15,
        version: 1,
        correlationId: 319,
        body: describeGroupsBody(['g']),
        read: (reader) => {
          assert.equal(reader.i32(), 0);
          assert.equal(reader.i32(), 1);
          const code = reader.i16();
          reader.str();
          reader.str();
          reader.str();
          reader.str();
          assert.equal(reader.i32(), 0);
          return code;
        },
      },
      {
        apiKey: 16,
        version: 0,
        correlationId: 320,
        body: Buffer.alloc(0),
        read: (reader) => {
          const code = reader.i16();
          assert.equal(reader.i32(), 0);
          return code;
        },
      },
      {
        apiKey: 16,
        version: 1,
        correlationId: 321,
        body: Buffer.alloc(0),
        read: (reader) => {
          assert.equal(reader.i32(), 0);
          const code = reader.i16();
          assert.equal(reader.i32(), 0);
          return code;
        },
      },
    ];
    for (const entry of cases) {
      const reply = await client.request(
        entry.apiKey,
        entry.version,
        entry.correlationId,
        entry.body,
      );
      assert.equal(entry.read(reply), 34, `api ${entry.apiKey} v${entry.version}`);
    }
  } finally {
    client.close();
    await listener.close();
  }
});

test('kafka wire destroys the socket when an async group request cannot be decoded', async () => {
  const store = storeWithQueue();
  const { listener, port } = await startListener(store);
  const client = await WireClient.connect(port);
  try {
    const closed = client.closed();
    client.send(11, 2, 400, Buffer.from([0, 5]));
    await closed;
  } finally {
    await listener.close();
  }
});

test('MQS store persists committed group offsets next to queues', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-mqs-offsets-'));
  try {
    const statePath = join(dir, 'mqs-state.json');
    const first = createMqsStore({ statePath, now: () => 5000 });
    assert.deepEqual(first.groupOffsets('acme', 'workers'), []);
    first.save();
    const empty = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    assert.equal('offsets' in empty, false);
    first.commitOffset('acme', 'workers', 'orders', 1, 4, 'second', 5100);
    first.commitOffset('acme', 'workers', 'orders', 0, 7, 'first', 5200);
    first.commitOffset('acme', 'workers', 'events', 0, 2, 'events', 5300);
    first.save();

    const second = createMqsStore({ statePath, now: () => 6000 });
    assert.deepEqual(second.groupOffsets('acme', 'workers'), [
      { topic: 'events', partition: 0, offset: 2, metadata: 'events', committedAtMs: 5300 },
      { topic: 'orders', partition: 0, offset: 7, metadata: 'first', committedAtMs: 5200 },
      { topic: 'orders', partition: 1, offset: 4, metadata: 'second', committedAtMs: 5100 },
    ]);
    assert.deepEqual(second.groupOffsets('acme', 'unknown'), []);
    assert.deepEqual(second.groupOffsets('other', 'workers'), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

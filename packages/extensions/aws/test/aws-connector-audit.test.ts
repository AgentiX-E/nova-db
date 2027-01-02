import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AWS_CONNECTOR_AUDIT_ACTIONS,
  AWS_CONNECTOR_AUDIT_GENESIS,
  MAX_AWS_CONNECTOR_AUDIT,
  canonicalJson,
  createAwsConnectorAuditLog,
  createAwsConnectorRegistry,
  formatAwsConnectorAuditJsonl,
  awsConnectorAuditDigest,
  awsConnectorAuditEntryHash,
  verifyAwsConnectorAudit,
  type AwsConnectorAuditEntry,
  type AwsConnectorAuditLog,
} from '../src/index.ts';

const SUBJECT = Object.freeze({
  id: 'lake',
  kind: 's3',
  location: 's3://acme-lake',
  credentialsRef: 'aws://default',
  priority: 100,
  approval: 'none',
  approvalQuorum: null,
  approvalApprovers: null,
  approvalTtlMs: null,
});

function sampleLog(count: number, capacity?: number): readonly AwsConnectorAuditEntry[] {
  let tick = 1000;
  const log = createAwsConnectorAuditLog({
    now: () => {
      tick += 1;
      return tick;
    },
    ...(capacity === undefined ? {} : { capacity }),
  });
  const entries: AwsConnectorAuditEntry[] = [];
  for (let index = 0; index < count; index += 1) {
    entries.push(
      log.append(index === 0 ? 'register' : index === count - 1 ? 'remove' : 'update', {
        ...SUBJECT,
        id: `lake-${index}`,
      }),
    );
  }
  return entries;
}

function hex(char: string): string {
  return char.repeat(64);
}

test('aws connector audit digests and hashes are canonical and field sensitive', () => {
  const first = awsConnectorAuditDigest(SUBJECT);
  const reordered = awsConnectorAuditDigest({
    approvalTtlMs: null,
    approvalApprovers: null,
    approvalQuorum: null,
    approval: 'none',
    priority: 100,
    credentialsRef: 'aws://default',
    location: 's3://acme-lake',
    kind: 's3',
    id: 'lake',
  });
  assert.equal(first, reordered);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.notEqual(first, awsConnectorAuditDigest({ ...SUBJECT, priority: 101 }));
  assert.deepEqual(AWS_CONNECTOR_AUDIT_ACTIONS, ['register', 'update', 'remove']);

  const entry = sampleLog(1)[0]!;
  const { hash: _hash, ...body } = entry;
  assert.equal(awsConnectorAuditEntryHash(body), entry.hash);
  assert.notEqual(
    awsConnectorAuditEntryHash({ ...body, action: 'update' }),
    entry.hash,
  );
  assert.equal(entry.prev, AWS_CONNECTOR_AUDIT_GENESIS);
});

test('aws connector audit verification reports every chain defect', () => {
  const entries = sampleLog(3);
  assert.deepEqual(verifyAwsConnectorAudit([]), {
    valid: true,
    checked: 0,
    head: null,
    anchor: null,
    brokenAt: null,
    reason: null,
  });
  const verified = verifyAwsConnectorAudit(entries);
  assert.deepEqual(verified, {
    valid: true,
    checked: 3,
    head: { seq: 3, hash: entries[2]!.hash },
    anchor: null,
    brokenAt: null,
    reason: null,
  });
  const anchor = { seq: 7, hash: hex('a') };
  const continued = sampleLog(2);
  assert.deepEqual(verifyAwsConnectorAudit([], anchor), {
    valid: true,
    checked: 0,
    head: anchor,
    anchor,
    brokenAt: null,
    reason: null,
  });
  const chained: AwsConnectorAuditEntry[] = [];
  let previousHash = anchor.hash;
  for (const [index, entry] of continued.entries()) {
    const body = {
      seq: 8 + index,
      at: entry.at,
      action: entry.action,
      connectorId: entry.connectorId,
      connectorKind: entry.connectorKind,
      digest: entry.digest,
      prev: previousHash,
    };
    const next = { ...body, hash: awsConnectorAuditEntryHash(body) };
    chained.push(next);
    previousHash = next.hash;
  }
  const chainedVerification = verifyAwsConnectorAudit(chained, anchor);
  assert.equal(chainedVerification.valid, true);
  assert.equal(chainedVerification.anchor, anchor);
  assert.deepEqual(chainedVerification.head, { seq: 9, hash: chained[1]!.hash });

  const gap = [entries[0]!, { ...entries[1]!, seq: 9 }];
  assert.deepEqual(verifyAwsConnectorAudit(gap), {
    valid: false,
    checked: 2,
    head: { seq: entries[0]!.seq, hash: entries[0]!.hash },
    anchor: null,
    brokenAt: 9,
    reason: 'audit sequence gap',
  });
  const badPrev = [entries[0]!, { ...entries[1]!, prev: hex('b') }];
  assert.equal(verifyAwsConnectorAudit(badPrev).reason, 'previous digest mismatch');
  assert.equal(verifyAwsConnectorAudit(badPrev).brokenAt, 2);
  const badHash = [entries[0]!, { ...entries[1]!, hash: hex('c') }];
  assert.equal(verifyAwsConnectorAudit(badHash).reason, 'digest mismatch');
  assert.equal(verifyAwsConnectorAudit(badHash).checked, 2);
});

test('aws connector audit jsonl formatting is one complete entry per line', () => {
  assert.equal(formatAwsConnectorAuditJsonl([]), '');
  const entries = sampleLog(2);
  const text = formatAwsConnectorAuditJsonl(entries);
  assert.equal(text.endsWith('\n'), true);
  assert.equal(text.trimEnd().split('\n').length, 2);
  assert.deepEqual(
    text
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as AwsConnectorAuditEntry),
    entries,
  );
});

test('aws connector audit log appends, filters, pages, trims and verifies', () => {
  let tick = 500;
  const log = createAwsConnectorAuditLog({
    now: () => {
      tick += 1;
      return tick;
    },
    capacity: 2,
  });
  const first = log.append('register', SUBJECT);
  const second = log.append('update', { ...SUBJECT, priority: 200 });
  assert.equal(first.seq, 1);
  assert.equal(first.at, 501);
  assert.equal(second.seq, 2);
  assert.equal(second.prev, first.hash);
  assert.equal(log.page().matched, 2);
  assert.equal(log.page().head?.seq, 2);

  const third = log.append('remove', { ...SUBJECT, priority: 200 });
  assert.equal(third.seq, 3);
  const trimmed = log.page();
  assert.deepEqual(trimmed.entries.map((entry) => entry.seq), [2, 3]);
  assert.deepEqual(trimmed.anchor, { seq: 1, hash: first.hash });
  assert.deepEqual(trimmed.head, { seq: 3, hash: third.hash });
  assert.equal(trimmed.intact, true);
  assert.deepEqual(trimmed.entries.map((entry) => entry.action), ['update', 'remove']);
  assert.equal(log.verify().valid, true);
  assert.equal(log.verify().checked, 2);
  assert.equal(log.verify().anchor?.seq, 1);

  const filteredAction = log.page({ action: 'remove' });
  assert.deepEqual(filteredAction.entries.map((entry) => entry.seq), [3]);
  assert.equal(filteredAction.entries[0]!.connectorId, 'lake');
  const filteredId = log.page({ connectorId: 'lake', after: 1 });
  assert.deepEqual(filteredId.entries.map((entry) => entry.seq), [2, 3]);
  assert.equal(log.page({ connectorId: 'missing' }).matched, 0);
  assert.equal(log.page({ action: 'update' }).entries.length, 1);

  const many = createAwsConnectorAuditLog({
    now: () => 7,
    capacity: 5,
  });
  for (let index = 0; index < 4; index += 1) {
    many.append('register', { ...SUBJECT, id: `item-${index}` });
  }
  const pageOne = many.page({ limit: 2 });
  assert.equal(pageOne.entries.length, 2);
  assert.equal(pageOne.matched, 4);
  assert.equal(pageOne.nextAfter, 2);
  const pageTwo = many.page({ limit: 2, after: 2 });
  assert.equal(pageTwo.entries.length, 2);
  assert.equal(pageTwo.nextAfter, null);
  assert.equal(many.page({ limit: 0 }).entries.length, 4);
  assert.equal(many.page({ limit: 999 }).entries.length, 4);
  assert.equal(many.page({ limit: 1.5 }).entries.length, 4);

  const snapshot = many.snapshot();
  assert.equal(snapshot.intact, true);
  const restored = createAwsConnectorAuditLog({ snapshot, now: () => 8 });
  const next = restored.append('update', SUBJECT);
  assert.equal(next.seq, 5);
  assert.equal(next.at, 8);
  assert.equal(next.prev, snapshot.entries.at(-1)!.hash);
  assert.equal(restored.verify().valid, true);
  assert.equal(createAwsConnectorAuditLog({ capacity: 0 }).page().matched, 0);
  assert.equal(createAwsConnectorAuditLog({ capacity: MAX_AWS_CONNECTOR_AUDIT + 1 }).page().intact, true);
});

test('aws connector audit log anchors append after a fully trimmed prefix', () => {
  const seed = createAwsConnectorAuditLog();
  const entry = seed.append('register', SUBJECT);
  const snapshot: AwsConnectorAuditLog = {
    anchor: { seq: 4, hash: entry.hash },
    entries: [],
    intact: true,
  };
  const restored = createAwsConnectorAuditLog({ snapshot, now: () => 55 });
  const anchorPage = restored.page();
  assert.deepEqual(anchorPage.head, { seq: 4, hash: entry.hash });
  assert.deepEqual(anchorPage.anchor, { seq: 4, hash: entry.hash });
  assert.equal(anchorPage.entries.length, 0);
  const next = restored.append('register', SUBJECT);
  assert.equal(next.seq, 5);
  assert.equal(next.prev, entry.hash);
  assert.equal(restored.verify().valid, true);
});

test('aws connector audit log restores valid snapshots and rejects malformed ones', () => {
  const entries = sampleLog(2);
  const valid = createAwsConnectorAuditLog({
    snapshot: { anchor: null, entries, intact: true },
  });
  assert.equal(valid.verify().valid, true);
  assert.equal(valid.page().matched, 2);

  const brokenCases: unknown[] = [
    null,
    [],
    { anchor: 'bad', entries: [] },
    { anchor: { seq: 0, hash: hex('a') }, entries: [] },
    { anchor: { seq: 1, hash: 'short' }, entries: [] },
    { anchor: null, entries: 'bad' },
    { anchor: null, entries: Array.from({ length: MAX_AWS_CONNECTOR_AUDIT + 1 }, () => entries[0]) },
    { anchor: null, entries: [null] },
    { anchor: null, entries: [{ ...entries[0]!, seq: 0 }] },
    { anchor: null, entries: [{ ...entries[0]!, at: -1 }] },
    { anchor: null, entries: [{ ...entries[0]!, action: 'drop' }] },
    { anchor: null, entries: [{ ...entries[0]!, connectorId: '' }] },
    { anchor: null, entries: [{ ...entries[0]!, connectorKind: '' }] },
    { anchor: null, entries: [{ ...entries[0]!, digest: 'bad' }] },
    { anchor: null, entries: [{ ...entries[0]!, prev: 'bad' }] },
    { anchor: null, entries: [{ ...entries[0]!, hash: 'bad' }] },
  ];
  for (const snapshot of brokenCases) {
    const log = createAwsConnectorAuditLog({ snapshot });
    const page = log.page();
    assert.equal(page.intact, false);
    assert.equal(page.entries.length, 0);
    const verification = log.verify();
    assert.equal(verification.valid, false);
    assert.equal(verification.reason, 'audit log was missing or malformed in the stored snapshot');
    const appended = log.append('register', SUBJECT);
    assert.equal(appended.seq, 1);
    assert.equal(appended.prev, AWS_CONNECTOR_AUDIT_GENESIS);
  }

  const legacy = createAwsConnectorAuditLog({
    snapshot: { anchor: null, entries: [], intact: false },
  });
  assert.equal(legacy.page().intact, false);
  assert.equal(legacy.verify().valid, false);
  assert.equal(legacy.verify().checked, 0);
});

test('aws connector registry records a verifiable audit chain across mutations and restores it', () => {
  let tick = 10;
  const registry = createAwsConnectorRegistry({
    now: () => {
      tick += 1;
      return tick;
    },
  });
  const registered = registry.register({
    id: 'lake',
    kind: 's3',
    location: 's3://acme-lake',
  });
  registry.update('lake', {
    id: 'lake',
    kind: 's3',
    location: 's3://acme-lake-next',
    priority: 150,
  });
  registry.remove('lake');
  const page = registry.audit();
  assert.equal(page.matched, 3);
  assert.deepEqual(page.entries.map((entry) => entry.action), ['register', 'update', 'remove']);
  assert.equal(page.entries[0]!.digest, awsConnectorAuditDigest(registered));
  assert.equal(page.entries[1]!.connectorId, 'lake');
  assert.equal(page.entries[2]!.connectorKind, 's3');
  assert.equal(registry.audit({ action: 'update' }).matched, 1);
  assert.equal(registry.verifyAudit().valid, true);
  assert.equal(registry.verifyAudit().checked, 3);

  const snapshot = registry.snapshot();
  assert.equal(snapshot.schema, 2);
  assert.equal(snapshot.audit.entries.length, 3);
  const restored = createAwsConnectorRegistry({ snapshot, now: () => 40 });
  assert.equal(restored.size(), 0);
  assert.equal(restored.verifyAudit().valid, true);
  restored.register({ id: 'lake', kind: 's3', location: 's3://acme-lake' });
  const continued = restored.audit();
  assert.equal(continued.entries.at(-1)!.seq, 4);
  assert.equal(restored.verifyAudit().valid, true);
  assert.equal(restored.verifyAudit().checked, 4);

  const legacy = createAwsConnectorRegistry({
    snapshot: {
      schema: 1,
      connectors: [{ id: 'lake', kind: 's3', location: 's3://acme-lake' }],
    },
  });
  assert.equal(legacy.size(), 1);
  assert.equal(legacy.verifyAudit().valid, false);
  assert.equal(legacy.verifyAudit().reason, 'audit log was missing or malformed in the stored snapshot');
  assert.equal(legacy.audit().intact, false);
  assert.equal(legacy.audit().entries.length, 0);

  const malformed = createAwsConnectorRegistry({
    snapshot: { schema: 2, connectors: [], audit: 'broken' },
  });
  assert.equal(malformed.audit().intact, false);
  assert.equal(malformed.verifyAudit().valid, false);
});

test('aws audit canonical json handles arrays, primitives and capped registries', () => {
  assert.equal(canonicalJson([1, null, { b: 2, a: 'x' }, ['y']]), '[1,null,{"a":"x","b":2},["y"]]');
  assert.equal(canonicalJson(false), 'false');

  const registry = createAwsConnectorRegistry({ now: () => 500, auditCapacity: 2 });
  registry.register({ id: 'one', kind: 's3', location: 's3://bucket-one' });
  registry.register({ id: 'two', kind: 's3', location: 's3://bucket-two' });
  registry.register({ id: 'three', kind: 's3', location: 's3://bucket-three' });
  const page = registry.audit();
  assert.equal(page.entries.length, 2);
  assert.equal(page.entries[0]!.seq, 2);
  assert.deepEqual(page.anchor, { seq: 1, hash: registry.audit().entries[0]!.prev });
});

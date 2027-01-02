import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DVS_CONNECTOR_AUDIT_ACTIONS,
  DVS_CONNECTOR_AUDIT_GENESIS,
  MAX_DVS_CONNECTOR_AUDIT,
  NovaError,
  canonicalJson,
  createDvsConnectorAuditLog,
  createConnectorRegistry,
  formatDvsConnectorAuditJsonl,
  dvsConnectorAuditDigest,
  dvsConnectorAuditEntryHash,
  verifyDvsConnectorAudit,
  type DvsConnectorAuditEntry,
  type DvsConnectorAuditLog,
} from '../src/index.ts';

const SUBJECT = Object.freeze({
  id: 'lake',
  kind: 'gcs',
  location: 'gs://acme-lake',
  credentialsRef: 'gcp://default',
  priority: 100,
});

function sampleLog(count: number, capacity?: number): readonly DvsConnectorAuditEntry[] {
  let tick = 1000;
  const log = createDvsConnectorAuditLog({
    now: () => {
      tick += 1;
      return tick;
    },
    ...(capacity === undefined ? {} : { capacity }),
  });
  const entries: DvsConnectorAuditEntry[] = [];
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

test('dvs connector audit digests and hashes are canonical and field sensitive', () => {
  const first = dvsConnectorAuditDigest(SUBJECT);
  const reordered = dvsConnectorAuditDigest({
    priority: 100,
    credentialsRef: 'gcp://default',
    location: 'gs://acme-lake',
    kind: 'gcs',
    id: 'lake',
  });
  assert.equal(first, reordered);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.notEqual(first, dvsConnectorAuditDigest({ ...SUBJECT, priority: 101 }));
  assert.deepEqual(DVS_CONNECTOR_AUDIT_ACTIONS, ['register', 'update', 'remove']);

  const entry = sampleLog(1)[0]!;
  const { hash: _hash, ...body } = entry;
  assert.equal(dvsConnectorAuditEntryHash(body), entry.hash);
  assert.notEqual(
    dvsConnectorAuditEntryHash({ ...body, action: 'update' }),
    entry.hash,
  );
  assert.equal(entry.prev, DVS_CONNECTOR_AUDIT_GENESIS);
});

test('dvs connector audit verification reports every chain defect', () => {
  const entries = sampleLog(3);
  assert.deepEqual(verifyDvsConnectorAudit([]), {
    valid: true,
    checked: 0,
    head: null,
    anchor: null,
    brokenAt: null,
    reason: null,
  });
  const verified = verifyDvsConnectorAudit(entries);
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
  assert.deepEqual(verifyDvsConnectorAudit([], anchor), {
    valid: true,
    checked: 0,
    head: anchor,
    anchor,
    brokenAt: null,
    reason: null,
  });
  const chained: DvsConnectorAuditEntry[] = [];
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
    const next = { ...body, hash: dvsConnectorAuditEntryHash(body) };
    chained.push(next);
    previousHash = next.hash;
  }
  const chainedVerification = verifyDvsConnectorAudit(chained, anchor);
  assert.equal(chainedVerification.valid, true);
  assert.equal(chainedVerification.anchor, anchor);
  assert.deepEqual(chainedVerification.head, { seq: 9, hash: chained[1]!.hash });

  const gap = [entries[0]!, { ...entries[1]!, seq: 9 }];
  assert.deepEqual(verifyDvsConnectorAudit(gap), {
    valid: false,
    checked: 2,
    head: { seq: entries[0]!.seq, hash: entries[0]!.hash },
    anchor: null,
    brokenAt: 9,
    reason: 'audit sequence gap',
  });
  const badPrev = [entries[0]!, { ...entries[1]!, prev: hex('b') }];
  assert.equal(verifyDvsConnectorAudit(badPrev).reason, 'previous digest mismatch');
  assert.equal(verifyDvsConnectorAudit(badPrev).brokenAt, 2);
  const badHash = [entries[0]!, { ...entries[1]!, hash: hex('c') }];
  assert.equal(verifyDvsConnectorAudit(badHash).reason, 'digest mismatch');
  assert.equal(verifyDvsConnectorAudit(badHash).checked, 2);
});

test('dvs connector audit jsonl formatting is one complete entry per line', () => {
  assert.equal(formatDvsConnectorAuditJsonl([]), '');
  const entries = sampleLog(2);
  const text = formatDvsConnectorAuditJsonl(entries);
  assert.equal(text.endsWith('\n'), true);
  assert.equal(text.trimEnd().split('\n').length, 2);
  assert.deepEqual(
    text
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as DvsConnectorAuditEntry),
    entries,
  );
});

test('dvs connector audit log appends, filters, pages, trims and verifies', () => {
  let tick = 500;
  const log = createDvsConnectorAuditLog({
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

  const many = createDvsConnectorAuditLog({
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
  const restored = createDvsConnectorAuditLog({ snapshot, now: () => 8 });
  const next = restored.append('update', SUBJECT);
  assert.equal(next.seq, 5);
  assert.equal(next.at, 8);
  assert.equal(next.prev, snapshot.entries.at(-1)!.hash);
  assert.equal(restored.verify().valid, true);
  assert.equal(createDvsConnectorAuditLog({ capacity: 0 }).page().matched, 0);
  assert.equal(createDvsConnectorAuditLog({ capacity: MAX_DVS_CONNECTOR_AUDIT + 1 }).page().intact, true);
});

test('dvs connector audit log anchors append after a fully trimmed prefix', () => {
  const seed = createDvsConnectorAuditLog();
  const entry = seed.append('register', SUBJECT);
  const snapshot: DvsConnectorAuditLog = {
    anchor: { seq: 4, hash: entry.hash },
    entries: [],
    intact: true,
  };
  const restored = createDvsConnectorAuditLog({ snapshot, now: () => 55 });
  const anchorPage = restored.page();
  assert.deepEqual(anchorPage.head, { seq: 4, hash: entry.hash });
  assert.deepEqual(anchorPage.anchor, { seq: 4, hash: entry.hash });
  assert.equal(anchorPage.entries.length, 0);
  const next = restored.append('register', SUBJECT);
  assert.equal(next.seq, 5);
  assert.equal(next.prev, entry.hash);
  assert.equal(restored.verify().valid, true);
});

test('dvs connector audit log restores valid snapshots and rejects malformed ones', () => {
  const entries = sampleLog(2);
  const valid = createDvsConnectorAuditLog({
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
    { anchor: null, entries: Array.from({ length: MAX_DVS_CONNECTOR_AUDIT + 1 }, () => entries[0]) },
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
    const log = createDvsConnectorAuditLog({ snapshot });
    const page = log.page();
    assert.equal(page.intact, false);
    assert.equal(page.entries.length, 0);
    const verification = log.verify();
    assert.equal(verification.valid, false);
    assert.equal(verification.reason, 'audit log was missing or malformed in the stored snapshot');
    const appended = log.append('register', SUBJECT);
    assert.equal(appended.seq, 1);
    assert.equal(appended.prev, DVS_CONNECTOR_AUDIT_GENESIS);
  }

  const legacy = createDvsConnectorAuditLog({
    snapshot: { anchor: null, entries: [], intact: false },
  });
  assert.equal(legacy.page().intact, false);
  assert.equal(legacy.verify().valid, false);
  assert.equal(legacy.verify().checked, 0);
});

test('dvs connector registry records a verifiable audit chain across mutations and restores it', () => {
  let tick = 10;
  const changes: unknown[] = [];
  const registry = createConnectorRegistry({
    now: () => {
      tick += 1;
      return tick;
    },
    onChange: (snapshot) => changes.push(snapshot),
  });
  const registered = registry.register({
    id: 'lake',
    kind: 'gcp-gcs',
    location: 'gs://acme-lake',
  });
  registry.update('lake', {
    id: 'lake',
    kind: 'gcp-gcs',
    location: 'gs://acme-lake/next/',
    priority: 150,
  });
  registry.remove('lake');
  const page = registry.audit();
  assert.equal(page.matched, 3);
  assert.deepEqual(page.entries.map((entry) => entry.action), ['register', 'update', 'remove']);
  assert.equal(page.entries[0]!.digest, dvsConnectorAuditDigest(registered));
  assert.equal(page.entries[1]!.connectorId, 'lake');
  assert.equal(page.entries[2]!.connectorKind, 'gcp-gcs');
  assert.equal(registry.audit({ action: 'update' }).matched, 1);
  assert.equal(registry.verifyAudit().valid, true);
  assert.equal(registry.verifyAudit().checked, 3);
  assert.equal(changes.length, 3);

  const snapshot = registry.snapshot();
  assert.equal(snapshot.schema, 1);
  assert.equal(snapshot.frozen, false);
  assert.deepEqual(snapshot.connectors, []);
  assert.equal(snapshot.audit.entries.length, 3);
  const restored = createConnectorRegistry({ snapshot, now: () => 40 });
  assert.equal(restored.list(undefined).length, 0);
  assert.equal(restored.verifyAudit().valid, true);
  restored.register({ id: 'lake', kind: 'gcp-gcs', location: 'gs://acme-lake' });
  const continued = restored.audit();
  assert.equal(continued.entries.at(-1)!.seq, 4);
  assert.equal(restored.verifyAudit().valid, true);
  assert.equal(restored.verifyAudit().checked, 4);
  assert.equal(restored.snapshot().frozen, false);

  const frozenRegistry = createConnectorRegistry({ now: () => 70 });
  frozenRegistry.register({ id: 'pg', kind: 'postgres', location: 'pg://a', priority: 100 });
  frozenRegistry.resolve('postgres');
  const frozenSnapshot = frozenRegistry.snapshot();
  assert.equal(frozenSnapshot.frozen, true);
  assert.equal(frozenSnapshot.connectors.length, 1);
  const thawed = createConnectorRegistry({ snapshot: frozenSnapshot });
  assert.equal(thawed.list(undefined).length, 1);
  assert.equal(thawed.verifyAudit().valid, true);
  assert.throws(
    () => thawed.register({ id: 'late', kind: 'postgres', location: 'pg://late' }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_REGISTRY_FROZEN',
  );

  const malformed = createConnectorRegistry({
    snapshot: {
      schema: 1,
      frozen: 'yes',
      connectors: [
        { id: 'pg', kind: 'postgres', location: 'pg://a' },
        null,
        { id: 'pg', kind: 'postgres', location: 'pg://b' },
      ],
      audit: 'broken',
    },
  });
  assert.equal(malformed.list(undefined).length, 1);
  assert.equal(malformed.audit().intact, false);
  assert.equal(malformed.verifyAudit().valid, false);
  assert.equal(malformed.snapshot().frozen, false);
  const empty = createConnectorRegistry({ snapshot: { schema: 2, connectors: [] } });
  assert.equal(empty.list(undefined).length, 0);
  assert.equal(empty.audit().intact, true);
});

test('dvs audit canonical json handles arrays, primitives and capped registries', () => {
  assert.equal(canonicalJson([1, null, { b: 2, a: 'x' }, ['y']]), '[1,null,{"a":"x","b":2},["y"]]');
  assert.equal(canonicalJson(true), 'true');

  const registry = createConnectorRegistry({ now: () => 600, auditCapacity: 2 });
  registry.register({ id: 'one', kind: 'postgres', location: 'pg://one' });
  registry.register({ id: 'two', kind: 'postgres', location: 'pg://two' });
  registry.register({ id: 'three', kind: 'postgres', location: 'pg://three' });
  const page = registry.audit();
  assert.equal(page.entries.length, 2);
  assert.equal(page.entries[0]!.seq, 2);
  assert.deepEqual(page.anchor, { seq: 1, hash: registry.audit().entries[0]!.prev });
});

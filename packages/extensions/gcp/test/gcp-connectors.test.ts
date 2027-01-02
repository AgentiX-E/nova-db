import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_GCP_CONNECTOR_PRIORITY,
  DEFAULT_GCP_CREDENTIALS_REF,
  GCP_CONNECTOR_SNAPSHOT_SCHEMA,
  MAX_GCP_CONNECTORS,
  NovaError,
  createGcpConnectorRegistry,
  isGCPErrorCode,
  parseGcpConnectorLocation,
  parseGcpConnectorRegistration,
  parseGcpConnectorResolve,
  parseGcpConnectorSnapshot,
  type GcpConnectorSnapshot,
} from '../src/index.ts';

test('gcp connector locations follow one closed grammar per kind', () => {
  assert.deepEqual(parseGcpConnectorLocation('pubsub', 'pubsub://acme-analytics/orders-events'), {
    kind: 'pubsub',
    project: 'acme-analytics',
    topic: 'orders-events',
  });
  assert.deepEqual(
    parseGcpConnectorLocation('bigquery', 'bigquery://acme-analytics/analytics/order_events'),
    {
      kind: 'bigquery',
      project: 'acme-analytics',
      dataset: 'analytics',
      table: 'order_events',
    },
  );
  assert.deepEqual(parseGcpConnectorLocation('gcs', 'gs://acme-lake'), {
    kind: 'gcs',
    bucket: 'acme-lake',
    prefix: null,
  });
  assert.deepEqual(parseGcpConnectorLocation('gcs', 'gs://acme-lake/events/2027/'), {
    kind: 'gcs',
    bucket: 'acme-lake',
    prefix: 'events/2027/',
  });

  const badLocation = (kind: 'pubsub' | 'bigquery' | 'gcs', location: string): void => {
    assert.throws(
      () => parseGcpConnectorLocation(kind, location),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_GCP_BAD_CONNECTORS' &&
        error.status === 422,
      `${kind} ${location}`,
    );
  };
  badLocation('gcs', '');
  badLocation('gcs', 7 as unknown as string);
  badLocation('pubsub', 'pubsub://acme-analytics');
  badLocation('pubsub', 'pubsub://acme-analytics/orders/extra');
  badLocation('pubsub', 'pubsub://bad/topic-name');
  badLocation('pubsub', 'pubsub://acme-analytics/x');
  assert.deepEqual(parseGcpConnectorLocation('pubsub', 'pubsub://acme-analytics/orders.v1+eu'), {
    kind: 'pubsub',
    project: 'acme-analytics',
    topic: 'orders.v1+eu',
  });
  badLocation('bigquery', 'bigquery://acme-analytics/analytics');
  badLocation('bigquery', 'bigquery://acme-analytics/analytics/orders/extra');
  badLocation('bigquery', 'bigquery://bad/analytics/orders');
  badLocation('bigquery', 'bigquery://acme-analytics/1bad/orders');
  badLocation('bigquery', 'bigquery://acme-analytics/analytics/bad-name');
  badLocation('gcs', 's3://acme-lake');
  badLocation('gcs', 'gs://ab');
  badLocation('gcs', 'gs://acme-lake/bad prefix');
  assert.deepEqual(parseGcpConnectorLocation('gcs', 'gs://acme-lake/a/b-c_d.e'), {
    kind: 'gcs',
    bucket: 'acme-lake',
    prefix: 'a/b-c_d.e',
  });
});

test('gcp connector registrations validate fields, refs and priorities', () => {
  assert.deepEqual(
    parseGcpConnectorRegistration({ id: 'lake', kind: 'gcs', location: 'gs://acme-lake' }),
    {
      id: 'lake',
      kind: 'gcs',
      location: 'gs://acme-lake',
      credentialsRef: DEFAULT_GCP_CREDENTIALS_REF,
      priority: DEFAULT_GCP_CONNECTOR_PRIORITY,
    },
  );
  const full = parseGcpConnectorRegistration({
    id: 'events',
    kind: 'pubsub',
    location: 'pubsub://acme-analytics/orders-events',
    credentialsRef: 'gcp://prod',
    priority: 250,
  });
  assert.equal(full.credentialsRef, 'gcp://prod');
  assert.equal(full.priority, 250);

  const base = { id: 'lake', kind: 'gcs', location: 'gs://acme-lake' };
  const rejects = (body: unknown): void => {
    assert.throws(
      () => parseGcpConnectorRegistration(body),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_GCP_BAD_CONNECTORS',
    );
  };
  rejects(null);
  rejects([]);
  rejects({ ...base, extra: true });
  rejects({ kind: 'gcs', location: 'gs://acme-lake' });
  rejects({ id: ' ', kind: 'gcs', location: 'gs://acme-lake' });
  rejects({ id: 'Bad', kind: 'gcs', location: 'gs://acme-lake' });
  rejects({ id: 'lake', kind: 'gcs' });
  rejects({ id: 'lake', kind: 'oracle', location: 'gs://acme-lake' });
  rejects({ ...base, location: 'gs://ab' });
  rejects({ ...base, credentialsRef: 7 });
  rejects({ ...base, credentialsRef: 'aws://default' });
  rejects({ ...base, priority: 'high' });
  rejects({ ...base, priority: 1.5 });
  rejects({ ...base, priority: -1 });
  rejects({ ...base, priority: 1001 });
});

test('gcp connector resolve requests declare only a non-empty kind', () => {
  assert.equal(parseGcpConnectorResolve({ kind: 'gcs' }), 'gcs');
  const rejects = (body: unknown): void => {
    assert.throws(
      () => parseGcpConnectorResolve(body),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_GCP_BAD_CONNECTORS',
    );
  };
  rejects(null);
  rejects('gcs');
  rejects({ kind: 'gcs', extra: true });
  rejects({});
  rejects({ kind: 7 });
  rejects({ kind: '  ' });
});

test('gcp connector registry registers, lists, resolves and enforces limits', () => {
  const changes: GcpConnectorSnapshot[] = [];
  const registry = createGcpConnectorRegistry({ onChange: (snapshot) => changes.push(snapshot) });
  assert.equal(registry.size(), 0);
  assert.deepEqual(registry.list(), []);
  registry.register({ id: 'bq-main', kind: 'bigquery', location: 'bigquery://acme-analytics/analytics/orders' });
  registry.register({ id: 'gcs-b', kind: 'gcs', location: 'gs://acme-lake' });
  registry.register({ id: 'gcs-a', kind: 'gcs', location: 'gs://acme-lake', priority: 200 });
  registry.register({ id: 'gcs-c', kind: 'gcs', location: 'gs://acme-lake', priority: 150 });
  registry.register({ id: 'ps', kind: 'pubsub', location: 'pubsub://acme-analytics/orders-events' });
  assert.equal(registry.size(), 5);
  assert.equal(changes.length, 5);
  const snapshot = registry.snapshot();
  assert.equal(snapshot.schema, GCP_CONNECTOR_SNAPSHOT_SCHEMA);
  assert.deepEqual(changes.at(-1), snapshot);

  const listed = registry.list();
  assert.deepEqual(
    listed.map((entry) => entry.id),
    ['bq-main', 'gcs-a', 'gcs-c', 'gcs-b', 'ps'],
  );
  assert.deepEqual([...listed[0]!.capabilities], ['batch-read', 'batch-write']);
  assert.deepEqual([...listed[4]!.capabilities], ['stream', 'batch-read', 'batch-write']);
  assert.deepEqual(registry.get('gcs-a').capabilities, ['batch-read', 'batch-write']);
  assert.deepEqual(registry.resolve('gcs'), {
    selected: 'gcs-a',
    reason: 'priority=200',
    candidates: ['gcs-a', 'gcs-c', 'gcs-b'],
  });
  assert.deepEqual(registry.resolve('bigquery'), {
    selected: 'bq-main',
    reason: 'priority=100',
    candidates: ['bq-main'],
  });
  assert.throws(
    () => registry.resolve('gcs2'),
    (error: unknown) => error instanceof NovaError && error.code === 'E_CONNECTOR_KIND_UNKNOWN',
  );
  assert.throws(
    () => registry.resolve(''),
    (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_BAD_CONNECTORS',
  );
  assert.throws(
    () => registry.resolve(7 as unknown as string),
    (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_BAD_CONNECTORS',
  );
  const tied = createGcpConnectorRegistry();
  tied.register({ id: 'gcs-d', kind: 'gcs', location: 'gs://acme-lake', priority: 50 });
  tied.register({ id: 'gcs-a', kind: 'gcs', location: 'gs://acme-lake', priority: 50 });
  tied.register({ id: 'gcs-c', kind: 'gcs', location: 'gs://acme-lake', priority: 50 });
  tied.register({ id: 'gcs-b', kind: 'gcs', location: 'gs://acme-lake', priority: 50 });
  assert.deepEqual(
    tied.list().map((entry) => entry.id),
    ['gcs-a', 'gcs-b', 'gcs-c', 'gcs-d'],
  );
  assert.throws(
    () => tied.resolve('gcs'),
    (error: unknown) => error instanceof NovaError && error.code === 'E_TIE_BROKEN',
  );
  assert.throws(
    () => registry.register({ id: 'gcs-a', kind: 'gcs', location: 'gs://acme-lake' }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_CONNECTOR_CONFLICT',
  );
  assert.throws(
    () => registry.get('missing'),
    (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_CONNECTOR_NOT_FOUND',
  );
  const updated = registry.update('gcs-b', {
    id: 'gcs-b',
    kind: 'gcs',
    location: 'gs://acme-lake/next/',
    priority: 300,
  });
  assert.equal(updated.location, 'gs://acme-lake/next/');
  assert.equal(updated.priority, 300);
  assert.equal(registry.get('gcs-b').priority, 300);
  assert.equal(changes.length, 6);
  assert.deepEqual(changes[5]!.connectors.find((entry) => entry.id === 'gcs-b'), updated);
  assert.throws(
    () => registry.update('missing', { kind: 'gcs', location: 'gs://acme-lake' }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_CONNECTOR_NOT_FOUND',
  );
  assert.throws(
    () => registry.update('gcs-b', { id: 'other', kind: 'gcs', location: 'gs://acme-lake' }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_BAD_CONNECTORS',
  );
  assert.throws(
    () => registry.update('gcs-b', 'nope'),
    (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_BAD_CONNECTORS',
  );
  const removed = registry.remove('gcs-c');
  assert.equal(removed.id, 'gcs-c');
  assert.equal(registry.size(), 4);
  assert.equal(changes.length, 7);
  assert.deepEqual(changes[6]!.connectors.map((entry) => entry.id), ['bq-main', 'gcs-b', 'gcs-a', 'ps']);
  assert.throws(
    () => registry.remove('gcs-c'),
    (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_CONNECTOR_NOT_FOUND',
  );

  const full = createGcpConnectorRegistry();
  for (let index = 0; index < MAX_GCP_CONNECTORS; index += 1) {
    full.register({ id: `gcs-${index}`, kind: 'gcs', location: 'gs://acme-lake' });
  }
  assert.equal(full.size(), MAX_GCP_CONNECTORS);
  assert.throws(
    () =>
      full.register({ id: 'overflow', kind: 'gcs', location: 'gs://acme-lake' }),
    (error: unknown) =>
      error instanceof NovaError && error.code === 'E_GCP_CONNECTORS_LIMIT' && error.status === 409,
  );
});

test('gcp connector snapshots restore valid entries and skip malformed ones', () => {
  assert.deepEqual(parseGcpConnectorSnapshot(null), []);
  assert.deepEqual(parseGcpConnectorSnapshot({ schema: 2, connectors: [] }), []);
  assert.deepEqual(parseGcpConnectorSnapshot({ schema: 1, connectors: 'nope' }), []);
  const valid = { id: 'lake', kind: 'gcs', location: 'gs://acme-lake' };
  const restored = parseGcpConnectorSnapshot({
    schema: 1,
    connectors: [valid, null, { id: 'bad', kind: 'oracle', location: 'gs://x' }, valid],
  });
  assert.equal(restored.length, 1);
  assert.equal(restored[0]!.id, 'lake');

  const oversized = parseGcpConnectorSnapshot({
    schema: 1,
    connectors: Array.from({ length: MAX_GCP_CONNECTORS + 4 }, (_, index) => ({
      id: `gcs-${index}`,
      kind: 'gcs',
      location: 'gs://acme-lake',
    })),
  });
  assert.equal(oversized.length, MAX_GCP_CONNECTORS);

  const registry = createGcpConnectorRegistry({
    snapshot: {
      schema: 1,
      connectors: [
        { ...valid, credentialsRef: 'gcp://prod', priority: 400 },
        { id: 'bq', kind: 'bigquery', location: 'bigquery://acme-analytics/analytics/orders' },
      ],
    },
  });
  assert.equal(registry.size(), 2);
  assert.equal(registry.get('lake').priority, 400);
  assert.equal(registry.get('bq').kind, 'bigquery');
});

test('gcp error catalogue covers connector codes and honours unknown codes', () => {
  const expected: ReadonlyArray<readonly [string, number, boolean]> = [
    ['E_GCP_BAD_CONNECTORS', 422, false],
    ['E_GCP_CONNECTOR_CONFLICT', 409, false],
    ['E_GCP_CONNECTOR_NOT_FOUND', 404, false],
    ['E_GCP_CONNECTORS_LIMIT', 409, false],
    ['E_GCP_BAD_QUERY', 422, false],
    ['E_GCP_CONNECTOR_FAILED', 502, true],
    ['E_CONNECTOR_KIND_UNKNOWN', 404, false],
    ['E_TIE_BROKEN', 409, false],
  ];
  for (const [code, status, retryable] of expected) {
    assert.equal(isGCPErrorCode(code), true, code);
    const problem = new NovaError(code, 'detail', { field: 'x' }).toProblem();
    assert.equal(problem.code, code);
    assert.equal(problem.status, status, code);
    assert.equal(problem.retryable, retryable, code);
    assert.equal(problem.engineWriteDelta, 0);
    assert.equal(problem.detail, 'detail');
    assert.deepEqual(problem.context, { field: 'x' });
  }
});

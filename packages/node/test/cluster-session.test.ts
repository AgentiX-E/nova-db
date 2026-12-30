import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  CausalWatermark,
  ClusterClock,
  parseClusterClockStamp,
  type ClusterClockOptions,
  type ClusterClockStamp,
} from '../src/http/cluster-clock.ts';
import {
  CLUSTER_SESSIONS_FILE,
  CLUSTER_SESSIONS_SCHEMA,
  CLUSTER_SESSION_ADVANCE_BODY_KEYS,
  CLUSTER_SESSION_AWAIT_BODY_KEYS,
  CLUSTER_SESSION_CREATE_BODY_KEYS,
  CLUSTER_SESSION_ID_PATTERN,
  CLUSTER_SESSION_MAX_TOKEN_LENGTH,
  CLUSTER_SESSION_OPTION_KEYS,
  CLUSTER_SESSION_TOKEN_AWAIT_BODY_KEYS,
  CLUSTER_SESSION_TOKEN_PREFIX,
  ClusterSessionLedger,
  DEFAULT_CLUSTER_SESSION_CAPACITY,
  DEFAULT_CLUSTER_SESSION_TTL_MS,
  MAX_CLUSTER_SESSION_CAPACITY,
  MAX_CLUSTER_SESSION_TTL_MS,
  MIN_CLUSTER_SESSION_CAPACITY,
  MIN_CLUSTER_SESSION_TTL_MS,
  formatClusterSessionToken,
  parseClusterSessionAdvanceBody,
  parseClusterSessionAwaitBody,
  parseClusterSessionCreateBody,
  parseClusterSessionId,
  parseClusterSessionOptions,
  parseClusterSessionToken,
  parseClusterSessionTokenAwaitBody,
  type ClusterSessionOptions,
} from '../src/http/cluster-session.ts';

const BASE_MS = Date.parse('2026-12-30T00:00:00.000Z');

interface HttpResult {
  status: number;
  headers: Headers;
  json: Record<string, unknown> | null;
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<HttpResult> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    json: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : null,
  };
}

function resultsOf(result: HttpResult): Record<string, unknown> {
  assert.ok(result.json !== null);
  const results = result.json['results'];
  assert.ok(typeof results === 'object' && results !== null && !Array.isArray(results));
  return results as Record<string, unknown>;
}

function assertOk(result: HttpResult): HttpResult {
  assert.equal(result.status, 200, JSON.stringify(result.json));
  return result;
}

function assertProblem(result: HttpResult, status: number, code: string): void {
  assert.equal(result.status, status, JSON.stringify(result.json));
  assert.match(result.headers.get('content-type') ?? '', /^application\/problem\+json/);
  assert.ok(result.json !== null);
  assert.equal(result.json['code'], code);
}

function expectConfigError(fn: () => unknown, path: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof ConfigError);
    assert.equal(error.path, path, error.message);
    return true;
  });
}

function assertValidation(fn: () => unknown, pattern?: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof NovaError);
    assert.equal(error.code, 'E_VALIDATION_FAILED');
    if (pattern !== undefined) assert.match(error.message, pattern);
    return true;
  });
}

function stampOf(text: string): ClusterClockStamp {
  const parsed = parseClusterClockStamp(text);
  assert.ok(parsed !== null, `expected a valid stamp ${text}`);
  return parsed;
}

interface Fixture {
  readonly clock: ClusterClock;
  readonly watermark: CausalWatermark;
  readonly stateFile: string;
}

function makeFixture(root: string, nodeId = 'node-a'): Fixture {
  const now = (): number => BASE_MS;
  const clock = new ClusterClock({ nodeId, stateFile: null, now });
  const watermark = new CausalWatermark({ clock, stateFile: null });
  return { clock, watermark, stateFile: join(root, CLUSTER_SESSIONS_FILE) };
}

function writeSessionDocument(root: string, nodeId: string, document: unknown): string {
  const file = join(root, CLUSTER_SESSIONS_FILE);
  writeFileSync(file, typeof document === 'string' ? document : `${JSON.stringify(document)}\n`);
  return file;
}

test('cluster session parsers enforce closed contracts for options, bodies and tokens', () => {
  assert.equal(CLUSTER_SESSIONS_FILE, 'cluster-sessions.json');
  assert.equal(CLUSTER_SESSIONS_SCHEMA, 1);
  assert.deepEqual([...CLUSTER_SESSION_OPTION_KEYS].sort(), [
    'capacity',
    'now',
    'stateFile',
    'ttlMs',
  ]);
  assert.deepEqual([...CLUSTER_SESSION_CREATE_BODY_KEYS], ['ttlMs']);
  assert.deepEqual([...CLUSTER_SESSION_ADVANCE_BODY_KEYS], ['stamp']);
  assert.deepEqual([...CLUSTER_SESSION_AWAIT_BODY_KEYS], ['timeoutMs']);
  assert.deepEqual([...CLUSTER_SESSION_TOKEN_AWAIT_BODY_KEYS].sort(), ['timeoutMs', 'token']);
  assert.equal(CLUSTER_SESSION_TOKEN_PREFIX, 'cs1:');
  assert.equal(CLUSTER_SESSION_MAX_TOKEN_LENGTH, 256);
  assert.equal(DEFAULT_CLUSTER_SESSION_CAPACITY, 64);
  assert.equal(MIN_CLUSTER_SESSION_CAPACITY, 1);
  assert.equal(MAX_CLUSTER_SESSION_CAPACITY, 1_024);
  assert.equal(DEFAULT_CLUSTER_SESSION_TTL_MS, 300_000);
  assert.equal(MIN_CLUSTER_SESSION_TTL_MS, 1_000);
  assert.equal(MAX_CLUSTER_SESSION_TTL_MS, 86_400_000);
  assert.ok(CLUSTER_SESSION_ID_PATTERN.test('s1'));
  assert.ok(CLUSTER_SESSION_ID_PATTERN.test('s1234567890123456'));

  assert.equal(parseClusterSessionOptions(undefined), null);
  assert.equal(parseClusterSessionOptions(null), null);
  const defaults = parseClusterSessionOptions({});
  assert.ok(defaults !== null);
  assert.ok(Object.isFrozen(defaults));
  assert.equal(defaults.stateFile, null);
  assert.equal(defaults.capacity, DEFAULT_CLUSTER_SESSION_CAPACITY);
  assert.equal(defaults.ttlMs, DEFAULT_CLUSTER_SESSION_TTL_MS);
  assert.equal(defaults.now, null);
  const customNow = (): number => 7;
  const custom = parseClusterSessionOptions({
    stateFile: '/tmp/sessions.json',
    capacity: 12,
    ttlMs: 5_000,
    now: customNow,
  });
  assert.ok(custom !== null);
  assert.equal(custom.stateFile, '/tmp/sessions.json');
  assert.equal(custom.capacity, 12);
  assert.equal(custom.ttlMs, 5_000);
  assert.equal(custom.now, customNow);
  const nullNow = parseClusterSessionOptions({ stateFile: null, now: null });
  assert.ok(nullNow !== null);
  assert.equal(nullNow.stateFile, null);
  assert.equal(nullNow.now, null);

  expectConfigError(() => parseClusterSessionOptions('x'), 'clusterSessions');
  expectConfigError(() => parseClusterSessionOptions([]), 'clusterSessions');
  expectConfigError(
    () => parseClusterSessionOptions({ extra: true }),
    'clusterSessions.extra',
  );
  expectConfigError(
    () => parseClusterSessionOptions({ stateFile: '' }),
    'clusterSessions.stateFile',
  );
  expectConfigError(
    () => parseClusterSessionOptions({ stateFile: 5 }),
    'clusterSessions.stateFile',
  );
  for (const capacity of [0, 1.5, '2', MAX_CLUSTER_SESSION_CAPACITY + 1]) {
    expectConfigError(
      () => parseClusterSessionOptions({ capacity }),
      'clusterSessions.capacity',
    );
  }
  for (const ttlMs of [MIN_CLUSTER_SESSION_TTL_MS - 1, 2.5, '3', MAX_CLUSTER_SESSION_TTL_MS + 1]) {
    expectConfigError(() => parseClusterSessionOptions({ ttlMs }), 'clusterSessions.ttlMs');
  }
  expectConfigError(() => parseClusterSessionOptions({ now: 5 }), 'clusterSessions.now');

  assert.deepEqual({ ...parseClusterSessionCreateBody({}) }, { ttlMs: null });
  assert.deepEqual({ ...parseClusterSessionCreateBody({ ttlMs: 1_000 }) }, { ttlMs: 1_000 });
  for (const body of [null, [], 'x']) {
    assertValidation(() => parseClusterSessionCreateBody(body), /JSON object/);
  }
  assertValidation(() => parseClusterSessionCreateBody({ extra: 1 }), /not a supported field/);
  for (const ttlMs of [999, 1.5, '1000', MAX_CLUSTER_SESSION_TTL_MS + 1]) {
    assertValidation(() => parseClusterSessionCreateBody({ ttlMs }), /body\.ttlMs/);
  }

  const advanceStamp = parseClusterSessionAdvanceBody({ stamp: '1000-0-node-a' });
  assert.deepEqual(advanceStamp, { wallMs: 1000, counter: 0, nodeId: 'node-a' });
  assertValidation(() => parseClusterSessionAdvanceBody(null), /JSON object/);
  assertValidation(
    () => parseClusterSessionAdvanceBody({ stamp: '1000-0-node-a', extra: 1 }),
    /not a supported field/,
  );
  assertValidation(() => parseClusterSessionAdvanceBody({ stamp: 5 }), /body\.stamp/);
  assertValidation(() => parseClusterSessionAdvanceBody({ stamp: 'bad' }), /body\.stamp/);

  assert.deepEqual({ ...parseClusterSessionAwaitBody({}) }, { timeoutMs: 5_000 });
  assert.deepEqual({ ...parseClusterSessionAwaitBody({ timeoutMs: 0 }) }, { timeoutMs: 0 });
  for (const timeoutMs of [-1, 60_001, 1.5, '10']) {
    assertValidation(() => parseClusterSessionAwaitBody({ timeoutMs }), /body\.timeoutMs/);
  }
  assertValidation(() => parseClusterSessionAwaitBody([]), /JSON object/);
  assertValidation(
    () => parseClusterSessionAwaitBody({ timeoutMs: 1, extra: 1 }),
    /not a supported field/,
  );

  const tokenRequest = parseClusterSessionTokenAwaitBody({
    token: 'cs1:s2:1000-3-node-a',
    timeoutMs: 25,
  });
  assert.equal(tokenRequest.token, 'cs1:s2:1000-3-node-a');
  assert.equal(tokenRequest.id, 's2');
  assert.deepEqual(tokenRequest.stamp, { wallMs: 1000, counter: 3, nodeId: 'node-a' });
  assert.equal(tokenRequest.timeoutMs, 25);
  assert.equal(parseClusterSessionTokenAwaitBody({ token: 'cs1:s2:1000-3-node-a' }).timeoutMs, 5_000);
  assertValidation(() => parseClusterSessionTokenAwaitBody(null), /JSON object/);
  assertValidation(
    () => parseClusterSessionTokenAwaitBody({ token: 'cs1:s2:1000-3-node-a', extra: 1 }),
    /not a supported field/,
  );
  assertValidation(() => parseClusterSessionTokenAwaitBody({ token: 7 }), /body\.token/);
  assertValidation(() => parseClusterSessionTokenAwaitBody({ token: 'cs1:s0:1000-3-node-a' }), /body\.token/);
  assertValidation(
    () => parseClusterSessionTokenAwaitBody({ token: 'cs1:s2:1000-3-node-a', timeoutMs: -5 }),
    /body\.timeoutMs/,
  );

  assert.equal(parseClusterSessionId('s1'), 's1');
  for (const bad of ['', 's0', 's01', 'x1', 's', 's12345678901234567']) {
    assertValidation(() => parseClusterSessionId(bad), /session id/);
  }

  const formatted = formatClusterSessionToken('s4', stampOf('1735603200000-9-node-a'));
  assert.equal(formatted, 'cs1:s4:1735603200000-9-node-a');
  const parsed = parseClusterSessionToken(formatted);
  assert.ok(parsed !== null);
  assert.ok(Object.isFrozen(parsed));
  assert.equal(parsed.id, 's4');
  assert.deepEqual(parsed.stamp, { wallMs: 1735603200000, counter: 9, nodeId: 'node-a' });
  for (const bad of [
    '',
    'cs2:s1:1000-0-node-a',
    'cs1:',
    'cs1:s1',
    'cs1:s1:',
    'cs1:s0:1000-0-node-a',
    'cs1:s01:1000-0-node-a',
    'cs1:s1:bad',
    'cs1:s1:1000-0-node-a:extra',
    `cs1:s1:1000-0-node-a${' '.repeat(CLUSTER_SESSION_MAX_TOKEN_LENGTH)}`,
  ]) {
    assert.equal(parseClusterSessionToken(bad), null, bad);
  }
  assert.equal(parseClusterSessionToken(42 as unknown as string), null);
});

test('cluster session ledger creates, advances, awaits, lists and survives restarts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-cluster-session-'));
  try {
    const fixture = makeFixture(root);
    let sessionNow = BASE_MS;
    const ledger = new ClusterSessionLedger({
      clock: fixture.clock,
      watermark: fixture.watermark,
      stateFile: fixture.stateFile,
      capacity: 4,
      ttlMs: 5_000,
      now: () => sessionNow,
    });

    const first = ledger.create();
    assert.ok(Object.isFrozen(first));
    assert.equal(first.id, 's1');
    assert.equal(first.nodeId, 'node-a');
    assert.equal(first.floor, `${BASE_MS}-1-node-a`);
    assert.equal(first.token, `cs1:s1:${BASE_MS}-1-node-a`);
    assert.equal(first.createdAt, new Date(BASE_MS).toISOString());
    assert.equal(first.updatedAt, new Date(BASE_MS).toISOString());
    assert.equal(first.expiresAt, new Date(BASE_MS + 5_000).toISOString());

    const doc = JSON.parse(readFileSync(fixture.stateFile, 'utf8')) as Record<string, unknown>;
    assert.equal(doc['schema'], CLUSTER_SESSIONS_SCHEMA);
    assert.equal(doc['nodeId'], 'node-a');
    assert.equal(doc['nextId'], 2);
    const stored = doc['sessions'] as Record<string, unknown>[];
    assert.equal(stored.length, 1);
    assert.deepEqual(stored[0], {
      id: 's1',
      floor: `${BASE_MS}-1-node-a`,
      createdAt: BASE_MS,
      updatedAt: BASE_MS,
      expiresAt: BASE_MS + 5_000,
    });

    assert.deepEqual(ledger.get('s1'), first);
    assert.equal(ledger.get('s2'), null);
    assertValidation(() => ledger.get('bad'), /session id/);

    const tied = ledger.create(2_000);
    assert.equal(tied.id, 's2');
    assert.equal(tied.expiresAt, new Date(BASE_MS + 2_000).toISOString());
    assert.deepEqual(
      ledger.list().map((session) => session.id),
      ['s2', 's1'],
    );
    assert.ok(Object.isFrozen(ledger.list()));

    sessionNow = BASE_MS + 10;
    const third = ledger.create();
    assert.equal(third.id, 's3');
    assert.equal(third.createdAt, new Date(BASE_MS + 10).toISOString());
    assert.deepEqual(
      ledger.list().map((session) => session.id),
      ['s3', 's2', 's1'],
    );

    // Advance raises the floor and rewrites the document; lower stamps are no-ops.
    const target = stampOf(`${BASE_MS}-7-node-b`);
    const before = readFileSync(fixture.stateFile, 'utf8');
    const unchanged = ledger.advance('s1', stampOf(first.floor));
    assert.equal(unchanged.floor, first.floor);
    assert.equal(unchanged.updatedAt, first.updatedAt);
    assert.equal(readFileSync(fixture.stateFile, 'utf8'), before);
    const raised = ledger.advance('s1', target);
    assert.equal(raised.floor, `${BASE_MS}-7-node-b`);
    assert.equal(raised.updatedAt, new Date(sessionNow).toISOString());
    assert.equal(raised.createdAt, first.createdAt);
    assert.equal(raised.token, `cs1:s1:${BASE_MS}-7-node-b`);
    assertValidation(() => ledger.advance('s1', { wallMs: -1 } as unknown as ClusterClockStamp), /stamp/);
    assertValidation(() => ledger.advance('bad', target), /session id/);

    // Awaiting s1 now targets the peer stamp and times out until the peer is observed.
    const notReached = await ledger.await('s1', 0);
    assert.equal(notReached.session.floor, raised.floor);
    assert.equal(notReached.wait.reached, false);
    assert.equal(notReached.wait.watermark, `${BASE_MS}-3-node-a`);
    fixture.watermark.observePeer('node-b', target);
    const reached = await ledger.await('s1');
    assert.equal(reached.wait.reached, true);
    assert.equal(reached.wait.watermark, `${BASE_MS}-7-node-b`);

    const tokenAwait = await ledger.awaitToken(first.token, 0);
    assert.equal(tokenAwait.id, 's1');
    assert.equal(tokenAwait.nodeId, 'node-a');
    assert.equal(tokenAwait.stamp, first.floor);
    assert.equal(tokenAwait.token, first.token);
    assert.equal(tokenAwait.wait.reached, true);
    const foreignToken = `cs1:s9:${BASE_MS}-9-node-c`;
    const foreignMiss = await ledger.awaitToken(foreignToken, 0);
    assert.equal(foreignMiss.nodeId, 'node-c');
    assert.equal(foreignMiss.id, 's9');
    assert.equal(foreignMiss.wait.reached, false);
    const foreignStamp = stampOf(`${BASE_MS}-9-node-c`);
    fixture.watermark.observePeer('node-c', foreignStamp);
    const foreignHit = await ledger.awaitToken(foreignToken);
    assert.equal(foreignHit.wait.reached, true);
    await assert.rejects(
      () => ledger.awaitToken('bad'),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_VALIDATION_FAILED' && /token/.test(error.message),
    );
    await assert.rejects(
      () => ledger.await('s1', -1),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_VALIDATION_FAILED' && /timeoutMs/.test(error.message),
    );
    await assert.rejects(
      () => ledger.awaitToken(first.token, -1),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_VALIDATION_FAILED' && /timeoutMs/.test(error.message),
    );
    await assert.rejects(
      () => ledger.await('bad'),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
    );
    await assert.rejects(
      () => ledger.await('s9'),
      (error: unknown) => error instanceof NovaError && error.code === 'E_NOT_FOUND',
    );
    await assert.rejects(
      () => ledger.awaitToken('bad'),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
    );

    // Close removes the session and answers the final view.
    const closed = ledger.close('s3');
    assert.equal(closed.id, 's3');
    assert.equal(ledger.get('s3'), null);
    assert.throws(
      () => ledger.close('s3'),
      (error: unknown) => error instanceof NovaError && error.code === 'E_NOT_FOUND',
    );
    assert.throws(
      () => ledger.advance('s3', target),
      (error: unknown) => error instanceof NovaError && error.code === 'E_NOT_FOUND',
    );
    assertValidation(() => ledger.close('bad'), /session id/);

    // Expiry is evaluated against the injected session clock.
    sessionNow = BASE_MS + 10 + 5_000;
    assert.equal(ledger.get('s1'), null);
    assert.equal(ledger.get('s2'), null);
    assert.deepEqual(ledger.list(), []);
    assert.throws(
      () => ledger.close('s1'),
      (error: unknown) => error instanceof NovaError && error.code === 'E_NOT_FOUND',
    );
    // Expired sessions are pruned by the next mutation and ids stay monotonic.
    const fourth = ledger.create();
    assert.equal(fourth.id, 's4');
    assert.deepEqual(
      ledger.list().map((session) => session.id),
      ['s4'],
    );
    const persisted = JSON.parse(readFileSync(fixture.stateFile, 'utf8')) as Record<string, unknown>;
    assert.equal(persisted['nextId'], 5);
    assert.equal((persisted['sessions'] as unknown[]).length, 1);

    // Reopening continues identifiers and keeps active sessions.
    const reopened = new ClusterSessionLedger({
      clock: fixture.clock,
      watermark: fixture.watermark,
      stateFile: fixture.stateFile,
      capacity: 4,
      ttlMs: 5_000,
      now: () => sessionNow,
    });
    assert.equal(reopened.get('s4')?.id, 's4');
    const fifth = reopened.create();
    assert.equal(fifth.id, 's5');

    // Capacity evicts the lowest session number first.
    const small = new ClusterSessionLedger({
      clock: fixture.clock,
      watermark: fixture.watermark,
      stateFile: null,
      capacity: 2,
      now: () => BASE_MS,
    });
    assert.equal(small.create().id, 's1');
    assert.equal(small.create().id, 's2');
    assert.equal(small.create().id, 's3');
    assert.deepEqual(
      small.list().map((session) => session.id),
      ['s3', 's2'],
    );

    // Defaults apply when capacity, lifetime and clock are omitted.
    const defaulted = new ClusterSessionLedger({
      clock: fixture.clock,
      watermark: fixture.watermark,
    });
    const defaultView = defaulted.create();
    assert.equal(defaultView.id, 's1');
    assert.ok(Number.isFinite(Date.parse(defaultView.createdAt)));
    assert.equal(Date.parse(defaultView.expiresAt) - Date.parse(defaultView.createdAt), DEFAULT_CLUSTER_SESSION_TTL_MS);

    // Invalid lifetimes and clocks are rejected.
    assertValidation(() => small.create(500), /ttlMs/);
    assertValidation(() => small.create(1.5), /ttlMs/);
    assertValidation(() => small.create('1000' as unknown as number), /ttlMs/);
    let badNow = Number.NaN;
    const badClockLedger = new ClusterSessionLedger({
      clock: fixture.clock,
      watermark: fixture.watermark,
      stateFile: null,
      now: () => badNow,
    });
    assertValidation(() => badClockLedger.create(), /session clock/);
    badNow = -1;
    assertValidation(() => badClockLedger.list(), /session clock/);
    badNow = 1.5;
    assertValidation(() => badClockLedger.get('s1'), /session clock/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('cluster session persistence failures leave the table untouched', () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-cluster-session-fail-'));
  try {
    const fixture = makeFixture(root);
    const blocked = join(root, 'blocked');
    writeFileSync(blocked, 'not a directory\n');
    const failing = new ClusterSessionLedger({
      clock: fixture.clock,
      watermark: fixture.watermark,
      stateFile: join(blocked, CLUSTER_SESSIONS_FILE),
      now: () => BASE_MS,
    });
    assert.throws(
      () => failing.create(),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_CLUSTER_SESSION_STATE_FAILED',
    );
    assert.deepEqual(failing.list(), []);
    assert.equal(failing.get('s1'), null);

    // A temporary path occupied by a directory exercises the cleanup failure branch.
    const file = join(root, 'occupied.json');
    mkdirSync(file);
    mkdirSync(`${file}.${process.pid}.1.tmp`);
    const occupied = new ClusterSessionLedger({
      clock: fixture.clock,
      watermark: fixture.watermark,
      stateFile: file,
      now: () => BASE_MS,
    });
    assert.throws(
      () => occupied.create(),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_CLUSTER_SESSION_STATE_FAILED',
    );
    assert.deepEqual(occupied.list(), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('cluster session loader ignores damaged or foreign documents', () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-cluster-session-load-'));
  try {
    const fixture = makeFixture(root);
    const makeLedger = (capacity = 2): ClusterSessionLedger =>
      new ClusterSessionLedger({
        clock: fixture.clock,
        watermark: fixture.watermark,
        stateFile: fixture.stateFile,
        capacity,
        now: () => BASE_MS,
      });
    const validSession = {
      id: 's1',
      floor: `${BASE_MS}-1-node-a`,
      createdAt: BASE_MS - 50,
      updatedAt: BASE_MS - 10,
      expiresAt: BASE_MS + 5_000,
    };
    const validDocument = {
      schema: CLUSTER_SESSIONS_SCHEMA,
      nodeId: 'node-a',
      nextId: 2,
      sessions: [validSession],
    };

    const brokenDocuments: unknown[] = [
      '{not json',
      [],
      { ...validDocument, schema: 2 },
      { ...validDocument, nodeId: 'node-b' },
      { ...validDocument, nextId: 0 },
      { ...validDocument, nextId: '2' },
      { ...validDocument, sessions: {} },
      { ...validDocument, nextId: 3, sessions: [validSession, { ...validSession, id: 's2' }, { ...validSession, id: 's3' }] },
      { ...validDocument, sessions: ['x'] },
      { ...validDocument, sessions: [{ ...validSession, id: 'x1' }] },
      { ...validDocument, sessions: [{ ...validSession, id: 's2' }] },
      { ...validDocument, sessions: [{ ...validSession, floor: 7 }] },
      { ...validDocument, sessions: [{ ...validSession, floor: 'bad' }] },
      { ...validDocument, sessions: [{ ...validSession, createdAt: -1 }] },
      { ...validDocument, sessions: [{ ...validSession, updatedAt: 'x' }] },
      { ...validDocument, sessions: [{ ...validSession, expiresAt: 1.5 }] },
      { ...validDocument, sessions: [{ ...validSession, updatedAt: BASE_MS - 100 }] },
      { ...validDocument, sessions: [{ ...validSession, expiresAt: BASE_MS - 100 }] },
      {
        ...validDocument,
        sessions: [{ ...validSession, expiresAt: BASE_MS - 50 + MAX_CLUSTER_SESSION_TTL_MS + 1 }],
      },
      { ...validDocument, nextId: 3, sessions: [validSession, { ...validSession }] },
    ];
    for (const document of brokenDocuments) {
      writeSessionDocument(root, 'node-a', document);
      const ledger = makeLedger();
      assert.deepEqual(ledger.list(), [], JSON.stringify(document));
      assert.equal(ledger.create().id, 's1');
    }

    // Reordered documents keep insertion order but list newest first.
    const reordered = {
      schema: CLUSTER_SESSIONS_SCHEMA,
      nodeId: 'node-a',
      nextId: 5,
      sessions: [
        { ...validSession, id: 's2', createdAt: BASE_MS - 100, updatedAt: BASE_MS - 100 },
        { ...validSession, id: 's1', createdAt: BASE_MS - 300, updatedAt: BASE_MS - 300 },
        { ...validSession, id: 's4', createdAt: BASE_MS - 100, updatedAt: BASE_MS - 100 },
        { ...validSession, id: 's3', createdAt: BASE_MS - 200, updatedAt: BASE_MS - 200 },
      ],
    };
    writeSessionDocument(root, 'node-a', reordered);
    const listed = makeLedger(4).list();
    assert.deepEqual(
      listed.map((session) => session.id),
      ['s4', 's2', 's3', 's1'],
    );

    writeSessionDocument(root, 'node-a', validDocument);
    const loaded = makeLedger();
    const restored = loaded.get('s1');
    assert.ok(restored !== null);
    assert.equal(restored.id, 's1');
    assert.equal(restored.floor, `${BASE_MS}-1-node-a`);
    assert.equal(restored.createdAt, new Date(BASE_MS - 50).toISOString());
    assert.equal(restored.updatedAt, new Date(BASE_MS - 10).toISOString());
    assert.equal(loaded.create().id, 's2');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

interface NodeHandle {
  readonly base: string;
  close(): Promise<void>;
}

async function startNode(
  dataDir: string,
  options: {
    readonly clusterClock?: ClusterClockOptions;
    readonly clusterSessions?: ClusterSessionOptions;
  } = {},
): Promise<NodeHandle> {
  const config = parseUserConfig({
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config, {
    ...(options.clusterClock === undefined ? {} : { clusterClock: options.clusterClock }),
    ...(options.clusterSessions === undefined
      ? {}
      : { clusterSessions: options.clusterSessions }),
  });
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    async close(): Promise<void> {
      await server.close();
    },
  };
}

test('cluster session routes serve causal tokens across two nodes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-cluster-session-http-'));
  let clockA = BASE_MS;
  let clockB = BASE_MS;
  let sessionA = BASE_MS;
  const unconfigured = await startNode(join(root, 'unconfigured'), {
    clusterClock: { nodeId: 'node-u', now: () => BASE_MS },
  });
  const nodeA = await startNode(join(root, 'a'), {
    clusterClock: { nodeId: 'node-a', now: () => clockA },
    clusterSessions: { capacity: 4, ttlMs: 5_000, now: () => sessionA },
  });
  const nodeB = await startNode(join(root, 'b'), {
    clusterClock: { nodeId: 'node-b', now: () => clockB },
    clusterSessions: { ttlMs: 5_000, now: () => BASE_MS },
  });
  try {
    // Without `clusterSessions` every route answers 404.
    for (const [method, path] of [
      ['POST', '/cluster/sessions'],
      ['GET', '/cluster/sessions'],
      ['GET', '/cluster/sessions/s1'],
      ['DELETE', '/cluster/sessions/s1'],
      ['POST', '/cluster/sessions/s1/advance'],
      ['POST', '/cluster/sessions/s1/await'],
      ['POST', '/cluster/sessions/token/await'],
    ] as const) {
      const result = await call(unconfigured.base, method, path, method === 'GET' ? undefined : {});
      assertProblem(result, 404, 'E_NOT_FOUND');
      assert.ok(JSON.stringify(result.json).includes('cluster sessions is not configured'));
    }

    // Configuring sessions without the cluster clock is rejected.
    const config = parseUserConfig({
      dataDir: join(root, 'invalid'),
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    });
    expectConfigError(
      () => createNovaServer(config, { clusterSessions: {} }),
      'clusterSessions',
    );

    // First session on node A takes the first local clock stamp.
    const created = await call(nodeA.base, 'POST', '/cluster/sessions', {});
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const first = resultsOf(created);
    assert.equal(first['id'], 's1');
    assert.equal(first['nodeId'], 'node-a');
    assert.equal(first['floor'], `${BASE_MS}-1-node-a`);
    assert.equal(first['token'], `cs1:s1:${BASE_MS}-1-node-a`);
    assert.equal(first['createdAt'], new Date(BASE_MS).toISOString());
    assert.equal(first['expiresAt'], new Date(BASE_MS + 5_000).toISOString());

    const explicitTtl = await call(nodeA.base, 'POST', '/cluster/sessions', { ttlMs: 2_000 });
    assert.equal(explicitTtl.status, 201);
    assert.equal(resultsOf(explicitTtl)['id'], 's2');
    assert.equal(resultsOf(explicitTtl)['expiresAt'], new Date(BASE_MS + 2_000).toISOString());

    for (const body of [null, [], { extra: 1 }, { ttlMs: 500 }]) {
      const bad = await call(nodeA.base, 'POST', '/cluster/sessions', body);
      assertProblem(bad, 400, 'E_VALIDATION_FAILED');
    }
    assertProblem(
      await call(nodeA.base, 'POST', '/cluster/sessions?extra=1', {}),
      400,
      'E_VALIDATION_FAILED',
    );

    const listed = assertOk(await call(nodeA.base, 'GET', '/cluster/sessions'));
    const listResults = resultsOf(listed);
    assert.equal(listResults['total'], 2);
    assert.deepEqual(
      (listResults['sessions'] as Record<string, unknown>[]).map((session) => session['id']),
      ['s2', 's1'],
    );
    assertProblem(
      await call(nodeA.base, 'GET', '/cluster/sessions?extra=1'),
      400,
      'E_VALIDATION_FAILED',
    );

    const fetched = assertOk(await call(nodeA.base, 'GET', '/cluster/sessions/s1'));
    assert.deepEqual(resultsOf(fetched), first);
    assertProblem(await call(nodeA.base, 'GET', '/cluster/sessions/s9'), 404, 'E_NOT_FOUND');
    assertProblem(await call(nodeA.base, 'GET', '/cluster/sessions/bad'), 400, 'E_VALIDATION_FAILED');

    // Node A covers its own floor immediately.
    const selfAwait = assertOk(await call(nodeA.base, 'POST', '/cluster/sessions/s1/await', {}));
    const selfResults = resultsOf(selfAwait);
    assert.equal((selfResults['wait'] as Record<string, unknown>)['reached'], true);
    assert.equal((selfResults['session'] as Record<string, unknown>)['floor'], first['floor']);
    assertProblem(
      await call(nodeA.base, 'POST', '/cluster/sessions/s9/await', {}),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(nodeA.base, 'POST', '/cluster/sessions/s1/await', { timeoutMs: -1 }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(nodeA.base, 'POST', '/cluster/sessions/bad/await', {}),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(nodeA.base, 'POST', '/cluster/sessions/s1/await?extra=1', {}),
      400,
      'E_VALIDATION_FAILED',
    );

    // Node B reports a stamp far ahead of node A; awaiting it blocks until observed.
    const clockBResult = assertOk(await call(nodeB.base, 'GET', '/cluster/clock'));
    assert.equal(resultsOf(clockBResult)['clock'], `${BASE_MS}-1-node-b`);
    const futureStamp = `${BASE_MS}-99-node-b`;
    sessionA = BASE_MS + 7;
    const advanced = assertOk(
      await call(nodeA.base, 'POST', '/cluster/sessions/s1/advance', { stamp: futureStamp }),
    );
    const advancedView = resultsOf(advanced);
    assert.equal(advancedView['floor'], futureStamp);
    assert.equal(advancedView['token'], `cs1:s1:${futureStamp}`);
    assert.equal(advancedView['updatedAt'], new Date(BASE_MS + 7).toISOString());
    assert.equal(advancedView['createdAt'], new Date(BASE_MS).toISOString());

    sessionA = BASE_MS + 12;
    const idempotent = assertOk(
      await call(nodeA.base, 'POST', '/cluster/sessions/s1/advance', {
        stamp: `${BASE_MS}-1-node-a`,
      }),
    );
    assert.equal(resultsOf(idempotent)['floor'], futureStamp);
    assert.equal(resultsOf(idempotent)['updatedAt'], new Date(BASE_MS + 7).toISOString());

    for (const body of [{}, { stamp: 5 }, { stamp: 'bad' }, { stamp: futureStamp, extra: 1 }]) {
      const bad = await call(nodeA.base, 'POST', '/cluster/sessions/s1/advance', body);
      assertProblem(bad, 400, 'E_VALIDATION_FAILED');
    }
    assertProblem(
      await call(nodeA.base, 'POST', '/cluster/sessions/s9/advance', { stamp: futureStamp }),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(nodeA.base, 'POST', '/cluster/sessions/bad/advance', { stamp: futureStamp }),
      400,
      'E_VALIDATION_FAILED',
    );

    const pending = assertOk(
      await call(nodeA.base, 'POST', '/cluster/sessions/s1/await', { timeoutMs: 0 }),
    );
    assert.equal((resultsOf(pending)['wait'] as Record<string, unknown>)['reached'], false);
    assert.ok(
      (await call(nodeA.base, 'POST', '/cluster/clock/observe', { clock: futureStamp })).status ===
        200,
    );
    const satisfied = assertOk(await call(nodeA.base, 'POST', '/cluster/sessions/s1/await', {}));
    assert.equal((resultsOf(satisfied)['wait'] as Record<string, unknown>)['reached'], true);

    // Node B can await a token from node A without owning the session record.
    const clockAResult = assertOk(await call(nodeA.base, 'GET', '/cluster/clock'));
    const stampA = resultsOf(clockAResult)['clock'] as string;
    const createdThird = await call(nodeA.base, 'POST', '/cluster/sessions', {});
    const third = resultsOf(createdThird);
    assert.equal(third['id'], 's3');
    const thirdToken = third['token'] as string;

    const foreignMiss = assertOk(
      await call(nodeB.base, 'POST', '/cluster/sessions/token/await', {
        token: thirdToken,
        timeoutMs: 0,
      }),
    );
    const foreignMissResults = resultsOf(foreignMiss);
    assert.equal(foreignMissResults['token'], thirdToken);
    assert.equal(foreignMissResults['id'], 's3');
    assert.equal(foreignMissResults['nodeId'], 'node-a');
    assert.equal(foreignMissResults['stamp'], third['floor']);
    assert.equal((foreignMissResults['wait'] as Record<string, unknown>)['reached'], false);

    assertOk(await call(nodeB.base, 'POST', '/cluster/clock/observe', { clock: stampA }));
    const foreignHit = assertOk(
      await call(nodeB.base, 'POST', '/cluster/sessions/token/await', { token: thirdToken }),
    );
    assert.equal((resultsOf(foreignHit)['wait'] as Record<string, unknown>)['reached'], true);

    for (const body of [
      {},
      { token: 5 },
      { token: 'cs1:s0:1-0-node-a' },
      { token: thirdToken, timeoutMs: -1 },
      { token: thirdToken, extra: 1 },
    ]) {
      const bad = await call(nodeB.base, 'POST', '/cluster/sessions/token/await', body);
      assertProblem(bad, 400, 'E_VALIDATION_FAILED');
    }

    // Closing removes the session; later operations report it as unknown.
    const closed = assertOk(await call(nodeA.base, 'DELETE', '/cluster/sessions/s2'));
    assert.equal(resultsOf(closed)['id'], 's2');
    assertProblem(await call(nodeA.base, 'GET', '/cluster/sessions/s2'), 404, 'E_NOT_FOUND');
    assertProblem(await call(nodeA.base, 'DELETE', '/cluster/sessions/s2'), 404, 'E_NOT_FOUND');
    assertProblem(
      await call(nodeA.base, 'DELETE', '/cluster/sessions/bad'),
      400,
      'E_VALIDATION_FAILED',
    );

    // Expiry hides remaining sessions from every read path.
    sessionA = BASE_MS + 12 + 5_000;
    assertProblem(await call(nodeA.base, 'GET', '/cluster/sessions/s1'), 404, 'E_NOT_FOUND');
    const emptyList = assertOk(await call(nodeA.base, 'GET', '/cluster/sessions'));
    assert.equal(resultsOf(emptyList)['total'], 0);
    assertProblem(
      await call(nodeA.base, 'POST', '/cluster/sessions/s1/advance', { stamp: futureStamp }),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(nodeA.base, 'POST', '/cluster/sessions/s1/await', { timeoutMs: 0 }),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(await call(nodeA.base, 'DELETE', '/cluster/sessions/s1'), 404, 'E_NOT_FOUND');
  } finally {
    await unconfigured.close();
    await nodeA.close();
    await nodeB.close();
    rmSync(root, { recursive: true, force: true });
  }
});

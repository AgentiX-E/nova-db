import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseUserConfig } from '../src/config.ts';
import { ConfigError } from '../src/errors.ts';

test('parseUserConfig applies documented defaults', () => {
  const config = parseUserConfig({ dataDir: '/tmp/nova' });
  assert.equal(config.dataDir, '/tmp/nova');
  assert.equal(config.buckets, 1024);
  assert.equal(config.groups, 32);
  assert.equal(config.replicationFactor, 3);
  assert.equal(config.readSlots, 126);
  assert.equal(config.profile, 'core');
  assert.deepEqual(config.listen, { host: '127.0.0.1', port: 8080 });
  assert.deepEqual(config.auth, { mode: 'none', tokens: [] });
  assert.deepEqual(config.storage, { fsync: true });
  assert.deepEqual(config.limits, {
    maxBodyBytes: 1_048_576,
    maxItemBytes: 262_144,
    maxBatchItems: 1000,
    defaultPageSize: 100,
    maxPageSize: 1000,
    requestsPerMinute: 600,
    monitorOutOfOrderWindowMs: 0,
    storageEventCapacity: 256,
    storageEventMaxAgeMs: 0,
    storageEventMaxBytes: 0,
    storageEventPruneIntervalMs: 0,
    storageEventStreamQueueMaxBytes: 0,
  });
  assert.deepEqual(config.federation, {
    allow: [],
    authToken: null,
    timeoutMs: 600,
    quotaPerMinute: 1000,
    endpointQuotas: {},
    maxPathNodes: 64,
    pushdown: { maxRows: 64, maxChunks: 8, adaptive: false },
    cache: { enabled: true, maxEntries: 128, ttlMs: 0, directory: null },
    invalidation: { endpoint: null, authToken: null, pollIntervalMs: 1000, timeoutMs: 1000 },
  });
  assert.ok(Object.isFrozen(config.federation.endpointQuotas));
  assert.ok(Object.isFrozen(config.federation.pushdown));
  assert.ok(Object.isFrozen(config.federation.cache));
  assert.ok(Object.isFrozen(config.federation.invalidation));
  assert.ok(Object.isFrozen(config));
  assert.ok(Object.isFrozen(config.listen));
  assert.ok(Object.isFrozen(config.auth));
  assert.ok(Object.isFrozen(config.storage));
  assert.ok(Object.isFrozen(config.limits));
  assert.ok(Object.isFrozen(config.federation));
});

test('parseUserConfig accepts explicit values', () => {
  const config = parseUserConfig({
    dataDir: './data',
    buckets: 2048,
    groups: 8,
    replicationFactor: 5,
    readSlots: 64,
    profile: 'full',
    listen: { host: '0.0.0.0', port: 0 },
    auth: { mode: 'bearer', tokens: ['alpha', 'beta'] },
    storage: { fsync: false },
    limits: {
      maxBodyBytes: 4096,
      maxItemBytes: 1024,
      maxBatchItems: 10,
      defaultPageSize: 2,
      maxPageSize: 5,
      requestsPerMinute: 120,
      monitorOutOfOrderWindowMs: 60000,
      storageEventCapacity: 512,
      storageEventMaxAgeMs: 30000,
      storageEventMaxBytes: 1024,
      storageEventPruneIntervalMs: 5000,
      storageEventStreamQueueMaxBytes: 1024,
    },
  });
  assert.equal(config.profile, 'full');
  assert.equal(config.buckets, 2048);
  assert.equal(config.groups, 8);
  assert.equal(config.replicationFactor, 5);
  assert.equal(config.readSlots, 64);
  assert.deepEqual(config.listen, { host: '0.0.0.0', port: 0 });
  assert.deepEqual(config.auth.tokens, ['alpha', 'beta']);
  assert.equal(config.storage.fsync, false);
  assert.equal(config.limits.maxPageSize, 5);
  assert.equal(config.limits.requestsPerMinute, 120);
  assert.equal(config.limits.monitorOutOfOrderWindowMs, 60000);
  assert.equal(config.limits.storageEventCapacity, 512);
  assert.equal(config.limits.storageEventMaxAgeMs, 30000);
  assert.equal(config.limits.storageEventMaxBytes, 1024);
  assert.equal(config.limits.storageEventPruneIntervalMs, 5000);
  assert.equal(config.limits.storageEventStreamQueueMaxBytes, 1024);
});

test('parseUserConfig rejects an out-of-range monitor out-of-order window', () => {
  assert.throws(
    () => parseUserConfig({ dataDir: '/tmp', limits: { monitorOutOfOrderWindowMs: -1 } }),
    {
      message: 'limits.monitorOutOfOrderWindowMs: must be in [0, 86400000]',
    },
  );
});

test('parseUserConfig rejects invalid storage activity retention bounds', () => {
  assert.throws(
    () => parseUserConfig({ dataDir: '/tmp', limits: { storageEventCapacity: 0 } }),
    { message: 'limits.storageEventCapacity: must be in [1, 4096]' },
  );
  assert.throws(
    () => parseUserConfig({ dataDir: '/tmp', limits: { storageEventCapacity: 4097 } }),
    { message: 'limits.storageEventCapacity: must be in [1, 4096]' },
  );
  assert.throws(
    () => parseUserConfig({ dataDir: '/tmp', limits: { storageEventMaxAgeMs: 999 } }),
    { message: 'limits.storageEventMaxAgeMs: must be 0 or in [1000, 31536000000]' },
  );
  assert.throws(
    () => parseUserConfig({ dataDir: '/tmp', limits: { storageEventMaxAgeMs: 31536000001 } }),
    { message: 'limits.storageEventMaxAgeMs: must be in [0, 31536000000]' },
  );
  assert.equal(
    parseUserConfig({ dataDir: '/tmp', limits: { storageEventMaxAgeMs: 0 } }).limits.storageEventMaxAgeMs,
    0,
  );
  assert.throws(
    () => parseUserConfig({ dataDir: '/tmp', limits: { storageEventMaxBytes: 255 } }),
    { message: 'limits.storageEventMaxBytes: must be 0 or in [256, 1073741824]' },
  );
  assert.throws(
    () => parseUserConfig({ dataDir: '/tmp', limits: { storageEventMaxBytes: 1073741825 } }),
    { message: 'limits.storageEventMaxBytes: must be in [0, 1073741824]' },
  );
  assert.equal(
    parseUserConfig({ dataDir: '/tmp', limits: { storageEventMaxBytes: 0 } }).limits
      .storageEventMaxBytes,
    0,
  );
  assert.throws(
    () => parseUserConfig({ dataDir: '/tmp', limits: { storageEventStreamQueueMaxBytes: 255 } }),
    { message: 'limits.storageEventStreamQueueMaxBytes: must be 0 or in [256, 4194304]' },
  );
  assert.throws(
    () => parseUserConfig({ dataDir: '/tmp', limits: { storageEventStreamQueueMaxBytes: 4194305 } }),
    { message: 'limits.storageEventStreamQueueMaxBytes: must be in [0, 4194304]' },
  );
  assert.equal(
    parseUserConfig({ dataDir: '/tmp', limits: { storageEventStreamQueueMaxBytes: 0 } }).limits
      .storageEventStreamQueueMaxBytes,
    0,
  );
  assert.equal(
    parseUserConfig({ dataDir: '/tmp', limits: { storageEventStreamQueueMaxBytes: 256 } }).limits
      .storageEventStreamQueueMaxBytes,
    256,
  );
  assert.equal(
    parseUserConfig({ dataDir: '/tmp', limits: { storageEventStreamQueueMaxBytes: 4194304 } })
      .limits.storageEventStreamQueueMaxBytes,
    4194304,
  );
  assert.throws(
    () => parseUserConfig({ dataDir: '/tmp', limits: { storageEventPruneIntervalMs: 999 } }),
    { message: 'limits.storageEventPruneIntervalMs: must be 0 or in [1000, 3600000]' },
  );
  assert.throws(
    () => parseUserConfig({ dataDir: '/tmp', limits: { storageEventPruneIntervalMs: 3600001 } }),
    { message: 'limits.storageEventPruneIntervalMs: must be in [0, 3600000]' },
  );
  assert.throws(
    () => parseUserConfig({ dataDir: '/tmp', limits: { storageEventPruneIntervalMs: 30000 } }),
    { message: 'limits.storageEventPruneIntervalMs: requires a positive limits.storageEventMaxAgeMs' },
  );
  const sweep = parseUserConfig({
    dataDir: '/tmp',
    limits: { storageEventMaxAgeMs: 60000, storageEventPruneIntervalMs: 30000 },
  });
  assert.equal(sweep.limits.storageEventMaxAgeMs, 60000);
  assert.equal(sweep.limits.storageEventPruneIntervalMs, 30000);
});

test('parseUserConfig accepts partial nested objects', () => {
  const config = parseUserConfig({
    dataDir: '/tmp/a',
    listen: {},
    auth: {},
    storage: {},
    limits: {},
  });
  assert.deepEqual(config.listen, { host: '127.0.0.1', port: 8080 });
  assert.equal(config.auth.mode, 'none');
  assert.equal(config.storage.fsync, true);
  assert.equal(config.limits.defaultPageSize, 100);
  const partial = parseUserConfig({ dataDir: '/tmp/b', listen: { port: 9000 } });
  assert.equal(partial.listen.host, '127.0.0.1');
  assert.equal(partial.listen.port, 9000);
  const authBearerEmptyMode = parseUserConfig({ dataDir: '/tmp/c', auth: { mode: 'none', tokens: ['x'] } });
  assert.deepEqual(authBearerEmptyMode.auth.tokens, ['x']);
});

test('parseUserConfig rejects non-object input and unknown keys', () => {
  assert.throws(() => parseUserConfig(null), (error: unknown) => {
    assert.ok(error instanceof ConfigError);
    assert.equal(error.path, 'config');
    return true;
  });
  assert.throws(() => parseUserConfig([]), ConfigError);
  assert.throws(() => parseUserConfig({ dataDir: '/tmp', bogus: 1 }), {
    message: 'config.bogus: unknown configuration key',
  });
  assert.throws(() => parseUserConfig({ dataDir: '/tmp', listen: { bogus: 1 } }), {
    message: 'listen.bogus: unknown configuration key',
  });
  assert.throws(() => parseUserConfig({ dataDir: '/tmp', auth: { bogus: 1 } }), {
    message: 'auth.bogus: unknown configuration key',
  });
  assert.throws(() => parseUserConfig({ dataDir: '/tmp', storage: { bogus: 1 } }), {
    message: 'storage.bogus: unknown configuration key',
  });
  assert.throws(() => parseUserConfig({ dataDir: '/tmp', limits: { bogus: 1 } }), {
    message: 'limits.bogus: unknown configuration key',
  });
});

test('parseUserConfig requires dataDir', () => {
  assert.throws(() => parseUserConfig({}), { message: 'dataDir: is required and must be a non-empty string' });
  assert.throws(() => parseUserConfig({ dataDir: '   ' }), ConfigError);
  assert.throws(() => parseUserConfig({ dataDir: 7 }), ConfigError);
});

test('parseUserConfig validates numeric ranges and integer types', () => {
  const cases: Array<[string, unknown, string]> = [
    ['buckets', 15, 'buckets: must be in [16, 65536]'],
    ['buckets', 65_537, 'buckets: must be in [16, 65536]'],
    ['buckets', 1.5, 'buckets: must be an integer'],
    ['buckets', '1024', 'buckets: must be an integer'],
    ['groups', 0, 'groups: must be in [1, 1024]'],
    ['groups', 1025, 'groups: must be in [1, 1024]'],
    ['replicationFactor', 0, 'replicationFactor: must be in [1, 7]'],
    ['replicationFactor', 8, 'replicationFactor: must be in [1, 7]'],
    ['readSlots', 0, 'readSlots: must be in [1, 4096]'],
    ['readSlots', 4097, 'readSlots: must be in [1, 4096]'],
  ];
  for (const [field, value, message] of cases) {
    assert.throws(() => parseUserConfig({ dataDir: '/tmp', [field]: value }), { message });
  }
});

test('parseUserConfig validates profile, listen, auth, storage and limits', () => {
  assert.throws(() => parseUserConfig({ dataDir: '/tmp', profile: 'turbo' }), {
    message: "profile: must be one of 'core', 'analytics', 'full'",
  });
  assert.throws(() => parseUserConfig({ dataDir: '/tmp', profile: 2 }), ConfigError);
  assert.throws(() => parseUserConfig({ dataDir: '/tmp', listen: 'x' }), { message: 'listen: must be an object' });
  assert.throws(() => parseUserConfig({ dataDir: '/tmp', listen: { host: '' } }), {
    message: 'listen.host: must be a non-empty string',
  });
  assert.throws(() => parseUserConfig({ dataDir: '/tmp', listen: { port: 70000 } }), {
    message: 'listen.port: must be in [0, 65535]',
  });
  assert.throws(() => parseUserConfig({ dataDir: '/tmp', auth: { mode: 'basic' } }), {
    message: "auth.mode: must be 'none' or 'bearer'",
  });
  assert.throws(() => parseUserConfig({ dataDir: '/tmp', auth: { tokens: 'x' } }), {
    message: 'auth.tokens: must be an array of non-empty strings',
  });
  assert.throws(() => parseUserConfig({ dataDir: '/tmp', auth: { tokens: [''] } }), ConfigError);
  assert.throws(() => parseUserConfig({ dataDir: '/tmp', auth: { mode: 'bearer' } }), {
    message: 'auth.tokens: must not be empty when auth.mode is bearer',
  });
  assert.throws(() => parseUserConfig({ dataDir: '/tmp', storage: { fsync: 'yes' } }), {
    message: 'storage.fsync: must be a boolean',
  });
  assert.throws(() => parseUserConfig({ dataDir: '/tmp', limits: { maxBodyBytes: 0 } }), {
    message: 'limits.maxBodyBytes: must be in [1, 67108864]',
  });
  assert.throws(() => parseUserConfig({ dataDir: '/tmp', limits: { maxItemBytes: 0 } }), ConfigError);
  assert.throws(() => parseUserConfig({ dataDir: '/tmp', limits: { maxBatchItems: 0 } }), ConfigError);
  assert.throws(() => parseUserConfig({ dataDir: '/tmp', limits: { defaultPageSize: 0 } }), ConfigError);
  assert.throws(() => parseUserConfig({ dataDir: '/tmp', limits: { maxPageSize: 0 } }), ConfigError);
  assert.throws(() => parseUserConfig({ dataDir: '/tmp', limits: { requestsPerMinute: 0 } }), {
    message: 'limits.requestsPerMinute: must be in [1, 1000000]',
  });
  assert.throws(
    () => parseUserConfig({ dataDir: '/tmp', limits: { defaultPageSize: 50, maxPageSize: 10 } }),
    { message: 'limits.defaultPageSize: must not exceed limits.maxPageSize' },
  );
  assert.throws(
    () => parseUserConfig({ dataDir: '/tmp', limits: { maxItemBytes: 100, maxBodyBytes: 50 } }),
    { message: 'limits.maxItemBytes: must not exceed limits.maxBodyBytes' },
  );
});

test('parseUserConfig validates pg wire configuration', () => {
  const base = { dataDir: '/tmp' };
  const user = { name: 'analyst', password: 'pencil' };
  assert.throws(() => parseUserConfig({ ...base, pg: 'x' }), { message: 'pg: must be an object' });
  assert.throws(() => parseUserConfig({ ...base, pg: { enabled: 'yes' } }), {
    message: 'pg.enabled: must be a boolean',
  });
  assert.throws(() => parseUserConfig({ ...base, pg: { host: '' } }), {
    message: 'pg.host: must be a non-empty string',
  });
  assert.throws(() => parseUserConfig({ ...base, pg: { host: 7 } }), ConfigError);
  assert.throws(() => parseUserConfig({ ...base, pg: { port: 70000 } }), {
    message: 'pg.port: must be in [0, 65535]',
  });
  assert.throws(() => parseUserConfig({ ...base, pg: { users: 'x' } }), {
    message: 'pg.users: must be an array',
  });
  assert.throws(() => parseUserConfig({ ...base, pg: { users: [{}] } }), {
    message: 'pg.users[0].name: must match [A-Za-z_][A-Za-z0-9_.-]{0,63}',
  });
  assert.throws(() => parseUserConfig({ ...base, pg: { users: [{ ...user, tenant: 'Bad!' }] } }), {
    message: 'pg.users[0].tenant: must match [a-z0-9][a-z0-9-]{0,31}',
  });
  assert.throws(() => parseUserConfig({ ...base, pg: { users: [{ name: 'analyst' }] } }), {
    message: 'pg.users[0].password: is required and must be a non-empty string',
  });
  assert.throws(() => parseUserConfig({ ...base, pg: { users: [{ ...user, salt: 7 }] } }), {
    message: 'pg.users[0].salt: must be 16 bytes of standard base64',
  });
  assert.throws(() => parseUserConfig({ ...base, pg: { users: [{ ...user, salt: 'short' }] } }), ConfigError);
  assert.throws(() => parseUserConfig({ ...base, pg: { users: [{ ...user, iterations: 0 }] } }), ConfigError);
  assert.throws(() => parseUserConfig({ ...base, pg: { users: [user, { ...user, name: 'analyst' }] } }), {
    message: 'pg.users[1].name: duplicate user analyst',
  });
  assert.throws(() => parseUserConfig({ ...base, pg: { hba: 'x' } }), {
    message: 'pg.hba: must be an array of rule lines',
  });
  assert.throws(() => parseUserConfig({ ...base, pg: { hba: ['host all all 127.0.0.1/32 trust', 7] } }), ConfigError);
  assert.throws(() => parseUserConfig({ ...base, pg: { hba: ['host all all'] } }), {
    message: 'pg.hba[0]: must have exactly five fields: type database user address method',
  });
  const parsed = parseUserConfig({
    ...base,
    pg: { enabled: true, host: '127.0.0.1', port: 0, users: [user], hba: ['host all all 127.0.0.1/32 trust'] },
  });
  assert.equal(parsed.pg.enabled, true);
  assert.equal(parsed.pg.port, 0);
  assert.equal(parsed.pg.users.length, 1);
  assert.equal(parsed.pg.users[0]!.tenant, 'default');
  assert.equal(parsed.pg.hba[0]!.method, 'trust');
  assert.throws(() => parseUserConfig({ ...base, pg: { tls: 'x' } }), {
    message: 'pg.tls: must be an object',
  });
  assert.throws(() => parseUserConfig({ ...base, pg: { tls: { key: 5 } } }), {
    message: 'pg.tls.key: must be a PEM block',
  });
  assert.throws(() => parseUserConfig({ ...base, pg: { tls: { key: 'nokey' } } }), {
    message: 'pg.tls.key: must be a PEM block',
  });
  assert.throws(
    () => parseUserConfig({ ...base, pg: { tls: { key: '-----BEGIN PRIVATE KEY-----' } } }),
    { message: 'pg.tls.key: must be a PEM block' },
  );
  assert.throws(
    () =>
      parseUserConfig({
        ...base,
        pg: { tls: { key: '-----BEGIN PRIVATE KEY-----\n-----END PRIVATE KEY-----', cert: 'x' } },
      }),
    { message: 'pg.tls.cert: must be a PEM block' },
  );
  assert.throws(
    () =>
      parseUserConfig({
        ...base,
        pg: {
          tls: {
            key: '-----BEGIN PRIVATE KEY-----\n-----END PRIVATE KEY-----',
            cert: '-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----',
            ca: 'x',
          },
        },
      }),
    { message: 'pg.tls.ca: must be a PEM block' },
  );
  assert.throws(
    () =>
      parseUserConfig({
        ...base,
        pg: {
          tls: {
            key: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----',
            cert: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----',
          },
        },
      }),
    { message: /^pg\.tls: invalid TLS material: / },
  );
  assert.throws(
    () =>
      parseUserConfig({
        ...base,
        pg: {
          tls: {
            key: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----',
            cert: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----',
            ca: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----',
          },
        },
      }),
    { message: /^pg\.tls: invalid TLS material: / },
  );
  assert.throws(() => parseUserConfig({ ...base, pg: { requireTls: 'yes' } }), {
    message: 'pg.requireTls: must be a boolean',
  });
  assert.throws(() => parseUserConfig({ ...base, pg: { requireTls: true } }), {
    message: 'pg.requireTls: requires pg.tls',
  });
  const defaults = parseUserConfig(base);
  assert.deepEqual(defaults.pg, {
    enabled: false,
    host: '127.0.0.1',
    port: 5432,
    users: [],
    hba: [],
    tls: null,
    requireTls: false,
  });
});

test('parseUserConfig validates and normalizes the federation service block', () => {
  const base = { dataDir: '/tmp' };
  const parsed = parseUserConfig({
    ...base,
    federation: {
      allow: ['https://data.example.org/sparql', 'HTTP://LOCALHOST:9999/endpoint'],
      authToken: 'secret',
      timeoutMs: 50,
      quotaPerMinute: 7,
      endpointQuotas: {
        'https://data.example.org:443/sparql': 3,
        'http://localhost:9999/endpoint': 5,
      },
      maxPathNodes: 12,
      pushdown: { maxRows: 16, maxChunks: 4, adaptive: true },
      cache: { enabled: false, maxEntries: 32, ttlMs: 250, directory: '/tmp/shared-cache' },
      invalidation: {
        endpoint: 'https://bus.example.org/invalidate',
        authToken: 'bus-secret',
        pollIntervalMs: 250,
        timeoutMs: 400,
      },
    },
  });
  assert.deepEqual(parsed.federation, {
    allow: ['https://data.example.org/sparql', 'http://localhost:9999/endpoint'],
    authToken: 'secret',
    timeoutMs: 50,
    quotaPerMinute: 7,
    endpointQuotas: {
      'https://data.example.org/sparql': 3,
      'http://localhost:9999/endpoint': 5,
    },
    maxPathNodes: 12,
    pushdown: { maxRows: 16, maxChunks: 4, adaptive: true },
    cache: { enabled: false, maxEntries: 32, ttlMs: 250, directory: '/tmp/shared-cache' },
    invalidation: {
      endpoint: 'https://bus.example.org/invalidate',
      authToken: 'bus-secret',
      pollIntervalMs: 250,
      timeoutMs: 400,
    },
  });
  assert.ok(Object.isFrozen(parsed.federation.endpointQuotas));
  const defaults = parseUserConfig({ ...base, federation: { allow: [] } });
  assert.equal(defaults.federation.authToken, null);
  assert.equal(defaults.federation.timeoutMs, 600);
  assert.deepEqual(defaults.federation.endpointQuotas, {});
  assert.deepEqual(defaults.federation.pushdown, { maxRows: 64, maxChunks: 8, adaptive: false });
  assert.deepEqual(defaults.federation.cache, {
    enabled: true,
    maxEntries: 128,
    ttlMs: 0,
    directory: null,
  });
  assert.deepEqual(defaults.federation.invalidation, {
    endpoint: null,
    authToken: null,
    pollIntervalMs: 1000,
    timeoutMs: 1000,
  });
  const partial = parseUserConfig({
    ...base,
    federation: { pushdown: { maxRows: 2 }, cache: { ttlMs: 50 } },
  });
  assert.deepEqual(partial.federation.pushdown, { maxRows: 2, maxChunks: 8, adaptive: false });
  assert.deepEqual(partial.federation.cache, {
    enabled: true,
    maxEntries: 128,
    ttlMs: 50,
    directory: null,
  });
  const empty = parseUserConfig({ ...base, federation: { pushdown: {}, cache: {} } });
  assert.deepEqual(empty.federation.pushdown, { maxRows: 64, maxChunks: 8, adaptive: false });
  assert.deepEqual(empty.federation.cache, {
    enabled: true,
    maxEntries: 128,
    ttlMs: 0,
    directory: null,
  });
  assert.equal(empty.federation.invalidation?.endpoint, null);
  const partialInvalidation = parseUserConfig({
    ...base,
    federation: { invalidation: { endpoint: 'HTTP://LOCALHOST:9999/bus', pollIntervalMs: 0 } },
  });
  assert.deepEqual(partialInvalidation.federation.invalidation, {
    endpoint: 'http://localhost:9999/bus',
    authToken: null,
    pollIntervalMs: 0,
    timeoutMs: 1000,
  });
  const nullInvalidation = parseUserConfig({
    ...base,
    federation: { invalidation: { endpoint: null, authToken: null, timeoutMs: 250 } },
  });
  assert.deepEqual(nullInvalidation.federation.invalidation, {
    endpoint: null,
    authToken: null,
    pollIntervalMs: 1000,
    timeoutMs: 250,
  });
  const nullDirectory = parseUserConfig({
    ...base,
    federation: { pushdown: { adaptive: false }, cache: { directory: null } },
  });
  assert.equal(nullDirectory.federation.cache.directory, null);
  assert.equal(nullDirectory.federation.pushdown.adaptive, false);
  const nullToken = parseUserConfig({ ...base, federation: { authToken: null } });
  assert.equal(nullToken.federation.authToken, null);
  assert.ok(Object.isFrozen(nullToken.federation.allow));

  const cases: readonly [unknown, string][] = [
    ['x', 'federation: must be an object'],
    [{ extra: true }, 'federation.extra: unknown configuration key'],
    [{ allow: 'x' }, 'federation.allow: must be an array'],
    [{ allow: [''] }, 'federation.allow[0]: must be a non-empty URL string'],
    [{ allow: [7] }, 'federation.allow[0]: must be a non-empty URL string'],
    [{ allow: ['not a url'] }, 'federation.allow[0]: must be a valid URL'],
    [{ allow: ['ftp://example.org/sparql'] }, 'federation.allow[0]: must use http or https'],
    [{ allow: ['https://user:pw@example.org/sparql'] }, 'federation.allow[0]: must not carry credentials, query or fragment'],
    [{ allow: ['https://example.org/sparql?q=1'] }, 'federation.allow[0]: must not carry credentials, query or fragment'],
    [{ allow: ['https://example.org/sparql#frag'] }, 'federation.allow[0]: must not carry credentials, query or fragment'],
    [{ allow: ['https://example.org/sparql', 'https://example.org/sparql'] }, 'federation.allow[1]: duplicate endpoint https://example.org/sparql'],
    [{ authToken: '' }, 'federation.authToken: must be a non-empty string or null'],
    [{ authToken: 5 }, 'federation.authToken: must be a non-empty string or null'],
    [{ timeoutMs: 0 }, 'federation.timeoutMs: must be in [1, 600000]'],
    [{ timeoutMs: 1.5 }, 'federation.timeoutMs: must be an integer'],
    [{ quotaPerMinute: 0 }, 'federation.quotaPerMinute: must be in [1, 1000000]'],
    [{ maxPathNodes: 0 }, 'federation.maxPathNodes: must be in [1, 65536]'],
    [{ pushdown: 'x' }, 'federation.pushdown: must be an object'],
    [{ pushdown: { extra: 1 } }, 'federation.pushdown.extra: unknown configuration key'],
    [{ pushdown: { maxRows: 0 } }, 'federation.pushdown.maxRows: must be in [1, 4096]'],
    [{ pushdown: { maxRows: 1.5 } }, 'federation.pushdown.maxRows: must be an integer'],
    [{ pushdown: { maxRows: 4097 } }, 'federation.pushdown.maxRows: must be in [1, 4096]'],
    [{ pushdown: { maxChunks: 0 } }, 'federation.pushdown.maxChunks: must be in [1, 64]'],
    [{ pushdown: { maxChunks: 65 } }, 'federation.pushdown.maxChunks: must be in [1, 64]'],
    [{ cache: 'x' }, 'federation.cache: must be an object'],
    [{ cache: { extra: true } }, 'federation.cache.extra: unknown configuration key'],
    [{ cache: { enabled: 'yes' } }, 'federation.cache.enabled: must be a boolean'],
    [{ cache: { maxEntries: 0 } }, 'federation.cache.maxEntries: must be in [1, 4096]'],
    [{ cache: { maxEntries: 4097 } }, 'federation.cache.maxEntries: must be in [1, 4096]'],
    [{ cache: { ttlMs: -1 } }, 'federation.cache.ttlMs: must be in [0, 600000]'],
    [{ cache: { ttlMs: 600001 } }, 'federation.cache.ttlMs: must be in [0, 600000]'],
    [{ pushdown: { adaptive: 'yes' } }, 'federation.pushdown.adaptive: must be a boolean'],
    [{ cache: { directory: '' } }, 'federation.cache.directory: must be a non-empty string or null'],
    [{ cache: { directory: '   ' } }, 'federation.cache.directory: must be a non-empty string or null'],
    [{ cache: { directory: 5 } }, 'federation.cache.directory: must be a non-empty string or null'],
    [{ invalidation: 'x' }, 'federation.invalidation: must be an object'],
    [
      { invalidation: { extra: 1 } },
      'federation.invalidation.extra: unknown configuration key',
    ],
    [
      { invalidation: { endpoint: '' } },
      'federation.invalidation.endpoint: must be a non-empty URL string',
    ],
    [
      { invalidation: { endpoint: 'not a url' } },
      'federation.invalidation.endpoint: must be a valid URL',
    ],
    [
      { invalidation: { endpoint: 'ftp://bus.example.org/invalidate' } },
      'federation.invalidation.endpoint: must use http or https',
    ],
    [
      { invalidation: { endpoint: 'https://user:pw@bus.example.org/invalidate' } },
      'federation.invalidation.endpoint: must not carry credentials, query or fragment',
    ],
    [
      { invalidation: { endpoint: 'https://bus.example.org/invalidate?token=1' } },
      'federation.invalidation.endpoint: must not carry credentials, query or fragment',
    ],
    [
      { invalidation: { authToken: '' } },
      'federation.invalidation.authToken: must be a non-empty string or null',
    ],
    [
      { invalidation: { authToken: 5 } },
      'federation.invalidation.authToken: must be a non-empty string or null',
    ],
    [
      { invalidation: { pollIntervalMs: -1 } },
      'federation.invalidation.pollIntervalMs: must be in [0, 600000]',
    ],
    [
      { invalidation: { pollIntervalMs: 1.5 } },
      'federation.invalidation.pollIntervalMs: must be an integer',
    ],
    [
      { invalidation: { pollIntervalMs: 600001 } },
      'federation.invalidation.pollIntervalMs: must be in [0, 600000]',
    ],
    [
      { invalidation: { timeoutMs: 0 } },
      'federation.invalidation.timeoutMs: must be in [1, 60000]',
    ],
    [
      { invalidation: { timeoutMs: 1.5 } },
      'federation.invalidation.timeoutMs: must be an integer',
    ],
    [
      { invalidation: { timeoutMs: 60001 } },
      'federation.invalidation.timeoutMs: must be in [1, 60000]',
    ],
    [{ endpointQuotas: 'x' }, 'federation.endpointQuotas: must be an object'],
    [{ endpointQuotas: [] }, 'federation.endpointQuotas: must be an object'],
    [
      { allow: ['https://example.org/sparql'], endpointQuotas: { 'not a url': 5 } },
      'federation.endpointQuotas[not a url]: must be a valid URL',
    ],
    [
      { allow: ['https://example.org/sparql'], endpointQuotas: { 'ftp://example.org/sparql': 5 } },
      'federation.endpointQuotas[ftp://example.org/sparql]: must use http or https',
    ],
    [
      {
        allow: ['https://example.org/sparql'],
        endpointQuotas: { 'https://user:pw@example.org/sparql': 5 },
      },
      'federation.endpointQuotas[https://user:pw@example.org/sparql]: must not carry credentials, query or fragment',
    ],
    [
      { allow: ['https://example.org/sparql'], endpointQuotas: { 'https://other.example/sparql': 5 } },
      'federation.endpointQuotas[https://other.example/sparql]: must reference an allowlisted endpoint',
    ],
    [
      {
        allow: ['https://example.org/sparql'],
        endpointQuotas: { 'https://example.org/sparql': 0 },
      },
      'federation.endpointQuotas[https://example.org/sparql]: must be in [1, 1000000]',
    ],
    [
      {
        allow: ['https://example.org/sparql'],
        endpointQuotas: { 'https://example.org/sparql': 1.5 },
      },
      'federation.endpointQuotas[https://example.org/sparql]: must be an integer',
    ],
    [
      {
        allow: ['https://example.org/sparql'],
        endpointQuotas: {
          'https://example.org/sparql': 1,
          'https://example.org:443/sparql': 2,
        },
      },
      'federation.endpointQuotas[https://example.org:443/sparql]: duplicate endpoint https://example.org/sparql',
    ],
  ];
  for (const [federation, message] of cases) {
    assert.throws(() => parseUserConfig({ ...base, federation }), { message });
  }
});

test('parseUserConfig applies Workbench session defaults and validates the block', () => {
  const defaults = parseUserConfig({ dataDir: '/tmp/nova' });
  assert.deepEqual(defaults.workbench, {
    link: { maxHops: 16, channels: [] },
    transports: { offered: ['sse', 'long-poll'], accept: [], require: ['transport.resume'], mode: 'strict' },
    audit: { enabled: false },
    persistence: { enabled: true },
    overview: { sampleIntervalMs: 30000, maxSamples: 120, persistence: true },
    copy: { availableLocales: ['zh-CN'], defaultLocale: 'zh-CN', fallbackLocale: null, catalogs: {} },
    supportedMajors: [1],
    allowThirdPartyRenderers: false,
    rendererDefaultPriority: 100,
    actionForwarding: true,
  });
  assert.ok(Object.isFrozen(defaults.workbench));
  assert.ok(Object.isFrozen(defaults.workbench.link));
  assert.ok(Object.isFrozen(defaults.workbench.link.channels));
  assert.ok(Object.isFrozen(defaults.workbench.transports));
  assert.ok(Object.isFrozen(defaults.workbench.transports.offered));
  assert.ok(Object.isFrozen(defaults.workbench.transports.accept));
  assert.ok(Object.isFrozen(defaults.workbench.transports.require));
  assert.ok(Object.isFrozen(defaults.workbench.audit));
  assert.ok(Object.isFrozen(defaults.workbench.persistence));

  const parsed = parseUserConfig({
    dataDir: '/tmp/nova',
    workbench: {
      link: {
        maxHops: 4,
        channels: [
          { channel: 'selection.class', type: 'id' },
          { channel: 'selection.class', type: 'id' },
          { channel: 'filter.region', type: 'filter' },
        ],
      },
      transports: {
        offered: ['sse', 'websocket', 'sse'],
        accept: ['websocket', 'sse'],
        require: ['transport.resume', 'transport.resume', 'transport.text'],
        mode: 'degrade',
      },
      audit: { enabled: true },
      persistence: { enabled: false },
      overview: { sampleIntervalMs: 5000, maxSamples: 32, persistence: false },
      copy: {
        availableLocales: ['en-US', 'zh-CN'],
        defaultLocale: 'en-US',
        fallbackLocale: 'zh-CN',
        catalogs: {
          'en-US': { 'view-x|view.title': 'Revenue by region' },
          'zh-CN': { 'chart.board|view.title': 'Revenue by region (zh)' },
        },
      },
      supportedMajors: [2, 1],
      allowThirdPartyRenderers: true,
      rendererDefaultPriority: 250,
      actionForwarding: false,
    },
  });
  assert.deepEqual(parsed.workbench, {
    link: {
      maxHops: 4,
      channels: [
        { channel: 'selection.class', type: 'id' },
        { channel: 'filter.region', type: 'filter' },
      ],
    },
    transports: {
      offered: ['sse', 'websocket'],
      accept: ['websocket', 'sse'],
      require: ['transport.resume', 'transport.text'],
      mode: 'degrade',
    },
    audit: { enabled: true },
    persistence: { enabled: false },
    overview: { sampleIntervalMs: 5000, maxSamples: 32, persistence: false },
    copy: {
      availableLocales: ['en-US', 'zh-CN'],
      defaultLocale: 'en-US',
      fallbackLocale: 'zh-CN',
      catalogs: {
        'en-US': { 'view-x|view.title': 'Revenue by region' },
        'zh-CN': { 'chart.board|view.title': 'Revenue by region (zh)' },
      },
    },
    supportedMajors: [1, 2],
    allowThirdPartyRenderers: true,
    rendererDefaultPriority: 250,
    actionForwarding: false,
  });
  assert.ok(Object.isFrozen(parsed.workbench.link.channels));
  assert.ok(Object.isFrozen(parsed.workbench.link.channels[0]));

  const base = { dataDir: '/tmp' };
  const cases: readonly [unknown, string][] = [
    ['x', 'workbench: must be an object'],
    [{ extra: true }, 'workbench.extra: unknown configuration key'],
    [{ link: 'x' }, 'workbench.link: must be an object'],
    [{ link: { extra: 1 } }, 'workbench.link.extra: unknown configuration key'],
    [{ link: { maxHops: 0 } }, 'workbench.link.maxHops: must be in [1, 64]'],
    [{ link: { maxHops: 65 } }, 'workbench.link.maxHops: must be in [1, 64]'],
    [{ link: { maxHops: 1.5 } }, 'workbench.link.maxHops: must be an integer'],
    [{ link: { channels: 'x' } }, 'workbench.link.channels: must be an array'],
    [{ link: { channels: [7] } }, 'workbench.link.channels[0]: must be an object'],
    [{ link: { channels: [{ channel: 'Bad', type: 'id' }] } }, 'workbench.link.channels[0].channel: must be a dotted lowercase name'],
    [{ link: { channels: [{ channel: 'a.b', type: 'id', extra: 1 }] } }, 'workbench.link.channels[0].extra: unknown configuration key'],
    [{ link: { channels: [{ channel: 'a.b', type: 'set' }] } }, 'workbench.link.channels[0].type: must be one of id, ids, filter, scalar'],
    [
      { link: { channels: [{ channel: 'a.b', type: 'id' }, { channel: 'a.b', type: 'scalar' }] } },
      'workbench.link.channels[1].type: channel a.b conflicts with declared type id',
    ],
    [{ transports: 'x' }, 'workbench.transports: must be an object'],
    [{ transports: { extra: 1 } }, 'workbench.transports.extra: unknown configuration key'],
    [{ transports: { offered: 'sse' } }, 'workbench.transports.offered: must be an array of transport names (sse, long-poll, websocket)'],
    [{ transports: { offered: [] } }, 'workbench.transports.offered: must not be empty'],
    [{ transports: { offered: ['bogus'] } }, 'workbench.transports.offered: must be an array of transport names (sse, long-poll, websocket)'],
    [{ transports: { accept: ['websocket'] } }, 'workbench.transports.accept: transport websocket is not offered'],
    [{ transports: { accept: 'sse' } }, 'workbench.transports.accept: must be an array of transport names (sse, long-poll, websocket)'],
    [{ transports: { require: 'transport.resume' } }, 'workbench.transports.require: must be an array of namespaced capability names'],
    [{ transports: { require: ['Bad'] } }, 'workbench.transports.require: must be an array of namespaced capability names'],
    [{ transports: { mode: 'loose' } }, "workbench.transports.mode: must be 'strict' or 'degrade'"],
    [{ audit: 'x' }, 'workbench.audit: must be an object'],
    [{ audit: { extra: 1 } }, 'workbench.audit.extra: unknown configuration key'],
    [{ audit: { enabled: 'yes' } }, 'workbench.audit.enabled: must be a boolean'],
    [{ persistence: 'x' }, 'workbench.persistence: must be an object'],
    [{ persistence: { extra: 1 } }, 'workbench.persistence.extra: unknown configuration key'],
    [{ persistence: { enabled: 'yes' } }, 'workbench.persistence.enabled: must be a boolean'],
    [{ copy: 'x' }, 'workbench.copy: must be an object'],
    [{ copy: { extra: 1 } }, 'workbench.copy.extra: unknown configuration key'],
    [{ copy: { availableLocales: [] } }, 'workbench.copy.availableLocales: must be a non-empty array of locale tags'],
    [{ copy: { availableLocales: 'zh-CN' } }, 'workbench.copy.availableLocales: must be a non-empty array of locale tags'],
    [{ copy: { availableLocales: ['Bad!'] } }, 'workbench.copy.availableLocales[0]: must be a valid locale tag'],
    [{ copy: { availableLocales: ['zh-CN', 'ZH-cn'] } }, 'workbench.copy.availableLocales[1]: duplicate locale ZH-cn'],
    [{ copy: { availableLocales: ['en-US'] } }, 'workbench.copy.defaultLocale: must be listed in workbench.copy.availableLocales'],
    [{ copy: { defaultLocale: 'fr-FR' } }, 'workbench.copy.defaultLocale: must be listed in workbench.copy.availableLocales'],
    [{ copy: { fallbackLocale: 'fr-FR' } }, 'workbench.copy.fallbackLocale: must be null or listed in workbench.copy.availableLocales'],
    [{ copy: { catalogs: 'x' } }, 'workbench.copy.catalogs: must be an object keyed by locale tag'],
    [{ copy: { catalogs: { x: {} } } }, 'workbench.copy.catalogs.x: locale key must be a valid tag'],
    [{ copy: { catalogs: { 'en-US': {} } } }, 'workbench.copy.catalogs.en-US: catalogue locale is not in workbench.copy.availableLocales'],
    [{ copy: { catalogs: { 'zh-CN': 'x' } } }, 'workbench.copy.catalogs.zh-CN: must be an object of catalogue entries'],
    [{ copy: { catalogs: { 'zh-CN': { 'action.approve|label': 'x' } } } }, 'workbench.copy.catalogs.zh-CN: catalogue key action.approve|label is malformed'],
    [{ copy: { catalogs: { 'zh-CN': { 'view.title': 'x' } } } }, 'workbench.copy.catalogs.zh-CN: catalogue key view.title is malformed'],
    [{ copy: { catalogs: { 'zh-CN': { '*|view.title': '' } } } }, 'workbench.copy.catalogs.zh-CN: translation for *|view.title must be a non-empty string'],
    [{ copy: { catalogs: { 'zh-CN': { '*|view.title': 7 } } } }, 'workbench.copy.catalogs.zh-CN: translation for *|view.title must be a non-empty string'],
    [{ supportedMajors: [] }, 'workbench.supportedMajors: must be a non-empty set of unique positive integers'],
    [{ supportedMajors: [1, 1] }, 'workbench.supportedMajors: must be a non-empty set of unique positive integers'],
    [{ supportedMajors: [0] }, 'workbench.supportedMajors: must be a non-empty set of unique positive integers'],
    [{ supportedMajors: [1.5] }, 'workbench.supportedMajors: must be a non-empty set of unique positive integers'],
    [{ supportedMajors: '1' }, 'workbench.supportedMajors: must be a non-empty set of unique positive integers'],
    [{ allowThirdPartyRenderers: 'yes' }, 'workbench.allowThirdPartyRenderers: must be a boolean'],
    [{ rendererDefaultPriority: -1 }, 'workbench.rendererDefaultPriority: must be in [0, 10000]'],
    [{ rendererDefaultPriority: 1.5 }, 'workbench.rendererDefaultPriority: must be an integer'],
    [{ actionForwarding: 'yes' }, 'workbench.actionForwarding: must be a boolean'],
    [{ overview: 'x' }, 'workbench.overview: must be an object'],
    [{ overview: { extra: 1 } }, 'workbench.overview.extra: unknown configuration key'],
    [{ overview: { sampleIntervalMs: 9 } }, 'workbench.overview.sampleIntervalMs: must be 0 or an integer in [10, 3600000]'],
    [{ overview: { sampleIntervalMs: 3600001 } }, 'workbench.overview.sampleIntervalMs: must be 0 or an integer in [10, 3600000]'],
    [{ overview: { sampleIntervalMs: 1.5 } }, 'workbench.overview.sampleIntervalMs: must be 0 or an integer in [10, 3600000]'],
    [{ overview: { sampleIntervalMs: '5000' } }, 'workbench.overview.sampleIntervalMs: must be 0 or an integer in [10, 3600000]'],
    [{ overview: { maxSamples: 0 } }, 'workbench.overview.maxSamples: must be in [1, 1000]'],
    [{ overview: { maxSamples: 1001 } }, 'workbench.overview.maxSamples: must be in [1, 1000]'],
    [{ overview: { maxSamples: 1.5 } }, 'workbench.overview.maxSamples: must be an integer'],
    [{ overview: { persistence: 'yes' } }, 'workbench.overview.persistence: must be a boolean'],
  ];
  for (const [workbench, message] of cases) {
    assert.throws(() => parseUserConfig({ ...base, workbench }), { message });
  }
});

test('AI extension configuration defaults, normalizes and freezes llm, embedding and ai blocks', () => {
  const defaults = parseUserConfig({ dataDir: '/tmp' });
  assert.deepEqual(defaults.llm, {
    enabled: true,
    provider: 'openai-compatible',
    baseUrl: null,
    apiKeyRef: null,
    model: null,
    reasoningStyle: 'generic',
    timeoutMs: 30000,
    headers: {},
    priority: 0,
  });
  assert.deepEqual(defaults.embedding, {
    enabled: true,
    provider: 'noop',
    baseUrl: null,
    apiKeyRef: null,
    model: null,
    dimensions: null,
    batchSize: 64,
    waitTimeMillis: 50,
    maxPending: 1024,
    priority: 0,
  });
  assert.deepEqual(defaults.ai, {
    transport: { maxRetries: 8, timeoutMs: 60000, retryBudgetMs: 120000 },
    budget: {
      enabled: false,
      maxTokensPerTenant: 0,
      maxTokensPerRun: 0,
      promptPerMillionCny: 0,
      completionPerMillionCny: 0,
      embeddingPerMillionCny: 0,
    },
    routing: {
      enabled: false,
      strongModel: null,
      weakModel: null,
      strongReasoningStyle: null,
      weakReasoningStyle: null,
    },
    embedding: { cache: { enabled: true, scope: 'tenant', maxEntries: 1024 } },
    semanticCache: { enabled: false, scope: 'tenant', threshold: 0.92, maxEntries: 256 },
    agent: { maxSteps: 0, budgetChars: 40000 },
    usage: { scope: 'tenant' },
    persistence: { enabled: true },
  });
  assert.ok(Object.isFrozen(defaults.llm));
  assert.ok(Object.isFrozen(defaults.llm.headers));
  assert.ok(Object.isFrozen(defaults.embedding));
  assert.ok(Object.isFrozen(defaults.ai));
  assert.ok(Object.isFrozen(defaults.ai.transport));
  assert.ok(Object.isFrozen(defaults.ai.budget));
  assert.ok(Object.isFrozen(defaults.ai.routing));
  assert.ok(Object.isFrozen(defaults.ai.embedding));
  assert.ok(Object.isFrozen(defaults.ai.embedding.cache));
  assert.ok(Object.isFrozen(defaults.ai.semanticCache));
  assert.ok(Object.isFrozen(defaults.ai.agent));
  assert.ok(Object.isFrozen(defaults.ai.usage));
  assert.ok(Object.isFrozen(defaults.ai.persistence));

  const custom = parseUserConfig({
    dataDir: '/tmp',
    llm: {
      enabled: true,
      provider: 'x-acme',
      baseUrl: 'https://llm.example/v1',
      apiKeyRef: 'env://ACME_LLM_KEY',
      model: 'acme-chat',
      reasoningStyle: 'deepseek',
      timeoutMs: 45000,
      headers: { 'X-Org': 'acme' },
      priority: 7,
    },
    embedding: {
      enabled: true,
      provider: 'local-hash',
      model: 'hash-v1',
      dimensions: 16,
      batchSize: 8,
      waitTimeMillis: 0,
      maxPending: 16,
      priority: -3,
    },
    ai: {
      transport: { maxRetries: 2, timeoutMs: 5000, retryBudgetMs: 9000 },
      budget: {
        enabled: true,
        maxTokensPerTenant: 1000,
        maxTokensPerRun: 100,
        promptPerMillionCny: 1.5,
        completionPerMillionCny: 4,
        embeddingPerMillionCny: 0.25,
      },
      routing: {
        enabled: true,
        strongModel: 'r1',
        weakModel: 'chat-v3',
        strongReasoningStyle: 'deepseek',
        weakReasoningStyle: 'generic',
      },
      embedding: { cache: { enabled: false, scope: 'tenant', maxEntries: 32 } },
      semanticCache: { enabled: true, scope: 'tenant', threshold: 0.8, maxEntries: 12 },
      agent: { maxSteps: 8, budgetChars: 1024 },
      usage: { scope: 'tenant' },
      persistence: { enabled: false },
    },
  });
  assert.deepEqual(custom.llm, {
    enabled: true,
    provider: 'x-acme',
    baseUrl: 'https://llm.example/v1',
    apiKeyRef: 'env://ACME_LLM_KEY',
    model: 'acme-chat',
    reasoningStyle: 'deepseek',
    timeoutMs: 45000,
    headers: { 'X-Org': 'acme' },
    priority: 7,
  });
  assert.ok(Object.isFrozen(custom.llm.headers));
  assert.deepEqual(custom.embedding, {
    enabled: true,
    provider: 'local-hash',
    baseUrl: null,
    apiKeyRef: null,
    model: 'hash-v1',
    dimensions: 16,
    batchSize: 8,
    waitTimeMillis: 0,
    maxPending: 16,
    priority: -3,
  });
  assert.deepEqual(custom.ai.transport, { maxRetries: 2, timeoutMs: 5000, retryBudgetMs: 9000 });
  assert.equal(custom.ai.budget.enabled, true);
  assert.equal(custom.ai.routing.strongReasoningStyle, 'deepseek');
  assert.equal(custom.ai.embedding.cache.enabled, false);
  assert.equal(custom.ai.embedding.cache.maxEntries, 32);
  assert.equal(custom.ai.semanticCache.enabled, true);
  assert.equal(custom.ai.semanticCache.threshold, 0.8);
  assert.equal(custom.ai.semanticCache.maxEntries, 12);
  assert.equal(custom.ai.agent.maxSteps, 8);
  assert.equal(custom.ai.usage.scope, 'tenant');
  assert.deepEqual(custom.ai.persistence, { enabled: false });

  const httpEmbedding = parseUserConfig({
    dataDir: '/tmp',
    llm: { enabled: false, model: 'unused-model' },
    embedding: {
      provider: 'http',
      baseUrl: 'http://127.0.0.1:9000/v1',
      apiKeyRef: 'EMBED_KEY',
      model: 'embed-1',
      dimensions: 3,
    },
  });
  assert.equal(httpEmbedding.llm.baseUrl, null);
  assert.equal(httpEmbedding.llm.enabled, false);
  assert.equal(httpEmbedding.embedding.provider, 'http');
  assert.equal(httpEmbedding.embedding.dimensions, 3);
  const nullDimensions = parseUserConfig({
    dataDir: '/tmp',
    embedding: { provider: 'http', baseUrl: 'http://x', model: 'm', dimensions: null },
  });
  assert.equal(nullDimensions.embedding.dimensions, null);
  const partialAi = parseUserConfig({
    dataDir: '/tmp',
    llm: { provider: 'x-custom' },
    embedding: { provider: 'noop', enabled: false },
    ai: {
      budget: { enabled: true, maxTokensPerRun: 10 },
      routing: { enabled: true, weakModel: 'weak-1' },
    },
  });
  assert.equal(partialAi.llm.provider, 'x-custom');
  assert.equal(partialAi.embedding.enabled, false);
  assert.equal(partialAi.ai.budget.maxTokensPerTenant, 0);
  assert.equal(partialAi.ai.routing.strongModel, null);
});

test('AI extension configuration rejects malformed llm, embedding and ai fields', () => {
  const base = { dataDir: '/tmp' };
  const cases: readonly [Record<string, unknown>, string][] = [
    [{ llm: 'x' }, 'llm: must be an object'],
    [{ llm: { extra: 1 } }, 'llm.extra: unknown configuration key'],
    [{ llm: { enabled: 'yes' } }, 'llm.enabled: must be a boolean'],
    [{ llm: { provider: 'Bad' } }, "llm.provider: must be 'openai-compatible', 'noop' or an 'x-*' provider"],
    [{ llm: { provider: 'x-' } }, "llm.provider: must be 'openai-compatible', 'noop' or an 'x-*' provider"],
    [{ llm: { baseUrl: '' } }, 'llm.baseUrl: must be a non-empty string or null'],
    [{ llm: { baseUrl: 'ftp://host' } }, 'llm.baseUrl: must be an http(s) URL'],
    [{ llm: { baseUrl: 'not a url' } }, 'llm.baseUrl: must be an http(s) URL'],
    [{ llm: { apiKeyRef: 'bad-key!' } }, 'llm.apiKeyRef: must be an environment variable reference name'],
    [{ llm: { model: '   ' } }, 'llm.model: must be a non-empty string or null'],
    [{ llm: { model: 7 } }, 'llm.model: must be a non-empty string or null'],
    [{ llm: { reasoningStyle: 'o1' } }, "llm.reasoningStyle: must be 'generic' or 'deepseek'"],
    [{ llm: { timeoutMs: 0 } }, 'llm.timeoutMs: must be in [1, 600000]'],
    [{ llm: { timeoutMs: 600001 } }, 'llm.timeoutMs: must be in [1, 600000]'],
    [{ llm: { timeoutMs: 1.5 } }, 'llm.timeoutMs: must be an integer'],
    [{ llm: { headers: 'x' } }, 'llm.headers: must be an object of header entries'],
    [{ llm: { headers: { 'Bad Header': 'x' } } }, 'llm.headers.Bad Header: must be a valid header name'],
    [{ llm: { headers: { authorization: 'Bearer x' } } }, 'llm.headers.authorization: credential headers are forbidden'],
    [{ llm: { headers: { Authorization: 'Bearer x' } } }, 'llm.headers.Authorization: credential headers are forbidden'],
    [{ llm: { headers: { 'X-Api-Key': 'x' } } }, 'llm.headers.X-Api-Key: credential headers are forbidden'],
    [{ llm: { headers: { Cookie: 'a=b' } } }, 'llm.headers.Cookie: credential headers are forbidden'],
    [{ llm: { headers: { 'x-a': '' } } }, 'llm.headers.x-a: must be a single-line non-empty string'],
    [{ llm: { headers: { 'x-a': 7 } } }, 'llm.headers.x-a: must be a single-line non-empty string'],
    [{ llm: { headers: { 'x-a': 'a\nb' } } }, 'llm.headers.x-a: must be a single-line non-empty string'],
    [{ llm: { priority: 10001 } }, 'llm.priority: must be in [-10000, 10000]'],
    [{ llm: { priority: 1.5 } }, 'llm.priority: must be an integer'],
    [{ llm: { baseUrl: 'http://llm' } }, 'llm.model: is required when llm.baseUrl is set'],
    [{ llm: { model: 'm' } }, 'llm.baseUrl: is required when llm.model is set'],
    [{ embedding: 'x' }, 'embedding: must be an object'],
    [{ embedding: { extra: 1 } }, 'embedding.extra: unknown configuration key'],
    [{ embedding: { enabled: 'yes' } }, 'embedding.enabled: must be a boolean'],
    [
      { embedding: { provider: 'Bad' } },
      "embedding.provider: must be 'noop', 'http', 'local-hash' or an 'x-*' provider",
    ],
    [{ embedding: { apiKeyRef: '1BAD' } }, 'embedding.apiKeyRef: must be an environment variable reference name'],
    [{ embedding: { model: '' } }, 'embedding.model: must be a non-empty string or null'],
    [{ embedding: { dimensions: 0 } }, 'embedding.dimensions: must be in [1, 65536]'],
    [{ embedding: { dimensions: 65537 } }, 'embedding.dimensions: must be in [1, 65536]'],
    [{ embedding: { dimensions: 1.5 } }, 'embedding.dimensions: must be an integer'],
    [{ embedding: { batchSize: 0 } }, 'embedding.batchSize: must be in [1, 1024]'],
    [{ embedding: { batchSize: 1025 } }, 'embedding.batchSize: must be in [1, 1024]'],
    [{ embedding: { waitTimeMillis: -1 } }, 'embedding.waitTimeMillis: must be in [0, 60000]'],
    [{ embedding: { waitTimeMillis: 60001 } }, 'embedding.waitTimeMillis: must be in [0, 60000]'],
    [{ embedding: { maxPending: 0 } }, 'embedding.maxPending: must be in [1, 100000]'],
    [{ embedding: { maxPending: 100001 } }, 'embedding.maxPending: must be in [1, 100000]'],
    [
      { embedding: { batchSize: 10, maxPending: 5 } },
      'embedding.batchSize: must not exceed embedding.maxPending',
    ],
    [{ embedding: { priority: -10001 } }, 'embedding.priority: must be in [-10000, 10000]'],
    [
      { embedding: { provider: 'http', baseUrl: 'http://emb' } },
      'embedding.model: is required when embedding.baseUrl is set',
    ],
    [
      { embedding: { provider: 'http', model: 'm' } },
      'embedding.baseUrl: is required when embedding.model is set',
    ],
    [{ ai: 'x' }, 'ai: must be an object'],
    [{ ai: { extra: 1 } }, 'ai.extra: unknown configuration key'],
    [{ ai: { transport: 'x' } }, 'ai.transport: must be an object'],
    [{ ai: { transport: { extra: 1 } } }, 'ai.transport.extra: unknown configuration key'],
    [{ ai: { transport: { maxRetries: -1 } } }, 'ai.transport.maxRetries: must be in [0, 64]'],
    [{ ai: { transport: { maxRetries: 65 } } }, 'ai.transport.maxRetries: must be in [0, 64]'],
    [{ ai: { transport: { timeoutMs: 0 } } }, 'ai.transport.timeoutMs: must be in [1, 600000]'],
    [{ ai: { transport: { retryBudgetMs: 0 } } }, 'ai.transport.retryBudgetMs: must be in [1, 3600000]'],
    [{ ai: { transport: { retryBudgetMs: 3600001 } } }, 'ai.transport.retryBudgetMs: must be in [1, 3600000]'],
    [{ ai: { budget: 'x' } }, 'ai.budget: must be an object'],
    [{ ai: { budget: { extra: 1 } } }, 'ai.budget.extra: unknown configuration key'],
    [{ ai: { budget: { enabled: 'yes' } } }, 'ai.budget.enabled: must be a boolean'],
    [{ ai: { budget: { maxTokensPerTenant: -1 } } }, 'ai.budget.maxTokensPerTenant: must be in [0, 1000000000000]'],
    [{ ai: { budget: { maxTokensPerRun: 1000000000001 } } }, 'ai.budget.maxTokensPerRun: must be in [0, 1000000000000]'],
    [{ ai: { budget: { promptPerMillionCny: -1 } } }, 'ai.budget.promptPerMillionCny: must be a finite number in [0, 10000]'],
    [{ ai: { budget: { promptPerMillionCny: Number.NaN } } }, 'ai.budget.promptPerMillionCny: must be a finite number in [0, 10000]'],
    [{ ai: { budget: { completionPerMillionCny: 10001 } } }, 'ai.budget.completionPerMillionCny: must be a finite number in [0, 10000]'],
    [{ ai: { budget: { embeddingPerMillionCny: '1' } } }, 'ai.budget.embeddingPerMillionCny: must be a finite number in [0, 10000]'],
    [{ ai: { budget: { enabled: true } } }, 'ai.budget: must set maxTokensPerTenant or maxTokensPerRun when enabled'],
    [{ ai: { routing: 'x' } }, 'ai.routing: must be an object'],
    [{ ai: { routing: { extra: 1 } } }, 'ai.routing.extra: unknown configuration key'],
    [{ ai: { routing: { enabled: 'yes' } } }, 'ai.routing.enabled: must be a boolean'],
    [{ ai: { routing: { strongModel: ' ' } } }, 'ai.routing.strongModel: must be a non-empty string or null'],
    [{ ai: { routing: { weakModel: 7 } } }, 'ai.routing.weakModel: must be a non-empty string or null'],
    [{ ai: { routing: { strongReasoningStyle: 'x' } } }, "ai.routing.strongReasoningStyle: must be 'generic' or 'deepseek'"],
    [{ ai: { routing: { weakReasoningStyle: 'x' } } }, "ai.routing.weakReasoningStyle: must be 'generic' or 'deepseek'"],
    [{ ai: { routing: { enabled: true } } }, 'ai.routing: must set strongModel or weakModel when routing is enabled'],
    [{ ai: { embedding: 'x' } }, 'ai.embedding: must be an object'],
    [{ ai: { embedding: { extra: 1 } } }, 'ai.embedding.extra: unknown configuration key'],
    [{ ai: { embedding: { cache: 'x' } } }, 'ai.embedding.cache: must be an object'],
    [{ ai: { embedding: { cache: { extra: 1 } } } }, 'ai.embedding.cache.extra: unknown configuration key'],
    [{ ai: { embedding: { cache: { enabled: 'yes' } } } }, 'ai.embedding.cache.enabled: must be a boolean'],
    [{ ai: { embedding: { cache: { scope: 'global' } } } }, "ai.embedding.cache.scope: must be 'tenant'"],
    [{ ai: { embedding: { cache: { maxEntries: 0 } } } }, 'ai.embedding.cache.maxEntries: must be in [1, 100000]'],
    [{ ai: { embedding: { cache: { maxEntries: 100001 } } } }, 'ai.embedding.cache.maxEntries: must be in [1, 100000]'],
    [{ ai: { semanticCache: 'x' } }, 'ai.semanticCache: must be an object'],
    [{ ai: { semanticCache: { extra: 1 } } }, 'ai.semanticCache.extra: unknown configuration key'],
    [{ ai: { semanticCache: { enabled: 'yes' } } }, 'ai.semanticCache.enabled: must be a boolean'],
    [{ ai: { semanticCache: { scope: 'global' } } }, "ai.semanticCache.scope: must be 'tenant'"],
    [{ ai: { semanticCache: { threshold: 'x' } } }, 'ai.semanticCache.threshold: must be in (0, 1]'],
    [{ ai: { semanticCache: { threshold: 0 } } }, 'ai.semanticCache.threshold: must be in (0, 1]'],
    [{ ai: { semanticCache: { threshold: 1.01 } } }, 'ai.semanticCache.threshold: must be in (0, 1]'],
    [{ ai: { semanticCache: { threshold: Number.NaN } } }, 'ai.semanticCache.threshold: must be in (0, 1]'],
    [{ ai: { semanticCache: { maxEntries: 0 } } }, 'ai.semanticCache.maxEntries: must be in [1, 100000]'],
    [{ ai: { semanticCache: { maxEntries: 100001 } } }, 'ai.semanticCache.maxEntries: must be in [1, 100000]'],
    [{ ai: { agent: 'x' } }, 'ai.agent: must be an object'],
    [{ ai: { agent: { extra: 1 } } }, 'ai.agent.extra: unknown configuration key'],
    [{ ai: { agent: { maxSteps: -1 } } }, 'ai.agent.maxSteps: must be in [0, 1000]'],
    [{ ai: { agent: { maxSteps: 1001 } } }, 'ai.agent.maxSteps: must be in [0, 1000]'],
    [{ ai: { agent: { budgetChars: 0 } } }, 'ai.agent.budgetChars: must be in [1, 10000000]'],
    [{ ai: { agent: { budgetChars: 10000001 } } }, 'ai.agent.budgetChars: must be in [1, 10000000]'],
    [{ ai: { persistence: 'x' } }, 'ai.persistence: must be an object'],
    [{ ai: { persistence: { extra: 1 } } }, 'ai.persistence.extra: unknown configuration key'],
    [{ ai: { persistence: { enabled: 'yes' } } }, 'ai.persistence.enabled: must be a boolean'],
    [{ ai: { usage: 'x' } }, 'ai.usage: must be an object'],
    [{ ai: { usage: { extra: 1 } } }, 'ai.usage.extra: unknown configuration key'],
    [{ ai: { usage: { scope: 'global' } } }, "ai.usage.scope: must be 'tenant'"],
    [{ ai: { usage: { scope: 7 } } }, "ai.usage.scope: must be 'tenant'"],
  ];
  for (const [overrides, message] of cases) {
    assert.throws(() => parseUserConfig({ ...base, ...overrides }), { message });
  }
});

test('parseUserConfig defaults extension switches to enabled and validates overrides', () => {
  const defaults = parseUserConfig({ dataDir: '/tmp/nova' });
  const allEnabled = {
    workbench: true,
    ai: true,
    monitor: true,
    aws: true,
    gcp: true,
    mqs: true,
    virtualization: true,
  };
  assert.deepEqual(defaults.extensions, allEnabled);
  assert.ok(Object.isFrozen(defaults.extensions));

  const disabled = parseUserConfig({ dataDir: '/tmp/nova', extensions: { workbench: false, ai: false } });
  assert.deepEqual(disabled.extensions, { ...allEnabled, workbench: false, ai: false });

  const partial = parseUserConfig({ dataDir: '/tmp/nova', extensions: { ai: false } });
  assert.deepEqual(partial.extensions, { ...allEnabled, ai: false });

  const cases: readonly [unknown, string][] = [
    ['x', 'extensions: must be an object'],
    [{ extra: true }, 'extensions.extra: unknown configuration key'],
    [{ workbench: 'yes' }, 'extensions.workbench: must be a boolean'],
    [{ ai: 1 }, 'extensions.ai: must be a boolean'],
    [{ monitor: 'yes' }, 'extensions.monitor: must be a boolean'],
    [{ aws: 1 }, 'extensions.aws: must be a boolean'],
    [{ gcp: 0 }, 'extensions.gcp: must be a boolean'],
    [{ mqs: null }, 'extensions.mqs: must be a boolean'],
    [{ virtualization: 'on' }, 'extensions.virtualization: must be a boolean'],
  ];
  for (const [extensions, message] of cases) {
    assert.throws(() => parseUserConfig({ dataDir: '/tmp/nova', extensions }), { message });
  }
});

test('ontology configuration defaults, explicit values and frozen fields', () => {
  const defaults = parseUserConfig({ dataDir: '/tmp/nova' });
  assert.deepEqual(defaults.ontology, {
    projection: {
      enabled: true,
      entailment: { default: 'none' },
      epochFence: true,
      closure: { maxIterations: 64 },
    },
    grounding: { maxMentions: 256, caseFold: true },
    mapping: { sync: { enabled: false, intervalMillis: 60_000, autoPublish: false } },
    learning: {
      enabled: false,
      stopwords: [],
      minCount: 1,
      maxWords: 3,
      minCohesion: 0.5,
      maxRepair: 0,
    },
  });
  assert.ok(Object.isFrozen(defaults.ontology));
  assert.ok(Object.isFrozen(defaults.ontology.projection));
  assert.ok(Object.isFrozen(defaults.ontology.projection.entailment));
  assert.ok(Object.isFrozen(defaults.ontology.projection.closure));
  assert.ok(Object.isFrozen(defaults.ontology.grounding));
  assert.ok(Object.isFrozen(defaults.ontology.mapping.sync));
  assert.ok(Object.isFrozen(defaults.ontology.learning));
  assert.ok(Object.isFrozen(defaults.ontology.learning.stopwords));
  const configured = parseUserConfig({
    dataDir: '/tmp/nova',
    ontology: {
      projection: {
        enabled: false,
        entailment: { default: 'rl' },
        closure: { maxIterations: 5 },
      },
      grounding: { maxMentions: 10 },
      mapping: { sync: { enabled: true, intervalMillis: 1000 } },
      learning: {
        enabled: true,
        stopwords: ['the', 'of'],
        minCount: 2,
        maxWords: 4,
        minCohesion: 0.25,
        maxRepair: 2,
      },
    },
  });
  assert.deepEqual(configured.ontology, {
    projection: {
      enabled: false,
      entailment: { default: 'rl' },
      epochFence: true,
      closure: { maxIterations: 5 },
    },
    grounding: { maxMentions: 10, caseFold: true },
    mapping: { sync: { enabled: true, intervalMillis: 1000, autoPublish: false } },
    learning: {
      enabled: true,
      stopwords: ['the', 'of'],
      minCount: 2,
      maxWords: 4,
      minCohesion: 0.25,
      maxRepair: 2,
    },
  });
  const partial = parseUserConfig({
    dataDir: '/tmp/nova',
    ontology: { projection: { entailment: {} }, grounding: {}, mapping: { sync: {} }, learning: {} },
  });
  assert.equal(partial.ontology.projection.entailment.default, 'none');
  assert.equal(partial.ontology.grounding.maxMentions, 256);
  assert.equal(partial.ontology.mapping.sync.intervalMillis, 60_000);
  assert.equal(partial.ontology.learning.enabled, false);
  assert.equal(partial.ontology.learning.minCount, 1);
  assert.equal(partial.ontology.learning.maxWords, 3);
  assert.equal(partial.ontology.learning.minCohesion, 0.5);
  assert.equal(partial.ontology.learning.maxRepair, 0);
});

test('ontology configuration rejects malformed and frozen-unsafe values', () => {
  const cases: readonly [unknown, string][] = [
    ['x', 'ontology: must be an object'],
    [{ extra: true }, 'ontology.extra: unknown configuration key'],
    [{ projection: 'x' }, 'ontology.projection: must be an object'],
    [{ projection: { enabled: 'yes' } }, 'ontology.projection.enabled: must be a boolean'],
    [{ projection: { entailment: 'rl' } }, 'ontology.projection.entailment: must be an object'],
    [{ projection: { entailment: { default: 'bogus' } } }, "ontology.projection.entailment.default: must be one of 'none', 'rdfs', 'rl'"],
    [{ projection: { entailment: { default: 3 } } }, "ontology.projection.entailment.default: must be one of 'none', 'rdfs', 'rl'"],
    [{ projection: { epochFence: 'yes' } }, 'ontology.projection.epochFence: must be a boolean'],
    [{ projection: { epochFence: false } }, 'ontology.projection.epochFence: is frozen and cannot be disabled'],
    [{ projection: { closure: 'x' } }, 'ontology.projection.closure: must be an object'],
    [{ projection: { closure: { maxIterations: 0 } } }, 'ontology.projection.closure.maxIterations: must be in [1, 10000]'],
    [{ projection: { closure: { maxIterations: 1.5 } } }, 'ontology.projection.closure.maxIterations: must be an integer'],
    [{ grounding: 'x' }, 'ontology.grounding: must be an object'],
    [{ grounding: { maxMentions: 0 } }, 'ontology.grounding.maxMentions: must be in [1, 1000000]'],
    [{ grounding: { maxMentions: '10' } }, 'ontology.grounding.maxMentions: must be an integer'],
    [{ grounding: { caseFold: 'yes' } }, 'ontology.grounding.caseFold: must be a boolean'],
    [{ grounding: { caseFold: false } }, 'ontology.grounding.caseFold: is frozen and cannot be disabled'],
    [{ mapping: 'x' }, 'ontology.mapping: must be an object'],
    [{ mapping: { sync: 'x' } }, 'ontology.mapping.sync: must be an object'],
    [{ mapping: { sync: { enabled: 1 } } }, 'ontology.mapping.sync.enabled: must be a boolean'],
    [{ mapping: { sync: { intervalMillis: 0 } } }, 'ontology.mapping.sync.intervalMillis: must be in [1, 86400000]'],
    [{ mapping: { sync: { intervalMillis: 1.2 } } }, 'ontology.mapping.sync.intervalMillis: must be an integer'],
    [{ mapping: { sync: { autoPublish: 'yes' } } }, 'ontology.mapping.sync.autoPublish: must be a boolean'],
    [{ mapping: { sync: { autoPublish: true } } }, 'ontology.mapping.sync.autoPublish: is frozen and cannot be enabled'],
    [{ learning: 'x' }, 'ontology.learning: must be an object'],
    [{ learning: { extra: true } }, 'ontology.learning.extra: unknown configuration key'],
    [{ learning: { enabled: 'yes' } }, 'ontology.learning.enabled: must be a boolean'],
    [{ learning: { stopwords: 'x' } }, 'ontology.learning.stopwords: must be an array of non-empty strings'],
    [{ learning: { stopwords: ['ok', ''] } }, 'ontology.learning.stopwords: must be an array of non-empty strings'],
    [{ learning: { minCount: 0 } }, 'ontology.learning.minCount: must be in [1, 1000000]'],
    [{ learning: { minCount: 1.5 } }, 'ontology.learning.minCount: must be an integer'],
    [{ learning: { maxWords: 9 } }, 'ontology.learning.maxWords: must be in [1, 8]'],
    [{ learning: { maxWords: '3' } }, 'ontology.learning.maxWords: must be an integer'],
    [{ learning: { minCohesion: 1.5 } }, 'ontology.learning.minCohesion: must be a finite number in [0, 1]'],
    [{ learning: { minCohesion: 'x' } }, 'ontology.learning.minCohesion: must be a finite number in [0, 1]'],
    [{ learning: { minCohesion: Number.NaN } }, 'ontology.learning.minCohesion: must be a finite number in [0, 1]'],
    [{ learning: { maxRepair: -1 } }, 'ontology.learning.maxRepair: must be in [0, 16]'],
    [{ learning: { maxRepair: 1.5 } }, 'ontology.learning.maxRepair: must be an integer'],
  ];
  for (const [ontology, message] of cases) {
    assert.throws(() => parseUserConfig({ dataDir: '/tmp/nova', ontology }), { message });
  }
});

test('parseUserConfig validates the MQS Kafka listener block', () => {
  const defaults = parseUserConfig({ dataDir: '/tmp/nova' });
  assert.deepEqual(defaults.mqs, {
    kafka: {
      enabled: false,
      host: '127.0.0.1',
      port: 9092,
      tenant: 'default',
      requireSasl: false,
      users: [],
      tls: null,
    },
  });
  assert.ok(Object.isFrozen(defaults.mqs));
  assert.ok(Object.isFrozen(defaults.mqs.kafka));

  const empty = parseUserConfig({ dataDir: '/tmp/nova', mqs: {} });
  assert.equal(empty.mqs.kafka.enabled, false);

  const configured = parseUserConfig({
    dataDir: '/tmp/nova',
    mqs: {
      kafka: {
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        tenant: 'acme',
        requireSasl: true,
        users: [{ username: 'producer', tenant: 'acme', password: 'secret' }],
      },
    },
  });
  assert.equal(configured.mqs.kafka.enabled, true);
  assert.equal(configured.mqs.kafka.port, 0);
  assert.equal(configured.mqs.kafka.tenant, 'acme');
  assert.equal(configured.mqs.kafka.requireSasl, true);
  assert.equal(configured.mqs.kafka.users.length, 1);
  assert.equal(configured.mqs.kafka.users[0]!.tenant, 'acme');
  assert.equal(
    configured.mqs.kafka.users[0]!.passwordSha256,
    '2bb80d537b1da3e38bd30361aa855686bde0eacd7162fef6a25fe97bf527a25b',
  );
  assert.ok(Object.isFrozen(configured.mqs.kafka));
  assert.ok(Object.isFrozen(configured.mqs.kafka.users));

  const defaultTenantUser = parseUserConfig({
    dataDir: '/tmp/nova',
    mqs: {
      kafka: { enabled: false, users: [{ username: 'worker', password: 'pw' }] },
    },
  });
  assert.equal(defaultTenantUser.mqs.kafka.users[0]!.tenant, 'default');
  assert.equal(defaultTenantUser.mqs.kafka.host, '127.0.0.1');

  const cases: readonly [unknown, string][] = [
    ['x', 'mqs: must be an object'],
    [{ extra: true }, 'mqs.extra: unknown configuration key'],
    [{ kafka: 'x' }, 'mqs.kafka: must be an object'],
    [{ kafka: { extra: true } }, 'mqs.kafka.extra: unknown configuration key'],
    [{ kafka: { enabled: 'yes' } }, 'mqs.kafka.enabled: must be a boolean'],
    [{ kafka: { host: '' } }, 'mqs.kafka.host: must be a non-empty string'],
    [{ kafka: { host: 7 } }, 'mqs.kafka.host: must be a non-empty string'],
    [{ kafka: { port: 70000 } }, 'mqs.kafka.port: must be in [0, 65535]'],
    [{ kafka: { port: '1' } }, 'mqs.kafka.port: must be an integer'],
    [{ kafka: { tenant: 'Bad!' } }, 'mqs.kafka.tenant: must match [a-z0-9][a-z0-9-]{0,31}'],
    [{ kafka: { tenant: 7 } }, 'mqs.kafka.tenant: must match [a-z0-9][a-z0-9-]{0,31}'],
    [{ kafka: { requireSasl: 'yes' } }, 'mqs.kafka.requireSasl: must be a boolean'],
    [{ kafka: { users: 'x' } }, 'mqs.kafka.users: must be an array'],
    [{ kafka: { users: [{}] } }, 'mqs.kafka.users[0].username: must match [A-Za-z0-9][A-Za-z0-9_.@-]{0,47}'],
    [{ kafka: { users: [{ username: '-bad', password: 'x' }] } }, 'mqs.kafka.users[0].username: must match [A-Za-z0-9][A-Za-z0-9_.@-]{0,47}'],
    [{ kafka: { users: [{ username: 'user', tenant: 'Bad!', password: 'x' }] } }, 'mqs.kafka.users[0].tenant: must match [a-z0-9][a-z0-9-]{0,31}'],
    [{ kafka: { users: [{ username: 'user' }] } }, 'mqs.kafka.users[0].password: is required and must be a non-empty string'],
    [{ kafka: { users: [{ username: 'user', password: '' }] } }, 'mqs.kafka.users[0].password: is required and must be a non-empty string'],
    [
      { kafka: { users: [{ username: 'user', password: 'x' }, { username: 'user', password: 'y' }] } },
      'mqs.kafka.users[1].username: duplicate user user',
    ],
    [{ kafka: { requireSasl: true, users: [] } }, 'mqs.kafka.users: must not be empty when SASL is required'],
    [{ kafka: { tls: 'x' } }, 'mqs.kafka.tls: must be an object'],
    [{ kafka: { tls: { key: 5 } } }, 'mqs.kafka.tls.key: must be a PEM block'],
    [{ kafka: { tls: { key: 'nokey' } } }, 'mqs.kafka.tls.key: must be a PEM block'],
    [{ kafka: { tls: { key: '-----BEGIN PRIVATE KEY-----', cert: 'x' } } }, 'mqs.kafka.tls.key: must be a PEM block'],
    [
      { kafka: { tls: { key: '-----BEGIN PRIVATE KEY-----\n-----END PRIVATE KEY-----', cert: 'x' } } },
      'mqs.kafka.tls.cert: must be a PEM block',
    ],
    [
      { kafka: { tls: { key: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----', cert: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----' } } },
      'mqs.kafka.tls.ca: must be a PEM block',
    ],
    [
      { kafka: { tls: { key: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----', cert: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----', ca: 'x' } } },
      'mqs.kafka.tls.ca: must be a PEM block',
    ],
    [
      {
        kafka: {
          tls: {
            key: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----',
            cert: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----',
            ca: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----',
          },
        },
      },
      'mqs.kafka.tls: invalid TLS material:',
    ],
    [{ kafka: { tls: { port: 70000 } } }, 'mqs.kafka.tls.port: must be in [0, 65535]'],
    [{ kafka: { tls: { port: 0 } } }, 'mqs.kafka.tls.key: must be a PEM block'],
  ];
  for (const [mqs, message] of cases) {
    if (message.endsWith(':')) {
      assert.throws(() => parseUserConfig({ dataDir: '/tmp/nova', mqs }), {
        message: new RegExp(`^${message}`),
      });
    } else {
      assert.throws(() => parseUserConfig({ dataDir: '/tmp/nova', mqs }), { message });
    }
  }

  assert.throws(
    () =>
      parseUserConfig({
        dataDir: '/tmp/nova',
        extensions: { mqs: false },
        mqs: { kafka: { enabled: true } },
      }),
    { message: 'mqs.kafka.enabled: requires extensions.mqs' },
  );
});

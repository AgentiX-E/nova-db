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
  });
  assert.deepEqual(config.federation, {
    allow: [],
    authToken: null,
    timeoutMs: 600,
    quotaPerMinute: 1000,
    maxPathNodes: 64,
  });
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
      maxPathNodes: 12,
    },
  });
  assert.deepEqual(parsed.federation, {
    allow: ['https://data.example.org/sparql', 'http://localhost:9999/endpoint'],
    authToken: 'secret',
    timeoutMs: 50,
    quotaPerMinute: 7,
    maxPathNodes: 12,
  });
  const defaults = parseUserConfig({ ...base, federation: { allow: [] } });
  assert.equal(defaults.federation.authToken, null);
  assert.equal(defaults.federation.timeoutMs, 600);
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
  ];
  for (const [workbench, message] of cases) {
    assert.throws(() => parseUserConfig({ ...base, workbench }), { message });
  }
});

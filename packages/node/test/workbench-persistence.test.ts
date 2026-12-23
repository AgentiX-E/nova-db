import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { NovaError } from '../src/errors.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import { Engine, type EngineLimits } from '../src/store/engine.ts';
import { WorkbenchAuditLog } from '@agentix-e/novadb-extension-workbench';
import { LinkBus } from '@agentix-e/novadb-extension-workbench';
import { WorkbenchService } from '@agentix-e/novadb-extension-workbench';
import {
  WORKBENCH_STATE_FILENAME,
  WORKBENCH_STATE_VERSION,
  WorkbenchStateStore,
  workbenchStateCount,
  workbenchStateRecord,
  workbenchStateText,
} from '@agentix-e/novadb-extension-workbench';

const LIMITS: EngineLimits = {
  maxItemBytes: 262_144,
  maxBatchItems: 1000,
  defaultPageSize: 100,
  maxPageSize: 1000,
};

const SESSION_WORKBENCH = {
  link: {
    maxHops: 2,
    channels: [
      { channel: 'selection.class', type: 'id' },
      { channel: 'filter.region', type: 'filter' },
      { channel: 'tags.ids', type: 'ids' },
    ],
  },
  transports: { offered: ['sse', 'long-poll'], accept: [], require: [], mode: 'strict' },
  audit: { enabled: true },
};

interface HttpResult {
  status: number;
  headers: Headers;
  json: Record<string, unknown> | null;
  text: string;
}

interface RunningServer {
  base: string;
  server: NovaServer;
  close(): Promise<void>;
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function assertNova(fn: () => unknown, code: string, detail?: string | RegExp): NovaError {
  let captured: unknown;
  assert.throws(fn, (error: unknown) => {
    captured = error;
    return true;
  });
  assert.ok(captured instanceof NovaError, String(captured));
  assert.equal(captured.code, code);
  if (detail !== undefined) {
    const text = captured.detail ?? '';
    if (typeof detail === 'string') assert.equal(text, detail);
    else assert.match(text, detail);
  }
  return captured;
}

async function startIn(
  dir: string,
  overrides: Record<string, unknown> = {},
): Promise<RunningServer> {
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    workbench: SESSION_WORKBENCH,
    ...overrides,
  });
  const server = createNovaServer(config);
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    server,
    async close(): Promise<void> {
      await server.close();
    },
  };
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<HttpResult> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  if (text.length > 0 && (response.headers.get('content-type') ?? '').includes('json')) {
    json = JSON.parse(text) as Record<string, unknown>;
  }
  return { status: response.status, headers: response.headers, text, json };
}

function resultsOf(result: HttpResult): Record<string, unknown> {
  assert.equal(result.status, 200, result.text);
  const body = asRecord(result.json);
  return asRecord(body.results);
}

function assertProblem(result: HttpResult, status: number, code: string): Record<string, unknown> {
  assert.equal(result.status, status, result.text);
  assert.equal(result.headers.get('content-type'), 'application/problem+json; charset=utf-8');
  const body = asRecord(result.json);
  assert.equal(body.code, code);
  return body;
}

async function seedSales(base: string): Promise<void> {
  const created = await call(base, 'POST', '/tables', {
    tableName: 'sales',
    key: { partitionKey: 'region' },
  });
  assert.equal(created.status, 202);
  for (const [region, revenue] of [
    ['East', 120],
    ['West', 80],
  ] as const) {
    const put = await call(base, 'PUT', `/tables/sales/items/${region}`, { region, revenue });
    assert.equal(put.status, 200);
  }
}

async function compileBoard(base: string): Promise<Record<string, unknown>> {
  await seedSales(base);
  const compiled = await call(base, 'POST', '/workbench/charts/compile', {
    question: 'Revenue by region',
    query: { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' },
  });
  assert.equal(compiled.status, 200, compiled.text);
  return asRecord(resultsOf(compiled).view);
}

function writeState(path: string, state: unknown): void {
  writeFileSync(path, JSON.stringify(state), 'utf8');
}

test('workbench state store validates envelopes and writes atomically', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-state-'));
  try {
    const path = join(dir, WORKBENCH_STATE_FILENAME);
    const disabled = new WorkbenchStateStore({ enabled: false, path });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.path, path);
    assert.equal(disabled.load(), null);
    disabled.save({ version: WORKBENCH_STATE_VERSION, tenants: {} });
    assert.equal(existsSync(path), false);

    const store = new WorkbenchStateStore({ enabled: true, path: join(dir, 'nested', WORKBENCH_STATE_FILENAME) });
    assert.equal(store.enabled, true);
    assert.equal(store.load(), null);
    store.save({
      version: WORKBENCH_STATE_VERSION,
      tenants: { default: { links: { epoch: 0, seq: 0, channels: [] }, audit: [] } },
    });
    const target = store.path;
    assert.equal(statSync(target).mode & 0o777, 0o600);
    assert.deepEqual(store.load(), {
      version: WORKBENCH_STATE_VERSION,
      tenants: { default: { links: { epoch: 0, seq: 0, channels: [] }, audit: [] } },
    });

    const badCases: readonly [string, string | RegExp][] = [
      ['{bad', 'state file is not valid JSON'],
      ['[]', 'state must be a JSON object'],
      [JSON.stringify({ version: 1, tenants: {}, extra: true }), 'unknown state key extra'],
      [JSON.stringify({ version: 3, tenants: {} }), 'state version is not supported'],
      [JSON.stringify({ version: 1 }), 'state.tenants must be an object'],
      [JSON.stringify({ version: 1, tenants: [] }), 'state.tenants must be an object'],
    ];
    for (const [text, detail] of badCases) {
      writeFileSync(target, text, 'utf8');
      assertNova(() => store.load(), 'E_WORKBENCH_STATE_CORRUPT', detail);
    }

    writeFileSync(
      target,
      JSON.stringify({ version: 1, tenants: { legacy: { links: { epoch: 0, seq: 0, channels: [] }, audit: [] } } }),
      'utf8',
    );
    assert.deepEqual(store.load(), {
      version: WORKBENCH_STATE_VERSION,
      tenants: { legacy: { links: { epoch: 0, seq: 0, channels: [] }, audit: [] } },
    });

    assertNova(() => workbenchStateRecord(7, 'x'), 'E_WORKBENCH_STATE_CORRUPT', 'x must be an object');
    assertNova(() => workbenchStateCount('x', 'c'), 'E_WORKBENCH_STATE_CORRUPT', 'c must be a non-negative integer');
    assertNova(() => workbenchStateCount(1.5, 'c'), 'E_WORKBENCH_STATE_CORRUPT', 'c must be a non-negative integer');
    assertNova(() => workbenchStateCount(-1, 'c'), 'E_WORKBENCH_STATE_CORRUPT', 'c must be a non-negative integer');
    assertNova(() => workbenchStateText('', 't'), 'E_WORKBENCH_STATE_CORRUPT', 't must be a non-empty string');
    assertNova(() => workbenchStateText(5, 't'), 'E_WORKBENCH_STATE_CORRUPT', 't must be a non-empty string');
    assert.equal(workbenchStateCount(3, 'c'), 3);
    assert.equal(workbenchStateText('ok', 't'), 'ok');

    const readDir = join(dir, 'unreadable');
    mkdirSync(readDir);
    const unreadable = new WorkbenchStateStore({ enabled: true, path: readDir });
    assertNova(() => unreadable.load(), 'E_WORKBENCH_STATE_CORRUPT', /state file cannot be read/);

    const blocked = join(dir, 'blocked', WORKBENCH_STATE_FILENAME);
    mkdirSync(blocked, { recursive: true });
    const blockedStore = new WorkbenchStateStore({ enabled: true, path: blocked });
    assertNova(
      () => blockedStore.save({ version: WORKBENCH_STATE_VERSION, tenants: {} }),
      'E_WORKBENCH_STATE_PERSIST_FAILED',
      /unable to persist workbench state/,
    );
    assert.equal(existsSync(`${blocked}.tmp`), false);

    const stale = join(dir, 'stale', WORKBENCH_STATE_FILENAME);
    mkdirSync(`${stale}.tmp`, { recursive: true });
    mkdirSync(join(dir, 'stale'), { recursive: true });
    const staleStore = new WorkbenchStateStore({ enabled: true, path: stale });
    assertNova(
      () => staleStore.save({ version: WORKBENCH_STATE_VERSION, tenants: {} }),
      'E_WORKBENCH_STATE_PERSIST_FAILED',
      /unable to persist workbench state/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('link bus exports and restores epoch, sequence and channel values strictly', () => {
  const channels = [
    { channel: 'selection.class', type: 'id' as const },
    { channel: 'filter.region', type: 'filter' as const },
  ];
  const bus = new LinkBus({ channels });
  bus.publish({ channel: 'filter.region', value: { tier: 'gold', region: 'east' }, viewId: 'view-a' });
  bus.rebase(4);
  bus.publish({ channel: 'selection.class', value: 'cust-9', viewId: 'view-a', epoch: 4 });
  const exported = bus.exportState();
  assert.deepEqual(exported, {
    epoch: 4,
    seq: 2,
    channels: [{ channel: 'selection.class', value: 'cust-9' }],
  });
  const fresh = new LinkBus({ channels });
  assert.equal(fresh.exportState().channels.some((entry) => entry.value === null), false);
  fresh.restoreState(exported);
  assert.deepEqual(fresh.snapshot(), bus.snapshot());
  assert.equal(fresh.publish({ channel: 'filter.region', value: { region: 'west' }, viewId: 'v' }).seq, 3);

  const badCases: readonly [unknown, string | RegExp][] = [
    [null, 'links must be an object'],
    [{ epoch: 0, seq: 0, channels: [], extra: 1 }, 'unknown links key extra'],
    [{ epoch: 'x', seq: 0, channels: [] }, 'links.epoch must be a non-negative integer'],
    [{ epoch: 0, seq: -1, channels: [] }, 'links.seq must be a non-negative integer'],
    [{ epoch: 0, seq: 0, channels: 'x' }, 'links.channels must be an array'],
    [{ epoch: 0, seq: 0, channels: [7] }, 'links.channels[0] must be an object'],
    [
      { epoch: 0, seq: 0, channels: [{ channel: 'selection.class', value: 'x', extra: 1 }] },
      'unknown links.channels[0] key extra',
    ],
    [{ epoch: 0, seq: 0, channels: [{ channel: '', value: 'x' }] }, 'links.channels[0].channel must be a non-empty string'],
    [{ epoch: 0, seq: 0, channels: [{ channel: 'not.declared', value: 'x' }] }, /channel not\.declared is not declared/],
    [
      {
        epoch: 0,
        seq: 0,
        channels: [
          { channel: 'selection.class', value: 'x' },
          { channel: 'selection.class', value: 'y' },
        ],
      },
      'links.channels[1]: duplicate channel selection.class',
    ],
    [{ epoch: 0, seq: 0, channels: [{ channel: 'selection.class' }] }, 'links.channels[0].value is required'],
    [
      { epoch: 0, seq: 0, channels: [{ channel: 'selection.class', value: 9 }] },
      /links\.channels\[0\]: channel selection\.class expects a id value/,
    ],
    [
      { epoch: 0, seq: 0, channels: [{ channel: 'filter.region', value: { bad: null } }] },
      /links\.channels\[0\]: channel filter\.region expects a filter value/,
    ],
  ];
  for (const [value, detail] of badCases) {
    const target = new LinkBus({ channels });
    assertNova(() => target.restoreState(value), 'E_WORKBENCH_STATE_CORRUPT', detail);
    assert.deepEqual(target.snapshot(), { epoch: 0, seq: 0, channels: [
      { channel: 'filter.region', type: 'filter', value: null },
      { channel: 'selection.class', type: 'id', value: null },
    ] });
  }
});

test('audit log exports and restores hash-chained entries with strict validation', () => {
  const log = new WorkbenchAuditLog();
  log.append({ tick: 0, op: 'view.stream', target: 'view-a', result: { ok: true } });
  log.append({ tick: 1, op: 'action.dispatch', target: 'view-a', subject: 'approve', roles: ['analyst'], result: { ok: true } });
  const exported = log.exportState();
  assert.equal(exported.length, 2);
  const restored = new WorkbenchAuditLog();
  restored.restoreState(exported);
  assert.deepEqual(restored.entries(), log.entries());
  assert.deepEqual(restored.verify(), { ok: true });
  const next = restored.append({ tick: 2, op: 'view.stream', target: 'view-b', result: { ok: false } });
  assert.equal(next.seq, 3);
  assert.equal(next.prev, exported[1]!.hash);

  const base = asRecord(exported[0]);
  const badCases: readonly [unknown, string | RegExp][] = [
    ['x', 'audit must be an array'],
    [[7], 'audit[0] must be an object'],
    [[{ ...base, extra: 1 }], 'unknown audit[0] key extra'],
    [[{ ...base, seq: 0 }], 'audit[0].seq must be 1'],
    [[{ ...base, seq: '1' }], 'audit[0].seq must be a non-negative integer'],
    [[{ ...base, tick: -1 }], 'audit[0].tick must be a non-negative integer'],
    [[{ ...base, op: '' }], 'audit[0].op must be a non-empty string'],
    [[{ ...base, target: 5 }], 'audit[0].target must be a non-empty string'],
    [[{ ...base, subject: '' }], 'audit[0].subject must be a non-empty string'],
    [[{ ...base, roles: 'x' }], 'audit[0].roles must be an array of strings'],
    [[{ ...base, roles: [7] }], 'audit[0].roles must be an array of strings'],
    [[{ ...base, digest: '' }], 'audit[0].digest must be a non-empty string'],
    [[{ ...base, prev: 'x' }], 'audit[0].prev must be a sha256 hex digest'],
    [[{ ...base, hash: 'ABCD' }], 'audit[0].hash must be a sha256 hex digest'],
    [[{ ...base, digest: 'f'.repeat(64) }], /audit chain is broken at position 1/],
  ];
  for (const [value, detail] of badCases) {
    assertNova(() => new WorkbenchAuditLog().restoreState(value), 'E_WORKBENCH_STATE_CORRUPT', detail);
  }
});

test('workbench service restores persisted session state and rejects corrupt tenants', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-service-state-'));
  const engineDir = join(dir, 'engine');
  mkdirSync(engineDir);
  const statePath = join(dir, 'state.json');
  const channels = [{ channel: 'selection.class', type: 'id' as const }];
  try {
    const engine = Engine.open({ dataDir: engineDir, fsync: false, limits: LIMITS });

    const missing = new WorkbenchService(engine, { statePath, linkChannels: channels, auditEnabled: true });
    assert.deepEqual(missing.linkSnapshot('t'), {
      epoch: 0,
      seq: 0,
      channels: [{ channel: 'selection.class', type: 'id', value: null }],
    });

    const log = new WorkbenchAuditLog();
    const entry = log.append({ tick: 0, op: 'view.stream', target: 'view-a', result: { text: 'ok' } });
    writeState(statePath, {
      version: WORKBENCH_STATE_VERSION,
      tenants: {
        t1: {
          links: { epoch: 3, seq: 5, channels: [{ channel: 'selection.class', value: 'v1' }] },
          audit: log.exportState(),
        },
      },
    });
    const restored = new WorkbenchService(engine, { statePath, linkChannels: channels, auditEnabled: true });
    assert.deepEqual(restored.linkSnapshot('t1'), {
      epoch: 3,
      seq: 5,
      channels: [{ channel: 'selection.class', type: 'id', value: 'v1' }],
    });
    const audit = restored.audit('t1');
    assert.equal(audit.length, 1);
    assert.equal(audit.head, entry.hash);
    assert.deepEqual(audit.verification, { ok: true });
    assert.equal(restored.linkPublish('t1', { channel: 'selection.class', value: 'v2', viewId: 'view-a' }).seq, 6);
    const saved = asRecord(JSON.parse(readFileSync(statePath, 'utf8')));
    const tenant = asRecord(asRecord(saved.tenants).t1);
    assert.equal(asRecord(tenant.links).seq, 6);
    assert.equal((tenant.audit as unknown[]).length, 1);

    const quiet = new WorkbenchService(engine, { statePath, linkChannels: channels, auditEnabled: false });
    assert.equal(quiet.linkSnapshot('t1').epoch, 3);
    assertNova(() => quiet.audit('t1'), 'E_NOT_FOUND', 'workbench session audit is disabled');
    quiet.linkPublish('t1', { channel: 'selection.class', value: 'v3', viewId: 'view-a' });
    const quietSaved = asRecord(asRecord(asRecord(JSON.parse(readFileSync(statePath, 'utf8'))).tenants).t1);
    const preservedAudit = quietSaved.audit as Record<string, unknown>[];
    assert.equal(preservedAudit.length, 1);
    assert.equal(preservedAudit[0]?.hash, entry.hash);

    writeState(statePath, {
      version: WORKBENCH_STATE_VERSION,
      tenants: {
        audited: {
          links: { epoch: 0, seq: 0, channels: [] },
          audit: log.exportState(),
        },
      },
    });
    const auditOnly = new WorkbenchService(engine, {
      statePath,
      persistenceEnabled: true,
      linkChannels: channels,
      auditEnabled: false,
    });
    assert.equal(auditOnly.linkSnapshot('audited').epoch, 0);

    const persistedService = new WorkbenchService(engine, {
      statePath,
      linkChannels: channels,
      auditEnabled: true,
    });
    const view = persistedService.storeDescriptor('audited', {
      viewId: 'view-min',
      kind: 'chart.board',
      payload: { queryRef: 'query:1', alt: 'Chart', mark: 'bar', decidedBy: 'server' },
    });
    persistedService.stream('audited', view.viewId);
    const onlyAuditSaved = asRecord(asRecord(asRecord(JSON.parse(readFileSync(statePath, 'utf8'))).tenants).audited);
    assert.deepEqual(onlyAuditSaved.links, { epoch: 0, seq: 0, channels: [] });
    assert.equal((onlyAuditSaved.audit as unknown[]).length, 2);

    const unknownOp = new WorkbenchAuditLog();
    unknownOp.append({ tick: 0, op: 'custom.op', target: 'view-x', result: { ok: true } });
    writeState(statePath, {
      version: WORKBENCH_STATE_VERSION,
      tenants: { weird: { links: { epoch: 0, seq: 0, channels: [] }, audit: unknownOp.exportState() } },
    });
    const weird = new WorkbenchService(engine, { statePath, linkChannels: channels, auditEnabled: true });
    assertNova(() => weird.replay('weird'), 'E_AUDIT_UNKNOWN_OP', /no replay handler for audit op custom\.op/);

    const badTenants: readonly [unknown, string | RegExp][] = [
      [{ '': { links: { epoch: 0, seq: 0, channels: [] }, audit: [] } }, /tenants\.: tenant id must be a non-empty string/],
      [{ default: 'x' }, 'tenants.default: tenant must be an object'],
      [{ default: { links: { epoch: 0, seq: 0, channels: [] }, audit: [], extra: 1 } }, 'tenants.default: unknown tenant key extra'],
      [{ default: { audit: [] } }, 'tenants.default: links is required'],
      [{ default: { links: { epoch: 0, seq: 0, channels: [] }, audit: 'x' } }, 'tenants.default: audit must be an array'],
      [
        { default: { links: { epoch: 'x', seq: 0, channels: [] }, audit: [] } },
        'tenants.default: links.epoch must be a non-negative integer',
      ],
      [
        { default: { links: { epoch: 0, seq: 0, channels: [] }, audit: [{ seq: 0 }] } },
        /tenants\.default: audit\[0\]/,
      ],
      [
        { default: { links: { epoch: 0, seq: 0, channels: [{ channel: 'missing.channel', value: 'x' }] }, audit: [] } },
        /tenants\.default: links\.channels\[0\]: channel missing\.channel is not declared/,
      ],
    ];
    for (const [tenants, detail] of badTenants) {
      writeState(statePath, { version: WORKBENCH_STATE_VERSION, tenants });
      assertNova(
        () => new WorkbenchService(engine, { statePath, linkChannels: channels, auditEnabled: true }),
        'E_WORKBENCH_STATE_CORRUPT',
        detail,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench service restores persisted views and result sets strictly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-views-state-'));
  const engineDir = join(dir, 'engine');
  mkdirSync(engineDir);
  const statePath = join(dir, 'state.json');
  const channels = [{ channel: 'selection.class', type: 'id' as const }];
  const options = {
    statePath,
    linkChannels: channels,
    auditEnabled: false,
    maxViewsPerTenant: 2,
    maxCachedResultsPerTenant: 2,
    maxCachedRowsPerTenant: 2,
  };
  const minView = { viewId: 'view-min', kind: 'chart.board', payload: { queryRef: 'query:1' } };
  try {
    const engine = Engine.open({ dataDir: engineDir, fsync: false, limits: LIMITS });
    const writer = new WorkbenchService(engine, options);
    const view = writer.storeDescriptor('t1', minView);
    const layout = writer.createLayout('t1', { views: [{ viewId: view.viewId, region: 'main' }] });
    const saved = asRecord(JSON.parse(readFileSync(statePath, 'utf8')));
    assert.equal(saved.version, WORKBENCH_STATE_VERSION);
    const t1 = asRecord(asRecord(saved.tenants).t1);
    assert.equal((t1.views as unknown[]).length, 2);
    assert.deepEqual(t1.data, []);
    assert.deepEqual(t1.links, { epoch: 0, seq: 0, channels: [] });

    const reader = new WorkbenchService(engine, options);
    assert.deepEqual(
      reader.listViews('t1').map((entry) => entry.viewId),
      [view.viewId, layout.viewId],
    );
    assert.equal(reader.getLayout('t1', layout.viewId, []).view.kind, 'workbench.layout');

    writeState(statePath, {
      version: WORKBENCH_STATE_VERSION,
      tenants: {
        t2: {
          links: { epoch: 0, seq: 0, channels: [] },
          audit: [],
          data: [
            {
              queryRef: 'query:a',
              columns: ['region', 'revenue'],
              rows: [
                {
                  region: 'East',
                  revenue: 120,
                  nested: { ok: true, list: [1, 'two', null, false] },
                  note: null,
                },
              ],
            },
            { queryRef: 'query:b', columns: [], rows: [] },
          ],
        },
      },
    });
    const dataReader = new WorkbenchService(engine, options);
    assert.deepEqual(dataReader.getData('t2', 'query:a'), {
      queryRef: 'query:a',
      columns: ['region', 'revenue'],
      rows: [{ region: 'East', revenue: 120, nested: { ok: true, list: [1, 'two', null, false] }, note: null }],
      rowCount: 1,
    });
    dataReader.storeDescriptor('t2', minView);
    const savedAgain = asRecord(JSON.parse(readFileSync(statePath, 'utf8')));
    const t2 = asRecord(asRecord(savedAgain.tenants).t2);
    assert.equal((t2.data as unknown[]).length, 2);
    assert.equal((t2.views as unknown[]).length, 1);

    writeState(statePath, {
      version: 1,
      tenants: { legacy: { links: { epoch: 1, seq: 0, channels: [] }, audit: [] } },
    });
    const legacy = new WorkbenchService(engine, options);
    assert.equal(legacy.linkSnapshot('legacy').epoch, 1);
    assert.deepEqual(legacy.listViews('legacy'), []);

    const links = { epoch: 0, seq: 0, channels: [] };
    const viewA = { viewId: 'view-a', kind: 'chart.board', payload: { queryRef: 'query:a' } };
    const viewB = { viewId: 'view-b', kind: 'chart.board', payload: { queryRef: 'query:b' } };
    const viewC = { viewId: 'view-c', kind: 'chart.board', payload: { queryRef: 'query:c' } };
    const dataA = { queryRef: 'query:a', columns: ['a'], rows: [{ a: 1 }] };
    const badTenants: readonly [unknown, string | RegExp][] = [
      [{ default: { links, audit: [], views: 'x' } }, 'tenants.default: views must be an array'],
      [
        { default: { links, audit: [], views: [7] } },
        /tenants\.default: views\[0\]: view descriptor must be a JSON object/,
      ],
      [
        { default: { links, audit: [], views: [viewA, viewA] } },
        /tenants\.default: views\[1\]: duplicate viewId view-a/,
      ],
      [
        { default: { links, audit: [], views: [viewA, viewB, viewC] } },
        'tenants.default: views must contain at most 2 entries',
      ],
      [{ default: { links, audit: [], data: 'x' } }, 'tenants.default: data must be an array'],
      [{ default: { links, audit: [], data: [7] } }, 'tenants.default: data[0] must be an object'],
      [
        { default: { links, audit: [], data: [{ ...dataA, extra: 1 }] } },
        'tenants.default: unknown data[0] key extra',
      ],
      [
        { default: { links, audit: [], data: [{ ...dataA, queryRef: '' }] } },
        'tenants.default: data[0].queryRef must be a non-empty string',
      ],
      [
        { default: { links, audit: [], data: [dataA, dataA] } },
        'tenants.default: data[1]: duplicate queryRef query:a',
      ],
      [
        { default: { links, audit: [], data: [{ ...dataA, columns: 'x' }] } },
        'tenants.default: data[0].columns must be an array',
      ],
      [
        { default: { links, audit: [], data: [{ ...dataA, columns: [''] }] } },
        'tenants.default: data[0].columns[0] must be a non-empty string',
      ],
      [
        { default: { links, audit: [], data: [{ ...dataA, columns: ['a', 'a'] }] } },
        'tenants.default: data[0]: duplicate column a',
      ],
      [
        { default: { links, audit: [], data: [{ ...dataA, rows: 'x' }] } },
        'tenants.default: data[0].rows must be an array',
      ],
      [
        { default: { links, audit: [], data: [{ ...dataA, rows: [7] }] } },
        'tenants.default: data[0].rows[0] must be an object',
      ],
      [
        {
          default: {
            links,
            audit: [],
            data: [
              { ...dataA, rows: [{ a: 1 }, { a: 2 }] },
              { ...dataA, queryRef: 'query:b', rows: [{ a: 3 }] },
            ],
          },
        },
        'tenants.default: data must contain at most 2 rows',
      ],
      [
        {
          default: {
            links,
            audit: [],
            data: [
              dataA,
              { ...dataA, queryRef: 'query:b' },
              { ...dataA, queryRef: 'query:c' },
            ],
          },
        },
        'tenants.default: data must contain at most 2 entries',
      ],
    ];
    for (const [tenants, detail] of badTenants) {
      writeState(statePath, { version: WORKBENCH_STATE_VERSION, tenants });
      assertNova(
        () => new WorkbenchService(engine, options),
        'E_WORKBENCH_STATE_CORRUPT',
        detail,
      );
    }

    writeFileSync(
      statePath,
      '{"version":2,"tenants":{"default":{"links":{"epoch":0,"seq":0,"channels":[]},"audit":[],"data":[{"queryRef":"q","columns":["a"],"rows":[{"a":[1e400]}]}]}}}',
      'utf8',
    );
    assertNova(
      () => new WorkbenchService(engine, options),
      'E_WORKBENCH_STATE_CORRUPT',
      'tenants.default: data[0].rows[0].a[0] must be a finite number',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench link and audit persist across server restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-restart-'));
  let first: RunningServer | null = null;
  let second: RunningServer | null = null;
  try {
    first = await startIn(dir);
    const view = await compileBoard(first.base);
    const viewId = String(view.viewId);

    const published = await call(first.base, 'POST', '/workbench/link', {
      channel: 'filter.region',
      value: { tier: 'gold', region: 'east' },
      viewId,
    });
    assert.equal(published.status, 200, published.text);
    const selected = await call(first.base, 'POST', '/workbench/link', {
      channel: 'selection.class',
      value: 'cust-1',
      viewId,
    });
    assert.equal(selected.status, 200);
    const rebased = await call(first.base, 'POST', '/workbench/link/rebase', { epoch: 2 });
    assert.equal(rebased.status, 200);
    const afterRebase = await call(first.base, 'POST', '/workbench/link', {
      channel: 'selection.class',
      value: 'cust-2',
      viewId,
      epoch: 2,
    });
    assert.equal(afterRebase.status, 200);
    assert.equal(resultsOf(afterRebase).seq, 3);

    const streamed = await call(first.base, 'GET', `/workbench/stream?viewId=${viewId}`);
    assert.equal(streamed.status, 200);
    const before = resultsOf(await call(first.base, 'GET', '/workbench/audit'));
    assert.equal(before.length, 1);
    const beforeEntry = asRecord((before.entries as unknown[])[0]);

    const statePath = join(dir, WORKBENCH_STATE_FILENAME);
    assert.equal(existsSync(statePath), true);
    assert.equal(statSync(statePath).mode & 0o777, 0o600);
    const state = asRecord(JSON.parse(readFileSync(statePath, 'utf8')));
    assert.equal(state.version, WORKBENCH_STATE_VERSION);
    const defaultTenant = asRecord(asRecord(state.tenants).default);
    assert.deepEqual(defaultTenant.links, {
      epoch: 2,
      seq: 3,
      channels: [{ channel: 'selection.class', value: 'cust-2' }],
    });
    assert.equal((defaultTenant.audit as unknown[]).length, 1);
    assert.equal(readFileSync(statePath, 'utf8').includes('cust-1'), false);

    await first.close();
    first = null;

    second = await startIn(dir);
    const linkAfter = resultsOf(await call(second.base, 'GET', '/workbench/link'));
    assert.equal(linkAfter.epoch, 2);
    assert.equal(linkAfter.seq, 3);
    assert.deepEqual(linkAfter.channels, [
      { channel: 'filter.region', type: 'filter', value: null },
      { channel: 'selection.class', type: 'id', value: 'cust-2' },
      { channel: 'tags.ids', type: 'ids', value: null },
    ]);
    const viewsAfter = resultsOf(await call(second.base, 'GET', '/workbench/views'));
    assert.equal(
      (viewsAfter.views as readonly Record<string, unknown>[]).some((entry) => entry.viewId === viewId),
      true,
    );
    const queryRef = String(asRecord(view.payload).queryRef);
    const dataAfter = await call(second.base, 'GET', `/workbench/data/${encodeURIComponent(queryRef)}`);
    assert.equal(dataAfter.status, 200, dataAfter.text);
    const dataBody = resultsOf(dataAfter);
    assert.equal(dataBody.rowCount, 2);
    assert.equal(dataBody.queryRef, queryRef);

    const nextPublish = await call(second.base, 'POST', '/workbench/link', {
      channel: 'selection.class',
      value: 'cust-3',
      viewId,
    });
    assert.equal(nextPublish.status, 200);
    assert.equal(resultsOf(nextPublish).seq, 4);

    const auditAfter = resultsOf(await call(second.base, 'GET', '/workbench/audit'));
    assert.equal(auditAfter.length, 1);
    assert.equal(auditAfter.head, before.head);
    assert.deepEqual(auditAfter.verification, { ok: true });
    assert.deepEqual((auditAfter.entries as unknown[])[0], beforeEntry);

    const replayAfterRestart = resultsOf(await call(second.base, 'POST', '/workbench/replay'));
    assert.equal(replayAfterRestart.ok, true);
    assert.equal(replayAfterRestart.applied, 1);
    assert.equal(replayAfterRestart.head, before.head);

    const restoredView = await call(second.base, 'POST', '/workbench/views', view);
    assert.equal(restoredView.status, 201);
    const replay = resultsOf(await call(second.base, 'POST', '/workbench/replay'));
    assert.equal(replay.ok, true);
    assert.equal(replay.applied, 1);
    assert.equal(replay.head, before.head);

    const secondStream = await call(second.base, 'GET', `/workbench/stream?viewId=${viewId}`);
    assert.equal(secondStream.status, 200);
    const afterTwo = resultsOf(await call(second.base, 'GET', '/workbench/audit'));
    assert.equal(afterTwo.length, 2);
    assert.equal(asRecord((afterTwo.entries as unknown[])[1]).prev, before.head);
    assert.deepEqual(afterTwo.verification, { ok: true });
  } finally {
    if (first !== null) await first.close();
    if (second !== null) await second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench persistence can be disabled and reports write failures without losing memory state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-persist-fail-'));
  const statePath = join(dir, WORKBENCH_STATE_FILENAME);
  let running: RunningServer | null = null;
  try {
    running = await startIn(dir, { workbench: { ...SESSION_WORKBENCH, persistence: { enabled: false } } });
    const published = await call(running.base, 'POST', '/workbench/link', {
      channel: 'selection.class',
      value: 'cust-off',
      viewId: 'view-a',
    });
    assert.equal(published.status, 200);
    assert.equal(resultsOf(await call(running.base, 'GET', '/workbench/link')).seq, 1);
    assert.equal(existsSync(statePath), false);
    await running.close();

    running = await startIn(dir);
    assert.equal(resultsOf(await call(running.base, 'GET', '/workbench/link')).seq, 0);
    await running.close();
    running = null;

    mkdirSync(`${statePath}.tmp`, { recursive: true });
    running = await startIn(dir);
    assertProblem(
      await call(running.base, 'POST', '/workbench/link', {
        channel: 'selection.class',
        value: 'cust-1',
        viewId: 'view-a',
      }),
      500,
      'E_WORKBENCH_STATE_PERSIST_FAILED',
    );
    const retained = resultsOf(await call(running.base, 'GET', '/workbench/link'));
    assert.equal(retained.seq, 1);
    assert.deepEqual(retained.channels, [
      { channel: 'filter.region', type: 'filter', value: null },
      { channel: 'selection.class', type: 'id', value: 'cust-1' },
      { channel: 'tags.ids', type: 'ids', value: null },
    ]);
    assertProblem(
      await call(running.base, 'POST', '/workbench/link/rebase', { epoch: 1 }),
      500,
      'E_WORKBENCH_STATE_PERSIST_FAILED',
    );
    const rebased = resultsOf(await call(running.base, 'GET', '/workbench/link'));
    assert.equal(rebased.epoch, 1);
    assert.equal(asRecord((rebased.channels as unknown[])[1]).value, null);
  } finally {
    if (running !== null) await running.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench state store serializes writers with a cross-process file lock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-lock-'));
  const path = join(dir, WORKBENCH_STATE_FILENAME);
  const lockPath = `${path}.lock`;
  const child = spawn(
    process.execPath,
    [
      '-e',
      `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(lockPath)}, JSON.stringify({ pid: process.pid, at: Date.now() })); process.on('SIGTERM', () => { fs.unlinkSync(${JSON.stringify(lockPath)}); process.exit(0); }); process.stdout.write('locked'); setTimeout(() => {}, 15000);`,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  try {
    await new Promise<void>((resolve, reject) => {
      child.stdout.once('data', () => resolve());
      child.once('error', reject);
    });
    const store = new WorkbenchStateStore({ enabled: true, path, lockTimeoutMs: 40, lockRetryMs: 5 });
    const started = Date.now();
    assertNova(
      () => store.save({ version: WORKBENCH_STATE_VERSION, tenants: {} }),
      'E_WORKBENCH_STATE_LOCKED',
      'workbench state file is locked by another process',
    );
    assert.equal(Date.now() - started >= 30, true);
    assert.equal(existsSync(lockPath), true);
    assert.equal(existsSync(path), false);
    child.kill();
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    store.save({
      version: WORKBENCH_STATE_VERSION,
      tenants: { default: { links: { epoch: 0, seq: 0, channels: [] }, audit: [] } },
    });
    assert.equal(existsSync(lockPath), false);
    assert.deepEqual(store.load()?.tenants, {
      default: { links: { epoch: 0, seq: 0, channels: [] }, audit: [] },
    });

    const lockedContents = [
      JSON.stringify({ pid: 1, at: Date.now() - 60_000 }),
      'not json',
      '[]',
      JSON.stringify({ pid: 1 }),
      JSON.stringify({ at: null }),
      '{"at":1e999}',
    ];
    const reclaim = new WorkbenchStateStore({
      enabled: true,
      path,
      lockStaleMs: 1000,
      lockTimeoutMs: 60,
      lockRetryMs: 5,
    });
    for (const content of lockedContents) {
      writeFileSync(lockPath, content, 'utf8');
      reclaim.save({ version: WORKBENCH_STATE_VERSION, tenants: {} });
      assert.equal(existsSync(lockPath), false);
    }
    writeFileSync(lockPath, JSON.stringify({ pid: 1, at: Date.now() }), 'utf8');
    assertNova(
      () => reclaim.save({ version: WORKBENCH_STATE_VERSION, tenants: {} }),
      'E_WORKBENCH_STATE_LOCKED',
      'workbench state file is locked by another process',
    );
    rmSync(lockPath, { force: true });

    const directoryLock = join(dir, 'dir-lock.json.lock');
    mkdirSync(directoryLock);
    const dirLockStore = new WorkbenchStateStore({
      enabled: true,
      path: join(dir, 'dir-lock.json'),
      lockTimeoutMs: 20,
      lockRetryMs: 5,
    });
    assertNova(
      () => dirLockStore.save({ version: WORKBENCH_STATE_VERSION, tenants: {} }),
      'E_WORKBENCH_STATE_LOCKED',
      'workbench state file is locked by another process',
    );

    const longPath = join(dir, `${'x'.repeat(252)}.json`);
    const longStore = new WorkbenchStateStore({ enabled: true, path: longPath, lockTimeoutMs: 10 });
    assertNova(
      () => longStore.save({ version: WORKBENCH_STATE_VERSION, tenants: {} }),
      'E_WORKBENCH_STATE_PERSIST_FAILED',
      /unable to acquire workbench state lock|unable to persist workbench state/,
    );

    const fileParent = join(dir, 'not-a-directory');
    writeFileSync(fileParent, 'x', 'utf8');
    const parentStore = new WorkbenchStateStore({
      enabled: true,
      path: join(fileParent, WORKBENCH_STATE_FILENAME),
    });
    assertNova(
      () => parentStore.save({ version: WORKBENCH_STATE_VERSION, tenants: {} }),
      'E_WORKBENCH_STATE_PERSIST_FAILED',
      /unable to persist workbench state/,
    );
  } finally {
    if (child.exitCode === null) child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench state store merge runs under lock and never clobbers corrupt state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-merge-store-'));
  try {
    const path = join(dir, WORKBENCH_STATE_FILENAME);
    const store = new WorkbenchStateStore({ enabled: true, path });
    const base = {
      version: WORKBENCH_STATE_VERSION as typeof WORKBENCH_STATE_VERSION,
      tenants: { a: { links: { epoch: 0, seq: 0, channels: [] }, audit: [] } },
    };
    let calls = 0;
    const noMerge = store.save(base, () => {
      calls += 1;
      return base;
    });
    assert.equal(calls, 0);
    assert.deepEqual(noMerge, base);

    const incoming = {
      version: WORKBENCH_STATE_VERSION as typeof WORKBENCH_STATE_VERSION,
      tenants: { b: { links: { epoch: 0, seq: 0, channels: [] }, audit: [] } },
    };
    const mergedOutcome = store.save(incoming, (current, next) => {
      calls += 1;
      assert.deepEqual(current, base);
      assert.deepEqual(next, incoming);
      return {
        version: WORKBENCH_STATE_VERSION,
        tenants: { ...current.tenants, ...next.tenants },
      };
    });
    assert.equal(calls, 1);
    assert.deepEqual(Object.keys(mergedOutcome.tenants).sort(), ['a', 'b']);
    assert.deepEqual(store.load(), mergedOutcome);

    const disabled = new WorkbenchStateStore({ enabled: false, path: join(dir, 'off.json') });
    const passthrough = disabled.save(incoming, () => {
      calls += 1;
      return base;
    });
    assert.equal(calls, 1);
    assert.deepEqual(passthrough, incoming);

    const sentinel = new WorkbenchStateStore({ enabled: true, path: join(dir, 'missing.json') });
    const created = sentinel.save(base, (current) => current);
    assert.deepEqual(created, base);

    writeFileSync(path, '{bad', 'utf8');
    assertNova(
      () => store.save(incoming, (current) => current),
      'E_WORKBENCH_STATE_CORRUPT',
      'state file is not valid JSON',
    );
    assert.equal(readFileSync(path, 'utf8'), '{bad');
    assert.equal(existsSync(`${path}.tmp`), false);

    const boom = store.save.bind(store);
    writeFileSync(path, JSON.stringify(base), 'utf8');
    assertNova(
      () =>
        boom(incoming, () => {
          throw new NovaError('E_VIEW_BAD_INPUT', 'merge failed');
        }),
      'E_VIEW_BAD_INPUT',
      'merge failed',
    );
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), base);
    assert.equal(existsSync(`${path}.tmp`), false);

    const unreadableDir = join(dir, 'dir-current');
    mkdirSync(unreadableDir);
    const unreadable = new WorkbenchStateStore({ enabled: true, path: unreadableDir });
    assertNova(
      () => unreadable.save(incoming, (current) => current),
      'E_WORKBENCH_STATE_CORRUPT',
      /state file cannot be read/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent workbench services merge views, result sets, links and audit chains', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-concurrent-'));
  const engineDir = join(dir, 'engine');
  mkdirSync(engineDir);
  const statePath = join(dir, 'state.json');
  const channels = [
    { channel: 'selection.class', type: 'id' as const },
    { channel: 'filter.region', type: 'filter' as const },
  ];
  const options = {
    statePath,
    linkChannels: channels,
    auditEnabled: true,
    maxViewsPerTenant: 3,
    maxCachedResultsPerTenant: 2,
    maxCachedRowsPerTenant: 4,
  };
  try {
    const engine = Engine.open({ dataDir: engineDir, fsync: false, limits: LIMITS });
    engine.createTable({ tableName: 'sales', key: { partitionKey: 'region' } }, undefined, 't1');
    engine.putItem('sales', { partitionKey: 'East' }, { region: 'East', revenue: 120 }, { tenant: 't1' });
    engine.putItem('sales', { partitionKey: 'West' }, { region: 'West', revenue: 80 }, { tenant: 't1' });
    const first = new WorkbenchService(engine, options);
    const second = new WorkbenchService(engine, options);

    first.storeDescriptor('t1', {
      viewId: 'view-a',
      kind: 'chart.board',
      payload: { queryRef: 'query:a' },
    });
    second.storeDescriptor('t1', {
      viewId: 'view-b',
      kind: 'chart.board',
      payload: { queryRef: 'query:b' },
    });
    assert.deepEqual(second.listViews('t1').map((view) => view.viewId), ['view-a', 'view-b']);
    first.linkPublish('t1', { channel: 'selection.class', value: 'one', viewId: 'view-a' });
    assert.deepEqual(first.listViews('t1').map((view) => view.viewId), ['view-a', 'view-b']);
    second.linkPublish('t1', {
      channel: 'filter.region',
      value: { region: 'east' },
      viewId: 'view-b',
    });
    const merged = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    const t1 = asRecord(asRecord(merged.tenants).t1);
    assert.deepEqual(t1.links, {
      epoch: 0,
      seq: 2,
      channels: [
        { channel: 'filter.region', value: { region: 'east' } },
        { channel: 'selection.class', value: 'one' },
      ],
    });
    assert.deepEqual(second.linkSnapshot('t1').seq, 2);

    first.stream('t1', 'view-a');
    second.stream('t1', 'view-b');
    const audited = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    const auditEntries = asRecord(asRecord(audited.tenants).t1).audit as Record<string, unknown>[];
    assert.equal(auditEntries.length, 2);
    assert.equal(auditEntries[1]?.prev, auditEntries[0]?.hash);
    const secondAudit = second.audit('t1');
    assert.equal(secondAudit.length, 2);
    assert.deepEqual(secondAudit.verification, { ok: true });
    const fresh = new WorkbenchService(engine, options);
    assert.deepEqual(fresh.audit('t1').verification, { ok: true });
    assert.equal(fresh.replay('t1').applied, 2);

    const stale = new WorkbenchService(engine, options);
    const writer = new WorkbenchService(engine, options);
    const compiledA = writer.compileChart('t1', {
      question: 'Revenue by region',
      query: { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' },
    });
    stale.compileChart('t1', {
      question: 'Total revenue by region',
      query: { lang: 'sql', tables: ['sales'], text: 'SELECT region FROM sales' },
      title: 'Regions',
    });
    const mergedViews = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    const dataList = asRecord(asRecord(mergedViews.tenants).t1).data as unknown[];
    const cachedA = String(asRecord(compiledA.view.payload).queryRef);
    const loaded = new WorkbenchService(engine, options);
    assert.equal(loaded.getData('t1', cachedA).rowCount, 2);
    assert.equal(dataList.length, 2);
    assert.equal(loaded.listViews('t1').length, 3);

    const rebased = new WorkbenchService(engine, options);
    const staleRebase = new WorkbenchService(engine, options);
    rebased.linkRebase('t1', { epoch: 2 });
    assertNova(
      () => staleRebase.linkRebase('t1', { epoch: 1 }),
      'E_LINK_STALE_EPOCH',
      /epoch 1 does not advance past 2/,
    );
    assert.equal(loaded.linkSnapshot('t1').epoch, 2);
    const rebaseFresh = new WorkbenchService(engine, options);
    assert.equal(rebaseFresh.linkSnapshot('t1').epoch, 2);
    assert.equal(rebaseFresh.linkSnapshot('t1').seq, 2);

    const freshTenant = new WorkbenchService(engine, options);
    freshTenant.storeDescriptor('t2', {
      viewId: 'view-t2',
      kind: 'chart.board',
      payload: { queryRef: 'query:t2' },
    });
    const withTenant = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(Object.keys(asRecord(withTenant.tenants)).sort(), ['t1', 't2']);

    writeFileSync(
      statePath,
      JSON.stringify({
        version: WORKBENCH_STATE_VERSION,
        tenants: { t1: { links: { epoch: 0, seq: 0, channels: [] }, audit: [], bogus: 1 } },
      }),
      'utf8',
    );
    assertNova(
      () => new WorkbenchService(engine, options),
      'E_WORKBENCH_STATE_CORRUPT',
      'tenants.t1: unknown tenant key bogus',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('separate workbench-gateway processes merge concurrent state without clobbering', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-multiproc-'));
  const statePath = join(dir, WORKBENCH_STATE_FILENAME);
  const channels = [
    { channel: 'selection.class', type: 'id' as const },
    { channel: 'filter.region', type: 'filter' as const },
  ];
  const options = { statePath, linkChannels: channels, auditEnabled: true };
  const script = `
import { WorkbenchService } from '@agentix-e/novadb-extension-workbench';
import { createInterface } from 'node:readline';
const service = new WorkbenchService({ query() { return { results: { rows: [] } }; } }, {
  statePath: process.argv[1],
  linkChannels: ${JSON.stringify(channels)},
  auditEnabled: true,
});
process.stdout.write(JSON.stringify({ ready: true, views: service.listViews('t1').map((view) => view.viewId) }) + '\\n');
const lines = createInterface({ input: process.stdin });
lines.once('line', () => {
  service.storeDescriptor('t1', { viewId: 'view-child', kind: 'chart.board', payload: { queryRef: 'query:child' } });
  service.linkPublish('t1', { channel: 'filter.region', value: { region: 'east' }, viewId: 'view-child' });
  service.stream('t1', 'view-base');
  process.stdout.write(JSON.stringify({
    done: true,
    views: service.listViews('t1').map((view) => view.viewId),
    snapshot: service.linkSnapshot('t1'),
    audit: service.audit('t1').length,
  }) + '\\n');
  process.exit(0);
});
`;
  try {
    const seed = new WorkbenchService(
      { query: () => ({ results: { rows: [] } }) } as never,
      options,
    );
    seed.storeDescriptor('t1', {
      viewId: 'view-base',
      kind: 'chart.board',
      payload: { queryRef: 'query:base' },
    });
    const child = spawn(
      process.execPath,
      ['--conditions=development', '--input-type=module', '-e', script, statePath],
      { cwd: resolve(import.meta.dirname, '..'), stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let buffer = '';
    const waiters = new Map<string, (message: Record<string, unknown>) => void>();
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const index = buffer.indexOf('\n');
        if (index < 0) break;
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.trim().length === 0) continue;
        const message = JSON.parse(line) as Record<string, unknown>;
        const waiter = message.ready === true ? waiters.get('ready') : waiters.get('done');
        if (message.ready === true) waiters.delete('ready');
        if (message.done === true) waiters.delete('done');
        waiter?.(message);
      }
    });
    const ready = await new Promise<Record<string, unknown>>((resolvePromise) => {
      waiters.set('ready', resolvePromise);
    });
    assert.deepEqual(ready.views, ['view-base']);

    const parent = new WorkbenchService(
      { query: () => ({ results: { rows: [] } }) } as never,
      options,
    );
    parent.storeDescriptor('t1', {
      viewId: 'view-parent',
      kind: 'chart.board',
      payload: { queryRef: 'query:parent' },
    });
    parent.linkPublish('t1', { channel: 'selection.class', value: 'parent', viewId: 'view-parent' });
    const parentAudit = parent.stream('t1', 'view-parent');
    assert.equal(parentAudit.includes('RUN_FINISHED'), true);

    const donePromise = new Promise<Record<string, unknown>>((resolvePromise) => {
      waiters.set('done', resolvePromise);
    });
    child.stdin.write('go\n');
    const done = await donePromise;
    const exitCode = await new Promise<number | null>((resolvePromise) => {
      child.once('exit', (code) => resolvePromise(code));
    });
    assert.equal(exitCode, 0);
    assert.deepEqual(done.views, ['view-base', 'view-parent', 'view-child']);
    assert.deepEqual(done.snapshot, {
      epoch: 0,
      seq: 2,
      channels: [
        { channel: 'filter.region', type: 'filter', value: { region: 'east' } },
        { channel: 'selection.class', type: 'id', value: 'parent' },
      ],
    });
    assert.equal(done.audit, 2);

    const finalState = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    const tenant = asRecord(asRecord(finalState.tenants).t1);
    assert.equal((tenant.views as unknown[]).length, 3);
    const auditEntries = tenant.audit as Record<string, unknown>[];
    assert.equal(auditEntries.length, 2);
    assert.equal(auditEntries[1]?.prev, auditEntries[0]?.hash);
    const reader = new WorkbenchService(
      { query: () => ({ results: { rows: [] } }) } as never,
      options,
    );
    assert.deepEqual(reader.audit('t1').verification, { ok: true });
    assert.equal(reader.replay('t1').applied, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench state merge surfaces corrupt concurrent tenants and enforces merged bounds', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-merge-bounds-'));
  const engineDir = join(dir, 'engine');
  mkdirSync(engineDir);
  const statePath = join(dir, 'state.json');
  const channels = [{ channel: 'selection.class', type: 'id' as const }];
  const options = {
    statePath,
    linkChannels: channels,
    auditEnabled: true,
    maxViewsPerTenant: 1,
    maxCachedResultsPerTenant: 1,
    maxCachedRowsPerTenant: 2,
  };
  const base = {
    version: WORKBENCH_STATE_VERSION,
    tenants: { t1: { links: { epoch: 0, seq: 0, channels: [] }, audit: [] } },
  };
  try {
    const engine = Engine.open({ dataDir: engineDir, fsync: false, limits: LIMITS });
    engine.createTable({ tableName: 'sales', key: { partitionKey: 'region' } }, undefined, 't1');
    engine.putItem('sales', { partitionKey: 'East' }, { region: 'East', revenue: 120 }, { tenant: 't1' });
    engine.putItem('sales', { partitionKey: 'West' }, { region: 'West', revenue: 80 }, { tenant: 't1' });
    writeFileSync(statePath, JSON.stringify(base), 'utf8');
    const live = new WorkbenchService(engine, options);
    const corruptCases: readonly [unknown, string][] = [
      [
        { version: WORKBENCH_STATE_VERSION, tenants: { t1: { links: { epoch: 0, seq: 0, channels: [] }, audit: [], extra: 1 } } },
        'tenants.t1: unknown tenant key extra',
      ],
      [
        { version: WORKBENCH_STATE_VERSION, tenants: { t1: { audit: [] } } },
        'tenants.t1: links is required',
      ],
      [
        { version: WORKBENCH_STATE_VERSION, tenants: { t1: { links: { epoch: 0, seq: 0, channels: [] }, audit: 'x' } } },
        'tenants.t1: audit must be an array',
      ],
    ];
    for (const [state, detail] of corruptCases) {
      writeFileSync(statePath, JSON.stringify(state), 'utf8');
      assertNova(
        () =>
          live.storeDescriptor('t1', {
            viewId: 'view-live',
            kind: 'chart.board',
            payload: { queryRef: 'query:live' },
          }),
        'E_WORKBENCH_STATE_CORRUPT',
        detail,
      );
    }
    writeFileSync(statePath, JSON.stringify(base), 'utf8');

    const first = new WorkbenchService(engine, options);
    const second = new WorkbenchService(engine, options);
    const compiledA = first.compileChart('t1', {
      question: 'Revenue by region',
      query: { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' },
    });
    const compiledB = second.compileChart('t1', {
      question: 'Regions only',
      query: { lang: 'sql', tables: ['sales'], text: 'SELECT region FROM sales' },
    });
    const merged = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    const tenant = asRecord(asRecord(merged.tenants).t1);
    const views = tenant.views as Record<string, unknown>[];
    assert.equal(views.length, 1);
    assert.equal(views[0]?.viewId, compiledB.view.viewId);
    const data = tenant.data as Record<string, unknown>[];
    assert.equal(data.length, 1);
    assert.equal(data[0]?.queryRef, asRecord(compiledB.view.payload).queryRef);
    assert.equal(asRecord(compiledA.view.payload).queryRef !== asRecord(compiledB.view.payload).queryRef, true);

    writeFileSync(statePath, JSON.stringify(base), 'utf8');
    const countOptions = {
      statePath,
      linkChannels: channels,
      auditEnabled: true,
      maxViewsPerTenant: 5,
      maxCachedResultsPerTenant: 1,
      maxCachedRowsPerTenant: 100,
    };
    const third = new WorkbenchService(engine, countOptions);
    const fourth = new WorkbenchService(engine, countOptions);
    third.compileChart('t1', {
      question: 'Revenue by region',
      query: { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' },
    });
    const compiledD = fourth.compileChart('t1', {
      question: 'Regions only',
      query: { lang: 'sql', tables: ['sales'], text: 'SELECT region FROM sales' },
    });
    const counted = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    const countedTenant = asRecord(asRecord(counted.tenants).t1);
    const countedData = countedTenant.data as Record<string, unknown>[];
    assert.equal(countedData.length, 1);
    assert.equal(countedData[0]?.queryRef, asRecord(compiledD.view.payload).queryRef);
    assert.equal((countedTenant.views as unknown[]).length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

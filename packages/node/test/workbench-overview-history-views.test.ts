import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_WORKBENCH_OVERVIEW_HISTORY_VIEWS,
  type WorkbenchOverviewHistoryView,
} from '@agentix-e/novadb-extension-workbench';
import { parseUserConfig } from '../src/config.ts';
import { NovaError } from '../src/errors.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  WORKBENCH_OVERVIEW_HISTORY_VIEWS_FILE,
  WORKBENCH_OVERVIEW_HISTORY_VIEWS_SCHEMA,
  WorkbenchOverviewHistoryViewStore,
} from '../src/http/workbench-overview-history-views.ts';
import {
  WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_FILE,
  WorkbenchOverviewHistoryViewAuditStore,
} from '../src/http/workbench-overview-history-view-audit.ts';

function hasCode(error: unknown, code: string, status: number): boolean {
  return error instanceof NovaError && error.code === code && error.status === status;
}

function storedView(name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name,
    rangeMs: 300_000,
    step: 10_000,
    aggregate: 'p95',
    limit: 30,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

test('WorkbenchOverviewHistoryViewStore saves, overwrites and removes views in memory', () => {
  const store = new WorkbenchOverviewHistoryViewStore();
  assert.deepEqual(store.list(), []);
  assert.equal(Object.isFrozen(store.list()), true);

  const created = store.save(
    'Peak rate',
    { rangeMs: 300_000, step: 10_000, aggregate: 'p95', limit: 30 },
    1_000,
  );
  assert.deepEqual(created, {
    name: 'Peak rate',
    owner: '',
    visibility: 'shared',
    rangeMs: 300_000,
    step: 10_000,
    aggregate: 'p95',
    limit: 30,
    createdAt: 1_000,
    updatedAt: 1_000,
  });
  assert.equal(Object.isFrozen(created), true);
  assert.equal(store.list().length, 1);

  const defaults = store.save('Defaults', {}, 1_500);
  assert.deepEqual(defaults, {
    name: 'Defaults',
    owner: '',
    visibility: 'shared',
    rangeMs: null,
    step: null,
    aggregate: 'last',
    limit: 60,
    createdAt: 1_500,
    updatedAt: 1_500,
  });
  assert.deepEqual(store.list().map((view) => view.name), ['Peak rate', 'Defaults']);

  const overwritten = store.save('Peak rate', { aggregate: 'p99', limit: 10 }, 2_000);
  assert.deepEqual(overwritten, {
    name: 'Peak rate',
    owner: '',
    visibility: 'shared',
    rangeMs: null,
    step: null,
    aggregate: 'p99',
    limit: 10,
    createdAt: 1_000,
    updatedAt: 2_000,
  });
  assert.deepEqual(store.list().map((view) => view.name), ['Peak rate', 'Defaults']);

  for (const name of ['', ' leading', 'trailing ', 'x'.repeat(65), 'bad\nname', 5, null]) {
    assert.throws(
      () => store.save(name as never, {}, 3_000),
      (error: unknown) => hasCode(error, 'E_VIEW_BAD_INPUT', 422),
    );
  }
  for (const body of [null, [], { extra: 1 }, { limit: 0 }, { aggregate: 'median' }]) {
    assert.throws(
      () => store.save('Bad', body, 3_000),
      (error: unknown) => hasCode(error, 'E_VIEW_BAD_INPUT', 422),
    );
  }
  assert.equal(store.list().length, 2);

  assert.equal(store.remove('Missing'), false);
  assert.equal(store.remove('Defaults'), true);
  assert.equal(store.remove('Defaults'), false);
  assert.deepEqual(store.list().map((view) => view.name), ['Peak rate']);
});

test('WorkbenchOverviewHistoryViewStore enforces the view cap and allows overwriting at the cap', () => {
  const store = new WorkbenchOverviewHistoryViewStore();
  for (let index = 0; index < MAX_WORKBENCH_OVERVIEW_HISTORY_VIEWS; index += 1) {
    store.save(`View ${index}`, {}, 1_000 + index);
  }
  assert.equal(store.list().length, 20);
  assert.throws(
    () => store.save('Overflow', {}, 5_000),
    (error: unknown) =>
      hasCode(error, 'E_VIEW_BAD_INPUT', 422) &&
      (error as NovaError).message === 'at most 20 overview history views are supported',
  );
  const updated = store.save('View 0', { aggregate: 'p50' }, 5_000);
  assert.equal(updated.createdAt, 1_000);
  assert.equal(updated.updatedAt, 5_000);
  assert.equal(store.remove('View 5'), true);
  const added = store.save('Replacement', {}, 6_000);
  assert.equal(added.name, 'Replacement');
  assert.equal(store.list().length, 20);
});

test('WorkbenchOverviewHistoryViewStore persists a 0600 document and restores it', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-history-views-'));
  const filePath = join(root, 'data', WORKBENCH_OVERVIEW_HISTORY_VIEWS_FILE);
  try {
    const store = new WorkbenchOverviewHistoryViewStore({ filePath });
    store.save('Peak rate', { rangeMs: 300_000, step: 10_000, aggregate: 'p95', limit: 30 }, 1_000);
    store.save('Defaults', {}, 1_500);
    assert.equal(existsSync(filePath), true);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
    const stored = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schema: number;
      views: WorkbenchOverviewHistoryView[];
    };
    assert.equal(stored.schema, WORKBENCH_OVERVIEW_HISTORY_VIEWS_SCHEMA);
    assert.deepEqual(stored.views, [
      {
        name: 'Peak rate',
        owner: '',
        visibility: 'shared',
        rangeMs: 300_000,
        step: 10_000,
        aggregate: 'p95',
        limit: 30,
        createdAt: 1_000,
        updatedAt: 1_000,
      },
      {
        name: 'Defaults',
        owner: '',
        visibility: 'shared',
        rangeMs: null,
        step: null,
        aggregate: 'last',
        limit: 60,
        createdAt: 1_500,
        updatedAt: 1_500,
      },
    ]);

    const reloaded = new WorkbenchOverviewHistoryViewStore({ filePath });
    assert.deepEqual(reloaded.list(), stmtViews(stored.views));
    assert.equal(reloaded.remove('Defaults'), true);
    const afterRemove = new WorkbenchOverviewHistoryViewStore({ filePath });
    assert.deepEqual(afterRemove.list().map((view) => view.name), ['Peak rate']);
    assert.equal(afterRemove.remove('Peak rate'), true);
    const empty = new WorkbenchOverviewHistoryViewStore({ filePath });
    assert.deepEqual(empty.list(), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function stmtViews(views: readonly WorkbenchOverviewHistoryView[]): readonly WorkbenchOverviewHistoryView[] {
  return Object.freeze(views.map((view) => Object.freeze({ ...view })));
}

test('WorkbenchOverviewHistoryViewStore rejects malformed documents and keeps memory on write failures', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-history-views-corrupt-'));
  const filePath = join(root, 'views.json');
  try {
    const valid = storedView('Ok');
    const corrupt: string[] = [
      'not json',
      'null',
      '[]',
      JSON.stringify({ schema: 2, views: [] }),
      JSON.stringify({ schema: 1, views: [], extra: true }),
      JSON.stringify({ schema: 1 }),
      JSON.stringify({ schema: 1, views: 'views' }),
      JSON.stringify({ schema: 1, views: [{}] }),
      JSON.stringify({ schema: 1, views: [valid, valid] }),
      JSON.stringify({ schema: 1, views: [storedView('Ok', { limit: 0 })] }),
      JSON.stringify({ schema: 1, views: [storedView('Ok', { name: ' bad' })] }),
    ];
    for (const text of corrupt) {
      writeFileSync(filePath, text);
      const store = new WorkbenchOverviewHistoryViewStore({ filePath });
      assert.deepEqual(store.list(), [], text);
    }
    writeFileSync(filePath, JSON.stringify({ schema: 1, views: [] }));
    assert.deepEqual(new WorkbenchOverviewHistoryViewStore({ filePath }).list(), []);

    const store = new WorkbenchOverviewHistoryViewStore({ filePath: join(root, 'data', 'views.json') });
    store.save('Peak', {}, 1_000);
    renameSync(join(root, 'data'), join(root, 'data-ok'));
    writeFileSync(join(root, 'data'), 'blocker');
    assert.throws(
      () => store.save('Other', {}, 2_000),
      (error: unknown) =>
        hasCode(error, 'E_WORKBENCH_STATE_PERSIST_FAILED', 500) &&
        /^failed to persist overview history views: /.test((error as NovaError).message),
    );
    assert.deepEqual(store.list().map((view) => view.name), ['Peak']);
    assert.throws(
      () => store.remove('Peak'),
      (error: unknown) => hasCode(error, 'E_WORKBENCH_STATE_PERSIST_FAILED', 500),
    );
    assert.deepEqual(store.list().map((view) => view.name), ['Peak']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('workbench overview history views route saves, lists, deletes and restores views', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'novadb-history-views-http-'));
  const startServer = async () => {
    const config = parseUserConfig({
      dataDir,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    });
    const server = createNovaServer(config);
    const listen = await server.listen();
    return { server, base: `http://${listen.host}:${listen.port}` };
  };
  const request = async (
    base: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  try {
    const first = await startServer();
    try {
      const empty = await request(first.base, 'GET', '/workbench/overview/history/views');
      assert.equal(empty.status, 200);
      assert.deepEqual(empty.body.results, { views: [] });

      const saved = await request(
        first.base,
        'PUT',
        '/workbench/overview/history/views/Peak%20rate',
        { rangeMs: 300_000, step: 10_000, aggregate: 'p95', limit: 30 },
      );
      assert.equal(saved.status, 200);
      const savedView = (saved.body.results as { view: WorkbenchOverviewHistoryView }).view;
      assert.equal(savedView.name, 'Peak rate');
      assert.equal(savedView.rangeMs, 300_000);
      assert.equal(savedView.step, 10_000);
      assert.equal(savedView.aggregate, 'p95');
      assert.equal(savedView.limit, 30);
      assert.equal(Number.isSafeInteger(savedView.createdAt), true);
      assert.equal(savedView.createdAt, savedView.updatedAt);

      const listed = await request(first.base, 'GET', '/workbench/overview/history/views');
      assert.deepEqual(listed.body.results, { views: [savedView] });

      const defaults = await request(first.base, 'PUT', '/workbench/overview/history/views/Defaults', {});
      assert.equal(defaults.status, 200);
      assert.deepEqual((defaults.body.results as { view: WorkbenchOverviewHistoryView }).view, {
        name: 'Defaults',
        owner: 'root@platform',
        visibility: 'shared',
        rangeMs: null,
        step: null,
        aggregate: 'last',
        limit: 60,
        createdAt: (defaults.body.results as { view: WorkbenchOverviewHistoryView }).view.createdAt,
        updatedAt: (defaults.body.results as { view: WorkbenchOverviewHistoryView }).view.updatedAt,
      });

      const replaced = await request(
        first.base,
        'PUT',
        '/workbench/overview/history/views/Peak%20rate',
        { aggregate: 'p99', limit: 10 },
      );
      assert.equal(replaced.status, 200);
      const replacedView = (replaced.body.results as { view: WorkbenchOverviewHistoryView }).view;
      assert.equal(replacedView.createdAt, savedView.createdAt);
      assert.equal(replacedView.updatedAt >= savedView.updatedAt, true);
      assert.equal(replacedView.aggregate, 'p99');
      assert.equal(replacedView.limit, 10);

      const percentileHistory = await fetch(
        `${first.base}/workbench/overview/history?step=1000&aggregate=p95&limit=5`,
      );
      assert.equal(percentileHistory.status, 200);
      const percentileBody = (await percentileHistory.json()) as {
        results: { query: { aggregate: string; step: number; limit: number } };
      };
      assert.deepEqual(percentileBody.results.query, {
        limit: 5,
        since: null,
        until: null,
        step: 1000,
        aggregate: 'p95',
        quantiles: 'exact',
        before: null,
      });

      for (const [method, path, body, status, code] of [
        ['PUT', '/workbench/overview/history/views/%20bad', {}, 422, 'E_VIEW_BAD_INPUT'],
        ['PUT', '/workbench/overview/history/views/Ok', { extra: 1 }, 422, 'E_VIEW_BAD_INPUT'],
        ['PUT', '/workbench/overview/history/views/Ok', { limit: 0 }, 422, 'E_VIEW_BAD_INPUT'],
        ['PUT', '/workbench/overview/history/views/Ok', [], 422, 'E_VIEW_BAD_INPUT'],
        ['PUT', '/workbench/overview/history/views/Ok?force=1', {}, 400, 'E_VALIDATION_FAILED'],
        ['GET', '/workbench/overview/history/views?state=all', undefined, 400, 'E_VALIDATION_FAILED'],
        ['DELETE', '/workbench/overview/history/views/%20bad', undefined, 422, 'E_VIEW_BAD_INPUT'],
        ['DELETE', '/workbench/overview/history/views/Missing', undefined, 404, 'E_VIEW_NOT_FOUND'],
        ['DELETE', '/workbench/overview/history/views/Defaults?force=1', undefined, 400, 'E_VALIDATION_FAILED'],
      ] as const) {
        const reply = await request(first.base, method, path, body);
        assert.equal(reply.status, status, `${method} ${path}`);
        assert.equal(reply.body.code, code, `${method} ${path}`);
      }

      const removed = await request(first.base, 'DELETE', '/workbench/overview/history/views/Defaults');
      assert.equal(removed.status, 200);
      assert.deepEqual(removed.body.results, { removed: true, name: 'Defaults' });
      const viewsFile = join(dataDir, WORKBENCH_OVERVIEW_HISTORY_VIEWS_FILE);
      assert.equal(statSync(viewsFile).mode & 0o777, 0o600);
      const storedBeforeRestart = JSON.parse(readFileSync(viewsFile, 'utf8')) as {
        schema: number;
        views: WorkbenchOverviewHistoryView[];
      };
      assert.equal(storedBeforeRestart.schema, WORKBENCH_OVERVIEW_HISTORY_VIEWS_SCHEMA);
      assert.deepEqual(storedBeforeRestart.views.map((view) => view.name), ['Peak rate']);

      await first.server.close();
      const second = await startServer();
      try {
        const restored = await request(second.base, 'GET', '/workbench/overview/history/views');
        assert.equal(restored.status, 200);
        assert.deepEqual(restored.body.results, {
          views: [replacedView],
        });
        const afterRestartDelete = await request(
          second.base,
          'DELETE',
          '/workbench/overview/history/views/Peak%20rate',
        );
        assert.equal(afterRestartDelete.status, 200);
        const finalList = await request(second.base, 'GET', '/workbench/overview/history/views');
        assert.deepEqual(finalList.body.results, { views: [] });
      } finally {
        await second.server.close();
      }
    } finally {
      await first.server.close().catch(() => undefined);
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('WorkbenchOverviewHistoryViewStore enforces visibility ownership and private views', () => {
  const store = new WorkbenchOverviewHistoryViewStore();
  assert.throws(
    () => store.save('Private', { visibility: 'private' }, 1_000),
    (error: unknown) =>
      hasCode(error, 'E_VIEW_BAD_INPUT', 422) &&
      (error as NovaError).message === 'private history views require an authenticated principal',
  );
  assert.throws(
    () => store.save('Bad actor', {}, 1_000, ' bad'),
    (error: unknown) =>
      hasCode(error, 'E_VIEW_BAD_INPUT', 422) &&
      /^actor must be a string of at most 128 printable characters/.test((error as NovaError).message),
  );
  assert.equal(store.list().length, 0);

  const privateView = store.save(
    'Alice private',
    { visibility: 'private', aggregate: 'p99' },
    1_000,
    'alice',
  );
  assert.equal(privateView.owner, 'alice');
  assert.equal(privateView.visibility, 'private');

  const shared = store.save('Shared', {}, 1_500, 'alice');
  assert.equal(shared.owner, 'alice');
  assert.equal(shared.visibility, 'shared');

  assert.throws(
    () => store.save('Alice private', { aggregate: 'p50' }, 2_000, 'bob'),
    (error: unknown) =>
      hasCode(error, 'E_VIEW_FORBIDDEN', 403) &&
      (error as NovaError).message === 'overview history view Alice private is private',
  );
  assert.throws(
    () => store.save('Alice private', { visibility: 'shared' }, 2_000, 'bob'),
    (error: unknown) => hasCode(error, 'E_VIEW_FORBIDDEN', 403),
  );
  assert.throws(
    () => store.remove('Alice private', 'bob'),
    (error: unknown) => hasCode(error, 'E_VIEW_FORBIDDEN', 403),
  );
  assert.equal(store.remove('Missing', 'bob'), false);
  assert.equal(store.list().length, 2);

  const updated = store.save('Alice private', { limit: 5 }, 2_000, 'alice');
  assert.equal(updated.createdAt, 1_000);
  assert.equal(updated.updatedAt, 2_000);
  assert.equal(updated.visibility, 'private');
  assert.equal(updated.owner, 'alice');

  const sharedByBob = store.save('Shared', { aggregate: 'avg' }, 3_000, 'bob');
  assert.equal(sharedByBob.owner, 'alice');
  assert.equal(sharedByBob.visibility, 'shared');
  assert.throws(
    () => store.save('Shared', { visibility: 'private' }, 3_000, 'bob'),
    (error: unknown) =>
      hasCode(error, 'E_VIEW_FORBIDDEN', 403) &&
      (error as NovaError).message === 'overview history view Shared belongs to another principal',
  );

  const anonymousShared = store.save('Shared', { limit: 3 }, 4_000, '');
  assert.equal(anonymousShared.owner, 'alice');

  const legacy = store.save('Legacy', {}, 4_500, '');
  assert.equal(legacy.owner, '');
  const taken = store.save('Legacy', { visibility: 'private' }, 5_000, 'carol');
  assert.equal(taken.owner, 'carol');
  assert.equal(taken.visibility, 'private');
  assert.equal(store.remove('Alice private', 'alice'), true);
});

test('workbench overview history view routes scope, ownership, roles and audit', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'novadb-history-views-scope-http-'));
  const config = parseUserConfig({
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config, { overviewHistoryViewRoles: ['admin'] });
  const listen = await server.listen();
  const base = `http://${listen.host}:${listen.port}`;
  const request = async (
    method: string,
    path: string,
    options: { body?: unknown; principal?: string; roles?: string } = {},
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (options.principal !== undefined) headers['x-novadb-principal'] = options.principal;
    if (options.roles !== undefined) headers['x-novadb-roles'] = options.roles;
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(`${base}${path}`, {
      method,
      headers,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const viewNames = (body: Record<string, unknown>): string[] =>
    ((body.results as { views?: WorkbenchOverviewHistoryView[] }).views ?? []).map(
      (view) => view.name,
    );
  try {
    const teamShared = await request('PUT', '/workbench/overview/history/views/Team%20shared', {
      body: { aggregate: 'p95' },
      principal: 'alice',
      roles: 'admin',
    });
    assert.equal(teamShared.status, 200);
    assert.deepEqual(
      { owner: (teamShared.body.results as { view: WorkbenchOverviewHistoryView }).view.owner },
      { owner: 'alice' },
    );

    const alicePrivate = await request(
      'PUT',
      '/workbench/overview/history/views/Alice%20private',
      { body: { visibility: 'private', aggregate: 'p99' }, principal: 'alice' },
    );
    assert.equal(alicePrivate.status, 200);

    const bobPrivate = await request(
      'PUT',
      '/workbench/overview/history/views/Bob%20private',
      { body: { visibility: 'private' }, principal: 'bob' },
    );
    assert.equal(bobPrivate.status, 200);

    const rootPrivate = await request(
      'PUT',
      '/workbench/overview/history/views/Root%20private',
      { body: { visibility: 'private' } },
    );
    assert.equal(rootPrivate.status, 200);
    assert.equal(
      (rootPrivate.body.results as { view: WorkbenchOverviewHistoryView }).view.owner,
      'root@platform',
    );

    const rootShared = await request(
      'PUT',
      '/workbench/overview/history/views/Root%20shared',
      { body: {} },
    );
    assert.equal(rootShared.status, 403);
    assert.equal(rootShared.body.code, 'E_VIEW_FORBIDDEN');

    const adminShared = await request(
      'PUT',
      '/workbench/overview/history/views/Admin%20shared',
      { body: {}, principal: 'bob', roles: 'admin' },
    );
    assert.equal(adminShared.status, 200);

    const ownerOverwrite = await request(
      'PUT',
      '/workbench/overview/history/views/Team%20shared',
      { body: { limit: 40 }, principal: 'alice' },
    );
    assert.equal(ownerOverwrite.status, 200);

    const listedBob = await request('GET', '/workbench/overview/history/views', {
      principal: 'bob',
    });
    assert.deepEqual(viewNames(listedBob.body), ['Team shared', 'Bob private', 'Admin shared']);

    const sharedOnly = await request(
      'GET',
      '/workbench/overview/history/views?scope=shared',
      { principal: 'bob' },
    );
    assert.deepEqual(viewNames(sharedOnly.body), ['Team shared', 'Admin shared']);

    const mineAlice = await request(
      'GET',
      '/workbench/overview/history/views?scope=mine',
      { principal: 'alice' },
    );
    assert.deepEqual(viewNames(mineAlice.body), ['Team shared', 'Alice private']);

    const mineBob = await request(
      'GET',
      '/workbench/overview/history/views?scope=mine',
      { principal: 'bob' },
    );
    assert.deepEqual(viewNames(mineBob.body), ['Bob private', 'Admin shared']);

    const badScope = await request('GET', '/workbench/overview/history/views?scope=private');
    assert.equal(badScope.status, 422);

    const forbiddenDelete = await request(
      'DELETE',
      '/workbench/overview/history/views/Alice%20private',
      { principal: 'bob' },
    );
    assert.equal(forbiddenDelete.status, 403);
    assert.equal(forbiddenDelete.body.code, 'E_VIEW_FORBIDDEN');

    const forbiddenSharedDelete = await request(
      'DELETE',
      '/workbench/overview/history/views/Team%20shared',
      { principal: 'bob' },
    );
    assert.equal(forbiddenSharedDelete.status, 403);

    const roleDelete = await request(
      'DELETE',
      '/workbench/overview/history/views/Team%20shared',
      { principal: 'bob', roles: 'admin' },
    );
    assert.equal(roleDelete.status, 200);

    const ownerDelete = await request(
      'DELETE',
      '/workbench/overview/history/views/Alice%20private',
      { principal: 'alice' },
    );
    assert.equal(ownerDelete.status, 200);

    const rootDelete = await request('DELETE', '/workbench/overview/history/views/Root%20private');
    assert.equal(rootDelete.status, 200);

    const firstAudit = await request('GET', '/workbench/overview/history/views/audit?limit=2');
    assert.equal(firstAudit.status, 200);
    const firstPage = firstAudit.body.results as {
      events: Array<Record<string, unknown>>;
      total: number;
      nextBefore: number | null;
    };
    assert.equal(firstPage.total, 9);
    assert.equal(firstPage.nextBefore, 8);
    assert.deepEqual(
      firstPage.events.map((entry) => [entry.sequence, entry.action, entry.name, entry.actor]),
      [
        [9, 'view.removed', 'Root private', 'root@platform'],
        [8, 'view.removed', 'Alice private', 'alice'],
      ],
    );
    assert.deepEqual(
      firstPage.events.map((entry) => [entry.visibility, entry.owner]),
      [
        ['private', 'root@platform'],
        ['private', 'alice'],
      ],
    );

    const middleAudit = await request(
      'GET',
      '/workbench/overview/history/views/audit?limit=2&before=8',
    );
    const middlePage = middleAudit.body.results as {
      events: Array<Record<string, unknown>>;
      nextBefore: number | null;
    };
    assert.deepEqual(
      middlePage.events.map((entry) => [entry.sequence, entry.action, entry.name]),
      [
        [7, 'view.removed', 'Team shared'],
        [6, 'view.saved', 'Team shared'],
      ],
    );
    assert.equal(middlePage.nextBefore, 6);

    const secondAudit = await request(
      'GET',
      '/workbench/overview/history/views/audit?limit=3&before=4',
    );
    const secondPage = secondAudit.body.results as {
      events: Array<Record<string, unknown>>;
      total: number;
      nextBefore: number | null;
    };
    assert.deepEqual(
      secondPage.events.map((entry) => [entry.sequence, entry.name]),
      [
        [3, 'Bob private'],
        [2, 'Alice private'],
        [1, 'Team shared'],
      ],
    );
    assert.equal(secondPage.total, 9);
    assert.equal(secondPage.nextBefore, null);

    const badLimit = await request('GET', '/workbench/overview/history/views/audit?limit=0');
    assert.equal(badLimit.status, 422);
    assert.equal(badLimit.body.code, 'E_VIEW_BAD_INPUT');

    const badFilter = await request(
      'GET',
      '/workbench/overview/history/views/audit?action=view.saved',
    );
    assert.equal(badFilter.status, 400);
    assert.equal(badFilter.body.code, 'E_VALIDATION_FAILED');

    const auditFile = join(dataDir, WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_FILE);
    assert.equal(statSync(auditFile).mode & 0o777, 0o600);
    const restoredAudit = new WorkbenchOverviewHistoryViewAuditStore({ filePath: auditFile });
    assert.equal(restoredAudit.size, 9);
  } finally {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

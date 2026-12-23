import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import { parseSseFrames } from '@agentix-e/novadb-extension-workbench';

interface TestServer {
  base: string;
  server: NovaServer;
  dir: string;
  close(): Promise<void>;
}

interface HttpResult {
  status: number;
  headers: Headers;
  json: Record<string, unknown> | null;
  text: string;
}

const CONTROL_WORKBENCH = {
  allowThirdPartyRenderers: true,
  rendererDefaultPriority: 250,
  actionForwarding: true,
  supportedMajors: [1, 2],
  audit: { enabled: true },
  copy: {
    availableLocales: ['en-US', 'zh-CN'],
    defaultLocale: 'en-US',
    fallbackLocale: 'zh-CN',
    catalogs: {
      'zh-CN': {
        'view-nodes|view.title': 'Sales view (zh)',
        'custom.panel|action.approve.label': 'Approve (zh)',
        '*|action.approve.description': 'Accept candidate (zh-http)',
      },
      'en-US': { '*|view.title': 'Untitled' },
    },
  },
};

function actionGroundingModel(name: string): Record<string, unknown> {
  return {
    name,
    sourceId: 'site-a',
    tables: [
      {
        name: 'customers',
        location: 'file:///site-a/customers.csv',
        primaryKey: ['id'],
        columns: [
          { name: 'id', type: 'text' },
          { name: 'segment', type: 'text' },
        ],
      },
      {
        name: 'orders',
        location: 'file:///site-a/orders.csv',
        primaryKey: ['id'],
        columns: [{ name: 'id', type: 'text' }],
      },
    ],
    terms: [
      {
        iri: 'urn:novadb:onto:retail#customerSegment',
        label: 'Customer Segment',
        synonyms: ['segment'],
        kind: 'property',
        table: 'customers',
        column: 'segment',
      },
    ],
    metrics: [{ name: 'revenue', expression: 'SUM(orders.amount)', grain: ['orders'] }],
    entities: [],
  };
}

async function start(overrides: Record<string, unknown> = {}): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-control-http-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    workbench: CONTROL_WORKBENCH,
    ...overrides,
  });
  const server = createNovaServer(config);
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    server,
    dir,
    async close(): Promise<void> {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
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
  } else if (text.length > 0 && text.startsWith('{')) {
    json = JSON.parse(text) as Record<string, unknown>;
  }
  return { status: response.status, headers: response.headers, json, text };
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function assertEnvelope(result: HttpResult): Record<string, unknown> {
  const body = asRecord(result.json);
  assert.deepEqual(Object.keys(body).sort(), ['applied', 'checks', 'degraded', 'explain', 'results']);
  return body;
}

function resultsOf(result: HttpResult): Record<string, unknown> {
  return asRecord(assertEnvelope(result).results);
}

function assertProblem(result: HttpResult, status: number, code: string): Record<string, unknown> {
  assert.equal(result.status, status);
  assert.match(result.headers.get('content-type') ?? '', /^application\/problem\+json/);
  const body = asRecord(result.json);
  assert.equal(body.code, code);
  return body;
}

async function registerPanelRenderer(base: string): Promise<void> {
  const registered = await call(base, 'POST', '/workbench/renderers', {
    name: '@team/panel',
    kinds: ['custom.panel'],
    priority: 50,
  });
  assert.equal(registered.status, 201);
}

function nodeView(nodes: { id: number }[]): Record<string, unknown> {
  return {
    viewId: 'view-nodes',
    kind: 'custom.panel',
    title: 'Sales',
    payload: { nodes, hiddenNote: 'secret' },
    actions: [
      { id: 'approve', label: 'Approve', emits: 'CUSTOM', description: 'Accept candidate' },
      { id: 'reject', label: 'Reject', emits: 'CUSTOM' },
    ],
    acl: { fieldRoles: { hiddenNote: ['auditor'] } },
  };
}

test('workbench control plane pages windows, localizes copy, composes redacted layouts and stores descriptors', async () => {
  const ts = await start();
  try {
    await registerPanelRenderer(ts.base);
    const nodes = Array.from({ length: 600 }, (_value, index) => ({ id: index }));
    const created = await call(ts.base, 'POST', '/workbench/views', nodeView(nodes));
    assert.equal(created.status, 201);
    const createdView = asRecord(resultsOf(created).view);
    assert.equal(createdView.viewId, 'view-nodes');
    assertProblem(await call(ts.base, 'POST', '/workbench/views', { kind: 'custom.panel' }), 409, 'E_BAD_DESCRIPTOR');
    assertProblem(
      await call(ts.base, 'POST', '/workbench/views', { kind: 'custom.panel', payload: { digest: 'x' } }),
      409,
      'E_BAD_DESCRIPTOR',
    );
    assertProblem(await call(ts.base, 'POST', '/workbench/views?x=1', {}), 400, 'E_VALIDATION_FAILED');

    const first = await call(ts.base, 'GET', '/workbench/views/view-nodes?field=nodes&cursor=0&limit=250');
    assert.equal(first.status, 200);
    const firstResults = resultsOf(first);
    assert.deepEqual(firstResults.window, { cursor: 0, limit: 250, total: 600, nextCursor: 250 });
    assert.equal((asRecord(firstResults.view).payload as Record<string, unknown[]>).nodes?.length, 250);
    const seen = new Set<number>();
    let cursor: number | null = 0;
    while (cursor !== null) {
      const page = await call(ts.base, 'GET', `/workbench/views/view-nodes?field=nodes&cursor=${cursor}&limit=250`);
      const pageResults = resultsOf(page);
      assert.equal(page.status, 200);
      for (const node of (asRecord(pageResults.view).payload as { nodes: { id: number }[] }).nodes) {
        assert.equal(seen.has(node.id), false);
        seen.add(node.id);
      }
      cursor = (pageResults.window as { nextCursor: number | null }).nextCursor;
    }
    assert.equal(seen.size, 600);
    const tail = await call(ts.base, 'GET', '/workbench/views/view-nodes?field=nodes&cursor=600');
    assert.deepEqual(resultsOf(tail).window, { cursor: 600, limit: 600, total: 600, nextCursor: null });
    assertProblem(
      await call(ts.base, 'GET', '/workbench/views/view-nodes?limit=10'),
      409,
      'E_WINDOW_FIELD_MISSING',
    );
    assertProblem(
      await call(ts.base, 'GET', '/workbench/views/view-nodes?field=missing'),
      409,
      'E_WINDOW_FIELD_MISSING',
    );
    const map = await call(ts.base, 'POST', '/workbench/views', {
      viewId: 'view-map',
      kind: 'custom.panel',
      payload: { note: 'text' },
    });
    assert.equal(map.status, 201);
    assertProblem(
      await call(ts.base, 'GET', '/workbench/views/view-map?field=note'),
      409,
      'E_WINDOW_NOT_ARRAY',
    );
    assertProblem(
      await call(ts.base, 'GET', '/workbench/views/view-nodes?field=nodes&cursor=601'),
      409,
      'E_WINDOW_OUT_OF_RANGE',
    );
    assertProblem(
      await call(ts.base, 'GET', '/workbench/views/view-nodes?field=nodes&cursor=abc'),
      409,
      'E_WINDOW_OUT_OF_RANGE',
    );
    assertProblem(
      await call(ts.base, 'GET', '/workbench/views/view-nodes?field=nodes&cursor=99999999999999999999'),
      409,
      'E_WINDOW_OUT_OF_RANGE',
    );
    assertProblem(
      await call(ts.base, 'GET', '/workbench/views/view-nodes?field=nodes&limit=0'),
      409,
      'E_WINDOW_LIMIT_INVALID',
    );
    assertProblem(
      await call(ts.base, 'GET', '/workbench/views/view-nodes?field=nodes&limit=abc'),
      409,
      'E_WINDOW_LIMIT_INVALID',
    );

    const original = await call(ts.base, 'GET', '/workbench/views/view-nodes', undefined, {
      'x-novadb-roles': 'auditor',
    });
    const localized = await call(ts.base, 'GET', '/workbench/views/view-nodes?locale=zh-CN', undefined, {
      'x-novadb-roles': 'auditor',
    });
    assert.equal(localized.status, 200);
    const localizedResults = resultsOf(localized);
    assert.deepEqual(localizedResults.copy, {
      locale: 'zh-CN',
      dir: 'ltr',
      matched: 'exact',
      applied: ['view.title', 'action.approve.label', 'action.approve.description'],
      untranslated: ['action.reject.label'],
    });
    const localizedView = asRecord(localizedResults.view);
    assert.equal(localizedView.title, 'Sales view (zh)');
    const localizedActions = localizedView.actions as { label: string; description?: string }[];
    assert.equal(localizedActions[0]?.label, 'Approve (zh)');
    assert.equal(localizedActions[0]?.description, 'Accept candidate (zh-http)');
    assert.equal(localizedActions[1]?.label, 'Reject');
    assert.equal(
      JSON.stringify(localizedView.payload),
      JSON.stringify(asRecord(resultsOf(original).view).payload),
    );
    const language = await call(ts.base, 'GET', '/workbench/views/view-nodes?locale=zh');
    assert.equal((resultsOf(language).copy as { matched: string }).matched, 'language');
    const fallback = await call(ts.base, 'GET', '/workbench/views/view-nodes?locale=fr-FR');
    const fallbackCopy = resultsOf(fallback).copy as { locale: string; matched: string };
    assert.equal(fallbackCopy.locale, 'zh-CN');
    assert.equal(fallbackCopy.matched, 'fallback');
    const fallbackView = asRecord(resultsOf(fallback).view);
    assert.equal(fallbackView.title, 'Sales view (zh)');
    assertProblem(
      await call(ts.base, 'GET', '/workbench/views/view-nodes?locale=Bad!'),
      409,
      'E_COPY_BAD_LOCALE',
    );
    assertProblem(await call(ts.base, 'GET', '/workbench/views/view-nodes?locale='), 409, 'E_COPY_BAD_LOCALE');

    const rowView = await call(ts.base, 'POST', '/workbench/views', {
      viewId: 'view-rows',
      kind: 'custom.panel',
      payload: {
        rows: [
          { region: 'east', location: 'x' },
          { region: 'west', location: 'y' },
          { region: 'north', location: 'z' },
        ],
      },
      acl: {
        fieldRoles: { location: ['auditor'] },
        rowScope: {
          column: 'region',
          groups: { analyst: ['east', 'west'], auditor: ['east', 'west', 'north'] },
        },
      },
    });
    assert.equal(rowView.status, 201);
    const analystRows = await call(ts.base, 'GET', '/workbench/views/view-rows?field=rows&limit=1', undefined, {
      'x-novadb-roles': 'analyst',
    });
    assert.equal(analystRows.status, 200);
    assert.deepEqual(resultsOf(analystRows).window, { cursor: 0, limit: 1, total: 2, nextCursor: 1 });
    assert.deepEqual(resultsOf(analystRows).redactions, { fields: ['location'], rowsRemoved: 1 });
    assertProblem(
      await call(ts.base, 'GET', '/workbench/views/view-rows?field=location', undefined, {
        'x-novadb-roles': 'analyst',
      }),
      409,
      'E_WINDOW_FIELD_MISSING',
    );

    const layoutBody = {
      views: [
        { viewId: 'view-rows', region: 'side' },
        { viewId: 'view-nodes', region: 'main', weight: 2 },
      ],
    };
    const layoutCreated = await call(ts.base, 'POST', '/workbench/layouts', layoutBody);
    assert.equal(layoutCreated.status, 201);
    const layout = resultsOf(layoutCreated);
    assert.equal(layout.kind, 'workbench.layout');
    assert.match(String(layout.viewId), /^view-layout-2-[0-9a-f]{12}$/);
    const layoutPanels = (layout.payload as { panels: { region: string; view: { viewId: string } }[] }).panels;
    assert.deepEqual(layoutPanels.map((panel) => [panel.view.viewId, panel.region]), [
      ['view-nodes', 'main'],
      ['view-rows', 'side'],
    ]);
    const repeat = await call(ts.base, 'POST', '/workbench/layouts', layoutBody);
    assert.equal(resultsOf(repeat).viewId, layout.viewId);
    const layoutId = String(layout.viewId);
    const analystLayout = await call(ts.base, 'GET', `/workbench/layouts/${layoutId}`, undefined, {
      'x-novadb-roles': 'analyst',
    });
    assert.equal(analystLayout.status, 200);
    const analystLayoutResults = resultsOf(analystLayout);
    assert.deepEqual(analystLayoutResults.redactions, { fields: ['hiddenNote', 'location'], rowsRemoved: 1 });
    const analystPanels = (asRecord(analystLayoutResults.view).payload as {
      panels: { view: { acl?: unknown; payload: Record<string, unknown> } }[];
    }).panels;
    assert.equal(analystPanels[0]?.view.acl, undefined);
    assert.equal('hiddenNote' in analystPanels[0]!.view.payload, false);
    assert.equal((analystPanels[1]?.view.payload.rows as unknown[]).length, 2);
    const auditorLayout = await call(ts.base, 'GET', `/workbench/layouts/${layoutId}`, undefined, {
      'x-novadb-roles': 'auditor',
    });
    assert.deepEqual(resultsOf(auditorLayout).redactions, { fields: [], rowsRemoved: 0 });
    assert.equal(
      ((asRecord(resultsOf(auditorLayout).view).payload as { panels: { view: { payload: { hiddenNote: string } } }[] }).panels[0]
        ?.view.payload.hiddenNote),
      'secret',
    );

    const renderedLayout = await call(ts.base, 'GET', `/workbench/views/${layoutId}?require=render.layout`);
    assert.equal(renderedLayout.status, 200);
    assert.equal(resultsOf(renderedLayout).renderer, 'layout-board');
    assertProblem(
      await call(ts.base, 'GET', `/workbench/views/${layoutId}?require=render.window`),
      409,
      'E_RENDER_CAPABILITY_UNSATISFIED',
    );
    const degradedLayout = await call(
      ts.base,
      'GET',
      `/workbench/views/${layoutId}?require=render.window&mode=degrade`,
    );
    assert.equal(degradedLayout.status, 200);
    assert.deepEqual(resultsOf(degradedLayout).degraded, {
      unsatisfied: ['render.window'],
      considered: 1,
    });

    assertProblem(await call(ts.base, 'GET', '/workbench/layouts/view-nodes'), 409, 'E_NOT_A_LAYOUT');
    assertProblem(await call(ts.base, 'GET', '/workbench/layouts/missing'), 404, 'E_VIEW_NOT_FOUND');
    assertProblem(await call(ts.base, 'POST', '/workbench/layouts', { views: [] }), 409, 'E_LAYOUT_EMPTY');
    assertProblem(await call(ts.base, 'POST', '/workbench/layouts', { views: 'x' }), 409, 'E_LAYOUT_BAD_PANEL');
    assertProblem(await call(ts.base, 'POST', '/workbench/layouts', null), 422, 'E_VIEW_BAD_INPUT');
    assertProblem(
      await call(ts.base, 'POST', '/workbench/layouts', { views: [{ viewId: 'view-nodes', region: 'main', extra: 1 }] }),
      409,
      'E_LAYOUT_BAD_PANEL',
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/layouts', { views: [{ viewId: 'view-nodes', region: 'main', weight: 0 }] }),
      409,
      'E_LAYOUT_BAD_PANEL',
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/layouts', { views: [{ viewId: 'missing', region: 'main' }] }),
      404,
      'E_VIEW_NOT_FOUND',
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/layouts', { views: [{ viewId: layoutId, region: 'main' }] }),
      409,
      'E_LAYOUT_NESTED',
    );
    assertProblem(await call(ts.base, 'GET', `/workbench/layouts/${layoutId}?x=1`), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/workbench/layouts?x=1', { views: [] }), 400, 'E_VALIDATION_FAILED');
  } finally {
    await ts.close();
  }

  const strict = await start({
    workbench: {
      ...CONTROL_WORKBENCH,
      audit: { enabled: false },
      copy: { availableLocales: ['en-US'], defaultLocale: 'en-US', fallbackLocale: null, catalogs: {} },
    },
  });
  try {
    await registerPanelRenderer(strict.base);
    assert.equal((await call(strict.base, 'POST', '/workbench/views', nodeView([]))).status, 201);
    assertProblem(
      await call(strict.base, 'GET', '/workbench/views/view-nodes?locale=zh-CN'),
      409,
      'E_LOCALE_UNAVAILABLE',
    );
    const untranslated = await call(strict.base, 'GET', '/workbench/views/view-nodes?locale=en-US');
    const copy = resultsOf(untranslated).copy as { applied: string[]; untranslated: string[] };
    assert.deepEqual(copy.applied, []);
    assert.deepEqual(copy.untranslated, [
      'view.title',
      'action.approve.label',
      'action.approve.description',
      'action.reject.label',
    ]);
  } finally {
    await strict.close();
  }
});

test('workbench action dispatch executes whitelisted control-plane targets and records replayable audits', async () => {
  const ts = await start({ workbench: { ...CONTROL_WORKBENCH, copy: undefined } });
  try {
    const view = await call(ts.base, 'POST', '/workbench/views', {
      viewId: 'view-actions',
      kind: 'chart.board',
      payload: { queryRef: 'query:1', alt: 'Revenue', mark: 'bar', decidedBy: 'server' },
      actions: [
        { id: 'approve', label: 'Approve', emits: 'CUSTOM' },
        { id: 'rebind', label: 'Rebind', emits: 'CUSTOM' },
        { id: 'drilldown', label: 'Drill', emits: 'CUSTOM' },
      ],
    });
    assert.equal(view.status, 201);
    assert.equal((await call(ts.base, 'POST', '/ontology/grounding/model-1', actionGroundingModel('model-1'))).status, 201);

    // A whitelisted action whose control-plane route is not registered fails closed without an audit entry.
    const approved = await call(
      ts.base,
      'POST',
      '/workbench/actions',
      { viewId: 'view-actions', actionId: 'approve', payload: { candidateId: 'cand-1' } },
      { 'x-novadb-roles': 'auditor' },
    );
    assertProblem(approved, 404, 'E_ACTION_TARGET_UNAVAILABLE');
    assert.equal(resultsOf(await call(ts.base, 'GET', '/workbench/audit')).length, 0);

    // The rebind action executes the real /ontology/grounding/:model/rebind control-plane route.
    const rebound = await call(ts.base, 'POST', '/workbench/actions', {
      viewId: 'view-actions',
      actionId: 'rebind',
      payload: { model: 'model-1', prefixMap: { 'file:///site-a/customers': 'file:///long/customers' } },
    });
    assert.equal(rebound.status, 200);
    const reboundResults = resultsOf(rebound);
    assert.equal(reboundResults.accepted, true);
    assert.deepEqual(reboundResults.event, {
      type: 'CUSTOM',
      name: 'workbench.action',
      value: {
        viewId: 'view-actions',
        actionId: 'rebind',
        payload: { model: 'model-1', prefixMap: { 'file:///site-a/customers': 'file:///long/customers' } },
      },
    });
    assert.deepEqual(reboundResults.forwarded, {
      endpoint: '/ontology/grounding/model-1/rebind',
      method: 'POST',
    });
    const execution = asRecord(reboundResults.execution);
    assert.equal(execution.status, 200);
    const executionResults = asRecord(execution.results);
    assert.deepEqual(executionResults.unbound, ['orders']);
    const reboundModel = asRecord(executionResults.model);
    const reboundDatasets = reboundModel.datasets as Record<string, unknown>[];
    assert.equal(reboundDatasets[0]?.['location'], 'file:///long/customers.csv');
    assert.equal(reboundDatasets[1]?.['location'], 'file:///site-a/orders.csv');
    // The executed call persisted: reading the model back shows the rebound location.
    const loaded = resultsOf(await call(ts.base, 'GET', '/ontology/grounding/model-1'));
    const loadedDatasets = asRecord(loaded.model).datasets as Record<string, unknown>[];
    assert.equal(loadedDatasets[0]?.['location'], 'file:///long/customers.csv');
    const firstAudit = asRecord(reboundResults.audit);
    assert.equal(firstAudit.seq, 1);
    assert.match(String(firstAudit.head), /^[0-9a-f]{64}$/);

    // A rebind payload without a model has no forwarding target and therefore no execution.
    const noTarget = await call(ts.base, 'POST', '/workbench/actions', {
      viewId: 'view-actions',
      actionId: 'rebind',
      payload: {},
    });
    assert.equal(noTarget.status, 200);
    assert.equal(resultsOf(noTarget).forwarded, undefined);
    assert.equal(resultsOf(noTarget).execution, undefined);

    // A target that exists but fails in the control plane surfaces the control-plane error.
    assertProblem(
      await call(ts.base, 'POST', '/workbench/actions', {
        viewId: 'view-actions',
        actionId: 'rebind',
        payload: { model: 'missing-model', prefixMap: { 'file:///site-a/': 'file:///site-b/' } },
      }),
      404,
      'E_NOT_FOUND',
    );
    // A target that exists but rejects its input surfaces the control-plane validation error.
    assertProblem(
      await call(ts.base, 'POST', '/workbench/actions', {
        viewId: 'view-actions',
        actionId: 'rebind',
        payload: { model: 'model-1', prefixMap: {} },
      }),
      422,
      'E_ONTOLOGY_BAD_QUERY',
    );

    const drilled = await call(ts.base, 'POST', '/workbench/actions', {
      viewId: 'view-actions',
      actionId: 'drilldown',
    });
    assert.equal(drilled.status, 200);
    assert.equal(resultsOf(drilled).forwarded, undefined);
    assert.equal(resultsOf(drilled).execution, undefined);
    assert.deepEqual(asRecord(resultsOf(drilled).event).value, {
      viewId: 'view-actions',
      actionId: 'drilldown',
      payload: {},
    });

    const auditAfterActions = resultsOf(await call(ts.base, 'GET', '/workbench/audit'));
    assert.equal(auditAfterActions.length, 3);
    assert.deepEqual(
      (auditAfterActions.entries as { op: string; subject?: string; roles: string[] }[]).map((entry) => [
        entry.op,
        entry.subject,
        entry.roles,
      ]),
      [
        ['action.dispatch', 'rebind', []],
        ['action.dispatch', 'rebind', []],
        ['action.dispatch', 'drilldown', []],
      ],
    );
    const replayActions = await call(ts.base, 'POST', '/workbench/replay');
    assert.equal(replayActions.status, 200);
    assert.equal(resultsOf(replayActions).applied, 3);
    assert.equal(resultsOf(replayActions).ok, true);

    const stream = await call(ts.base, 'GET', '/workbench/stream?viewId=view-actions');
    assert.equal(stream.status, 200);
    assert.ok(parseSseFrames(stream.text).length > 0);
    const replayAll = await call(ts.base, 'POST', '/workbench/replay');
    assert.equal(replayAll.status, 200);
    assert.deepEqual(
      (resultsOf(replayAll).trail as { op: string }[]).map((entry) => entry.op),
      ['action.dispatch', 'action.dispatch', 'action.dispatch', 'view.stream'],
    );

    const auditLength = resultsOf(await call(ts.base, 'GET', '/workbench/audit')).length;
    assertProblem(
      await call(ts.base, 'POST', '/workbench/actions', { viewId: 'view-actions', actionId: 'missing' }),
      409,
      'E_UI_UNKNOWN_ACTION',
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/actions', { viewId: 'missing', actionId: 'approve' }),
      409,
      'E_UI_UNKNOWN_ACTION',
    );
    assertProblem(await call(ts.base, 'POST', '/workbench/actions', null), 422, 'E_VIEW_BAD_INPUT');
    assertProblem(
      await call(ts.base, 'POST', '/workbench/actions', { viewId: 'view-actions', actionId: 'approve', extra: 1 }),
      422,
      'E_VIEW_BAD_INPUT',
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/actions', { viewId: '', actionId: 'approve' }),
      422,
      'E_VIEW_BAD_INPUT',
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/actions', { viewId: 'view-actions', actionId: '' }),
      422,
      'E_VIEW_BAD_INPUT',
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/actions', { viewId: 'view-actions', actionId: 'approve', payload: 'x' }),
      422,
      'E_VIEW_BAD_INPUT',
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/actions?x=1', { viewId: 'view-actions', actionId: 'drilldown' }),
      400,
      'E_VALIDATION_FAILED',
    );
    assert.equal(resultsOf(await call(ts.base, 'GET', '/workbench/audit')).length, auditLength);

    assert.equal(
      (
        await call(ts.base, 'POST', '/workbench/views', {
          viewId: 'view-actions',
          kind: 'chart.board',
          payload: { queryRef: 'query:1', alt: 'Revenue', mark: 'bar', decidedBy: 'server' },
        })
      ).status,
      201,
    );
    assertProblem(await call(ts.base, 'POST', '/workbench/replay'), 409, 'E_REPLAY_DIVERGED');
  } finally {
    await ts.close();
  }

  const disabled = await start({
    workbench: { ...CONTROL_WORKBENCH, actionForwarding: false, audit: { enabled: false } },
  });
  try {
    assert.equal(
      (
        await call(disabled.base, 'POST', '/workbench/views', {
          viewId: 'view-actions',
          kind: 'chart.board',
          payload: { queryRef: 'query:1', alt: 'Revenue', mark: 'bar', decidedBy: 'server' },
          actions: [{ id: 'drilldown', label: 'Drill', emits: 'CUSTOM' }],
        })
      ).status,
      201,
    );
    assertProblem(
      await call(disabled.base, 'POST', '/workbench/actions', { viewId: 'view-actions', actionId: 'drilldown' }),
      403,
      'E_ACTION_FORWARDING_DISABLED',
    );
    assertProblem(await call(disabled.base, 'GET', '/workbench/audit'), 404, 'E_NOT_FOUND');
  } finally {
    await disabled.close();
  }

  const noAudit = await start({
    workbench: {
      ...CONTROL_WORKBENCH,
      copy: undefined,
      audit: { enabled: false },
    },
  });
  try {
    assert.equal(
      (
        await call(noAudit.base, 'POST', '/workbench/views', {
          viewId: 'view-actions',
          kind: 'chart.board',
          payload: { queryRef: 'query:1', alt: 'Revenue', mark: 'bar', decidedBy: 'server' },
          actions: [{ id: 'drilldown', label: 'Drill', emits: 'CUSTOM' }],
        })
      ).status,
      201,
    );
    const result = await call(noAudit.base, 'POST', '/workbench/actions', {
      viewId: 'view-actions',
      actionId: 'drilldown',
    });
    assert.equal(result.status, 200);
    assert.equal(resultsOf(result).audit, undefined);
  } finally {
    await noAudit.close();
  }
});

test('workbench renderer lifecycle registers and removes extensions with generation routing', async () => {
  const defaults = await start({ workbench: undefined });
  try {
    const caps = resultsOf(await call(defaults.base, 'GET', '/workbench/capabilities'));
    assert.deepEqual(caps.supportedMajors, [1]);
    assert.equal((caps.renderers as unknown[]).length, 4);
    assertProblem(
      await call(defaults.base, 'POST', '/workbench/renderers', { name: '@team/x', kinds: ['custom.panel'] }),
      403,
      'E_THIRD_PARTY_RENDERER_DISABLED',
    );
    assertProblem(await call(defaults.base, 'DELETE', '/workbench/renderers/missing'), 409, 'E_NO_RENDERER');
    assertProblem(
      await call(defaults.base, 'DELETE', '/workbench/renderers/chart-board'),
      409,
      'E_BUILTIN_RENDERER_IMMUTABLE',
    );
    assertProblem(
      await call(defaults.base, 'DELETE', '/workbench/renderers/chart-board?force=false'),
      409,
      'E_BUILTIN_RENDERER_IMMUTABLE',
    );
    assertProblem(
      await call(defaults.base, 'DELETE', '/workbench/renderers/chart-board?force=maybe'),
      422,
      'E_VIEW_BAD_INPUT',
    );
    assertProblem(
      await call(defaults.base, 'DELETE', '/workbench/renderers/chart-board?x=1'),
      400,
      'E_VALIDATION_FAILED',
    );
    const removed = await call(defaults.base, 'DELETE', '/workbench/renderers/chart-server?force=true');
    assert.equal(removed.status, 200);
    assert.deepEqual(resultsOf(removed), {
      removed: 'chart-server',
      kinds: ['chart.board'],
      acceptsMajors: [1],
      builtin: true,
    });
    const list = resultsOf(await call(defaults.base, 'GET', '/workbench/renderers')).renderers as { name: string }[];
    assert.deepEqual(list.map((renderer) => renderer.name), ['chart-board', 'layout-board', 'table-board']);
  } finally {
    await defaults.close();
  }

  const ts = await start();
  try {
    const caps = resultsOf(await call(ts.base, 'GET', '/workbench/capabilities'));
    assert.deepEqual(caps.supportedMajors, [1, 2]);
    const created = await call(ts.base, 'POST', '/workbench/renderers', {
      name: 'team-v2',
      kinds: ['quality.timeline'],
      capabilities: ['render.actions'],
      acceptsMajors: [2],
    });
    assert.equal(created.status, 201);
    const createdRenderer = resultsOf(created);
    assert.equal(createdRenderer.priority, 250);
    assert.equal(createdRenderer.builtin, false);
    assertProblem(
      await call(ts.base, 'POST', '/workbench/renderers?x=1', { name: 'team-v2', kinds: ['quality.timeline'] }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/renderers', { name: 'team-v2', kinds: ['quality.timeline'] }),
      409,
      'E_RENDERER_DUPLICATE',
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/renderers', { name: '@team/bad', kinds: ['Bad.Kind'] }),
      409,
      'E_BAD_KIND',
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/renderers', {
        name: '@team/bad',
        kinds: ['quality.timeline'],
        capabilities: 'render.actions',
      }),
      409,
      'E_RENDER_CAPABILITY_MALFORMED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/renderers', {
        name: '@team/bad',
        kinds: ['quality.timeline'],
        acceptsMajors: [2, 2],
      }),
      409,
      'E_CONTRACT_MAJOR_MALFORMED',
    );

    const descriptor = await call(ts.base, 'POST', '/workbench/views', {
      viewId: 'view-gen2',
      kind: 'quality.timeline',
      contract: { name: 'novadb.workbench.view', major: 2, minor: 0 },
      payload: { items: [] },
    });
    assert.equal(descriptor.status, 201);
    const genTwo = await call(ts.base, 'GET', '/workbench/views/view-gen2');
    assert.equal(genTwo.status, 200);
    assert.equal(resultsOf(genTwo).renderer, 'team-v2');
    const removed = await call(ts.base, 'DELETE', '/workbench/renderers/team-v2');
    assert.equal(removed.status, 200);
    assert.deepEqual(resultsOf(removed), {
      removed: 'team-v2',
      kinds: ['quality.timeline'],
      acceptsMajors: [2],
      builtin: false,
    });
    assertProblem(
      await call(ts.base, 'GET', '/workbench/views/view-gen2'),
      409,
      'E_NO_RENDERER',
    );
  } finally {
    await ts.close();
  }
});

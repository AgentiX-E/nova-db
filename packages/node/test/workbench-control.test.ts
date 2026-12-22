import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine, type EngineLimits } from '../src/store/engine.ts';
import { NovaError } from '../src/errors.ts';
import { canonicalJson } from '../src/envelope.ts';
import {
  formatValue,
  isCopyKey,
  isLocaleTag,
  localizeView,
  resolveLocale,
  validateCopyCatalogs,
  type CopyConfig,
} from '@agentix-e/novadb-extension-workbench';
import { buildLayoutView, isLayoutView } from '@agentix-e/novadb-extension-workbench';
import { buildActionEvent, forwardTarget, parseActionRequest } from '@agentix-e/novadb-extension-workbench';
import { paginateView, parseWindowQuery } from '@agentix-e/novadb-extension-workbench';
import { WorkbenchAuditLog, digestResult, replayAudit, verifyAuditChain } from '@agentix-e/novadb-extension-workbench';
import { applyViewAcl } from '@agentix-e/novadb-extension-workbench';
import { RendererRegistry, createRendererRegistry } from '@agentix-e/novadb-extension-workbench';
import { WorkbenchService } from '@agentix-e/novadb-extension-workbench';
import { validateViewDescriptor } from '@agentix-e/novadb-extension-workbench';

const LIMITS: EngineLimits = {
  maxItemBytes: 262_144,
  maxBatchItems: 1000,
  defaultPageSize: 100,
  maxPageSize: 1000,
};

function makeDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function assertCode(fn: () => unknown, code: string, status?: number): NovaError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof NovaError, `expected NovaError, got ${String(error)}`);
    assert.equal(error.code, code);
    if (status !== undefined) assert.equal(error.status, status);
    return error;
  }
  throw new Error('expected function to throw');
}

test('window query parsing and slicing enforce bounds, array shape and determinism', () => {
  assert.equal(parseWindowQuery(() => null), undefined);
  assert.deepEqual(parseWindowQuery((name) => (name === 'field' ? 'nodes' : null)), { field: 'nodes' });
  assertCode(() => parseWindowQuery((name) => (name === 'limit' ? '10' : null)), 'E_WINDOW_FIELD_MISSING');
  assertCode(() => parseWindowQuery((name) => (name === 'field' ? '' : null)), 'E_WINDOW_FIELD_MISSING');
  assert.deepEqual(
    parseWindowQuery((name) => ({ field: 'nodes', cursor: '2', limit: '3' })[name] ?? null),
    { field: 'nodes', cursor: 2, limit: 3 },
  );
  assertCode(() => parseWindowQuery((name) => ({ field: 'nodes', cursor: 'x' })[name] ?? null), 'E_WINDOW_OUT_OF_RANGE');
  assertCode(
    () => parseWindowQuery((name) => ({ field: 'nodes', cursor: '99999999999999999999' })[name] ?? null),
    'E_WINDOW_OUT_OF_RANGE',
  );
  assertCode(() => parseWindowQuery((name) => ({ field: 'nodes', limit: '0' })[name] ?? null), 'E_WINDOW_LIMIT_INVALID');
  assertCode(() => parseWindowQuery((name) => ({ field: 'nodes', limit: 'x' })[name] ?? null), 'E_WINDOW_LIMIT_INVALID');

  const nodes = Array.from({ length: 1000 }, (_value, index) => ({ id: index }));
  const view = validateViewDescriptor({ kind: 'ontology.graph', payload: { nodes, note: 'plain' } }).view;
  const page = paginateView(view, { field: 'nodes', cursor: 0, limit: 500 });
  assert.deepEqual(page.window, { cursor: 0, limit: 500, total: 1000, nextCursor: 500 });
  assert.equal((page.view.payload.nodes as unknown[]).length, 500);
  assert.equal((view.payload.nodes as unknown[]).length, 1000);

  const seen = new Set<number>();
  let cursor: number | null = 0;
  const sizes: number[] = [];
  while (cursor !== null) {
    const current = paginateView(view, { field: 'nodes', cursor, limit: 500 });
    sizes.push(current.window.limit);
    for (const node of current.view.payload.nodes as unknown as { id: number }[]) {
      assert.equal(seen.has(node.id), false);
      seen.add(node.id);
    }
    cursor = current.window.nextCursor;
  }
  assert.equal(seen.size, 1000);
  assert.deepEqual(sizes, [500, 500]);

  const tail = paginateView(view, { field: 'nodes', cursor: 1000 });
  assert.deepEqual(tail.view.payload.nodes, []);
  assert.deepEqual(tail.window, { cursor: 1000, limit: 1000, total: 1000, nextCursor: null });
  const all = paginateView(view, { field: 'nodes' });
  assert.equal(all.window.nextCursor, null);
  assert.equal((all.view.payload.nodes as unknown[]).length, 1000);

  assertCode(() => paginateView(view, { field: 'missing' }), 'E_WINDOW_FIELD_MISSING');
  assertCode(() => paginateView(view, { field: 'note' }), 'E_WINDOW_NOT_ARRAY');
  assertCode(() => paginateView(view, { field: 'nodes', cursor: 1001 }), 'E_WINDOW_OUT_OF_RANGE');
  assertCode(() => paginateView(view, { field: 'nodes', cursor: -1 }), 'E_WINDOW_OUT_OF_RANGE');
  assertCode(() => paginateView(view, { field: 'nodes', cursor: 1.5 }), 'E_WINDOW_OUT_OF_RANGE');
  assertCode(() => paginateView(view, { field: 'nodes', limit: 0 }), 'E_WINDOW_LIMIT_INVALID');
  assertCode(() => paginateView(view, { field: 'nodes', limit: 1.5 }), 'E_WINDOW_LIMIT_INVALID');
});

test('copy catalogues, locale resolution, localization and formatting are deterministic', () => {
  assert.equal(isLocaleTag('zh-CN'), true);
  assert.equal(isLocaleTag('en'), true);
  assert.equal(isLocaleTag('x'), false);
  assert.equal(isLocaleTag('zh_CN'), false);
  assert.equal(isCopyKey('view-x|view.title'), true);
  assert.equal(isCopyKey('chart.board|action.approve.label'), true);
  assert.equal(isCopyKey('*|action.reject.description'), true);
  assert.equal(isCopyKey('novalue'), false);
  assert.equal(isCopyKey('|view.title'), false);
  assert.equal(isCopyKey('a|b|c'), false);
  assert.equal(isCopyKey('!|view.title'), false);
  assert.equal(isCopyKey('view-x|label'), false);
  assert.equal(isCopyKey('action.approve|label'), false);

  const catalogs = validateCopyCatalogs({
    'zh-CN': {
      'view-sales|view.title': 'Sales view (zh)',
      'chart.board|view.title': 'Chart (zh)',
      '*|view.title': 'Default title (zh)',
      'chart.board|action.approve.label': 'Approve (zh)',
      '*|action.approve.description': 'Accept candidate (zh)',
    },
    'en-US': { '*|view.title': 'Default title' },
  });
  assert.equal(catalogs['zh-CN']?.['view-sales|view.title'], 'Sales view (zh)');
  assertCode(() => validateCopyCatalogs(null), 'E_COPY_BAD_CATALOG');
  assertCode(() => validateCopyCatalogs({ x: {} }), 'E_COPY_BAD_CATALOG');
  assertCode(() => validateCopyCatalogs({ 'zh-CN': 'x' }), 'E_COPY_BAD_CATALOG');
  assertCode(() => validateCopyCatalogs({ 'zh-CN': { bad: 'x' } }), 'E_COPY_BAD_CATALOG');
  assertCode(() => validateCopyCatalogs({ 'zh-CN': { '*|view.title': '' } }), 'E_COPY_BAD_CATALOG');
  assertCode(() => validateCopyCatalogs({ 'zh-CN': { '*|view.title': 5 } }), 'E_COPY_BAD_CATALOG');

  const config: CopyConfig = {
    availableLocales: ['zh-CN', 'en-US'],
    defaultLocale: 'zh-CN',
    fallbackLocale: 'en-US',
    catalogs,
  };
  assert.deepEqual(resolveLocale(undefined, config), { locale: 'zh-CN', dir: 'ltr', matched: 'exact' });
  assert.deepEqual(resolveLocale('ZH-cn', config), { locale: 'zh-CN', dir: 'ltr', matched: 'exact' });
  assert.deepEqual(resolveLocale('zh-TW', config), { locale: 'zh-CN', dir: 'ltr', matched: 'language' });
  assert.deepEqual(resolveLocale('fr-FR', config), { locale: 'en-US', dir: 'ltr', matched: 'fallback' });
  assertCode(() => resolveLocale('Bad!', config), 'E_COPY_BAD_LOCALE');
  assertCode(() => resolveLocale('fr-FR', { ...config, fallbackLocale: null }), 'E_LOCALE_UNAVAILABLE');
  const rtlConfig: CopyConfig = { availableLocales: ['ar-EG'], defaultLocale: 'ar-EG', fallbackLocale: null, catalogs: {} };
  assert.deepEqual(resolveLocale('ar', rtlConfig), { locale: 'ar-EG', dir: 'rtl', matched: 'language' });

  const descriptor = validateViewDescriptor({
    viewId: 'view-sales',
    kind: 'chart.board',
    title: 'Sales',
    payload: { queryRef: 'q', alt: 'Sales', mark: 'bar', decidedBy: 'server' },
    actions: [
      { id: 'approve', label: 'Approve', emits: 'CUSTOM', description: 'Accept the candidate' },
      { id: 'reject', label: 'Reject', emits: 'CUSTOM' },
    ],
  }).view;
  const digestBefore = canonicalJson(descriptor.payload as never);
  const localized = localizeView(descriptor, 'zh-CN', config);
  assert.equal(localized.view.title, 'Sales view (zh)');
  assert.equal(localized.view.actions?.[0]?.label, 'Approve (zh)');
  assert.equal(localized.view.actions?.[0]?.description, 'Accept candidate (zh)');
  assert.equal(localized.view.actions?.[1]?.label, 'Reject');
  assert.equal(localized.view.actions?.[1]?.description, undefined);
  assert.equal(canonicalJson(localized.view.payload as never), digestBefore);
  assert.equal(localized.view.payload, descriptor.payload);
  assert.deepEqual(localized.copy, {
    locale: 'zh-CN',
    dir: 'ltr',
    matched: 'exact',
    applied: ['view.title', 'action.approve.label', 'action.approve.description'],
    untranslated: ['action.reject.label'],
  });

  const kindFallback = validateViewDescriptor({
    kind: 'chart.board',
    title: 'Fallback',
    payload: { queryRef: 'q', alt: 'a', mark: 'bar', decidedBy: 'server' },
    actions: [{ id: 'approve', label: 'Approve', emits: 'CUSTOM' }],
  }).view;
  assert.equal(localizeView(kindFallback, 'zh-CN', config).view.title, 'Chart (zh)');
  const starFallback = validateViewDescriptor({
    kind: 'mapping.table',
    title: 'Fallback',
    payload: { rows: [] },
  }).view;
  assert.equal(localizeView(starFallback, 'zh-CN', config).view.title, 'Default title (zh)');
  const noCopy = validateViewDescriptor({ kind: 'mapping.table', payload: { rows: [] } }).view;
  const untranslated = localizeView(noCopy, 'en-US', config);
  assert.deepEqual(untranslated.copy.untranslated, []);
  assert.deepEqual(untranslated.copy.applied, []);
  assert.equal(untranslated.view.title, undefined);
  const emptyConfig: CopyConfig = { ...config, catalogs: {} };
  const missingTitle = localizeView(starFallback, 'zh-CN', emptyConfig);
  assert.deepEqual(missingTitle.copy.untranslated, ['view.title']);
  assert.equal(missingTitle.view.title, 'Fallback');

  assertCode(() => formatValue(1, {}), 'E_COPY_LOCALE_REQUIRED');
  assertCode(() => formatValue(1, { locale: 'Bad!' }), 'E_COPY_BAD_LOCALE');
  assertCode(() => formatValue(Number.NaN, { locale: 'en-US' }), 'E_COPY_BAD_LOCALE');
  assertCode(() => formatValue(1, { locale: 'en-US', style: 'scientific' as never }), 'E_COPY_BAD_LOCALE');
  assertCode(() => formatValue(1, { locale: 'en-US', style: 'currency' }), 'E_COPY_BAD_LOCALE');
  assertCode(() => formatValue(1, { locale: 'en-US', style: 'currency', currency: 'usd' }), 'E_COPY_BAD_LOCALE');
  assertCode(() => formatValue(1, { locale: 'en-US', currency: 'USD' }), 'E_COPY_BAD_LOCALE');
  assert.equal(formatValue(1234.567, { locale: 'zh-CN', style: 'currency', currency: 'CNY' }), '\u00a51,234.57');
  assert.equal(formatValue(1234.567, { locale: 'en-US', style: 'currency', currency: 'USD' }), '$1,234.57');
  assert.equal(formatValue(1234.567, { locale: 'zh-CN' }), '1,234.567');
  assert.equal(formatValue(0.2567, { locale: 'en-US', style: 'percent' }), '26%');
  assert.equal(
    formatValue(1234.567, { locale: 'zh-CN', style: 'currency', currency: 'CNY' }),
    formatValue(1234.567, { locale: 'zh-CN', style: 'currency', currency: 'CNY' }),
  );
});

test('layout composition orders panels deterministically and refuses nesting or bad panels', () => {
  const views = new Map<string, ReturnType<typeof validateViewDescriptor>['view']>();
  for (const [viewId, kind, payload] of [
    ['view-a', 'ontology.graph', { nodes: [] }],
    ['view-b', 'mapping.table', { rows: [] }],
    ['view-c', 'metric.card', { label: 'x' }],
    ['view-d', 'quality.timeline', { items: [] }],
    ['view-e', 'ontology.tree', { nodes: [] }],
  ] as const) {
    views.set(viewId, validateViewDescriptor({ viewId, kind, payload }).view);
  }
  const resolve = (viewId: string): (typeof views extends Map<string, infer T> ? T : never) | undefined => views.get(viewId);
  const body = {
    views: [
      { viewId: 'view-e', region: 'zeta', weight: 3 },
      { viewId: 'view-b', region: 'side' },
      { viewId: 'view-d', region: 'alpha', weight: 2 },
      { viewId: 'view-a', region: 'main', weight: 2 },
      { viewId: 'view-c', region: 'main' },
    ],
  };
  const layout = buildLayoutView(body, resolve);
  assert.equal(layout.kind, 'workbench.layout');
  assert.equal(isLayoutView(layout), true);
  assert.match(layout.viewId, /^view-layout-2-[0-9a-f]{12}$/);
  assert.equal(layout.contract?.name, 'novadb.workbench.view');
  const panels = layout.payload.panels as unknown as {
    region: string;
    weight: number;
    view: { viewId: string; acl?: unknown };
  }[];
  assert.deepEqual(
    panels.map((panel) => [panel.view.viewId, panel.region, panel.weight]),
    [
      ['view-a', 'main', 2],
      ['view-c', 'main', 1],
      ['view-b', 'side', 1],
      ['view-d', 'alpha', 2],
      ['view-e', 'zeta', 3],
    ],
  );
  assert.equal(buildLayoutView(body, resolve).viewId, buildLayoutView(body, resolve).viewId);
  const otherOrder = buildLayoutView(
    { views: [{ viewId: 'view-d', region: 'alpha' }, { viewId: 'view-e', region: 'zeta' }] },
    resolve,
  );
  assert.equal(
    ((otherOrder.payload.panels as unknown as { region: string }[])[0])?.region,
    'alpha',
  );

  assertCode(() => buildLayoutView(null, resolve), 'E_VIEW_BAD_INPUT');
  assertCode(() => buildLayoutView({ views: [], extra: true }, resolve), 'E_VIEW_BAD_INPUT');
  assertCode(() => buildLayoutView({ views: 'x' }, resolve), 'E_LAYOUT_BAD_PANEL');
  assertCode(() => buildLayoutView({ views: [] }, resolve), 'E_LAYOUT_EMPTY');
  assertCode(() => buildLayoutView({ views: [7] }, resolve), 'E_LAYOUT_BAD_PANEL');
  assertCode(() => buildLayoutView({ views: [{ viewId: 'view-a', region: 'main', x: 1 }] }, resolve), 'E_LAYOUT_BAD_PANEL');
  assertCode(() => buildLayoutView({ views: [{ region: 'main' }] }, resolve), 'E_LAYOUT_BAD_PANEL');
  assertCode(() => buildLayoutView({ views: [{ viewId: 'view-a', region: 'Main' }] }, resolve), 'E_LAYOUT_BAD_PANEL');
  assertCode(() => buildLayoutView({ views: [{ viewId: 'view-a', region: 'main', weight: 0 }] }, resolve), 'E_LAYOUT_BAD_PANEL');
  assertCode(() => buildLayoutView({ views: [{ viewId: 'view-a', region: 'main', weight: 1.5 }] }, resolve), 'E_LAYOUT_BAD_PANEL');
  assertCode(() => buildLayoutView({ views: [{ viewId: 'missing', region: 'main' }] }, resolve), 'E_VIEW_NOT_FOUND');

  views.set('view-layout', { ...layout });
  assertCode(() => buildLayoutView({ views: [{ viewId: 'view-layout', region: 'main' }] }, resolve), 'E_LAYOUT_NESTED');
});

test('action requests, events, forwarding targets and audit subject chains are validated', () => {
  assert.deepEqual(parseActionRequest({ viewId: 'v', actionId: 'a' }), {
    viewId: 'v',
    actionId: 'a',
    payload: {},
  });
  assert.deepEqual(
    parseActionRequest({ viewId: 'v', actionId: 'a', payload: { candidateId: 'c1' } }),
    { viewId: 'v', actionId: 'a', payload: { candidateId: 'c1' } },
  );
  assertCode(() => parseActionRequest(null), 'E_VIEW_BAD_INPUT');
  assertCode(() => parseActionRequest({ viewId: 'v', actionId: 'a', extra: 1 }), 'E_VIEW_BAD_INPUT');
  assertCode(() => parseActionRequest({ viewId: '', actionId: 'a' }), 'E_VIEW_BAD_INPUT');
  assertCode(() => parseActionRequest({ viewId: 'v', actionId: '' }), 'E_VIEW_BAD_INPUT');
  assertCode(() => parseActionRequest({ viewId: 'v', actionId: 'a', payload: 'x' }), 'E_VIEW_BAD_INPUT');
  assert.deepEqual(buildActionEvent('v', 'a', { k: 1 }), {
    type: 'CUSTOM',
    name: 'workbench.action',
    value: { viewId: 'v', actionId: 'a', payload: { k: 1 } },
  });
  assert.deepEqual(forwardTarget('approve', { candidateId: 'cand-1' }), {
    endpoint: '/ontology/candidates/cand-1/review',
    method: 'POST',
  });
  assert.deepEqual(forwardTarget('reject', { candidateId: 'a/b' }), {
    endpoint: '/ontology/candidates/a%2Fb/review',
    method: 'POST',
  });
  assert.deepEqual(forwardTarget('edit', { candidateId: 'c' })?.endpoint, '/ontology/candidates/c/review');
  assert.equal(forwardTarget('approve', {}), undefined);
  assert.equal(forwardTarget('approve', { candidateId: 7 }), undefined);
  assert.equal(forwardTarget('approve', 'raw'), undefined);
  assert.deepEqual(forwardTarget('rebind', { model: 'model-1' }), {
    endpoint: '/ontology/grounding/model-1/rebind',
    method: 'POST',
  });
  assert.equal(forwardTarget('rebind', {}), undefined);
  assert.equal(forwardTarget('rebind', { model: 5 }), undefined);
  assert.equal(forwardTarget('rebind', 'raw'), undefined);
  assert.equal(forwardTarget('drilldown', { any: true }), undefined);

  const log = new WorkbenchAuditLog();
  const first = log.append({ tick: 0, op: 'action.dispatch', target: 'view-1', subject: 'approve', result: { ok: true } });
  assert.equal(first.subject, 'approve');
  assert.equal(first.seq, 1);
  assert.deepEqual(log.verify(), { ok: true });
  const entries = log.entries();
  assert.equal(entries[0]?.subject, 'approve');
  assert.equal(replayAudit(entries, (entry) => ({ ok: entry.subject === 'approve' })).ok, true);
  assertCode(
    () => replayAudit(entries, () => ({ ok: false })),
    'E_REPLAY_DIVERGED',
  );
  assertCode(
    () => replayAudit(entries, () => {
      throw new Error('boom');
    }),
    'E_REPLAY_DIVERGED',
  );
  assertCode(
    () => replayAudit(entries, () => {
      throw new NovaError('E_AUDIT_UNKNOWN_OP', 'no handler');
    }),
    'E_AUDIT_UNKNOWN_OP',
  );
  const tampered = entries.map((entry) => ({ ...entry, subject: 'reject' }));
  assert.deepEqual(log.verify().ok, true);
  assert.deepEqual(verifyAuditChain(tampered), { ok: false, brokenAt: 1 });
  const logGap = new WorkbenchAuditLog();
  logGap.append({ tick: 0, op: 'a.b', target: 't', result: {} });
  const gap = logGap.entries().map((entry) => ({ ...entry, seq: 3 }));
  assert.deepEqual(verifyAuditChain(gap), { ok: false, brokenAt: 1 });
  assert.equal(digestResult({ b: 1, a: 2 }), digestResult({ a: 2, b: 1 }));
});

test('renderer registry honors default priority and built-in layout renderer', () => {
  const registry = createRendererRegistry({ supportedMajors: [2, 1] });
  assert.deepEqual(registry.supportedMajors, [1, 2]);
  assert.deepEqual(registry.list().map((entry) => entry.name), ['chart-board', 'layout-board', 'table-board', 'chart-server']);
  const custom = registry.register({ name: '@team/x', kinds: ['custom.stack'] }, false, 42);
  assert.equal(custom.priority, 42);
  const layoutView = buildLayoutView(
    { views: [{ viewId: 'view-a', region: 'main' }] },
    () => validateViewDescriptor({ viewId: 'view-a', kind: 'metric.card', payload: { label: 'x' } }).view,
  );
  const decision = registry.negotiate(layoutView, { require: ['render.layout'] });
  assert.equal(decision.renderer, 'layout-board');
  assert.equal(decision.considered, 1);
  const tableView = validateViewDescriptor({
    viewId: 'view-table',
    kind: 'workbench.table',
    payload: { queryRef: 'ref-table' },
  }).view;
  const tableDecision = registry.negotiate(tableView, { require: ['render.a11y'] });
  assert.equal(tableDecision.renderer, 'table-board');
  const tableRenderer = registry.get('table-board');
  assert.equal(tableRenderer?.module, '/workbench/ui/renderers.mjs');
  assert.equal(tableRenderer?.export, 'renderTableBoard');
  assert.equal(registry.get('layout-board')?.export, 'renderLayoutBoard');
  assertCode(() => registry.negotiate(layoutView, { require: ['render.actions'] }), 'E_RENDER_CAPABILITY_UNSATISFIED');
  const fallback = createRendererRegistry();
  assert.equal(fallback.negotiate(layoutView, { require: ['render.layout'] }).renderer, 'layout-board');
  assert.equal(new RendererRegistry().register({ name: 'plain', kinds: ['a.b'] }).priority, 100);
});

test('workbench service registers descriptors, layouts, actions and audits replayable digests', () => {
  const dir = makeDir('novadb-wb-control-');
  const engine = Engine.open({ dataDir: dir, fsync: false, limits: LIMITS });
  try {
    const service = new WorkbenchService(engine);
    assertCode(
      () => service.registerRenderer({ name: '@team/x', kinds: ['custom.stack'] }),
      'E_THIRD_PARTY_RENDERER_DISABLED',
    );
    assertCode(() => service.removeRenderer('missing'), 'E_NO_RENDERER');
    const custom = new WorkbenchService(engine, {
      allowThirdPartyRenderers: true,
      rendererDefaultPriority: 250,
      supportedMajors: [1, 2],
      auditEnabled: true,
      actionForwarding: true,
      copy: {
        availableLocales: ['zh-CN'],
        defaultLocale: 'zh-CN',
        fallbackLocale: null,
        catalogs: { 'zh-CN': { '*|view.title': 'Title (zh)' } },
      },
    });
    const registered = custom.registerRenderer({ name: '@team/x', kinds: ['custom.stack'] });
    assert.equal(registered.priority, 250);
    assert.equal(registered.builtin, false);
    assertCode(() => custom.registerRenderer({ name: '@team/x', kinds: ['custom.stack'] }), 'E_RENDERER_DUPLICATE');
    custom.registerRenderer({ name: '@team/review', kinds: ['review.diff'], requiredPayload: ['rows'] });
    const removed = custom.removeRenderer('@team/x');
    assert.deepEqual(removed, { removed: '@team/x', kinds: ['custom.stack'], acceptsMajors: [1], builtin: false });
    const builtinRemoved = custom.removeRenderer('chart-server', true);
    assert.equal(builtinRemoved.builtin, true);
    assertCode(() => custom.removeRenderer('chart-board'), 'E_BUILTIN_RENDERER_IMMUTABLE');

    const view = custom.storeDescriptor('default', {
      viewId: 'view-actions',
      kind: 'review.diff',
      title: 'Diff',
      payload: { rows: [{ region: 'east', location: 'x' }, { region: 'west', location: 'y' }] },
      actions: [
        { id: 'approve', label: 'Approve', emits: 'CUSTOM', payloadSchema: { candidateId: 'string' } },
        { id: 'drilldown', label: 'Drill', emits: 'CUSTOM' },
      ],
      acl: {
        fieldRoles: { location: ['auditor'] },
        rowScope: { column: 'region', groups: { analyst: ['east'], auditor: ['east', 'west'] } },
      },
    });
    assert.equal(view.viewId, 'view-actions');
    assert.equal(custom.getView('default', 'view-actions', {}, ['analyst']).redactions.rowsRemoved, 1);
    const localized = custom.getView('default', 'view-actions', {}, ['auditor'], { locale: 'zh-CN' });
    assert.equal(localized.copy?.locale, 'zh-CN');
    const paged = custom.getView('default', 'view-actions', {}, ['auditor'], {
      window: { field: 'rows', cursor: 1, limit: 1 },
    });
    assert.deepEqual(paged.window, { cursor: 1, limit: 1, total: 2, nextCursor: null });

    const dispatched = custom.dispatchAction(
      'default',
      { viewId: 'view-actions', actionId: 'approve', payload: { candidateId: 'cand-1' } },
      ['auditor'],
    );
    assert.equal(dispatched.accepted, true);
    assert.equal(dispatched.event.type, 'CUSTOM');
    assert.equal(dispatched.event.name, 'workbench.action');
    assert.deepEqual(dispatched.forwarded, {
      endpoint: '/ontology/candidates/cand-1/review',
      method: 'POST',
    });
    assert.equal(dispatched.audit?.seq, 1);
    assert.match(dispatched.audit?.head ?? '', /^[0-9a-f]{64}$/);
    assertCode(
      () => custom.dispatchAction('default', { viewId: 'view-actions', actionId: 'missing' }),
      'E_UI_UNKNOWN_ACTION',
    );
    assertCode(
      () => custom.dispatchAction('default', { viewId: 'missing', actionId: 'approve' }),
      'E_UI_UNKNOWN_ACTION',
    );
    const audit = custom.audit('default');
    assert.equal(audit.length, 1);
    assert.equal(audit.entries[0]?.op, 'action.dispatch');
    assert.equal(audit.entries[0]?.subject, 'approve');
    assert.deepEqual(custom.replay('default').trail.map((entry) => entry.op), ['action.dispatch']);

    custom.storeDescriptor('default', {
      viewId: 'view-actions',
      kind: 'review.diff',
      payload: { rows: [] },
    });
    assertCode(() => custom.replay('default'), 'E_REPLAY_DIVERGED');

    const blocked = new WorkbenchService(engine, { actionForwarding: false });
    assertCode(
      () => blocked.dispatchAction('default', { viewId: 'v', actionId: 'a' }),
      'E_ACTION_FORWARDING_DISABLED',
      403,
    );
    const quiet = new WorkbenchService(engine);
    quiet.storeDescriptor('default', {
      viewId: 'view-plain',
      kind: 'metric.card',
      payload: { label: 'x' },
      actions: [{ id: 'drilldown', label: 'Drill', emits: 'CUSTOM' }],
    });
    const noAudit = quiet.dispatchAction('default', { viewId: 'view-plain', actionId: 'drilldown' });
    assert.equal(noAudit.audit, undefined);
    assert.equal(noAudit.forwarded, undefined);

    const aclView = custom.storeDescriptor('default', {
      viewId: 'view-acl',
      kind: 'review.diff',
      payload: { rows: [{ region: 'east', location: 'x' }, { region: 'west', location: 'y' }] },
      acl: {
        fieldRoles: { location: ['auditor'] },
        rowScope: { column: 'region', groups: { analyst: ['east'], auditor: ['east', 'west'] } },
      },
    });
    const layout = custom.createLayout('default', {
      views: [{ viewId: 'view-acl', region: 'main', weight: 2 }],
    });
    const readLayout = custom.getLayout('default', layout.viewId, ['analyst']);
    const panels = readLayout.view.payload.panels as unknown as { view: { acl?: unknown; payload: { rows: unknown[] } } }[];
    assert.equal(panels[0]?.view.acl, undefined);
    assert.equal(panels[0]?.view.payload.rows.length, 1);
    assert.deepEqual(readLayout.redactions, { fields: ['location'], rowsRemoved: 1 });
    assertCode(() => custom.getLayout('default', 'view-actions', []), 'E_NOT_A_LAYOUT');
    assertCode(() => custom.getLayout('default', 'missing', []), 'E_VIEW_NOT_FOUND');

    const nested = applyViewAcl(
      {
        ...layout,
        payload: {
          ...layout.payload,
          panels: [7 as never, { region: 'main', weight: 1, view: aclView as never }],
        },
      },
      ['analyst'],
    );
    assert.equal(nested.redactions.rowsRemoved, 1);
    assert.equal((nested.view.payload.panels as unknown[])[0], 7);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine, type EngineLimits } from '../src/store/engine.ts';
import { NovaError } from '../src/errors.ts';
import {
  AGUI_CORE_EVENTS,
  WORKBENCH_VIEW_CONTRACT,
  collectPayloadFields,
  deriveViewId,
  isWorkbenchKind,
  validateViewDescriptor,
} from '@agentix-e/novadb-extension-workbench';
import { applyViewAcl } from '@agentix-e/novadb-extension-workbench';
import {
  CORE_CAPABILITIES,
  RendererRegistry,
  createRendererRegistry,
  validateCapabilityNames,
} from '@agentix-e/novadb-extension-workbench';
import {
  AguiStream,
  eventFamily,
  formatSseFrame,
  formatSseStream,
  parseSseFrames,
} from '@agentix-e/novadb-extension-workbench';
import {
  MAX_CHART_ROWS,
  chartContract,
  compileChartBoard,
  mapChartError,
  openUiProgram,
} from '@agentix-e/novadb-extension-workbench';
import { buildUiManifest } from '@agentix-e/novadb-extension-workbench';
import { UI_SECURITY_HEADERS, loadUiAsset } from '@agentix-e/novadb-extension-workbench';
import { WorkbenchService, adaptView } from '@agentix-e/novadb-extension-workbench';
import { parseDataSortQuery, resolveDataSort, sortRows } from '@agentix-e/novadb-extension-workbench';

const LIMITS: EngineLimits = {
  maxItemBytes: 262_144,
  maxBatchItems: 1000,
  defaultPageSize: 100,
  maxPageSize: 1000,
};

function makeDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function openEngine(dir: string): Engine {
  return Engine.open({ dataDir: dir, fsync: false, limits: LIMITS });
}

function captureError(fn: () => unknown): NovaError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof NovaError, `expected NovaError, got ${String(error)}`);
    return error;
  }
  throw new Error('expected function to throw');
}

function assertCode(fn: () => unknown, code: string, status?: number): NovaError {
  const error = captureError(fn);
  assert.equal(error.code, code);
  if (status !== undefined) assert.equal(error.status, status);
  return error;
}

const BRAND = Symbol.for('@agentix-e/nl2charts/error');
function nl2Error(code: string, message = 'failed'): unknown {
  return { [BRAND]: true, code, message };
}

function validPayload(): Record<string, unknown> {
  return { queryRef: 'query:abc', alt: 'Revenue by region', mark: 'bar', decidedBy: 'server' };
}

test('view descriptor validation enforces closed keys, payload rules, actions and ACL shapes', () => {
  assert.equal(WORKBENCH_VIEW_CONTRACT.name, 'novadb.workbench.view');
  assert.equal(AGUI_CORE_EVENTS.includes('STATE_SNAPSHOT'), true);
  assert.equal(isWorkbenchKind('chart.board'), true);
  assert.equal(isWorkbenchKind('Chart.board'), false);
  assert.equal(isWorkbenchKind('chartboard'), false);
  assert.equal(isWorkbenchKind(7), false);

  const minimal = validateViewDescriptor({ kind: 'chart.board', payload: validPayload() });
  assert.equal(minimal.contractInferred, true);
  assert.equal(minimal.view.contract, undefined);
  assert.match(minimal.view.viewId, /^view-chart-board-[0-9a-f]{12}$/);
  assert.equal(deriveViewId('chart.board', validPayload() as never), deriveViewId('chart.board', validPayload() as never));
  assert.notEqual(
    deriveViewId('chart.board', validPayload() as never),
    deriveViewId('chart.board', validPayload() as never, 'Titled'),
  );
  assert.deepEqual(collectPayloadFields({ a: [{ b: 1 }], c: { d: null } }).size, 4);

  const explicitInput = {
    viewId: 'custom-view-1',
    kind: 'review.diff',
    title: 'Review diff',
    contract: { name: 'novadb.workbench.view', major: 2, minor: 1 },
    payload: { data: { name: 'orders', rows: [{ region: 'east' }] } },
    actions: [
      {
        id: 'approve',
        label: 'Approve',
        emits: 'CUSTOM',
        payloadSchema: { candidateId: 'string' },
        description: 'Approve the proposed change',
      },
      { id: 'reject', label: 'Reject', emits: 'CUSTOM' },
    ],
    acl: {
      fieldRoles: { region: ['auditor'] },
      rowScope: { column: 'region', groups: { analyst: ['east'], auditor: ['east', 'west'] } },
    },
  };
  const explicit = validateViewDescriptor(explicitInput);
  assert.equal(explicit.contractInferred, false);
  assert.equal(explicit.view.viewId, 'custom-view-1');
  assert.equal(explicit.view.title, 'Review diff');
  assert.equal(explicit.view.contract?.major, 2);
  assert.equal(explicit.view.actions?.length, 2);
  assert.equal(explicit.view.actions?.[0]?.payloadSchema?.candidateId, 'string');
  assert.equal(explicit.view.actions?.[1]?.payloadSchema, undefined);
  assert.equal(explicit.view.acl?.rowScope?.column, 'region');

  assertCode(() => validateViewDescriptor(null), 'E_BAD_DESCRIPTOR');
  assertCode(() => validateViewDescriptor({ ...explicitInput, layout: {} }), 'E_BAD_DESCRIPTOR');
  assertCode(() => validateViewDescriptor({ kind: 'ChartBoard', payload: {} }), 'E_BAD_KIND');
  assertCode(() => validateViewDescriptor({ kind: 'chart.board', payload: [] }), 'E_BAD_DESCRIPTOR');
  assertCode(() => validateViewDescriptor({ kind: 'chart.board', payload: { logWrites: true } }), 'E_BAD_DESCRIPTOR');
  assertCode(
    () => validateViewDescriptor({ kind: 'chart.board', payload: { nested: [{ closureEpoch: 1 }] } }),
    'E_BAD_DESCRIPTOR',
  );
  assertCode(() => validateViewDescriptor({ kind: 'chart.board', payload: { value: Number.NaN } }), 'E_BAD_DESCRIPTOR');
  assertCode(() => validateViewDescriptor({ kind: 'chart.board', payload: { value: undefined } }), 'E_BAD_DESCRIPTOR');
  assertCode(() => validateViewDescriptor({ kind: 'chart.board', payload: validPayload(), title: '' }), 'E_BAD_DESCRIPTOR');
  assertCode(() => validateViewDescriptor({ kind: 'chart.board', payload: validPayload(), title: 4 }), 'E_BAD_DESCRIPTOR');
  assertCode(() => validateViewDescriptor({ kind: 'chart.board', payload: validPayload(), viewId: ' bad' }), 'E_BAD_DESCRIPTOR');
  assertCode(
    () => validateViewDescriptor({ kind: 'chart.board', payload: validPayload(), contract: null }),
    'E_CONTRACT_MAJOR_MALFORMED',
  );
  assertCode(
    () => validateViewDescriptor({ kind: 'chart.board', payload: validPayload(), contract: { name: '', major: 1, minor: 0 } }),
    'E_CONTRACT_MAJOR_MALFORMED',
  );
  assertCode(
    () => validateViewDescriptor({ kind: 'chart.board', payload: validPayload(), contract: { name: 'x', major: 0, minor: 0 } }),
    'E_CONTRACT_MAJOR_MALFORMED',
  );
  assertCode(
    () => validateViewDescriptor({ kind: 'chart.board', payload: validPayload(), contract: { name: 'x', major: 1, minor: -1 } }),
    'E_CONTRACT_MAJOR_MALFORMED',
  );
  assertCode(
    () => validateViewDescriptor({ kind: 'chart.board', payload: validPayload(), contract: { name: 'x', major: 1, minor: 0, extra: 1 } }),
    'E_CONTRACT_MAJOR_MALFORMED',
  );
  assertCode(
    () => validateViewDescriptor({ kind: 'chart.board', payload: validPayload(), actions: 'none' }),
    'E_UNSUPPORTED_ACTION',
  );
  assertCode(
    () => validateViewDescriptor({ kind: 'chart.board', payload: validPayload(), actions: [null] }),
    'E_UNSUPPORTED_ACTION',
  );
  assertCode(
    () =>
      validateViewDescriptor({
        kind: 'chart.board',
        payload: validPayload(),
        actions: [{ id: 'approve', label: 'Approve', emits: 'CUSTOM', steps: [] }],
      }),
    'E_UNSUPPORTED_ACTION',
  );
  assertCode(
    () =>
      validateViewDescriptor({
        kind: 'chart.board',
        payload: validPayload(),
        actions: [{ id: 'bad id', label: 'Approve', emits: 'CUSTOM' }],
      }),
    'E_UNSUPPORTED_ACTION',
  );
  assertCode(
    () =>
      validateViewDescriptor({
        kind: 'chart.board',
        payload: validPayload(),
        actions: [{ id: 'approve', label: '', emits: 'CUSTOM' }],
      }),
    'E_UNSUPPORTED_ACTION',
  );
  assertCode(
    () =>
      validateViewDescriptor({
        kind: 'chart.board',
        payload: validPayload(),
        actions: [{ id: 'approve', label: 'Approve', emits: 'Ontology.CANDIDATE' }],
      }),
    'E_UNSUPPORTED_ACTION',
  );
  assertCode(
    () =>
      validateViewDescriptor({
        kind: 'chart.board',
        payload: validPayload(),
        actions: [{ id: 'approve', label: 'Approve', emits: 'CUSTOM', payloadSchema: { x: 1 } }],
      }),
    'E_UNSUPPORTED_ACTION',
  );
  assertCode(
    () =>
      validateViewDescriptor({
        kind: 'chart.board',
        payload: validPayload(),
        actions: [{ id: 'approve', label: 'Approve', emits: 'CUSTOM', description: 5 }],
      }),
    'E_UNSUPPORTED_ACTION',
  );
  assertCode(
    () => validateViewDescriptor({ kind: 'chart.board', payload: validPayload(), acl: 'none' }),
    'E_ACL_BAD_SHAPE',
  );
  assertCode(
    () => validateViewDescriptor({ kind: 'chart.board', payload: validPayload(), acl: { unknown: 1 } }),
    'E_ACL_BAD_SHAPE',
  );
  assertCode(
    () => validateViewDescriptor({ kind: 'chart.board', payload: validPayload(), acl: { fieldRoles: [] } }),
    'E_ACL_BAD_SHAPE',
  );
  assertCode(
    () => validateViewDescriptor({ kind: 'chart.board', payload: validPayload(), acl: { fieldRoles: { missing: ['a'] } } }),
    'E_ACL_UNKNOWN_FIELD',
  );
  assertCode(
    () => validateViewDescriptor({ kind: 'chart.board', payload: validPayload(), acl: { fieldRoles: { queryRef: [''] } } }),
    'E_ACL_BAD_SHAPE',
  );
  assertCode(
    () => validateViewDescriptor({ kind: 'chart.board', payload: validPayload(), acl: { rowScope: [] } }),
    'E_ACL_BAD_SHAPE',
  );
  assertCode(
    () =>
      validateViewDescriptor({
        kind: 'chart.board',
        payload: validPayload(),
        acl: { rowScope: { column: 'missing', groups: {} } },
      }),
    'E_ACL_UNKNOWN_FIELD',
  );
  assertCode(
    () =>
      validateViewDescriptor({
        kind: 'chart.board',
        payload: validPayload(),
        acl: { rowScope: { column: 'queryRef', groups: [] } },
      }),
    'E_ACL_BAD_SHAPE',
  );
  assertCode(
    () =>
      validateViewDescriptor({
        kind: 'chart.board',
        payload: validPayload(),
        acl: { rowScope: { column: 'queryRef', groups: { analyst: [1] } } },
      }),
    'E_ACL_BAD_SHAPE',
  );
});

test('ACL enforcement redacts fields and row-scopes rows fail-closed', () => {
  const plain = validateViewDescriptor({ kind: 'chart.board', payload: validPayload() }).view;
  const untouched = applyViewAcl(plain, []);
  assert.equal(untouched.view, plain);
  assert.deepEqual(untouched.redactions, { fields: [], rowsRemoved: 0 });

  const input = {
    kind: 'mapping.table',
    payload: {
      rows: [
        { dataset: 'orders', secret: 1, nested: { secret: 2, keep: true } },
        { dataset: 'customers', secret: 3 },
        'not-a-row',
      ],
      rowsDuplicate: [{ secret: 4 }],
    },
    acl: {
      fieldRoles: { secret: ['auditor'] },
      rowScope: { column: 'dataset', groups: { analyst: ['orders'], auditor: ['orders', 'customers'] } },
    },
  };
  const view = validateViewDescriptor(input).view;
  const analyst = applyViewAcl(view, ['analyst']);
  assert.equal(analyst.view.acl, undefined);
  assert.deepEqual(analyst.redactions, { fields: ['secret'], rowsRemoved: 2 });
  assert.equal((analyst.view.payload.rows as unknown[]).length, 1);
  assert.deepEqual((analyst.view.payload.rows as Record<string, unknown>[])[0], {
    dataset: 'orders',
    nested: { keep: true },
  });
  assert.deepEqual(analyst.view.payload.rowsDuplicate, [{}]);
  assert.equal(view.acl?.fieldRoles?.secret?.length, 1);

  const auditor = applyViewAcl(view, ['auditor']);
  assert.deepEqual(auditor.redactions, { fields: [], rowsRemoved: 1 });
  assert.equal((auditor.view.payload.rows as unknown[]).length, 2);
  assert.equal((auditor.view.payload.rows as Record<string, unknown>[])[0]?.secret, 1);

  const anonymous = applyViewAcl(view, []);
  assert.deepEqual(anonymous.redactions, { fields: ['secret'], rowsRemoved: 3 });
  assert.deepEqual(anonymous.view.payload.rows, []);

  const stranger = applyViewAcl(view, ['stranger']);
  assert.deepEqual(stranger.redactions, { fields: ['secret'], rowsRemoved: 3 });
  assert.deepEqual(stranger.view.payload.rows, []);

  const noRows = validateViewDescriptor({
    kind: 'mapping.table',
    payload: { name: 'plain' },
    acl: { rowScope: { column: 'name', groups: { analyst: ['plain'] } } },
  }).view;
  const rowless = applyViewAcl(noRows, ['analyst']);
  assert.equal(rowless.redactions.rowsRemoved, 0);
});

test('renderer registry registers, lists, removes and negotiates deterministically', () => {
  assert.deepEqual([...CORE_CAPABILITIES], ['render.actions', 'render.window', 'render.layout', 'render.a11y']);
  assert.throws(() => validateCapabilityNames(['renderWindow'], 'x'), { code: 'E_RENDER_CAPABILITY_MALFORMED' });

  const registry = createRendererRegistry();
  assert.deepEqual(registry.list().map((entry) => entry.name), ['chart-board', 'layout-board', 'table-board', 'chart-server']);
  assert.deepEqual(registry.supportedMajors, [1]);
  assert.equal(registry.get('chart-board')?.builtin, true);
  assert.equal(registry.get('missing'), undefined);

  const view = validateViewDescriptor({ kind: 'chart.board', payload: validPayload() }).view;
  const decision = registry.negotiate(view);
  assert.equal(decision.renderer, 'chart-board');
  assert.equal(decision.considered, 2);
  assert.equal(decision.degraded, undefined);

  assertCode(() => registry.register({ name: 'chart-board', kinds: ['chart.board'] }), 'E_RENDERER_DUPLICATE');
  assertCode(() => registry.remove('missing'), 'E_NO_RENDERER');
  assertCode(() => registry.remove('chart-board'), 'E_BUILTIN_RENDERER_IMMUTABLE');
  const custom = registry.register({ name: '@team/custom', kinds: ['custom.timeline'] });
  assert.equal(custom.priority, 100);
  assert.deepEqual(custom.capabilities, []);
  assert.deepEqual(custom.acceptsMajors, [1]);
  const withRequires = registry.register({
    name: '@team/needs-lib',
    kinds: ['custom.timeline'],
    requires: ['shared-lib'],
  });
  assert.deepEqual(withRequires.requires, ['shared-lib']);
  assert.equal(registry.remove('@team/needs-lib').removed.name, '@team/needs-lib');
  assert.equal(registry.remove('@team/custom').removed.name, '@team/custom');
  assert.equal(registry.remove('chart-board', true).removed.name, 'chart-board');

  const bad = (input: unknown, code: string): void => {
    assertCode(() => new RendererRegistry().register(input), code);
  };
  bad(null, 'E_BAD_DESCRIPTOR');
  bad({ name: 'bad name', kinds: ['a.b'] }, 'E_BAD_DESCRIPTOR');
  bad({ name: 'ok', kinds: 'a.b' }, 'E_BAD_DESCRIPTOR');
  bad({ name: 'ok', kinds: ['Bad.Kind'] }, 'E_BAD_KIND');
  bad({ name: 'ok', kinds: ['a.b'], priority: 1.5 }, 'E_BAD_DESCRIPTOR');
  bad({ name: 'ok', kinds: ['a.b'], requiredPayload: [1] }, 'E_BAD_DESCRIPTOR');
  bad({ name: 'ok', kinds: ['a.b'], capabilities: 'render.a11y' }, 'E_RENDER_CAPABILITY_MALFORMED');
  bad({ name: 'ok', kinds: ['a.b'], acceptsMajors: [1, 1] }, 'E_CONTRACT_MAJOR_MALFORMED');
  bad({ name: 'ok', kinds: ['a.b'], acceptsMajors: [] }, 'E_CONTRACT_MAJOR_MALFORMED');
  bad({ name: 'ok', kinds: ['a.b'], module: 5 }, 'E_UI_BAD_MODULE');
  bad({ name: 'ok', kinds: ['a.b'], export: 'bad-name' }, 'E_UI_BAD_EXPORT');
  bad({ name: 'ok', kinds: ['a.b'], requires: [5] }, 'E_BAD_DESCRIPTOR');
  assertCode(() => new RendererRegistry([]), 'E_CONTRACT_MAJOR_MALFORMED');

  const partial = validateViewDescriptor({ kind: 'chart.board', payload: { queryRef: 'q' } }).view;
  const partialDecision = registry.negotiate(partial);
  assert.equal(partialDecision.renderer, 'chart-server');
  assert.equal(partialDecision.considered, 1);
  assert.equal(partialDecision.degraded, undefined);
  const emptyPayload = validateViewDescriptor({ kind: 'chart.board', payload: {} }).view;
  assertCode(() => registry.negotiate(emptyPayload), 'E_DESCRIPTOR_SCHEMA_MISMATCH');

  const unknownKind = validateViewDescriptor({ kind: 'custom.timeline', payload: { id: '1' } }).view;
  assertCode(() => registry.negotiate(unknownKind), 'E_NO_RENDERER');

  const majorTwo = validateViewDescriptor({
    kind: 'chart.board',
    payload: validPayload(),
    contract: { name: 'novadb.workbench.view', major: 2, minor: 0 },
  }).view;
  assertCode(() => registry.negotiate(majorTwo), 'E_CONTRACT_MISMATCH');

  const twoGen = new RendererRegistry([2, 1]);
  assert.deepEqual(twoGen.supportedMajors, [1, 2]);
  twoGen.register({ name: 'gen1', kinds: ['chart.board'], priority: 20, requiredPayload: [], acceptsMajors: [1] });
  assertCode(() => twoGen.negotiate(majorTwo), 'E_CONTRACT_MAJOR_UNHOSTED');

  const fullRegistry = createRendererRegistry();
  const strict = fullRegistry.negotiate(view, { require: ['render.a11y'] });
  assert.equal(strict.renderer, 'chart-board');
  assert.equal(strict.degraded, undefined);
  assertCode(
    () => fullRegistry.negotiate(view, { require: ['render.actions'] }),
    'E_RENDER_CAPABILITY_UNSATISFIED',
  );
  const degradedDefault = fullRegistry.negotiate(view, { require: ['render.actions'], mode: 'degrade' });
  assert.equal(degradedDefault.renderer, 'chart-board');
  assert.deepEqual(degradedDefault.degraded, { unsatisfied: ['render.actions'], considered: 2 });

  const capabilityTest = new RendererRegistry();
  capabilityTest.register({ name: 'p35-actions', kinds: ['metric.card'], priority: 35, capabilities: ['render.actions'] });
  capabilityTest.register({ name: 'p50-window', kinds: ['metric.card'], priority: 50, capabilities: ['render.window'] });
  const card = validateViewDescriptor({ kind: 'metric.card', payload: { label: 'Revenue' } }).view;
  assert.equal(capabilityTest.negotiate(card).renderer, 'p50-window');
  assert.equal(capabilityTest.negotiate(card, { require: ['render.actions'] }).renderer, 'p35-actions');
  assert.equal(
    capabilityTest.negotiate(card, { require: ['render.window'], prefer: ['render.actions'] }).renderer,
    'p50-window',
  );
  const degraded = capabilityTest.negotiate(card, { require: ['render.a11y'], mode: 'degrade' });
  assert.equal(degraded.renderer, 'p50-window');
  assert.deepEqual(degraded.degraded, { unsatisfied: ['render.a11y'], considered: 2 });
  assertCode(
    () => capabilityTest.negotiate(card, { require: ['render.a11y'] }),
    'E_RENDER_CAPABILITY_UNSATISFIED',
  );
  assert.equal(capabilityTest.negotiate(card, { mode: 'degrade' }).degraded, undefined);
  assertCode(() => capabilityTest.negotiate(card, { mode: 'strict' as never, require: ['Bad'] }), 'E_RENDER_CAPABILITY_MALFORMED');
  assertCode(
    () => validateViewDescriptor({ kind: 'metric.card', payload: { label: 'x' } }).view && capabilityTest.negotiate(card, { mode: 'loose' as never }),
    'E_RENDER_CAPABILITY_MALFORMED',
  );
  assertCode(() => capabilityTest.negotiate(card, { require: ['Render.A11y'] }), 'E_RENDER_CAPABILITY_MALFORMED');
  assertCode(() => capabilityTest.negotiate(card, { prefer: ['renderWindow'] }), 'E_RENDER_CAPABILITY_MALFORMED');

  const preferred = new RendererRegistry();
  preferred.register({ name: 'plain', kinds: ['chart.board'], priority: 50, capabilities: [] });
  preferred.register({ name: 'a11y', kinds: ['chart.board'], priority: 10, capabilities: ['render.a11y'] });
  assert.equal(preferred.negotiate(view).renderer, 'plain');
  assert.equal(preferred.negotiate(view, { prefer: ['render.a11y'] }).renderer, 'a11y');

  const tieA = new RendererRegistry();
  tieA.register({ name: 'b-renderer', kinds: ['chart.board'], priority: 10 });
  tieA.register({ name: 'a-renderer', kinds: ['chart.board'], priority: 10 });
  const tieB = new RendererRegistry();
  tieB.register({ name: 'a-renderer', kinds: ['chart.board'], priority: 10 });
  tieB.register({ name: 'b-renderer', kinds: ['chart.board'], priority: 10 });
  assert.equal(tieA.negotiate(view).renderer, 'a-renderer');
  assert.equal(tieB.negotiate(view).renderer, 'a-renderer');
});

test('AG-UI stream emits dense deterministic SSE frames and rejects malformed input', () => {
  assert.equal(eventFamily('STATE_SNAPSHOT'), 'core');
  assert.equal(eventFamily('Ontology.CANDIDATE_PUBLISHED'), 'extension');
  assert.equal(eventFamily('state_snapshot'), 'unknown');
  assert.equal(eventFamily('Ontology.candidate'), 'unknown');

  const build = (): string => {
    const stream = new AguiStream('t-1', 'r-1');
    assert.equal(stream.events.length, 0);
    assertCode(() => stream.step('early'), 'E_BAD_DESCRIPTOR');
    stream.start();
    assertCode(() => stream.start(), 'E_BAD_DESCRIPTOR');
    assertCode(() => stream.step(''), 'E_BAD_DESCRIPTOR');
    assertCode(() => stream.stepFinished(''), 'E_BAD_DESCRIPTOR');
    assertCode(() => stream.delta([]), 'E_BAD_DESCRIPTOR');
    assertCode(() => stream.delta([{ op: 'replace', path: 'nope' }]), 'E_BAD_DESCRIPTOR');
    assertCode(() => stream.delta([{ op: 'upsert', path: '/state', value: 1 }]), 'E_BAD_DESCRIPTOR');
    assertCode(() => stream.delta([{ op: 'replace', path: '/state' }]), 'E_BAD_DESCRIPTOR');
    assertCode(() => stream.delta([{ op: 'move', path: '/a', from: 'b' }]), 'E_BAD_DESCRIPTOR');
    assertCode(() => stream.delta('bad'), 'E_BAD_DESCRIPTOR');
    assertCode(() => stream.text(5 as never), 'E_BAD_DESCRIPTOR');
    assertCode(() => stream.custom('', null), 'E_BAD_DESCRIPTOR');
    stream.step('compile');
    stream.snapshot({ state: 'DRAFT' });
    stream.delta(JSON.parse(
      '[{"op":"replace","path":"/state","value":"READY"},{"op":"add","path":"/a","value":1},' +
        '{"op":"remove","path":"/a"},{"op":"test","path":"/state","value":"READY"},' +
        '{"op":"move","from":"/state","path":"/state2"},{"op":"copy","from":"/state2","path":"/state3"}]',
    ) as never);
    stream.text('one');
    stream.custom('workbench.action', { action: 'approve' });
    stream.stepFinished('compile');
    assertCode(() => stream.finish('bad' as never), 'E_BAD_DESCRIPTOR');
    assertCode(() => stream.finish({ unknown: 1 } as never), 'E_BAD_DESCRIPTOR');
    assertCode(() => stream.finish({ provider: '' }), 'E_BAD_DESCRIPTOR');
    assertCode(() => stream.finish({ totalTokens: -1 }), 'E_BAD_DESCRIPTOR');
    assertCode(() => stream.finish({ totalTokens: 1.5 }), 'E_BAD_DESCRIPTOR');
    stream.finish({
      provider: 'deepseek',
      model: 'deepseek-chat',
      inputTokens: 1,
      outputTokens: 2,
      totalTokens: 3,
      reasoningTokens: 0,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
    });
    assertCode(() => stream.snapshot({}), 'E_BAD_DESCRIPTOR');
    assertCode(() => stream.finish(), 'E_BAD_DESCRIPTOR');
    const events = stream.events;
    assert.equal(events[0]?.type, 'RUN_STARTED');
    assert.deepEqual(
      events.map((event) => event.seq),
      events.map((_event, index) => index + 1),
    );
    assert.equal(events.at(-1)?.type, 'RUN_FINISHED');
    assert.deepEqual(events.at(-1)?.usage, [
      {
        provider: 'deepseek',
        model: 'deepseek-chat',
        inputTokens: 1,
        outputTokens: 2,
        totalTokens: 3,
        reasoningTokens: 0,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
      },
    ]);
    return formatSseStream(events);
  };
  const first = build();
  const second = build();
  assert.equal(first, second);

  const parsed = parseSseFrames(first);
  assert.equal(parsed.length, 10);
  assert.equal(parsed[2]?.snapshot?.state, 'DRAFT');
  const stateDelta = parsed[3]?.delta;
  assert.ok(Array.isArray(stateDelta));
  assert.equal(stateDelta[0]?.path, '/state');
  assert.equal(parsed[4]?.messageId, 'msg-1');
  assert.equal(parsed[5]?.type, 'TEXT_MESSAGE_CONTENT');
  assert.equal(parsed[5]?.delta, 'one');
  assert.equal(parsed[6]?.type, 'TEXT_MESSAGE_END');
  assert.equal(parsed[7]?.name, 'workbench.action');
  assert.equal(parsed[8]?.type, 'STEP_FINISHED');
  assert.equal(parsed[9]?.type, 'RUN_FINISHED');
  assert.equal(parsed[9]?.usage?.[0]?.totalTokens, 3);
  assert.equal(formatSseFrame(parsed[0]!), first.slice(0, formatSseFrame(parsed[0]!).length));
  assert.deepEqual(parseSseFrames(''), []);

  assertCode(() => parseSseFrames('event: STATE_SNAPSHOT\ndata: {"type":"STATE_SNAPSHOT"}\nextra: 1\n\n'), 'E_BAD_DESCRIPTOR');
  assertCode(() => parseSseFrames('event: STATE_SNAPSHOT\n\n'), 'E_BAD_DESCRIPTOR');
  assertCode(() => parseSseFrames('event: STATE_SNAPSHOT\ndata: {bad json\n\n'), 'E_BAD_DESCRIPTOR');
  assertCode(() => parseSseFrames('event: STATE_SNAPSHOT\ndata: {"type":"STATE_DELTA"}\n\n'), 'E_BAD_DESCRIPTOR');
  assertCode(() => new AguiStream('', 'r'), 'E_BAD_DESCRIPTOR');
  assertCode(() => new AguiStream('t', ''), 'E_BAD_DESCRIPTOR');

  const failing = new AguiStream('t-2', 'r-2');
  failing.start();
  const failure = failing.fail('boom');
  assert.equal(failure.type, 'RUN_ERROR');
  assert.equal(failure.message, 'boom');
  assertCode(() => failing.text('late'), 'E_BAD_DESCRIPTOR');
});

test('chart board compiles through installed nl2charts packages with strict input guards', () => {
  const report = chartContract();
  assert.equal(report.hostContractDigest, 'aeedf9e7');
  assert.deepEqual(report.digests, { marks: '8184e0b1', components: 'f9ef6df8', codes: 'c7cc4cb4' });
  assert.equal(report.marks, 22);
  assert.equal(report.components.length, 5);
  assert.equal(report.presentedFrom, 'server');
  assert.deepEqual(chartContract('aeedf9e7'), report);
  assertCode(() => chartContract('deadbeef'), 'E_VIEW_CONTRACT_DRIFT');

  const unmapped = mapChartError(new Error('plain'));
  assert.ok(unmapped instanceof NovaError);
  assert.equal(unmapped.code, 'E_VIEW_UNMAPPED');
  assert.equal(unmapped.status, 500);
  const mapping: readonly [string, string, number][] = [
    ['NL2C_E_GUARD_REJECTED', 'E_VIEW_GUARD_REJECTED', 422],
    ['NL2C_E_INVALID_INPUT', 'E_VIEW_BAD_INPUT', 422],
    ['NL2C_E_INVALID_IR', 'E_VIEW_BAD_INPUT', 422],
    ['NL2C_E_CONTRACT_VIOLATION', 'E_VIEW_BAD_INPUT', 422],
    ['NL2C_E_LIMIT_EXCEEDED', 'E_VIEW_LIMIT_EXCEEDED', 413],
    ['NL2C_E_TIMEOUT', 'E_VIEW_TIMEOUT', 504],
    ['NL2C_E_ENGINE_UNAVAILABLE', 'E_VIEW_BACKEND_UNAVAILABLE', 503],
    ['NL2C_E_LLM_UNAVAILABLE', 'E_VIEW_BACKEND_UNAVAILABLE', 503],
    ['NL2C_E_NOT_SUPPORTED', 'E_VIEW_NOT_SUPPORTED', 422],
    ['NL2C_E_UNSUPPORTED_QUESTION', 'E_VIEW_NOT_SUPPORTED', 422],
    ['NL2C_E_EMPTY_RESULT', 'E_VIEW_EMPTY_RESULT', 422],
    ['NL2C_E_ENGINE_FAILED', 'E_VIEW_PRESENTATION_FAILED', 502],
    ['NL2C_E_LLM_REJECTED', 'E_VIEW_PRESENTATION_FAILED', 502],
    ['NL2C_E_LLM_INVALID_RESPONSE', 'E_VIEW_PRESENTATION_FAILED', 502],
    ['NL2C_E_LLM_TRUNCATED', 'E_VIEW_PRESENTATION_FAILED', 502],
    ['NL2C_E_MYSTERY', 'E_VIEW_UNMAPPED', 500],
  ];
  for (const [upstream, mapped, status] of mapping) {
    const error = mapChartError(nl2Error(upstream, 'detail'));
    assert.equal(error.code, mapped);
    assert.equal(error.status, status);
    assert.equal(error.context?.cause, upstream);
  }

  const rows = [
    { region: 'East', revenue: 120 },
    { region: 'West', revenue: 80 },
    { region: 'North', revenue: 60 },
  ];
  const compiled = compileChartBoard({ question: 'Revenue by region', rows });
  assert.equal(compiled.numericProps, 0);
  assert.equal(compiled.view.kind, 'chart.board');
  assert.match(compiled.view.viewId, /^view-chart-board-[0-9a-f]{12}$/);
  assert.equal(compiled.view.payload.decidedBy, 'server');
  assert.equal(compiled.view.payload.preferredMarkAdopted, false);
  assert.match(String(compiled.view.payload.queryRef), /^query:[0-9a-f]{16}$/);
  assert.equal(String(compiled.view.payload.mark).length > 0, true);
  assert.deepEqual(Object.keys(compiled.view.payload).sort(), [
    'alt',
    'decidedBy',
    'mark',
    'preferredMarkAdopted',
    'queryRef',
  ]);
  assert.equal(compiled.view.contract?.major, 1);

  const preferred = compileChartBoard({
    question: 'Revenue by region',
    rows,
    preferredMark: 'pie',
    title: 'Regional revenue',
    queryRef: 'query:fixed',
    columns: ['region', 'revenue'],
  });
  assert.equal('preferredMark' in preferred.view.payload, false);
  assert.equal(preferred.view.payload.preferredMarkAdopted, false);
  assert.equal(preferred.view.payload.queryRef, 'query:fixed');
  assert.equal(preferred.view.title, 'Regional revenue');

  const adopted = compileChartBoard({
    question: 'Revenue on a line chart',
    rows: rows.map((row, index) => ({ month: `M${index + 1}`, revenue: row.revenue })),
    preferredMark: 'line',
  });
  assert.equal(adopted.view.payload.mark, 'line');
  assert.equal(adopted.view.payload.preferredMarkAdopted, true);

  const sortedA = compileChartBoard({ question: 'Revenue by region', rows, queryRefOrder: 'sorted' });
  const sortedB = compileChartBoard({ question: 'Revenue by region', rows: [...rows].reverse(), queryRefOrder: 'sorted' });
  const givenA = compileChartBoard({ question: 'Revenue by region', rows, queryRefOrder: 'as-given' });
  const givenB = compileChartBoard({ question: 'Revenue by region', rows: [...rows].reverse(), queryRefOrder: 'as-given' });
  assert.equal(sortedA.view.payload.queryRef, sortedB.view.payload.queryRef);
  assert.notEqual(givenA.view.payload.queryRef, givenB.view.payload.queryRef);

  assert.equal(openUiProgram(compiled.view), `root = Nl2Chart(${JSON.stringify(compiled.view.payload.queryRef)}, "Revenue by region")`);
  assert.equal(
    openUiProgram(preferred.view),
    `root = Nl2Chart("query:fixed", ${JSON.stringify(preferred.view.payload.alt)}, "Regional revenue")`,
  );
  const wrongKind = validateViewDescriptor({ kind: 'metric.card', payload: { label: 'x' } }).view;
  assertCode(() => openUiProgram(wrongKind), 'E_ADAPTER_UNSUPPORTED');
  const badChart = validateViewDescriptor({ kind: 'chart.board', payload: { queryRef: 5 } }).view;
  assertCode(() => openUiProgram(badChart), 'E_BAD_DESCRIPTOR');

  assertCode(() => compileChartBoard(null as never), 'E_VIEW_BAD_INPUT');
  assertCode(() => compileChartBoard({ question: '', rows }), 'E_VIEW_BAD_INPUT');
  assertCode(() => compileChartBoard({ question: 'SELECT * FROM sales', rows }), 'E_VIEW_GUARD_REJECTED');
  assertCode(() => compileChartBoard({ question: 'Revenue', rows: 'x' as never }), 'E_VIEW_BAD_INPUT');
  assertCode(() => compileChartBoard({ question: 'Revenue', rows: [] }), 'E_VIEW_EMPTY_RESULT');
  assertCode(() => compileChartBoard({ question: 'Revenue', rows: [{ a: 'x', b: 'y' }] }), 'E_VIEW_NOT_SUPPORTED');
  assertCode(() => compileChartBoard({ question: 'Revenue', rows: ['x' as never] }), 'E_VIEW_BAD_INPUT');
  const many = Array.from({ length: MAX_CHART_ROWS + 1 }, (_value, index) => ({ region: `R${index}`, revenue: index }));
  assertCode(() => compileChartBoard({ question: 'Revenue by region', rows: many }), 'E_VIEW_LIMIT_EXCEEDED');
  assertCode(() => compileChartBoard({ question: 'Revenue', rows, columns: 'region' as never }), 'E_VIEW_BAD_INPUT');
  assertCode(() => compileChartBoard({ question: 'Revenue', rows, columns: [''] }), 'E_VIEW_BAD_INPUT');
  assertCode(() => compileChartBoard({ question: 'Revenue', rows, preferredMark: '' }), 'E_VIEW_BAD_INPUT');
  assertCode(() => compileChartBoard({ question: 'Revenue', rows, title: 5 as never }), 'E_VIEW_BAD_INPUT');
  assertCode(() => compileChartBoard({ question: 'Revenue', rows, queryRef: '' }), 'E_VIEW_BAD_INPUT');
  assertCode(() => compileChartBoard({ question: 'Revenue', rows, queryRefOrder: 'random' as never }), 'E_VIEW_BAD_INPUT');
});

test('UI manifest derives entries from renderers and validates modules, exports and shared deps', () => {
  const manifest = buildUiManifest(createRendererRegistry().list());
  assert.equal(manifest.contract.name, 'novadb.workbench.ui');
  assert.equal(manifest.contract.major, 1);
  assert.equal(manifest.entry, '/workbench/ui/app.mjs');
  assert.deepEqual(manifest.renderers.map((entry) => entry.name), ['chart-board', 'layout-board', 'table-board']);
  assert.equal(manifest.renderers[0]?.module, '/workbench/ui/renderers.mjs');
  assert.equal(manifest.renderers[0]?.export, 'renderChartBoard');
  assert.deepEqual(manifest.renderers[0]?.requires, []);
  assert.deepEqual(manifest.renderers[0]?.requiredPayload, ['queryRef', 'alt', 'mark', 'decidedBy']);
  assert.deepEqual(manifest.renderers[0]?.acceptsMajors, [1]);
  assert.equal(manifest.renderers[1]?.export, 'renderLayoutBoard');
  assert.deepEqual(manifest.renderers[1]?.requiredPayload, ['panels']);
  assert.equal(manifest.renderers[2]?.export, 'renderTableBoard');
  assert.deepEqual(manifest.renderers[2]?.requiredPayload, ['queryRef']);
  assert.deepEqual(manifest.omitted, ['chart-server']);
  assert.deepEqual(manifest.importMap, { imports: {}, nonShareable: [] });
  assert.deepEqual(manifest.shared, []);

  const renderer = {
    name: 'shared-renderer',
    kinds: ['chart.board'],
    priority: 5,
    requiredPayload: [],
    capabilities: [],
    acceptsMajors: [1],
    module: '/workbench/ui/shared.mjs',
    export: 'renderShared',
    requires: ['shared-lib'],
  };
  const shared = [
    { name: 'shared-lib', version: '1.2.3', apiMajor: 1, singleton: true, consumers: ['shared-renderer'] },
    { name: 'non-singleton', version: '0.1.0', apiMajor: 1, singleton: false, consumers: [] },
  ];
  const sharedManifest = buildUiManifest([renderer], shared);
  assert.deepEqual(sharedManifest.importMap, {
    imports: { 'shared-lib': '/ext/shared-lib.mjs' },
    nonShareable: ['non-singleton'],
  });
  assert.deepEqual(sharedManifest.shared[0]?.consumers, ['shared-renderer']);
  assert.deepEqual(sharedManifest.renderers[0]?.requiredPayload, []);
  assert.deepEqual(sharedManifest.renderers[0]?.acceptsMajors, [1]);

  const missing = { ...renderer } as unknown as Record<string, unknown>;
  delete missing.module;
  delete missing.export;
  delete missing.requires;
  const asRenderers = (value: Record<string, unknown>): Parameters<typeof buildUiManifest>[0] =>
    [value] as unknown as Parameters<typeof buildUiManifest>[0];
  assertCode(() => buildUiManifest(asRenderers(missing)), 'E_UI_NO_RENDERER');
  assertCode(() => buildUiManifest([{ ...renderer, module: 'https://evil.example/x.mjs' }], shared), 'E_UI_BAD_MODULE');
  assertCode(() => buildUiManifest([{ ...renderer, module: '//evil/x.mjs' }], shared), 'E_UI_BAD_MODULE');
  assertCode(() => buildUiManifest([{ ...renderer, module: '/ui/../x.mjs' }], shared), 'E_UI_BAD_MODULE');
  const noExport = { ...renderer } as unknown as Record<string, unknown>;
  delete noExport.export;
  assertCode(() => buildUiManifest(asRenderers(noExport)), 'E_UI_BAD_EXPORT');
  assertCode(() => buildUiManifest([{ ...renderer, export: 'bad-export' }], shared), 'E_UI_BAD_EXPORT');
  assertCode(() => buildUiManifest([renderer], []), 'E_UI_UNDECLARED_SHARED_DEP');

  const html = loadUiAsset('/workbench/ui/');
  assert.ok(html !== null);
  assert.match(html.contentType, /^text\/html/);
  assert.match(html.body, /NovaDB Workbench/);
  assert.equal(loadUiAsset('/workbench/ui')?.body, html.body);
  assert.match(loadUiAsset('/workbench/ui/app.mjs')?.contentType ?? '', /^text\/javascript/);
  assert.match(loadUiAsset('/workbench/ui/renderers.mjs')?.body ?? '', /renderChartBoard/);
  assert.match(loadUiAsset('/workbench/ui/renderers.mjs')?.body ?? '', /buildChartShape/);
  assert.match(loadUiAsset('/workbench/ui/chart-shape.mjs')?.body ?? '', /buildChartShape/);
  assert.match(loadUiAsset('/workbench/ui/chart-shape.mjs')?.contentType ?? '', /^text\/javascript/);
  assert.match(loadUiAsset('/workbench/ui/renderers.mjs')?.body ?? '', /renderLayoutBoard/);
  assert.match(loadUiAsset('/workbench/ui/renderers.mjs')?.body ?? '', /renderTableBoard/);
  assert.match(loadUiAsset('/workbench/ui/openui-runtime.js')?.contentType ?? '', /^text\/javascript/);
  assert.match(loadUiAsset('/workbench/ui/openui-runtime.js')?.body ?? '', /mountOpenUiHost/);
  assert.match(loadUiAsset('/workbench/ui/style.css')?.contentType ?? '', /^text\/css/);
  assert.equal(loadUiAsset('/workbench/ui/missing.mjs'), null);
  assert.match(UI_SECURITY_HEADERS['content-security-policy'] ?? '', /default-src 'self'/);
});

test('adaptView renders openui programs and json descriptors with named refusals', () => {
  const chart = compileChartBoard({
    question: 'Revenue by region',
    rows: [{ region: 'East', revenue: 120 }],
    title: 'Revenue',
  }).view;
  assert.equal(typeof adaptView(chart, 'openui'), 'string');
  assert.deepEqual(adaptView(chart, 'json'), chart);
  const table = validateViewDescriptor({ kind: 'mapping.table', payload: { rows: [] } }).view;
  assert.deepEqual(adaptView(table, 'json'), table);
  const card = validateViewDescriptor({ kind: 'metric.card', payload: { label: 'x' } }).view;
  assertCode(() => adaptView(card, 'json'), 'E_ADAPTER_UNSUPPORTED');
  assertCode(() => adaptView(chart, 'svg'), 'E_ADAPTER_UNSUPPORTED');
});

test('workbench service compiles, stores, caches, decrypts refs and streams deterministically', () => {
  const dir = makeDir('novadb-wb-service-');
  const engine = openEngine(dir);
  try {
    engine.createTable({ tableName: 'sales', key: { partitionKey: 'region' } });
    engine.putItem('sales', { partitionKey: 'East' }, { region: 'East', revenue: 120 });
    engine.putItem('sales', { partitionKey: 'West' }, { region: 'West', revenue: 80 });
    engine.putItem('sales', { partitionKey: 'North' }, { region: 'North', revenue: 60 });
    const service = new WorkbenchService(engine);

    const capabilities = service.capabilities();
    assert.equal(capabilities.contract.name, 'novadb.workbench.view');
    assert.deepEqual(capabilities.supportedMajors, [1]);
    assert.deepEqual(capabilities.offered, ['render.a11y', 'render.layout', 'render.window']);
    assert.equal(capabilities.renderers.length, 4);
    assert.deepEqual(service.adapters().map((adapter) => adapter.name), ['json', 'openui']);
    assert.equal(service.manifest().renderers.length, 3);
    assert.equal(service.renderers().length, 4);
    service.chartContract();

    const query = { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' };
    const compiled = service.compileChart('default', { question: 'Revenue by region', query });
    assert.equal(compiled.numericProps, 0);
    const queryRef = String(compiled.view.payload.queryRef);
    const viewId = compiled.view.viewId;
    const data = service.getData('default', queryRef);
    assert.equal(data.rowCount, 3);
    assert.deepEqual(data.columns, ['region', 'revenue']);
    const east = data.rows.find((row) => row.region === 'East');
    assert.deepEqual(east, { region: 'East', revenue: 120 });

    const listed = service.listViews('default');
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.viewId, viewId);
    assert.equal(listed[0]?.kind, 'chart.board');
    assert.equal(listed[0] !== undefined && 'title' in listed[0], false);
    const read = service.getView('default', viewId, {}, ['analyst']);
    assert.equal(read.renderer, 'chart-board');
    assert.equal(read.considered, 2);
    assert.deepEqual(read.redactions, { fields: [], rowsRemoved: 0 });
    assert.equal(read.view.viewId, viewId);
    const degradedRead = service.getView('default', viewId, { require: ['render.actions'], mode: 'degrade' }, []);
    assert.deepEqual(degradedRead.degraded, { unsatisfied: ['render.actions'], considered: 2 });

    const jsonCompiled = service.compileView('default', { viewId, adapter: 'json' });
    assert.deepEqual(jsonCompiled.program, compiled.view);
    const openUi = service.compileView('default', { viewId, adapter: 'openui' });
    assert.match(String(openUi.program), /^root = Nl2Chart\("query:[0-9a-f]{16}", "Revenue by region"\)$/);

    const frames = service.stream('default', viewId);
    assert.equal(frames, service.stream('default', viewId));
    assert.equal(frames, service.stream('default', viewId, ['analyst']));
    const events = parseSseFrames(frames);
    assert.equal(events[0]?.type, 'RUN_STARTED');
    assert.equal(events.at(-1)?.type, 'RUN_FINISHED');
    assert.deepEqual(events.map((event) => event.seq), events.map((_event, index) => index + 1));
    assert.equal(events[2]?.type, 'STATE_SNAPSHOT');

    const repeated = service.compileChart('default', { question: 'Revenue by region', query });
    assert.equal(repeated.view.viewId, viewId);
    assert.equal(service.listViews('default').length, 1);

    const sorted = service.compileChart('default', {
      question: 'Revenue by region',
      query,
      queryRefOrder: 'sorted',
    });
    assert.match(String(sorted.view.payload.queryRef), /^query:[0-9a-f]{16}$/);

    const reused = service.compileChart('default', {
      question: 'Revenue by region',
      rowsRef: queryRef,
      title: 'Cached revenue',
    });
    assert.equal(reused.view.payload.queryRef, queryRef);
    assert.equal(reused.view.title, 'Cached revenue');

    assertCode(() => service.compileChart('default', null), 'E_VIEW_BAD_INPUT');
    assertCode(() => service.compileChart('default', { question: 'x', query, extra: 1 }), 'E_VIEW_BAD_INPUT');
    assertCode(() => service.compileChart('default', { question: 'x', query, sql: 'SELECT 1' }), 'E_VIEW_GUARD_REJECTED');
    assertCode(() => service.compileChart('default', { question: 'x' }), 'E_VIEW_BAD_INPUT');
    assertCode(
      () => service.compileChart('default', { question: 'x', query, rowsRef: queryRef }),
      'E_VIEW_BAD_INPUT',
    );
    assertCode(() => service.compileChart('default', { question: 'x', rowsRef: 7 }), 'E_VIEW_BAD_INPUT');
    assertCode(() => service.compileChart('default', { question: 'x', rowsRef: 'query:missing' }), 'E_VIEW_BAD_INPUT');
    assertCode(() => service.compileChart('default', { question: 'x', query: 'SELECT 1' }), 'E_VIEW_BAD_INPUT');
    assertCode(
      () =>
        service.compileChart('default', {
          question: 'x',
          query: { lang: 'sql', tables: ['sales'], text: "SELECT * FROM sales WHERE region = 'none'" },
        }),
      'E_VIEW_EMPTY_RESULT',
    );
    assertCode(
      () =>
        service.compileChart('default', {
          question: 'x',
          query: { lang: 'sql', tables: ['sales'], text: 'DELETE FROM sales' },
        }),
      'E_SEMANTIC_UNSUPPORTED',
    );
    assertCode(
      () => service.compileChart('default', { question: 'x', query, preferredMark: '' }),
      'E_VIEW_BAD_INPUT',
    );
    assertCode(
      () => service.compileChart('default', { question: 'x', query, queryRefOrder: 'random' as never }),
      'E_VIEW_BAD_INPUT',
    );
    assertCode(() => service.compileChart('default', { question: 'x', query, title: '' }), 'E_VIEW_BAD_INPUT');

    engine.createTable({ tableName: 'mixed', key: { partitionKey: 'id' } });
    engine.putItem('mixed', { partitionKey: 'obj' }, { region: 'East', revenue: 10 });
    engine.putItem('mixed', { partitionKey: 'scalar' }, 5);
    assertCode(
      () =>
        service.compileChart('default', {
          question: 'Revenue by region',
          query: { lang: 'sql', tables: ['mixed'], text: 'SELECT * FROM mixed' },
        }),
      'E_VIEW_BAD_INPUT',
    );

    assert.equal(service.listViews('other').length, 0);
    assertCode(() => service.getData('other', queryRef), 'E_NOT_FOUND');
    assertCode(() => service.getView('other', viewId, {}, []), 'E_VIEW_NOT_FOUND');
    assertCode(() => service.compileView('other', { viewId, adapter: 'json' }), 'E_VIEW_NOT_FOUND');
    assertCode(() => service.stream('other', viewId), 'E_VIEW_NOT_FOUND');
    assertCode(() => service.compileView('default', null), 'E_VIEW_BAD_INPUT');
    assertCode(() => service.compileView('default', { viewId, adapter: 'json', extra: 1 }), 'E_VIEW_BAD_INPUT');
    assertCode(() => service.compileView('default', { viewId: '', adapter: 'json' }), 'E_VIEW_BAD_INPUT');
    assertCode(() => service.compileView('default', { viewId, adapter: '' }), 'E_VIEW_BAD_INPUT');
    assertCode(() => service.compileView('default', { viewId, adapter: 'svg' }), 'E_ADAPTER_UNSUPPORTED');

    const pinned = new WorkbenchService(engine, { pinnedChartDigest: 'aeedf9e7' });
    assert.equal(pinned.chartContract().hostContractDigest, 'aeedf9e7');
    const drifted = new WorkbenchService(engine, { pinnedChartDigest: 'not-the-digest' });
    assertCode(() => drifted.chartContract(), 'E_VIEW_CONTRACT_DRIFT');
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('result cache and view store enforce injected bounds with LRU eviction', () => {
  const dir = makeDir('novadb-wb-cache-');
  const engine = openEngine(dir);
  try {
    engine.createTable({ tableName: 'sales', key: { partitionKey: 'region' } });
    for (let index = 0; index < 6; index += 1) {
      engine.putItem('sales', { partitionKey: `R${index}` }, { region: `R${index}`, revenue: (index + 1) * 10 });
    }
    const service = new WorkbenchService(engine, {
      maxCachedResultsPerTenant: 1,
      maxCachedRowsPerTenant: 5,
      maxViewsPerTenant: 1,
    });
    const queryAll = { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' };
    const first = service.compileChart('default', {
      question: 'Revenue by region',
      query: { lang: 'sql', tables: ['sales'], text: "SELECT region, revenue FROM sales WHERE region = 'R1'" },
      title: 'One',
    });
    const firstRef = String(first.view.payload.queryRef);
    const second = service.compileChart('default', {
      question: 'Revenue by region',
      query: { lang: 'sql', tables: ['sales'], text: "SELECT region, revenue FROM sales WHERE region = 'R2'" },
      title: 'Two',
    });
    const secondRef = String(second.view.payload.queryRef);
    assertCode(() => service.getData('default', firstRef), 'E_NOT_FOUND');
    assert.equal(service.getData('default', secondRef).rowCount, 1);
    assert.equal(service.listViews('default').length, 1);
    assert.equal(service.listViews('default')[0]?.title, 'Two');
    assertCode(() => service.getView('default', first.view.viewId, {}, []), 'E_VIEW_NOT_FOUND');

    const bounded = new WorkbenchService(engine, {
      maxCachedResultsPerTenant: 4,
      maxCachedRowsPerTenant: 5,
      maxViewsPerTenant: 3,
    });
    const batchA = bounded.compileChart('default', {
      question: 'Revenue by region',
      query: { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales WHERE revenue <= 30' },
      title: 'A',
    });
    const batchARef = String(batchA.view.payload.queryRef);
    assert.equal(bounded.getData('default', batchARef).rowCount, 3);
    const batchB = bounded.compileChart('default', {
      question: 'Revenue by region',
      query: {
        lang: 'sql',
        tables: ['sales'],
        text: 'SELECT region, revenue FROM sales WHERE revenue >= 20 AND revenue <= 40',
      },
      title: 'B',
    });
    const batchBRef = String(batchB.view.payload.queryRef);
    assertCode(() => bounded.getData('default', batchARef), 'E_NOT_FOUND');
    assert.equal(bounded.getData('default', batchBRef).rowCount, 3);
    assert.equal(bounded.listViews('default').length, 2);

    const third = bounded.compileChart('default', {
      question: 'Revenue by region',
      query: {
        lang: 'sql',
        tables: ['sales'],
        text: 'SELECT region, revenue FROM sales WHERE revenue >= 30 AND revenue <= 60',
      },
      title: 'Three',
    });
    const thirdRef = String(third.view.payload.queryRef);
    assertCode(() => bounded.getData('default', batchBRef), 'E_NOT_FOUND');
    assert.equal(bounded.getData('default', thirdRef).rowCount, 4);

    const tooBig = bounded.compileChart('default', { question: 'Revenue by region', query: queryAll, title: 'All' });
    assertCode(() => bounded.getData('default', String(tooBig.view.payload.queryRef)), 'E_NOT_FOUND');
    assert.equal(bounded.listViews('default').length, 3);
    assert.equal(bounded.getView('default', tooBig.view.viewId, {}, []).renderer, 'chart-board');
    assertCode(() => bounded.getView('default', batchA.view.viewId, {}, []), 'E_VIEW_NOT_FOUND');
    assert.equal(service.getView('default', second.view.viewId, {}, []).renderer, 'chart-board');
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench service session defaults, resume and audit replay drift detection', () => {
  const dir = makeDir('novadb-wb-session-');
  const engine = openEngine(dir);
  try {
    engine.createTable({ tableName: 'sales', key: { partitionKey: 'region' } });
    engine.putItem('sales', { partitionKey: 'East' }, { region: 'East', revenue: 120 });
    engine.putItem('sales', { partitionKey: 'West' }, { region: 'West', revenue: 80 });

    const service = new WorkbenchService(engine);
    assert.deepEqual(service.linkSnapshot('default'), { epoch: 0, seq: 0, channels: [] });
    assertCode(
      () => service.linkPublish('default', { channel: 'a.b', value: 'x', viewId: 'v' }),
      'E_LINK_UNKNOWN_CHANNEL',
    );
    assert.deepEqual(service.linkRebase('default', { epoch: 1 }), { from: 0, epoch: 1, cleared: [], seq: 0 });
    assert.equal(service.transportCatalog().transports.length, 3);
    assert.equal(service.negotiateTransport().transport.name, 'sse');
    assertCode(() => service.audit('default'), 'E_NOT_FOUND');
    assertCode(() => service.replay('default'), 'E_NOT_FOUND');

    const query = { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' };
    const audited = new WorkbenchService(engine, { auditEnabled: true, maxViewsPerTenant: 1 });
    const first = audited.compileChart('default', { question: 'Revenue by region', query, title: 'One' });
    audited.stream('default', first.view.viewId);
    const second = audited.compileChart('default', { question: 'Revenue by region', query, title: 'Two' });
    assert.equal(audited.audit('default').length, 1);
    assert.deepEqual(audited.audit('default').verification, { ok: true });
    assertCode(() => audited.replay('default'), 'E_REPLAY_DIVERGED');

    const full = audited.stream('default', second.view.viewId);
    const suffix = audited.stream('default', second.view.viewId, [], { lastEventId: '2' });
    assert.equal(parseSseFrames(suffix).length, parseSseFrames(full).length - 2);
    assertCode(
      () => audited.stream('default', second.view.viewId, [], { requirements: { accept: ['websocket'] } }),
      'E_TRANSPORT_NOT_ACCEPTABLE',
    );
    assert.equal(audited.audit('default').length, 3);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench service deletes views, evicts unreferenced result sets and refuses missing resources', () => {
  const dir = makeDir('novadb-wb-delete-');
  const engine = openEngine(dir);
  try {
    engine.createTable({ tableName: 'sales', key: { partitionKey: 'region' } });
    engine.putItem('sales', { partitionKey: 'East' }, { region: 'East', revenue: 120 });
    engine.putItem('sales', { partitionKey: 'West' }, { region: 'West', revenue: 80 });
    const service = new WorkbenchService(engine);
    assertCode(() => service.deleteView('default', 'missing'), 'E_VIEW_NOT_FOUND');
    assertCode(() => service.deleteView('ghost', 'missing'), 'E_VIEW_NOT_FOUND');
    assertCode(() => service.evictData('default', 'missing'), 'E_NOT_FOUND');

    const query = { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' };
    const compiled = service.compileChart('default', { question: 'Revenue by region', query });
    const queryRef = String(compiled.view.payload.queryRef);
    const viewId = compiled.view.viewId;

    service.storeDescriptor('default', {
      viewId: 'view-nested-ref',
      kind: 'mapping.table',
      payload: { rows: [], extras: [5, { queryRef }] },
    });
    assert.deepEqual(service.deleteView('default', viewId), { removed: viewId, evictedQueryRefs: [] });
    assert.equal(service.getData('default', queryRef).rowCount, 2);
    assert.deepEqual(service.deleteView('default', 'view-nested-ref'), {
      removed: 'view-nested-ref',
      evictedQueryRefs: [queryRef],
    });
    assertCode(() => service.getData('default', queryRef), 'E_NOT_FOUND');
    assert.deepEqual(service.listViews('default'), []);

    const other = service.compileChart('default', { question: 'Revenue by region', query });
    const otherRef = String(other.view.payload.queryRef);
    service.storeDescriptor('default', {
      viewId: 'view-non-string-ref',
      kind: 'mapping.table',
      payload: { queryRef: 7, items: [{ queryRef: 'not-cached' }] },
    });
    assert.deepEqual(service.deleteView('default', 'view-non-string-ref'), {
      removed: 'view-non-string-ref',
      evictedQueryRefs: [],
    });
    assert.equal(service.getData('default', otherRef).rowCount, 2);
    assert.deepEqual(service.evictData('default', otherRef), { evicted: otherRef, rows: 2 });
    assertCode(() => service.evictData('default', otherRef), 'E_NOT_FOUND');
    assert.deepEqual(service.deleteView('default', other.view.viewId), {
      removed: other.view.viewId,
      evictedQueryRefs: [],
    });

    service.storeDescriptor('fresh', { viewId: 'view-no-data', kind: 'mapping.table', payload: {} });
    assert.deepEqual(service.deleteView('fresh', 'view-no-data'), {
      removed: 'view-no-data',
      evictedQueryRefs: [],
    });
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench service exports audited AG-UI transcripts and replays them', () => {
  const dir = makeDir('novadb-wb-transcript-');
  const engine = openEngine(dir);
  try {
    const service = new WorkbenchService(engine, { auditEnabled: true });
    assertCode(() => service.transcript('default', 'missing-view'), 'E_VIEW_NOT_FOUND');
    assertCode(() => service.transcript('ghost', 'missing-view'), 'E_VIEW_NOT_FOUND');
    engine.createTable({ tableName: 'sales', key: { partitionKey: 'region' } });
    engine.putItem('sales', { partitionKey: 'East' }, { region: 'East', revenue: 120 });
    const compiled = service.compileChart('default', {
      question: 'Revenue by region',
      query: { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' },
    });
    const viewId = compiled.view.viewId;
    const text = service.transcript('default', viewId);
    assert.ok(text.startsWith('# NovaDB Workbench AG-UI transcript\n'));
    assert.ok(text.includes(`- View: ${viewId}\n`));
    assert.ok(text.includes('| 1 | RUN_STARTED |'));
    assert.ok(text.includes('| 8 | RUN_FINISHED | Run finished |'));
    assert.match(text, /## Transcript\n\nRendered chart\.board with chart-[A-Za-z-]+/);
    assert.equal(text.includes('"acl"'), false);

    const audit = service.audit('default');
    assert.deepEqual(audit.verification, { ok: true });
    assert.deepEqual(
      audit.entries.map((entry) => entry.op),
      ['view.transcript'],
    );
    const replay = service.replay('default');
    assert.equal(replay.ok, true);
    assert.deepEqual(
      replay.trail.map((entry) => entry.op),
      ['view.transcript'],
    );

    service.stream('default', viewId);
    const mixed = service.replay('default');
    assert.equal(mixed.ok, true);
    assert.deepEqual(
      mixed.trail.map((entry) => entry.op),
      ['view.transcript', 'view.stream'],
    );
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench data reads sort rows deterministically by column and order', () => {
  const readFrom = (query: Record<string, string>) => (name: string) => query[name] ?? null;
  assert.equal(parseDataSortQuery(readFrom({})), undefined);
  assert.deepEqual(parseDataSortQuery(readFrom({ sort: 'revenue' })), { column: 'revenue', order: 'asc' });
  assert.deepEqual(parseDataSortQuery(readFrom({ sort: 'revenue', order: 'desc' })), {
    column: 'revenue',
    order: 'desc',
  });
  assertCode(() => parseDataSortQuery(readFrom({ order: 'asc' })), 'E_DATA_SORT_MALFORMED', 409);
  assertCode(() => parseDataSortQuery(readFrom({ sort: '' })), 'E_DATA_SORT_MALFORMED', 409);
  assertCode(() => parseDataSortQuery(readFrom({ sort: 'revenue', order: 'up' })), 'E_DATA_SORT_MALFORMED', 409);

  const columns = ['region', 'revenue'];
  assert.deepEqual(resolveDataSort(columns, { column: 'region' }), { column: 'region', order: 'asc' });
  assert.deepEqual(resolveDataSort(columns, { column: 'region', order: 'desc' }), {
    column: 'region',
    order: 'desc',
  });
  assertCode(() => resolveDataSort(columns, { column: 'missing' }), 'E_DATA_SORT_UNKNOWN_COLUMN', 409);
  assertCode(
    () => resolveDataSort(columns, { column: 'revenue', order: 'sideways' as 'asc' }),
    'E_DATA_SORT_MALFORMED',
    409,
  );

  const rows = [
    { id: 'b', revenue: 20, region: 'beta' },
    { id: 'a', revenue: null, region: 'Alpha' },
    { id: 'c', revenue: 10, region: 'alpha' },
    { id: 'd', revenue: undefined, region: 'beta' },
    { id: 'e', revenue: 20, region: 'Alpha' },
  ];
  const ids = (sorted: readonly { id: string }[]) => sorted.map((row) => row.id);
  assert.deepEqual(ids(sortRows(rows, { column: 'revenue', order: 'asc' })), ['c', 'b', 'e', 'a', 'd']);
  assert.deepEqual(ids(sortRows(rows, { column: 'revenue', order: 'desc' })), ['b', 'e', 'c', 'a', 'd']);
  assert.deepEqual(ids(sortRows(rows, { column: 'region', order: 'asc' })), ['a', 'e', 'c', 'b', 'd']);
  assert.deepEqual(ids(sortRows(rows, { column: 'region', order: 'desc' })), ['b', 'd', 'c', 'a', 'e']);
  const objects = [
    { id: 'x', payload: { b: 1 } },
    { id: 'y', payload: { a: 1 } },
  ];
  assert.deepEqual(ids(sortRows(objects, { column: 'payload', order: 'asc' })), ['y', 'x']);

  const dir = makeDir('novadb-wb-sort-');
  const engine = openEngine(dir);
  try {
    const service = new WorkbenchService(engine);
    engine.createTable({ tableName: 'sales', key: { partitionKey: 'region' } });
    engine.putItem('sales', { partitionKey: 'East' }, { region: 'East', revenue: 120 });
    engine.putItem('sales', { partitionKey: 'West' }, { region: 'West', revenue: 80 });
    engine.putItem('sales', { partitionKey: 'North' }, { region: 'North', revenue: 60 });
    const compiled = service.compileChart('default', {
      question: 'Revenue by region',
      query: { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' },
    });
    const queryRef = String(compiled.view.payload.queryRef);
    const asc = service.getData('default', queryRef, { column: 'revenue' });
    assert.deepEqual(asc.sort, { column: 'revenue', order: 'asc' });
    assert.deepEqual(asc.rows.map((row) => row.region), ['North', 'West', 'East']);
    assert.equal(asc.rowCount, 3);
    assert.deepEqual(asc.columns, ['region', 'revenue']);
    const desc = service.getData('default', queryRef, { column: 'revenue', order: 'desc' });
    assert.deepEqual(desc.sort, { column: 'revenue', order: 'desc' });
    assert.deepEqual(desc.rows.map((row) => row.region), ['East', 'West', 'North']);
    const byRegion = service.getData('default', queryRef, { column: 'region', order: 'desc' });
    assert.deepEqual(byRegion.rows.map((row) => row.region), ['West', 'North', 'East']);
    const unsorted = service.getData('default', queryRef);
    assert.equal(unsorted.sort, undefined);
    assert.deepEqual(unsorted.rows.map((row) => row.region), ['East', 'North', 'West']);
    assertCode(() => service.getData('default', queryRef, { column: 'missing' }), 'E_DATA_SORT_UNKNOWN_COLUMN', 409);
    assertCode(() => service.getData('default', 'query:missing', { column: 'revenue' }), 'E_NOT_FOUND', 404);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkbenchConfig } from '@agentix-e/novadb-specs';
import {
  MAX_WORKBENCH_OVERVIEW_ALERT_SILENCES,
  MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_WINDOW_MS,
  NovaError,
  WorkbenchOverviewAlertTracker,
  buildWorkbenchOverviewAlertNotification,
  createWorkbenchGateway,
  evaluateWorkbenchOverviewAlerts,
  isWorkbenchOverviewAlertSilenceActive,
  isWorkbenchOverviewAlertSilenceOwnedBy,
  isWorkbenchOverviewAlertSilenced,
  isWorkbenchOverviewAlertSilenceId,
  parseWorkbenchOverviewAlertRules,
  parseWorkbenchOverviewAlertSilence,
  parseWorkbenchOverviewAlertSilenceUpdate,
  parseWorkbenchOverviewAlertSilences,
  parseWorkbenchOverviewAlertTrackerSnapshot,
  summarizeWorkbenchOverview,
  type WorkbenchGatewayHost,
  type WorkbenchHttpContext,
  type WorkbenchHttpReply,
  type WorkbenchOverviewAlertSilence,
  type WorkbenchOverviewAlertTransition,
  workbenchOverviewAlertLabels,
  type WorkbenchOverviewMetrics,
} from '../src/index.ts';

function workbenchConfig(): WorkbenchConfig {
  return {
    link: { maxHops: 4, channels: [] },
    transports: { offered: [], accept: [], require: [], mode: 'strict' },
    audit: { enabled: true },
    persistence: { enabled: false },
    overview: { sampleIntervalMs: 0, maxSamples: 120, persistence: false },
    copy: { availableLocales: ['en'], defaultLocale: 'en', fallbackLocale: null, catalogs: {} },
    supportedMajors: [1],
    allowThirdPartyRenderers: false,
    rendererDefaultPriority: 100,
    actionForwarding: false,
  };
}

function overviewWithErrorCount(error: number) {
  const metrics: WorkbenchOverviewMetrics = {
    replication: null,
    storageEvents: { activeStreams: 0, openedStreams: 0, droppedFrames: 0 },
    http: { requests: [] },
    queries: { requests: [{ outcome: 'error', count: error }], rows: [] },
    extensions: null,
    runProgress: null,
  };
  return summarizeWorkbenchOverview(metrics);
}

function isBadInput(error: unknown): boolean {
  return error instanceof NovaError && error.code === 'E_VIEW_BAD_INPUT' && error.status === 422;
}

function silenceInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'maintenance',
    ruleId: 'errors',
    startsAt: 1000,
    endsAt: 2000,
    reason: 'planned window',
    ...overrides,
  };
}

function storedSilence(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...silenceInput(), createdAt: 900, ...overrides };
}

test('parseWorkbenchOverviewAlertSilence validates and freezes one creation body', () => {
  const parsed = parseWorkbenchOverviewAlertSilence(silenceInput(), 777);
  assert.equal(Object.isFrozen(parsed), true);
  assert.deepEqual(parsed, {
    id: 'maintenance',
    ruleId: 'errors',
    matchers: [],
    startsAt: 1000,
    endsAt: 2000,
    reason: 'planned window',
    createdAt: 777,
    createdBy: '',
  });

  const owned = parseWorkbenchOverviewAlertSilence(silenceInput(), 778, 'alice@ops');
  assert.equal(owned.createdBy, 'alice@ops');
  assert.equal(Object.isFrozen(owned), true);

  for (const badOwner of [5, 'line\nbreak', 'x'.repeat(129)]) {
    assert.throws(
      () => parseWorkbenchOverviewAlertSilence(silenceInput(), 1, badOwner as string),
      (error: unknown) => isBadInput(error),
      String(badOwner),
    );
  }

  const allRules = parseWorkbenchOverviewAlertSilence(
    { id: 'all', ruleId: null, startsAt: 0, endsAt: MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_WINDOW_MS },
    5,
  );
  assert.equal(allRules.ruleId, null);
  assert.equal(allRules.reason, '');
  assert.equal(allRules.createdAt, 5);

  const rejected: unknown[] = [
    null,
    'silence',
    [],
    silenceInput({ extra: 1 }),
    silenceInput({ createdBy: 'caller-supplied' }),
    { id: 'missing-rule', startsAt: 1, endsAt: 2 },
    silenceInput({ id: '' }),
    silenceInput({ id: 'BAD' }),
    silenceInput({ id: 'a'.repeat(65) }),
    silenceInput({ ruleId: 'BAD RULE' }),
    silenceInput({ ruleId: 5 }),
    silenceInput({ startsAt: -1 }),
    silenceInput({ startsAt: 1.5 }),
    silenceInput({ startsAt: '1' }),
    silenceInput({ endsAt: 1000 }),
    silenceInput({ endsAt: 999 }),
    silenceInput({ endsAt: 1000 + MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_WINDOW_MS + 1 }),
    silenceInput({ endsAt: '2000' }),
    silenceInput({ reason: 5 }),
    silenceInput({ reason: 'x'.repeat(201) }),
    silenceInput({ reason: 'line\nbreak' }),
  ];
  for (const document of rejected) {
    assert.throws(
      () => parseWorkbenchOverviewAlertSilence(document, 1),
      (error: unknown) => isBadInput(error),
      JSON.stringify(document),
    );
  }

  assert.equal(isWorkbenchOverviewAlertSilenceId('maintenance'), true);
  assert.equal(isWorkbenchOverviewAlertSilenceId('a.b_c-1'), true);
  assert.equal(isWorkbenchOverviewAlertSilenceId('BAD'), false);
  assert.equal(isWorkbenchOverviewAlertSilenceId(''), false);
  assert.equal(isWorkbenchOverviewAlertSilenceId('a'.repeat(65)), false);
  assert.equal(isWorkbenchOverviewAlertSilenceId(5), false);
});

test('parseWorkbenchOverviewAlertSilences validates a stored document', () => {
  const empty = parseWorkbenchOverviewAlertSilences({ silences: [] });
  assert.equal(Object.isFrozen(empty), true);
  assert.deepEqual(empty, []);

  const parsed = parseWorkbenchOverviewAlertSilences({
    silences: [
      storedSilence(),
      storedSilence({ id: 'all', ruleId: null, createdBy: 'alice@ops' }),
    ],
  });
  assert.equal(Object.isFrozen(parsed), true);
  assert.equal(Object.isFrozen(parsed[0]), true);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]?.createdAt, 900);
  assert.equal(parsed[0]?.createdBy, '');
  assert.equal(parsed[1]?.ruleId, null);
  assert.equal(parsed[1]?.createdBy, 'alice@ops');

  const tooMany = Array.from({ length: MAX_WORKBENCH_OVERVIEW_ALERT_SILENCES + 1 }, (_, index) => ({
    ...storedSilence(),
    id: `s${index}`,
  }));
  const rejected: unknown[] = [
    null,
    [],
    { silences: [], extra: true },
    { silences: 'none' },
    { silences: tooMany },
    { silences: [null] },
    { silences: [{ ...storedSilence(), extra: true }] },
    { silences: [{ ...storedSilence(), createdAt: undefined }] },
    { silences: [storedSilence({ createdAt: -1 })] },
    { silences: [storedSilence({ createdAt: 1.5 })] },
    { silences: [storedSilence({ createdAt: '1' })] },
    { silences: [storedSilence(), storedSilence()] },
    { silences: [storedSilence({ endsAt: 1 })] },
    { silences: [storedSilence({ reason: 'x'.repeat(201) })] },
    { silences: [storedSilence({ createdBy: 5 })] },
    { silences: [storedSilence({ createdBy: 'x'.repeat(129) })] },
    { silences: [storedSilence({ createdBy: 'tab\towner' })] },
  ];
  for (const document of rejected) {
    assert.throws(
      () => parseWorkbenchOverviewAlertSilences(document),
      (error: unknown) => isBadInput(error),
      JSON.stringify(document),
    );
  }
});

test('silence activity and matching honor inclusive starts, exclusive ends and rule scoping', () => {
  const silences = parseWorkbenchOverviewAlertSilences({
    silences: [
      storedSilence({ id: 'specific', ruleId: 'errors' }),
      storedSilence({ id: 'global', ruleId: null, startsAt: 5000, endsAt: 6000 }),
    ],
  });
  const specific = silences[0]!;
  assert.equal(isWorkbenchOverviewAlertSilenceActive(specific, 999), false);
  assert.equal(isWorkbenchOverviewAlertSilenceActive(specific, 1000), true);
  assert.equal(isWorkbenchOverviewAlertSilenceActive(specific, 1999), true);
  assert.equal(isWorkbenchOverviewAlertSilenceActive(specific, 2000), false);

  const errors = workbenchOverviewAlertLabels({
    ruleId: 'errors',
    metric: 'queries.errors',
    comparator: 'gt',
    severity: 'critical',
  });
  const other = workbenchOverviewAlertLabels({
    ruleId: 'other',
    metric: 'queries.rows',
    comparator: 'lt',
    severity: 'warning',
  });
  assert.equal(isWorkbenchOverviewAlertSilenced(silences, errors, 1500), true);
  assert.equal(isWorkbenchOverviewAlertSilenced(silences, other, 1500), false);
  assert.equal(isWorkbenchOverviewAlertSilenced(silences, other, 5500), true);
  assert.equal(isWorkbenchOverviewAlertSilenced(silences, errors, 6500), false);
  assert.equal(isWorkbenchOverviewAlertSilenced([], errors, 1500), false);
});

test('silences with label matchers combine rule scope, matchers and time window', () => {
  const silences = parseWorkbenchOverviewAlertSilences({
    silences: [
      storedSilence({
        id: 'critical-only',
        ruleId: null,
        matchers: [{ label: 'severity', operator: '=', value: 'critical' }],
      }),
      storedSilence({
        id: 'metric-regex',
        ruleId: 'errors',
        matchers: [{ label: 'metric', operator: '=~', value: 'queries\\.errors' }],
      }),
    ],
  });
  const critical = workbenchOverviewAlertLabels({
    ruleId: 'errors',
    metric: 'queries.errors',
    comparator: 'gt',
    severity: 'critical',
  });
  const warning = workbenchOverviewAlertLabels({
    ruleId: 'errors',
    metric: 'queries.errors',
    comparator: 'gt',
    severity: 'warning',
  });
  const otherMetric = workbenchOverviewAlertLabels({
    ruleId: 'errors',
    metric: 'queries.rows',
    comparator: 'gt',
    severity: 'critical',
  });
  assert.equal(isWorkbenchOverviewAlertSilenced(silences, critical, 1500), true);
  // `metric-regex` matches the metric regardless of severity.
  assert.equal(isWorkbenchOverviewAlertSilenced(silences, warning, 1500), true);
  assert.equal(isWorkbenchOverviewAlertSilenced(silences, otherMetric, 1500), true);
  assert.equal(isWorkbenchOverviewAlertSilenceActive(silences[0]!, 1000), true);

  const onlyMetric = silences.slice(1);
  assert.equal(isWorkbenchOverviewAlertSilenced(onlyMetric, warning, 1500), true);
  assert.equal(
    isWorkbenchOverviewAlertSilenced(onlyMetric, { ...warning, metric: 'queries.rows' }, 1500),
    false,
  );
  const onlyCritical = silences.slice(0, 1);
  assert.equal(isWorkbenchOverviewAlertSilenced(onlyCritical, warning, 1500), false);
  assert.equal(isWorkbenchOverviewAlertSilenced(onlyCritical, critical, 1500), true);
});

test('parseWorkbenchOverviewAlertSilences rejects invalid matcher lists', () => {
  const rejected: unknown[] = [
    { silences: [storedSilence({ matchers: 'severity=critical' })] },
    { silences: [storedSilence({ matchers: [{ label: 'unknown', operator: '=', value: 'x' }] })] },
    {
      silences: [
        storedSilence({
          matchers: [
            { label: 'severity', operator: '=', value: 'critical' },
            { label: 'severity', operator: '=', value: 'critical' },
          ],
        }),
      ],
    },
    { silences: [storedSilence({ matchers: [{ label: 'metric', operator: '=~', value: '(' }] })] },
  ];
  for (const document of rejected) {
    assert.throws(
      () => parseWorkbenchOverviewAlertSilences(document),
      (error: unknown) => isBadInput(error),
      JSON.stringify(document),
    );
  }
});

test('buildWorkbenchOverviewAlertNotification maps only firing and resolution transitions', () => {
  const rule = { id: 'errors', metric: 'queries.errors', comparator: 'gt', threshold: 5 } as const;
  const base: WorkbenchOverviewAlertTransition = {
    at: 100,
    ruleId: 'errors',
    from: 'inactive',
    to: 'firing',
    value: 6,
    severity: 'critical',
  };
  const firing = buildWorkbenchOverviewAlertNotification(rule, base);
  assert.deepEqual(firing, {
    event: 'firing',
    ruleId: 'errors',
    metric: 'queries.errors',
    comparator: 'gt',
    threshold: 5,
    severity: 'critical',
    value: 6,
    at: 100,
    firing: true,
  });
  assert.equal(Object.isFrozen(firing), true);

  const firedFromPending = buildWorkbenchOverviewAlertNotification(rule, {
    ...base,
    from: 'pending',
    to: 'firing',
    severity: 'warning',
  });
  assert.equal(firedFromPending?.event, 'firing');
  assert.equal(firedFromPending?.severity, 'warning');

  const resolved = buildWorkbenchOverviewAlertNotification(rule, {
    ...base,
    from: 'firing',
    to: 'inactive',
    value: 0,
  });
  assert.equal(resolved?.event, 'resolved');
  assert.equal(resolved?.firing, false);
  assert.equal(resolved?.value, 0);

  const nonEvents: WorkbenchOverviewAlertTransition[] = [
    { ...base, from: 'inactive', to: 'pending' },
    { ...base, from: 'pending', to: 'inactive' },
    { ...base, from: 'firing', to: 'firing' },
    { ...base, from: 'firing', to: 'pending' },
  ];
  for (const transition of nonEvents) {
    assert.equal(buildWorkbenchOverviewAlertNotification(rule, transition), null, JSON.stringify(transition));
  }
  assert.equal(
    buildWorkbenchOverviewAlertNotification(rule, { ...base, ruleId: 'other' }),
    null,
  );
});

test('tracker reports only transitions produced by the current evaluation', () => {
  const rules = parseWorkbenchOverviewAlertRules({
    rules: [{ id: 'errors', metric: 'queries.errors', comparator: 'gt', threshold: 3 }],
  });
  const on = overviewWithErrorCount(4);
  const off = overviewWithErrorCount(0);
  const stateless = evaluateWorkbenchOverviewAlerts(rules, on, 50);
  assert.deepEqual(stateless.transitions, []);
  assert.equal(Object.isFrozen(stateless.transitions), true);

  const tracker = new WorkbenchOverviewAlertTracker();
  const first = tracker.evaluate(rules, on, 100);
  assert.equal(first.transitions.length, 1);
  assert.deepEqual(first.transitions[0], {
    at: 100,
    ruleId: 'errors',
    from: 'inactive',
    to: 'firing',
    value: 4,
    severity: 'warning',
  });
  assert.equal(Object.isFrozen(first.transitions), true);
  assert.equal(first.history.length, 1);

  const steady = tracker.evaluate(rules, on, 200);
  assert.deepEqual(steady.transitions, []);
  assert.equal(steady.history.length, 1);

  const resolved = tracker.evaluate(rules, off, 300);
  assert.deepEqual(
    resolved.transitions.map((transition) => [transition.from, transition.to]),
    [['firing', 'inactive']],
  );
  assert.equal(resolved.history.length, 2);

  const restored = new WorkbenchOverviewAlertTracker(
    parseWorkbenchOverviewAlertTrackerSnapshot(tracker.exportState()),
  );
  const restoredEvaluation = restored.evaluate(rules, on, 400);
  assert.equal(restoredEvaluation.transitions.length, 1);
  assert.equal(restoredEvaluation.history.length, 3);
});

async function callRoute(
  options: Record<string, unknown>,
  method: string,
  url: string,
  body?: unknown,
  extra: Record<string, unknown> = {},
): Promise<WorkbenchHttpReply> {
  const routes = new Map<
    string,
    (
      params: Record<string, string>,
      ctx: WorkbenchHttpContext,
    ) => WorkbenchHttpReply | Promise<WorkbenchHttpReply>
  >();
  const assets = new Map<string, () => unknown>();
  const host: WorkbenchGatewayHost = {
    add(methodPattern, pattern, handler) {
      routes.set(`${methodPattern} ${pattern}`, handler);
    },
    addStaticAsset(pathname, load) {
      assets.set(pathname, load);
    },
    engine: {
      execute: () => {
        throw new Error('engine is not used by alert routes');
      },
    } as unknown as WorkbenchGatewayHost['engine'],
    lsn: () => 7,
  };
  const gateway = createWorkbenchGateway({
    workbench: workbenchConfig(),
    dataDir: '/tmp/novadb-alert-notification-test',
    ...options,
  } as Parameters<typeof createWorkbenchGateway>[0]);
  gateway.register(host);
  const parsed = new URL(url);
  const pathname = parsed.pathname;
  for (const [key, handler] of routes) {
    const [routeMethod, pattern = ''] = key.split(' ');
    if (routeMethod !== method) continue;
    const patternParts = pattern.split('/');
    const pathParts = pathname.split('/');
    if (patternParts.length !== pathParts.length) continue;
    const params: Record<string, string> = {};
    let matched = true;
    for (let index = 0; index < patternParts.length; index += 1) {
      const segment = patternParts[index]!;
      const actual = pathParts[index]!;
      if (segment.startsWith(':')) params[segment.slice(1)] = actual;
      else if (segment !== actual) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;
    return await handler(params, { url: parsed, body, ...extra } as never);
  }
  throw new Error(`route ${method} ${pathname} not found`);
}

test('silence routes report unavailable sources and validate input', async () => {
  const empty = await callRoute({}, 'GET', 'http://localhost/workbench/overview/alerts/silences');
  assert.deepEqual(empty, { status: 200, results: null, applied: 7 });

  await assert.rejects(
    callRoute({}, 'GET', 'http://localhost/workbench/overview/alerts/silences?limit=1'),
    (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
  );
  await assert.rejects(
    callRoute({}, 'POST', 'http://localhost/workbench/overview/alerts/silences', silenceInput()),
    (error: unknown) => isBadInput(error),
  );
  await assert.rejects(
    callRoute({}, 'DELETE', 'http://localhost/workbench/overview/alerts/silences/maintenance'),
    (error: unknown) => isBadInput(error),
  );

  const silences: WorkbenchOverviewAlertSilence[] = [];
  const options = {
    overviewAlertSilences: () => silences,
    addOverviewAlertSilence: (silence: WorkbenchOverviewAlertSilence) => {
      silences.push(silence);
      return silences;
    },
    removeOverviewAlertSilence: (silenceId: string) => {
      const index = silences.findIndex((entry) => entry.id === silenceId);
      if (index === -1) return false;
      silences.splice(index, 1);
      return true;
    },
  };

  const created = await callRoute(
    options,
    'POST',
    'http://localhost/workbench/overview/alerts/silences',
    silenceInput(),
  );
  assert.equal(created.status, 201);
  assert.deepEqual(created.results, {
    silence: {
      id: 'maintenance',
      ruleId: 'errors',
      matchers: [],
      startsAt: 1000,
      endsAt: 2000,
      reason: 'planned window',
      createdAt: (created.results as { silence: { createdAt: number } }).silence.createdAt,
      createdBy: '',
    },
    silences,
    count: 1,
  });

  await assert.rejects(
    callRoute(options, 'POST', 'http://localhost/workbench/overview/alerts/silences', {
      ...silenceInput(),
      extra: true,
    }),
    (error: unknown) => isBadInput(error),
  );

  const listed = await callRoute(options, 'GET', 'http://localhost/workbench/overview/alerts/silences');
  assert.equal(listed.status, 200);
  assert.equal((listed.results as { count: number }).count, 1);

  const removed = await callRoute(
    options,
    'DELETE',
    'http://localhost/workbench/overview/alerts/silences/maintenance',
  );
  assert.deepEqual(removed, {
    status: 200,
    results: { removed: true, silenceId: 'maintenance' },
    applied: 7,
  });
  await assert.rejects(
    callRoute(options, 'DELETE', 'http://localhost/workbench/overview/alerts/silences/maintenance'),
    (error: unknown) => error instanceof NovaError && error.code === 'E_VIEW_NOT_FOUND' && error.status === 404,
  );
  await assert.rejects(
    callRoute(options, 'DELETE', 'http://localhost/workbench/overview/alerts/silences/BAD'),
    (error: unknown) => isBadInput(error),
  );
});

test('silence routes enforce configured roles and attribute the creating principal', async () => {
  const silences: WorkbenchOverviewAlertSilence[] = [];
  const options = {
    overviewAlertSilenceRoles: ['alert-admin', 'sre'],
    overviewAlertSilences: () => silences,
    addOverviewAlertSilence: (silence: WorkbenchOverviewAlertSilence) => {
      silences.push(silence);
      return silences;
    },
    removeOverviewAlertSilence: (silenceId: string) => {
      const index = silences.findIndex((entry) => entry.id === silenceId);
      if (index === -1) return false;
      silences.splice(index, 1);
      return true;
    },
  };
  const forbidden = (error: unknown): boolean =>
    error instanceof NovaError && error.code === 'E_VIEW_FORBIDDEN' && error.status === 403;
  const url = 'http://localhost/workbench/overview/alerts/silences';

  await assert.rejects(callRoute(options, 'POST', url, silenceInput()), forbidden);
  await assert.rejects(
    callRoute(options, 'POST', url, silenceInput(), {
      headers: { 'x-novadb-roles': 'viewer' },
      principal: 'alice@ops',
    }),
    forbidden,
  );
  assert.equal(silences.length, 0);

  const created = await callRoute(options, 'POST', url, silenceInput(), {
    headers: { 'x-novadb-roles': 'viewer, alert-admin' },
    principal: 'alice@ops',
  });
  assert.equal(created.status, 201);
  assert.equal((created.results as { silence: WorkbenchOverviewAlertSilence }).silence.createdBy, 'alice@ops');

  await assert.rejects(
    callRoute(options, 'DELETE', `${url}/maintenance`, undefined, {
      headers: { 'x-novadb-roles': 'viewer' },
      principal: 'bob@ops',
    }),
    forbidden,
  );
  assert.equal(silences.length, 1);
  const removed = await callRoute(options, 'DELETE', `${url}/maintenance`, undefined, {
    headers: { 'x-novadb-roles': 'sre' },
    principal: 'bob@ops',
  });
  assert.equal(removed.status, 200);
  assert.equal(silences.length, 0);
});

test('receivers route reports the sanitized management view and rejects query parameters', async () => {
  const empty = await callRoute({}, 'GET', 'http://localhost/workbench/overview/alerts/receivers');
  assert.deepEqual(empty, { status: 200, results: null, applied: 7 });
  await assert.rejects(
    callRoute(
      {},
      'GET',
      'http://localhost/workbench/overview/alerts/receivers?limit=1',
      undefined,
      { headers: {} },
    ),
    (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
  );
  const sample = {
    receivers: [],
    receiverCount: 0,
    routeCount: 0,
    inhibitionCount: 0,
    grouping: { groupBy: [], groupWaitMs: 0, groupIntervalMs: 0, repeatIntervalMs: null },
  };
  const listed = await callRoute(
    { overviewAlertManagement: () => sample },
    'GET',
    'http://localhost/workbench/overview/alerts/receivers',
  );
  assert.deepEqual(listed, { status: 200, results: sample, applied: 7 });
});

test('outbox routes filter states, replay dead deliveries and validate identifiers', async () => {
  const empty = await callRoute({}, 'GET', 'http://localhost/workbench/overview/alerts/outbox');
  assert.deepEqual(empty, { status: 200, results: null, applied: 7 });

  const sample = {
    entries: [],
    counts: { pending: 0, delivered: 0, dead: 0, suppressed: 0 },
  };
  const seen: string[] = [];
  const options = {
    overviewAlertDeliveries: (state: string) => {
      seen.push(state);
      return sample;
    },
    replayOverviewAlertDelivery: (deliveryId: string) =>
      deliveryId === 'd2'
        ? {
            deliveryId,
            ruleId: 'errors',
            event: 'firing',
            state: 'pending',
            attempts: 0,
            maxAttempts: 2,
            body: '{}',
            createdAt: 1,
            nextAttemptAt: 2,
            lastAttemptAt: null,
            lastStatus: null,
            lastError: null,
            deliveredAt: null,
          }
        : null,
  };

  const listed = await callRoute(options, 'GET', 'http://localhost/workbench/overview/alerts/outbox');
  assert.deepEqual(listed, { status: 200, results: sample, applied: 7 });
  const filtered = await callRoute(
    options,
    'GET',
    'http://localhost/workbench/overview/alerts/outbox?state=dead',
  );
  assert.deepEqual(filtered, { status: 200, results: sample, applied: 7 });
  assert.deepEqual(seen, ['all', 'dead']);

  await assert.rejects(
    callRoute(options, 'GET', 'http://localhost/workbench/overview/alerts/outbox?state=lost'),
    (error: unknown) => isBadInput(error),
  );
  await assert.rejects(
    callRoute(options, 'GET', 'http://localhost/workbench/overview/alerts/outbox?limit=1'),
    (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
  );

  await assert.rejects(
    callRoute({}, 'POST', 'http://localhost/workbench/overview/alerts/outbox/d1/replay'),
    (error: unknown) => isBadInput(error),
  );
  await assert.rejects(
    callRoute(options, 'POST', 'http://localhost/workbench/overview/alerts/outbox/bad/replay'),
    (error: unknown) => isBadInput(error),
  );
  await assert.rejects(
    callRoute(options, 'POST', 'http://localhost/workbench/overview/alerts/outbox/d1/replay'),
    (error: unknown) => error instanceof NovaError && error.code === 'E_VIEW_NOT_FOUND',
  );
  const replayed = await callRoute(
    options,
    'POST',
    'http://localhost/workbench/overview/alerts/outbox/d2/replay',
  );
  assert.equal(replayed.status, 200);
  assert.equal((replayed.results as { entry: { state: string } }).entry.state, 'pending');
});

test('parseWorkbenchOverviewAlertSilenceUpdate merges allowed fields and keeps identity', () => {
  const existing = parseWorkbenchOverviewAlertSilence(
    silenceInput({ matchers: [{ label: 'severity', operator: '=', value: 'critical' }] }),
    1000,
    'alice@ops',
  );

  const extended = parseWorkbenchOverviewAlertSilenceUpdate({ endsAt: 5000 }, existing);
  assert.equal(Object.isFrozen(extended), true);
  assert.deepEqual(extended, {
    id: 'maintenance',
    ruleId: 'errors',
    matchers: [{ label: 'severity', operator: '=', value: 'critical' }],
    startsAt: 1000,
    endsAt: 5000,
    reason: 'planned window',
    createdAt: 1000,
    createdBy: 'alice@ops',
  });

  const rescheduled = parseWorkbenchOverviewAlertSilenceUpdate(
    {
      ruleId: null,
      matchers: [{ label: 'metric', operator: '=~', value: 'queries\\..*' }],
      startsAt: 1200,
      endsAt: 2400,
      reason: 'updated window',
    },
    existing,
  );
  assert.deepEqual(rescheduled, {
    id: 'maintenance',
    ruleId: null,
    matchers: [{ label: 'metric', operator: '=~', value: 'queries\\..*' }],
    startsAt: 1200,
    endsAt: 2400,
    reason: 'updated window',
    createdAt: 1000,
    createdBy: 'alice@ops',
  });

  const cleared = parseWorkbenchOverviewAlertSilenceUpdate({ matchers: [] }, existing);
  assert.deepEqual(cleared.matchers, []);

  const rejected: unknown[] = [
    null,
    'endsAt',
    [],
    {},
    { endsAt: 2000, createdAt: 1 },
    { id: 'other' },
    { createdBy: 'mallory@ops' },
    { unknown: true },
    { endsAt: 1000 },
    { endsAt: 999 },
    { startsAt: 3000 },
    { endsAt: 1000 + MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_WINDOW_MS + 1 },
    { reason: 5 },
    { reason: 'bad\u0000reason' },
    { ruleId: 'BAD ID' },
    { matchers: 'severity=critical' },
    { matchers: [{ label: 'severity', operator: '=', value: 'critical' }, { label: 'severity', operator: '=', value: 'critical' }] },
    { endsAt: 5000.5 },
  ];
  for (const body of rejected) {
    assert.throws(
      () => parseWorkbenchOverviewAlertSilenceUpdate(body, existing),
      (error: unknown) => isBadInput(error),
      JSON.stringify(body),
    );
  }
});

test('isWorkbenchOverviewAlertSilenceOwnedBy requires a non-empty matching principal', () => {
  const owned = parseWorkbenchOverviewAlertSilence(silenceInput(), 1000, 'alice@ops');
  const legacy = parseWorkbenchOverviewAlertSilence(silenceInput(), 1000);
  assert.equal(isWorkbenchOverviewAlertSilenceOwnedBy(owned, 'alice@ops'), true);
  assert.equal(isWorkbenchOverviewAlertSilenceOwnedBy(owned, 'bob@ops'), false);
  assert.equal(isWorkbenchOverviewAlertSilenceOwnedBy(owned, ''), false);
  assert.equal(isWorkbenchOverviewAlertSilenceOwnedBy(legacy, ''), false);
  assert.equal(isWorkbenchOverviewAlertSilenceOwnedBy(legacy, 'alice@ops'), false);
});

test('silence updates patch fields, enforce owners and report missing sources', async () => {
  const base = 'http://localhost/workbench/overview/alerts/silences';
  const existing = parseWorkbenchOverviewAlertSilence(silenceInput(), 1000, 'alice@ops');
  const forbidden = (error: unknown): boolean =>
    error instanceof NovaError && error.code === 'E_VIEW_FORBIDDEN' && error.status === 403;
  const notFound = (error: unknown): boolean =>
    error instanceof NovaError && error.code === 'E_VIEW_NOT_FOUND' && error.status === 404;

  await assert.rejects(
    callRoute({}, 'PATCH', `${base}/maintenance`, { endsAt: 5000 }),
    (error: unknown) => isBadInput(error),
  );
  await assert.rejects(
    callRoute(
      { updateOverviewAlertSilence: () => null },
      'PATCH',
      `${base}/BAD`,
      { endsAt: 5000 },
    ),
    (error: unknown) => isBadInput(error),
  );

  const silences: WorkbenchOverviewAlertSilence[] = [existing];
  const options = {
    overviewAlertSilences: () => silences,
    updateOverviewAlertSilence: (silence: WorkbenchOverviewAlertSilence) => {
      const index = silences.findIndex((entry) => entry.id === silence.id);
      if (index === -1) return null;
      silences[index] = silence;
      return silence;
    },
  };
  await assert.rejects(
    callRoute(options, 'PATCH', `${base}/missing`, { endsAt: 5000 }),
    (error: unknown) => notFound(error),
  );
  await assert.rejects(
    callRoute(options, 'PATCH', `${base}/maintenance`, {}),
    (error: unknown) => isBadInput(error),
  );

  const patched = await callRoute(options, 'PATCH', `${base}/maintenance`, {
    endsAt: 5000,
    reason: 'extended window',
  });
  assert.equal(patched.status, 200);
  assert.equal((patched.results as { silence: WorkbenchOverviewAlertSilence }).silence.endsAt, 5000);
  assert.equal((patched.results as { silences: WorkbenchOverviewAlertSilence[] }).silences[0]?.reason, 'extended window');

  // A writer that reports the silence vanished between read and update answers 404.
  await assert.rejects(
    callRoute(
      { overviewAlertSilences: () => silences, updateOverviewAlertSilence: () => null },
      'PATCH',
      `${base}/maintenance`,
      { endsAt: 6000 },
    ),
    (error: unknown) => notFound(error),
  );

  // A writer without a readable silence list is treated as unavailable.
  await assert.rejects(
    callRoute(
      {
        updateOverviewAlertSilence: (silence: WorkbenchOverviewAlertSilence) => silence,
      },
      'PATCH',
      `${base}/maintenance`,
      { endsAt: 5000 },
    ),
    (error: unknown) => isBadInput(error),
  );
  // Deleting works without a readable list because no owner lookup is possible.
  const orphan = await callRoute(
    { removeOverviewAlertSilence: () => true },
    'DELETE',
    `${base}/maintenance`,
  );
  assert.equal(orphan.status, 200);
});

test('silence writes honor owner exceptions and reject non-owners and legacy silences', async () => {
  const base = 'http://localhost/workbench/overview/alerts/silences';
  const owned = parseWorkbenchOverviewAlertSilence(silenceInput(), 1000, 'alice@ops');
  const legacy = parseWorkbenchOverviewAlertSilence(
    { ...silenceInput(), id: 'legacy' },
    1000,
  );
  const forbidden = (error: unknown): boolean =>
    error instanceof NovaError && error.code === 'E_VIEW_FORBIDDEN' && error.status === 403;

  const makeOptions = (
    silences: WorkbenchOverviewAlertSilence[],
  ): Record<string, unknown> => ({
    overviewAlertSilenceRoles: ['alert-admin'],
    overviewAlertSilenceOwnerActions: true,
    overviewAlertSilences: () => silences,
    updateOverviewAlertSilence: (silence: WorkbenchOverviewAlertSilence) => silence,
    removeOverviewAlertSilence: (silenceId: string) => {
      const index = silences.findIndex((entry) => entry.id === silenceId);
      if (index === -1) return false;
      silences.splice(index, 1);
      return true;
    },
  });

  const silences: WorkbenchOverviewAlertSilence[] = [owned, legacy];
  const options = makeOptions(silences);

  await assert.rejects(
    callRoute(options, 'PATCH', `${base}/maintenance`, { endsAt: 5000 }),
    (error: unknown) => forbidden(error),
  );
  await assert.rejects(
    callRoute(options, 'PATCH', `${base}/maintenance`, { endsAt: 5000 }, { principal: 'bob@ops' }),
    (error: unknown) => forbidden(error),
  );
  await assert.rejects(
    callRoute(options, 'DELETE', `${base}/legacy`, undefined, { principal: 'alice@ops' }),
    (error: unknown) => forbidden(error),
  );

  // The owner edits and removes their own silence without a role.
  const ownPatch = await callRoute(
    options,
    'PATCH',
    `${base}/maintenance`,
    { endsAt: 5000 },
    { principal: 'alice@ops' },
  );
  assert.equal(ownPatch.status, 200);
  assert.equal((ownPatch.results as { silence: WorkbenchOverviewAlertSilence }).silence.createdBy, 'alice@ops');
  const ownDelete = await callRoute(options, 'DELETE', `${base}/maintenance`, undefined, {
    principal: 'alice@ops',
  });
  assert.equal(ownDelete.status, 200);
  assert.equal(silences.length, 1);

  // Owner exceptions never apply when disabled.
  await assert.rejects(
    callRoute(
      { ...options, overviewAlertSilenceOwnerActions: false },
      'DELETE',
      `${base}/legacy`,
      undefined,
      { principal: 'alice@ops' },
    ),
    (error: unknown) => forbidden(error),
  );
  // A principal-free caller never owns a legacy silence with an empty creator.
  await assert.rejects(
    callRoute(options, 'DELETE', `${base}/legacy`),
    (error: unknown) => forbidden(error),
  );
  // Owner exceptions never authorize an edit when the target silence is absent.
  await assert.rejects(
    callRoute(options, 'PATCH', `${base}/missing`, { endsAt: 5000 }, { principal: 'alice@ops' }),
    (error: unknown) => forbidden(error),
  );
  await assert.rejects(
    callRoute(options, 'PATCH', `${base}/missing`, { endsAt: 5000 }, {
      headers: { 'x-novadb-roles': 'alert-admin' },
    }),
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_VIEW_NOT_FOUND' &&
      error.status === 404,
  );
  await assert.rejects(
    callRoute(options, 'DELETE', `${base}/missing`, undefined, {
      headers: { 'x-novadb-roles': 'alert-admin' },
    }),
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_VIEW_NOT_FOUND' &&
      error.status === 404,
  );
  // A privileged role can still remove legacy silences.
  const adminDelete = await callRoute(options, 'DELETE', `${base}/legacy`, undefined, {
    headers: { 'x-novadb-roles': 'alert-admin' },
  });
  assert.equal(adminDelete.status, 200);
});

test('runtime receiver routes validate names, reject missing writers and expose the management view', async () => {
  const base = 'http://localhost/workbench/overview/alerts/receivers';
  const view = {
    receivers: [],
    receiverCount: 0,
    routeCount: 0,
    inhibitionCount: 0,
    grouping: {
      groupBy: [],
      groupWaitMs: 0,
      groupIntervalMs: 0,
      repeatIntervalMs: 0,
    },
  };
  const management = { ...view, receiverCount: 1 } as never;
  const forbidden = (error: unknown): boolean =>
    error instanceof NovaError && error.code === 'E_VIEW_FORBIDDEN' && error.status === 403;
  const notFound = (error: unknown): boolean =>
    error instanceof NovaError && error.code === 'E_VIEW_NOT_FOUND' && error.status === 404;

  await assert.rejects(
    callRoute({}, 'POST', base, { name: 'ops', url: 'https://x.test' }),
    (error: unknown) => isBadInput(error),
  );
  await assert.rejects(
    callRoute({}, 'PUT', `${base}/ops`, { url: 'https://x.test' }),
    (error: unknown) => isBadInput(error),
  );
  await assert.rejects(
    callRoute({}, 'DELETE', `${base}/ops`),
    (error: unknown) => isBadInput(error),
  );

  const writer = {
    overviewAlertReceiverRoles: ['alert-admin'],
    createOverviewAlertReceiver: () => ({ receiver: view, management }),
    replaceOverviewAlertReceiver: (name: string) =>
      name === 'ops' ? { receiver: view, management } : null,
    removeOverviewAlertReceiver: (name: string) => (name === 'ops' ? management : null),
  };

  await assert.rejects(
    callRoute(writer, 'POST', base, { name: 'ops', url: 'https://x.test' }),
    (error: unknown) => forbidden(error),
  );
  await assert.rejects(
    callRoute(writer, 'PUT', `${base}/ops`, { url: 'https://x.test' }),
    (error: unknown) => forbidden(error),
  );
  await assert.rejects(
    callRoute(writer, 'DELETE', `${base}/ops`),
    (error: unknown) => forbidden(error),
  );

  const admin = { headers: { 'x-novadb-roles': 'alert-admin' } };
  const created = await callRoute(writer, 'POST', base, { name: 'ops', url: 'https://x.test' }, admin);
  assert.equal(created.status, 201);
  assert.deepEqual(created.results, { receiver: view, management });

  await assert.rejects(
    callRoute(writer, 'PUT', `${base}/BAD`, { url: 'https://x.test' }, admin),
    (error: unknown) => isBadInput(error),
  );
  await assert.rejects(
    callRoute(writer, 'PUT', `${base}/missing`, { url: 'https://x.test' }, admin),
    (error: unknown) => notFound(error),
  );
  const replaced = await callRoute(
    writer,
    'PUT',
    `${base}/ops`,
    { url: 'https://x.test' },
    admin,
  );
  assert.equal(replaced.status, 200);
  assert.deepEqual(replaced.results, { receiver: view, management });

  await assert.rejects(
    callRoute(writer, 'DELETE', `${base}/BAD`, undefined, admin),
    (error: unknown) => isBadInput(error),
  );
  await assert.rejects(
    callRoute(writer, 'DELETE', `${base}/missing`, undefined, admin),
    (error: unknown) => notFound(error),
  );
  const removed = await callRoute(writer, 'DELETE', `${base}/ops`, undefined, admin);
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.results, { removed: true, name: 'ops', management });

  // Query parameters are rejected on receiver mutations.
  await assert.rejects(
    callRoute(writer, 'DELETE', `${base}/ops?force=1`, undefined, admin),
    (error: unknown) =>
      error instanceof NovaError && error.code === 'E_VALIDATION_FAILED' && error.status === 400,
  );
});

test('overview alert read routes enforce configured read roles', async () => {
  const forbidden = (error: unknown): boolean =>
    error instanceof NovaError && error.code === 'E_VIEW_FORBIDDEN' && error.status === 403;
  const options = { overviewAlertReadRoles: ['alert-viewer'] };
  const allowed = { headers: { 'x-novadb-roles': 'alert-viewer' } };

  const reads: [string, string, unknown?][] = [
    ['GET', 'http://localhost/workbench/overview/alerts'],
    ['GET', 'http://localhost/workbench/overview/alerts/silences'],
    ['GET', 'http://localhost/workbench/overview/alerts/receivers'],
    ['GET', 'http://localhost/workbench/overview/alerts/outbox'],
    ['POST', 'http://localhost/workbench/overview/alerts/outbox/d1/replay'],
  ];
  for (const [method, url, body] of reads) {
    await assert.rejects(
      callRoute(options, method, url, body),
      (error: unknown) => forbidden(error),
      `${method} ${url}`,
    );
    await assert.rejects(
      callRoute(options, method, url, body, { headers: { 'x-novadb-roles': 'viewer' } }),
      (error: unknown) => forbidden(error),
      `${method} ${url} wrong role`,
    );
  }

  const alerts = await callRoute(options, 'GET', reads[0]![1], undefined, allowed);
  assert.deepEqual(alerts, { status: 200, results: null, applied: 7 });
  const silences = await callRoute(options, 'GET', reads[1]![1], undefined, allowed);
  assert.deepEqual(silences, { status: 200, results: null, applied: 7 });
  const receivers = await callRoute(options, 'GET', reads[2]![1], undefined, allowed);
  assert.deepEqual(receivers, { status: 200, results: null, applied: 7 });
  const outbox = await callRoute(options, 'GET', reads[3]![1], undefined, allowed);
  assert.deepEqual(outbox, { status: 200, results: null, applied: 7 });
  await assert.rejects(
    callRoute(options, 'POST', reads[4]![1], undefined, allowed),
    (error: unknown) => isBadInput(error),
  );

  // Alert reads stay open when no read roles are configured.
  const open = await callRoute({}, 'GET', reads[0]![1]);
  assert.equal(open.status, 200);
});

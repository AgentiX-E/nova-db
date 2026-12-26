import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkbenchConfig } from '@agentix-e/novadb-specs';
import {
  DEFAULT_EXTENSION_OBSERVATION_LIMIT,
  MAX_EXTENSION_OBSERVATION_LIMIT,
  NovaError,
  WORKBENCH_EXTENSION_APPROVAL_STATES,
  createWorkbenchGateway,
  extensionSlotDetail,
  isWorkbenchExtensionApprovalState,
  sliceExtensionApprovals,
  sliceExtensionEvents,
  summarizeExtensionObservation,
  type WorkbenchExtensionObservation,
  type WorkbenchGatewayHost,
  type WorkbenchHttpReply,
} from '../src/index.ts';

function workbenchConfig(): WorkbenchConfig {
  return {
    link: { maxHops: 4, channels: [] },
    transports: { offered: [], accept: [], require: [], mode: 'strict' },
    audit: { enabled: true },
    persistence: { enabled: false },
    copy: { availableLocales: ['en'], defaultLocale: 'en', fallbackLocale: null, catalogs: {} },
    supportedMajors: [1],
    allowThirdPartyRenderers: false,
    rendererDefaultPriority: 100,
    actionForwarding: false,
  };
}

function sampleObservation(): WorkbenchExtensionObservation {
  return {
    nodeId: 'node-a',
    slots: [
      {
        slotId: 'ai',
        state: 'active',
        version: '2.0.0',
        activeVersion: '2.0.0',
        standbyVersion: null,
        installedVersions: ['1.0.0', '2.0.0'],
        busy: false,
        resources: [{ name: 'serving-pool', kind: 'pool', phase: 'serving', version: '2.0.0' }],
      },
      {
        slotId: 'monitor',
        state: 'installed',
        version: '1.0.0',
        activeVersion: null,
        standbyVersion: '1.0.0',
        installedVersions: ['1.0.0'],
        busy: true,
        resources: [],
      },
      {
        slotId: 'aws',
        state: 'active',
        version: '3.0.0',
        activeVersion: '3.0.0',
        standbyVersion: null,
        installedVersions: ['3.0.0'],
        busy: false,
        resources: [],
      },
      {
        slotId: 'gcp',
        state: 'restoring',
        version: null,
        activeVersion: null,
        standbyVersion: null,
        installedVersions: [],
        busy: false,
        resources: [],
      },
    ],
    rollouts: [
      {
        slotId: 'ai',
        version: '2.0.0',
        policy: 'all',
        phase: 'promoted',
        nodes: ['node-a', 'node-b'],
        confirmed: ['node-a', 'node-b'],
        failed: [],
        missing: [],
        ready: true,
        reason: null,
      },
      {
        slotId: 'ai',
        version: '1.5.0',
        policy: 'quorum',
        phase: 'collecting',
        nodes: ['node-a', 'node-b'],
        confirmed: ['node-a'],
        failed: [{ nodeId: 'node-c', reason: 'load failed' }],
        missing: ['node-b'],
        ready: false,
        reason: 'waiting for node-b',
      },
    ],
    events: [
      { type: 'install_started', timestamp: 1, slotId: 'ai', nodeId: 'node-a', version: '2.0.0' },
      { type: 'installed', timestamp: 2, slotId: 'ai', nodeId: 'node-a', version: '2.0.0' },
      { type: 'started', timestamp: 3, slotId: 'monitor', nodeId: 'node-a', version: '1.0.0' },
    ],
    approvals: [
      {
        id: 'appr-1',
        slotId: 'ai',
        action: 'install',
        version: '2.0.0',
        nodeId: 'node-a',
        state: 'pending',
        requestedAt: 10,
        requestReason: 'maintenance window',
        decidedAt: null,
        decidedBy: null,
        reason: null,
        executedAt: null,
        failureCode: null,
      },
      {
        id: 'appr-2',
        slotId: 'ai',
        action: 'rollingUpdate',
        version: '2.0.0',
        nodeId: 'node-a',
        state: 'approved',
        requestedAt: 11,
        requestReason: null,
        decidedAt: 12,
        decidedBy: 'ops',
        reason: 'ok',
        executedAt: 13,
        failureCode: null,
      },
      {
        id: 'appr-3',
        slotId: 'monitor',
        action: 'start',
        version: '1.0.0',
        nodeId: 'node-a',
        state: 'failed',
        requestedAt: 14,
        requestReason: null,
        decidedAt: 15,
        decidedBy: 'ops',
        reason: 'ok',
        executedAt: 16,
        failureCode: 'E_INTERNAL',
      },
    ],
    leases: [{ slotId: 'ai', active: '2.0.0', retiring: '1.0.0', revoked: [] }],
    releases: {
      manifest: '/etc/nova/release.json',
      running: true,
      events: [{ type: 'applied', timestamp: 20, slotId: 'ai', version: '2.0.0' }],
    },
  };
}

test('extension observation constants and approval state guard stay closed', () => {
  assert.equal(DEFAULT_EXTENSION_OBSERVATION_LIMIT, 50);
  assert.equal(MAX_EXTENSION_OBSERVATION_LIMIT, 200);
  assert.deepEqual([...WORKBENCH_EXTENSION_APPROVAL_STATES], ['pending', 'approved', 'rejected', 'failed']);
  assert.equal(isWorkbenchExtensionApprovalState('pending'), true);
  assert.equal(isWorkbenchExtensionApprovalState('approved'), true);
  assert.equal(isWorkbenchExtensionApprovalState('rejected'), true);
  assert.equal(isWorkbenchExtensionApprovalState('failed'), true);
  assert.equal(isWorkbenchExtensionApprovalState('cancelled'), false);
  assert.equal(isWorkbenchExtensionApprovalState(''), false);
});

test('extension observation summary counts slots, approvals, rollouts, leases and release watcher', () => {
  const empty = summarizeExtensionObservation(null);
  assert.deepEqual(empty, {
    available: false,
    nodeId: null,
    slots: { total: 0, busy: 0, stateCounts: {} },
    approvals: 0,
    pendingApprovals: 0,
    rollouts: 0,
    readyRollouts: 0,
    events: 0,
    leases: 0,
    releaseRunning: null,
  });
  const summary = summarizeExtensionObservation(sampleObservation());
  assert.deepEqual(summary, {
    available: true,
    nodeId: 'node-a',
    slots: { total: 4, busy: 1, stateCounts: { active: 2, installed: 1, restoring: 1 } },
    approvals: 3,
    pendingApprovals: 1,
    rollouts: 2,
    readyRollouts: 1,
    events: 3,
    leases: 1,
    releaseRunning: true,
  });
  const withoutRelease = sampleObservation();
  const quiet: WorkbenchExtensionObservation = { ...withoutRelease, releases: null };
  const quietSummary = summarizeExtensionObservation(quiet);
  assert.equal(quietSummary.releaseRunning, null);
  assert.equal(quietSummary.available, true);
  const idle: WorkbenchExtensionObservation = {
    ...withoutRelease,
    slots: [],
    rollouts: [],
    approvals: [],
    releases: { manifest: '/etc/nova/release.json', running: false, events: [] },
  };
  const idleSummary = summarizeExtensionObservation(idle);
  assert.equal(idleSummary.slots.total, 0);
  assert.equal(idleSummary.pendingApprovals, 0);
  assert.equal(idleSummary.readyRollouts, 0);
  assert.equal(idleSummary.releaseRunning, false);
});

test('extension observation slices events and approvals from the tail', () => {
  const observation = sampleObservation();
  assert.deepEqual(sliceExtensionEvents(null, 10), []);
  assert.deepEqual(sliceExtensionApprovals(null, 10), (() => {
    assert.equal(sliceExtensionApprovals(null, 10, 'pending').length, 0);
    return [];
  })());
  assert.deepEqual(
    sliceExtensionEvents(observation, 2).map((event) => event.type),
    ['installed', 'started'],
  );
  assert.deepEqual(
    sliceExtensionEvents(observation, 50).map((event) => event.timestamp),
    [1, 2, 3],
  );
  assert.deepEqual(
    sliceExtensionApprovals(observation, 2).map((approval) => approval.id),
    ['appr-2', 'appr-3'],
  );
  assert.deepEqual(
    sliceExtensionApprovals(observation, 10, 'pending').map((approval) => approval.id),
    ['appr-1'],
  );
  assert.deepEqual(
    sliceExtensionApprovals(observation, 10, 'rejected').map((approval) => approval.id),
    [],
  );
  assert.deepEqual(
    sliceExtensionApprovals(observation, 1, 'failed').map((approval) => approval.id),
    ['appr-3'],
  );
});

test('extension slot detail narrows events, approvals, lease and last recorded rollout', () => {
  const observation = sampleObservation();
  assert.deepEqual(extensionSlotDetail(null, 'ai'), {
    slot: null,
    events: [],
    approvals: [],
    lease: null,
    rollout: null,
  });
  assert.deepEqual(extensionSlotDetail(observation, 'unknown'), {
    slot: null,
    events: [],
    approvals: [],
    lease: null,
    rollout: null,
  });
  const ai = extensionSlotDetail(observation, 'ai');
  assert.equal(ai.slot?.slotId, 'ai');
  assert.equal(ai.slot?.state, 'active');
  assert.deepEqual(
    ai.events.map((event) => event.timestamp),
    [1, 2],
  );
  assert.deepEqual(
    ai.approvals.map((approval) => approval.id),
    ['appr-1', 'appr-2'],
  );
  assert.equal(ai.lease?.active, '2.0.0');
  assert.equal(ai.rollout?.version, '1.5.0');
  assert.equal(ai.rollout?.ready, false);
  const monitor = extensionSlotDetail(observation, 'monitor');
  assert.equal(monitor.slot?.busy, true);
  assert.equal(monitor.lease, null);
  assert.equal(monitor.rollout, null);
  assert.deepEqual(
    monitor.events.map((event) => event.type),
    ['started'],
  );
  assert.deepEqual(
    monitor.approvals.map((approval) => approval.id),
    ['appr-3'],
  );
});

interface CapturedRoute {
  readonly method: string;
  readonly pattern: string;
  readonly handler: (
    params: Record<string, string>,
    ctx: never,
  ) => WorkbenchHttpReply | Promise<WorkbenchHttpReply>;
}

function captureRoutes(extensionObservation?: () => WorkbenchExtensionObservation | null): {
  gateway: ReturnType<typeof createWorkbenchGateway>;
  routes: CapturedRoute[];
  dataDir: string;
  cleanup(): void;
} {
  const dataDir = mkdtempSync(join(tmpdir(), 'novadb-wb-observability-'));
  const gateway = createWorkbenchGateway({
    workbench: workbenchConfig(),
    dataDir,
    ...(extensionObservation === undefined ? {} : { extensionObservation }),
  });
  const routes: CapturedRoute[] = [];
  const host: WorkbenchGatewayHost = {
    add(method, pattern, handler) {
      routes.push({ method, pattern, handler: handler as never });
    },
    addStaticAsset() {},
    engine: { query: () => ({ results: { rows: [] } }) },
    lsn: () => 11,
  };
  gateway.register(host);
  return {
    gateway,
    routes,
    dataDir,
    cleanup(): void {
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function findRoute(routes: readonly CapturedRoute[], method: string, pattern: string): CapturedRoute {
  const route = routes.find((entry) => entry.method === method && entry.pattern === pattern);
  assert.ok(route !== undefined, `missing route ${method} ${pattern}`);
  return route;
}

function context(url: string): never {
  const parsed = new URL(url, 'http://localhost');
  return {
    method: 'GET',
    pathname: parsed.pathname,
    url: parsed,
    headers: {},
    tenant: 'tenant-a',
    principal: 'tester',
    body: undefined,
    idempotencyKey: undefined,
  } as never;
}

function replyOf(value: WorkbenchHttpReply | Promise<WorkbenchHttpReply>): WorkbenchHttpReply {
  assert.ok(!(value instanceof Promise), 'route handler must answer synchronously');
  return value;
}

function resultsOf(reply: WorkbenchHttpReply | Promise<WorkbenchHttpReply>): Record<string, unknown> {
  assert.ok(!(reply instanceof Promise), 'route handler must answer synchronously');
  const results = reply.results;
  assert.ok(typeof results === 'object' && results !== null);
  return results as Record<string, unknown>;
}

function expectViewError(run: () => unknown, code: string, message?: string): void {
  assert.throws(run, (error: unknown) => {
    if (!(error instanceof NovaError) || error.code !== code) return false;
    return message === undefined || (error.detail ?? '').includes(message);
  });
}

test('Workbench extension observation routes reject unknown query keys and out-of-range limits', () => {
  const captured = captureRoutes(() => sampleObservation());
  try {
    const overview = findRoute(captured.routes, 'GET', '/workbench/extensions');
    const detail = findRoute(captured.routes, 'GET', '/workbench/extensions/slots/:slotId');
    const approvals = findRoute(captured.routes, 'GET', '/workbench/extensions/approvals');
    const events = findRoute(captured.routes, 'GET', '/workbench/extensions/events');
    expectViewError(
      () => overview.handler({}, context('/workbench/extensions?limit=0')),
      'E_VIEW_BAD_INPUT',
      'limit must be an integer between 1 and 200',
    );
    expectViewError(
      () => overview.handler({}, context('/workbench/extensions?limit=201')),
      'E_VIEW_BAD_INPUT',
    );
    expectViewError(
      () => overview.handler({}, context('/workbench/extensions?limit=abc')),
      'E_VIEW_BAD_INPUT',
    );
    expectViewError(
      () => overview.handler({}, context('/workbench/extensions?tenant=other')),
      'E_VALIDATION_FAILED',
      'query parameter tenant is not supported here',
    );
    expectViewError(
      () => detail.handler({ slotId: 'ai' }, context('/workbench/extensions/slots/ai?extra=1')),
      'E_VALIDATION_FAILED',
    );
    expectViewError(
      () => detail.handler({ slotId: 'ai' }, context('/workbench/extensions/slots/ai?limit=500')),
      'E_VIEW_BAD_INPUT',
    );
    expectViewError(
      () => approvals.handler({}, context('/workbench/extensions/approvals?state=cancelled')),
      'E_VIEW_BAD_INPUT',
      'state must be one of pending, approved, rejected, failed',
    );
    expectViewError(
      () => approvals.handler({}, context('/workbench/extensions/approvals?slotId=ai')),
      'E_VALIDATION_FAILED',
    );
    expectViewError(
      () => events.handler({}, context('/workbench/extensions/events?limit=0')),
      'E_VIEW_BAD_INPUT',
    );
    expectViewError(
      () => events.handler({}, context('/workbench/extensions/events?follow=true')),
      'E_VALIDATION_FAILED',
    );
  } finally {
    captured.cleanup();
  }
});

test('Workbench extension observation routes answer an unconfigured host with available false', () => {
  const captured = captureRoutes();
  try {
    const overview = resultsOf(
      findRoute(captured.routes, 'GET', '/workbench/extensions').handler(
        {},
        context('/workbench/extensions'),
      ),
    );
    assert.equal(overview['available'], false);
    assert.deepEqual(overview['slots'], []);
    assert.deepEqual(overview['rollouts'], []);
    assert.deepEqual(overview['events'], []);
    assert.deepEqual(overview['approvals'], []);
    assert.deepEqual(overview['leases'], []);
    assert.equal(overview['releases'], null);
    assert.deepEqual(overview['summary'], summarizeExtensionObservation(null));
    expectViewError(
      () =>
        findRoute(captured.routes, 'GET', '/workbench/extensions/slots/:slotId').handler(
          { slotId: 'ai' },
          context('/workbench/extensions/slots/ai'),
        ),
      'E_NOT_FOUND',
      'extension slot ai is not observed',
    );
    const approvals = resultsOf(
      findRoute(captured.routes, 'GET', '/workbench/extensions/approvals').handler(
        {},
        context('/workbench/extensions/approvals?state=pending'),
      ),
    );
    assert.equal(approvals['available'], false);
    assert.deepEqual(approvals['approvals'], []);
    const events = resultsOf(
      findRoute(captured.routes, 'GET', '/workbench/extensions/events').handler(
        {},
        context('/workbench/extensions/events'),
      ),
    );
    assert.equal(events['available'], false);
    assert.deepEqual(events['events'], []);
  } finally {
    captured.cleanup();
  }
});

test('Workbench extension observation routes serve overview, slot detail, approvals and events', () => {
  const captured = captureRoutes(() => sampleObservation());
  try {
    const overviewReply = replyOf(
      findRoute(captured.routes, 'GET', '/workbench/extensions').handler(
        {},
        context('/workbench/extensions?limit=2'),
      ),
    );
    assert.equal(overviewReply.status, 200);
    assert.equal(overviewReply.applied, 11);
    const overview = resultsOf(overviewReply);
    assert.equal(overview['available'], true);
    assert.equal((overview['summary'] as Record<string, unknown>)['pendingApprovals'], 1);
    assert.equal((overview['slots'] as unknown[]).length, 4);
    assert.equal((overview['rollouts'] as unknown[]).length, 2);
    assert.deepEqual(
      (overview['events'] as { type: string }[]).map((event) => event.type),
      ['installed', 'started'],
    );
    assert.deepEqual(
      (overview['approvals'] as { id: string }[]).map((approval) => approval.id),
      ['appr-2', 'appr-3'],
    );
    assert.equal((overview['leases'] as unknown[]).length, 1);
    assert.deepEqual(overview['releases'], {
      manifest: '/etc/nova/release.json',
      running: true,
      events: [{ type: 'applied', timestamp: 20, slotId: 'ai', version: '2.0.0' }],
    });

    const detailReply = replyOf(
      findRoute(captured.routes, 'GET', '/workbench/extensions/slots/:slotId').handler(
        { slotId: 'ai' },
        context('/workbench/extensions/slots/ai?limit=1'),
      ),
    );
    assert.equal(detailReply.status, 200);
    const detail = resultsOf(detailReply);
    assert.equal(detail['available'], true);
    assert.equal((detail['slot'] as Record<string, unknown>)['slotId'], 'ai');
    assert.deepEqual(
      (detail['events'] as { type: string }[]).map((event) => event.type),
      ['installed'],
    );
    assert.deepEqual(
      (detail['approvals'] as { id: string }[]).map((approval) => approval.id),
      ['appr-2'],
    );
    assert.equal((detail['lease'] as Record<string, unknown>)['active'], '2.0.0');
    assert.equal((detail['rollout'] as Record<string, unknown>)['version'], '1.5.0');
    expectViewError(
      () =>
        findRoute(captured.routes, 'GET', '/workbench/extensions/slots/:slotId').handler(
          { slotId: 'gadget' },
          context('/workbench/extensions/slots/gadget'),
        ),
      'E_NOT_FOUND',
      'extension slot gadget is not observed',
    );

    const pending = resultsOf(
      findRoute(captured.routes, 'GET', '/workbench/extensions/approvals').handler(
        {},
        context('/workbench/extensions/approvals?state=pending&limit=5'),
      ),
    );
    assert.equal(pending['available'], true);
    assert.deepEqual(
      (pending['approvals'] as { id: string }[]).map((approval) => approval.id),
      ['appr-1'],
    );
    const all = resultsOf(
      findRoute(captured.routes, 'GET', '/workbench/extensions/approvals').handler(
        {},
        context('/workbench/extensions/approvals'),
      ),
    );
    assert.equal((all['approvals'] as unknown[]).length, 3);

    const events = resultsOf(
      findRoute(captured.routes, 'GET', '/workbench/extensions/events').handler(
        {},
        context('/workbench/extensions/events?limit=2'),
      ),
    );
    assert.equal(events['available'], true);
    assert.deepEqual(
      (events['events'] as { type: string }[]).map((event) => event.type),
      ['installed', 'started'],
    );
    assert.equal(captured.gateway.dataPlaneOperation('GET', '/workbench/extensions'), 'novadb.view:read');
    assert.equal(
      captured.gateway.dataPlaneOperation('GET', '/workbench/extensions/slots/ai'),
      'novadb.view:read',
    );
  } finally {
    captured.cleanup();
  }
});

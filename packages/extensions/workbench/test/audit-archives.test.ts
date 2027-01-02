import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkbenchConfig } from '@agentix-e/novadb-specs';
import {
  NovaError,
  WORKBENCH_AUDIT_ARCHIVE_CHAINS,
  createWorkbenchGateway,
  parseWorkbenchAuditArchiveQuery,
  summarizeWorkbenchAuditArchives,
  type WorkbenchAuditArchiveChain,
  type WorkbenchAuditArchiveObservation,
  type WorkbenchAuditArchivePlaneObservation,
  type WorkbenchGatewayHost,
  type WorkbenchGatewayOptions,
  type WorkbenchHttpReply,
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

function sampleArchive(
  chain: WorkbenchAuditArchiveChain,
  overrides: Partial<WorkbenchAuditArchiveObservation> = {},
): WorkbenchAuditArchiveObservation {
  return {
    chain,
    archiveFile: `${chain}.jsonl`,
    anchorFile: `${chain}.anchor.json`,
    present: true,
    valid: true,
    checked: 3,
    head: { seq: 3, hash: 'a'.repeat(64) },
    anchor: { seq: 3, hash: 'a'.repeat(64) },
    brokenAt: null,
    reason: null,
    ...overrides,
  };
}

function samplePlane(): WorkbenchAuditArchivePlaneObservation {
  return {
    ok: false,
    verified: 3,
    invalid: 2,
    archives: [
      sampleArchive('aws-connector-audit', { checked: 2 }),
      sampleArchive('gcp-connector-audit', {
        present: false,
        valid: true,
        checked: 0,
        head: null,
        anchor: null,
      }),
      sampleArchive('dvs-connector-audit', {
        valid: false,
        checked: 1,
        head: { seq: 1, hash: 'b'.repeat(64) },
        anchor: { seq: 1, hash: 'c'.repeat(64) },
        brokenAt: 2,
        reason: 'digest mismatch',
      }),
      sampleArchive('dvs-pull-approval-audit', {
        valid: false,
        present: false,
        checked: 0,
        head: null,
        anchor: { seq: 1, hash: 'd'.repeat(64) },
        reason: 'anchor present without archive entry',
      }),
      sampleArchive('aws-push-approval-audit', { checked: 4 }),
    ],
  };
}

function expectNovaError(fn: () => unknown, code: string, message?: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof NovaError, `expected NovaError, got ${String(error)}`);
    assert.equal(error.code, code);
    if (message !== undefined) assert.match(error.message, message);
    return true;
  });
}

test('audit archive helpers enforce closed query keys and summarize counts', () => {
  assert.deepEqual([...WORKBENCH_AUDIT_ARCHIVE_CHAINS], [
    'aws-connector-audit',
    'gcp-connector-audit',
    'dvs-connector-audit',
    'dvs-pull-approval-audit',
    'aws-push-approval-audit',
  ]);

  parseWorkbenchAuditArchiveQuery(new URL('http://localhost/workbench/audit-archives'));
  expectNovaError(
    () => parseWorkbenchAuditArchiveQuery(new URL('http://localhost/x?limit=1')),
    'E_VALIDATION_FAILED',
    /limit/,
  );
  expectNovaError(
    () => parseWorkbenchAuditArchiveQuery(new URL('http://localhost/x?chain=x&after=2')),
    'E_VALIDATION_FAILED',
    /chain, after/,
  );

  assert.deepEqual(summarizeWorkbenchAuditArchives([]), {
    ok: true,
    verified: 0,
    invalid: 0,
  });
  assert.deepEqual(summarizeWorkbenchAuditArchives(samplePlane().archives), {
    ok: false,
    verified: 3,
    invalid: 2,
  });
  assert.deepEqual(
    summarizeWorkbenchAuditArchives([
      sampleArchive('aws-connector-audit'),
      sampleArchive('gcp-connector-audit', {
        present: false,
        valid: true,
        checked: 0,
        head: null,
        anchor: null,
      }),
    ]),
    { ok: true, verified: 1, invalid: 0 },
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

function captureRoutes(
  auditArchivePlane?: () => WorkbenchAuditArchivePlaneObservation | null,
  extra: Partial<WorkbenchGatewayOptions> = {},
): {
  routes: CapturedRoute[];
  cleanup(): void;
} {
  const dataDir = mkdtempSync(join(tmpdir(), 'novadb-wb-archives-'));
  const options: WorkbenchGatewayOptions = {
    workbench: workbenchConfig(),
    dataDir,
    ...extra,
    ...(auditArchivePlane === undefined ? {} : { auditArchivePlane }),
  };
  const gateway = createWorkbenchGateway(options);
  const routes: CapturedRoute[] = [];
  const host: WorkbenchGatewayHost = {
    add(method, pattern, handler) {
      routes.push({ method, pattern, handler: handler as never });
    },
    addStaticAsset() {},
    engine: { query: () => ({ results: { rows: [] } }) },
    lsn: () => 17,
  };
  gateway.register(host);
  return {
    routes,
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

function resultsOf(reply: WorkbenchHttpReply | Promise<WorkbenchHttpReply>): Record<string, unknown> {
  assert.ok(!(reply instanceof Promise), 'route handler must answer synchronously');
  const results = reply.results;
  assert.ok(typeof results === 'object' && results !== null);
  return results as Record<string, unknown>;
}

test('audit archive route answers unavailable without a host reader', () => {
  const captured = captureRoutes();
  try {
    const route = findRoute(captured.routes, 'GET', '/workbench/audit-archives');
    const reply = route.handler({}, context('/workbench/audit-archives'));
    assert.ok(!(reply instanceof Promise));
    assert.equal(reply.applied, 17);
    assert.deepEqual(resultsOf(reply), {
      available: false,
      ok: false,
      verified: 0,
      invalid: 0,
      archives: [],
    });
    expectNovaError(
      () => route.handler({}, context('/workbench/audit-archives?limit=1')),
      'E_VALIDATION_FAILED',
      /limit/,
    );
  } finally {
    captured.cleanup();
  }

  const nullSource = captureRoutes(() => null);
  try {
    const route = findRoute(nullSource.routes, 'GET', '/workbench/audit-archives');
    assert.deepEqual(resultsOf(route.handler({}, context('/workbench/audit-archives'))), {
      available: false,
      ok: false,
      verified: 0,
      invalid: 0,
      archives: [],
    });
  } finally {
    nullSource.cleanup();
  }
});

test('audit archive route projects every chain and recomputes the summary', () => {
  const captured = captureRoutes(samplePlane);
  try {
    const route = findRoute(captured.routes, 'GET', '/workbench/audit-archives');
    const reply = route.handler({}, context('/workbench/audit-archives'));
    assert.ok(!(reply instanceof Promise));
    assert.equal(reply.applied, 17);
    assert.deepEqual(resultsOf(reply), {
      available: true,
      ok: false,
      verified: 3,
      invalid: 2,
      archives: samplePlane().archives,
    });
  } finally {
    captured.cleanup();
  }
});

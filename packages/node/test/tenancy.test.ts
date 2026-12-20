import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { canonicalJson } from '../src/envelope.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import { Engine } from '../src/store/engine.ts';
import { encodeFrame } from '../src/store/wal.ts';
import {
  DELEGABLE_OPERATIONS,
  assertJsonValue,
  parsePrincipal,
  parseRoleId,
  parseTenantId,
} from '../src/store/tenancy.ts';

interface TestServer {
  base: string;
  server: NovaServer;
  dir: string;
  close(remove?: boolean): Promise<void>;
}

interface HttpResult {
  status: number;
  headers: Headers;
  json: Record<string, unknown> | null;
}

const QUOTA = { concurrency: 32, rows: 100000, bytes: 268435456 };
const ZERO_HASH = '0'.repeat(64);

async function startOn(dir: string, overrides: Record<string, unknown> = {}): Promise<TestServer> {
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    ...overrides,
  });
  const server = createNovaServer(config);
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    server,
    dir,
    async close(remove = true): Promise<void> {
      await server.close();
      if (remove) rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function start(overrides: Record<string, unknown> = {}): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-tenancy-'));
  return startOn(dir, overrides);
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
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    json: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : null,
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function resultsOf(result: HttpResult): Record<string, unknown> {
  assert.ok(result.json !== null);
  assert.deepEqual(Object.keys(result.json).sort(), ['applied', 'checks', 'degraded', 'explain', 'results']);
  return asRecord(result.json.results);
}

function assertProblem(result: HttpResult, status: number, code: string): Record<string, unknown> {
  assert.equal(result.status, status);
  assert.match(result.headers.get('content-type') ?? '', /^application\/problem\+json/);
  assert.ok(result.json !== null);
  assert.equal(result.json.code, code);
  assert.equal(result.json.engineWriteDelta, 0);
  return result.json;
}

function asPrincipal(principal: string, extra: Record<string, string> = {}): Record<string, string> {
  return { 'X-Nova-Principal': principal, ...extra };
}

async function createAcme(ts: TestServer): Promise<void> {
  const created = await call(ts.base, 'POST', '/tenants', {
    tenantId: 'acme',
    displayName: 'Acme Analytics',
    quota: QUOTA,
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
}

test('tenant creation validates input, folds opId retries and records dual-chain audit', async () => {
  const ts = await start();
  try {
    const invalidBodies: readonly unknown[] = [
      [],
      { tenantId: 'Acme', displayName: 'Acme', quota: QUOTA },
      { tenantId: 'acme', displayName: 'Acme', quota: QUOTA, extra: true },
      { tenantId: 'acme', quota: QUOTA },
      { tenantId: 'acme', displayName: 5, quota: QUOTA },
      { tenantId: 'acme', displayName: '   ', quota: QUOTA },
      { tenantId: 'acme', displayName: 'x'.repeat(129), quota: QUOTA },
      { tenantId: 'acme', displayName: 'Acme' },
      { tenantId: 'acme', displayName: 'Acme', quota: { ...QUOTA, extra: 1 } },
      { tenantId: 'acme', displayName: 'Acme', quota: { concurrency: 0, rows: 1, bytes: 1 } },
      { tenantId: 'acme', displayName: 'Acme', quota: { concurrency: 1, rows: 1.5, bytes: 1 } },
      { tenantId: 'acme', displayName: 'Acme', quota: { concurrency: 1, rows: 1, bytes: 'x' } },
      { tenantId: 'acme', displayName: 'Acme', quota: { concurrency: 70000, rows: 1, bytes: 1 } },
      { tenantId: 'acme', displayName: 'Acme', quota: QUOTA, ceiling: 'x' },
      { tenantId: 'acme', displayName: 'Acme', quota: QUOTA, ceiling: { unknown: 1 } },
      { tenantId: 'acme', displayName: 'Acme', quota: QUOTA, ceiling: { concurrency: 0 } },
      { tenantId: 'acme', displayName: 'Acme', quota: QUOTA, ceiling: { operations: 'x' } },
      { tenantId: 'acme', displayName: 'Acme', quota: QUOTA, ceiling: { operations: [1] } },
      { tenantId: 'acme', displayName: 'Acme', quota: QUOTA, ceiling: { operations: ['novadb.nope:do'] } },
      { tenantId: 'acme', displayName: 'Acme', quota: QUOTA, opId: 5 },
      { tenantId: 'acme', displayName: 'Acme', quota: QUOTA, opId: '' },
      { tenantId: 'acme', displayName: 'Acme', quota: QUOTA, opId: 'x'.repeat(129) },
    ];
    for (const body of invalidBodies) {
      assertProblem(await call(ts.base, 'POST', '/tenants', body), 400, 'E_VALIDATION_FAILED');
    }
    assertProblem(
      await call(ts.base, 'POST', '/tenants', {
        tenantId: 'acme',
        displayName: 'Acme',
        quota: QUOTA,
        ceiling: { concurrency: 16 },
      }),
      422,
      'E_CEILING_EXCEEDED',
    );

    const created = await call(ts.base, 'POST', '/tenants', {
      tenantId: 'acme',
      displayName: 'Acme Analytics',
      quota: QUOTA,
      opId: 'create-acme-1',
    });
    assert.equal(created.status, 201);
    assert.equal(created.headers.get('location'), '/tenants/acme');
    assert.equal(ts.server.engine.tenantCount, 1);
    const body = resultsOf(created);
    const tenant = asRecord(body.tenant);
    assert.deepEqual(tenant, {
      tenantId: 'acme',
      displayName: 'Acme Analytics',
      state: 'ACTIVE',
      epoch: 1,
      ceiling: { ...QUOTA, operations: DELEGABLE_OPERATIONS },
      quota: QUOTA,
      createdAtLsn: 1,
    });
    assert.equal(asRecord(created.json).applied, 1);
    const checks = asRecord(asRecord(created.json).checks);
    assert.equal(checks.tenant, 'acme');
    assert.equal(checks.epoch, 1);
    assert.equal(checks.authorizedBy, 'root@platform');
    assert.equal(checks.idempotentDuplicate, false);
    const chain = asRecord(checks.chain);
    assert.equal(chain.writer, 'tenant/acme');
    assert.equal(chain.seq, 1);
    assert.equal(chain.prev, ZERO_HASH);
    assert.match(String(chain.hash), /^[0-9a-f]{64}$/);
    assert.equal(asRecord(asRecord(created.json).explain).via, 'tenancy');

    const retry = await call(ts.base, 'POST', '/tenants', {
      tenantId: 'acme',
      displayName: 'Acme Analytics',
      quota: QUOTA,
      opId: 'create-acme-1',
    });
    assert.equal(retry.status, 201);
    assert.equal(asRecord(asRecord(retry.json).checks).idempotentDuplicate, true);
    assert.deepEqual(resultsOf(retry).tenant, tenant);
    assertProblem(
      await call(ts.base, 'POST', '/tenants', {
        tenantId: 'acme',
        displayName: 'Other',
        quota: QUOTA,
        opId: 'create-acme-1',
      }),
      409,
      'E_IDEMPOTENCY_CONFLICT',
    );
    assertProblem(
      await call(ts.base, 'POST', '/tenants', {
        tenantId: 'acme',
        displayName: 'Acme',
        quota: QUOTA,
        opId: 'other-op',
      }),
      409,
      'E_TENANT_ALREADY_EXISTS',
    );
    assertProblem(
      await call(ts.base, 'POST', '/tenants', { tenantId: 'acme', displayName: 'Acme', quota: QUOTA }),
      409,
      'E_TENANT_ALREADY_EXISTS',
    );

    const betaBody = { tenantId: 'beta', displayName: 'Beta', quota: QUOTA, ceiling: { concurrency: 64 } };
    const beta = await call(ts.base, 'POST', '/tenants', betaBody, { 'Idempotency-Key': 'beta-key' });
    assert.equal(beta.status, 201);
    assert.equal(asRecord(asRecord(beta.json).checks).epoch, 2);
    const betaRetry = await call(ts.base, 'POST', '/tenants', betaBody, { 'Idempotency-Key': 'beta-key' });
    assert.equal(betaRetry.status, 201);
    assert.equal(asRecord(asRecord(betaRetry.json).checks).idempotentDuplicate, true);
    assertProblem(
      await call(
        ts.base,
        'POST',
        '/tenants',
        { ...betaBody, displayName: 'Changed' },
        { 'Idempotency-Key': 'beta-key' },
      ),
      409,
      'E_IDEMPOTENCY_CONFLICT',
    );

    const narrow = await call(ts.base, 'POST', '/tenants', {
      tenantId: 'narrow',
      displayName: 'Narrow',
      quota: { concurrency: 1, rows: 10, bytes: 100 },
      ceiling: { operations: [] },
    });
    assert.equal(narrow.status, 201);
    assert.deepEqual(asRecord(asRecord(resultsOf(narrow).tenant).ceiling), {
      concurrency: 1,
      rows: 10,
      bytes: 100,
      operations: [],
    });

    assertProblem(
      await call(ts.base, 'POST', '/tenants', betaBody, asPrincipal('alice@acme')),
      403,
      'E_SUPERADMIN_REQUIRED',
    );
    assertProblem(
      await call(ts.base, 'GET', '/tenants', undefined, asPrincipal('bad principal!')),
      400,
      'E_VALIDATION_FAILED',
    );

    const all = await call(ts.base, 'GET', '/tenants');
    assert.equal(all.status, 200);
    assert.equal((resultsOf(all).tenants as unknown[]).length, 3);
    assert.equal(asRecord(asRecord(all.json).explain).via, 'node');
    const none = await call(ts.base, 'GET', '/tenants', undefined, asPrincipal('alice@acme'));
    assert.deepEqual(resultsOf(none).tenants, []);

    const readAcme = await call(ts.base, 'GET', '/tenants/acme');
    assert.equal(readAcme.status, 200);
    assert.equal(asRecord(resultsOf(readAcme).tenant).epoch, 1);
    assert.equal(asRecord(asRecord(readAcme.json).checks).authorizedBy, 'root@platform');
    assert.equal(asRecord(asRecord(readAcme.json).explain).via, 'tenancy');
    assertProblem(
      await call(ts.base, 'GET', '/tenants/acme', undefined, asPrincipal('alice@acme')),
      403,
      'E_AUTHZ_FORBIDDEN',
    );
    assertProblem(await call(ts.base, 'GET', '/tenants/ghost'), 404, 'E_TENANT_NOT_FOUND');
    assertProblem(await call(ts.base, 'GET', '/tenants/acme?x=1'), 400, 'E_VALIDATION_FAILED');
  } finally {
    await ts.close();
  }
});

test('tenant admins, roles, bindings and membership follow the access model', async () => {
  const ts = await start();
  try {
    await createAcme(ts);
    assertProblem(
      await call(ts.base, 'PUT', '/tenants/acme/admins/u-alice', undefined, asPrincipal('alice@acme')),
      403,
      'E_SUPERADMIN_REQUIRED',
    );
    assertProblem(
      await call(ts.base, 'PUT', '/tenants/ghost/admins/u-alice'),
      404,
      'E_TENANT_NOT_FOUND',
    );
    assertProblem(
      await call(ts.base, 'PUT', '/tenants/acme/admins/bad!'),
      400,
      'E_VALIDATION_FAILED',
    );

    const bound = await call(ts.base, 'PUT', '/tenants/acme/admins/u-alice');
    assert.equal(bound.status, 200);
    assert.deepEqual(resultsOf(bound), { bound: true, duplicate: false, epoch: 2 });
    assert.equal(asRecord(asRecord(bound.json).checks).epoch, 2);
    const boundRetry = await call(ts.base, 'PUT', '/tenants/acme/admins/u-alice');
    assert.equal(boundRetry.status, 200);
    assert.deepEqual(resultsOf(boundRetry), { bound: true, duplicate: true, epoch: 2 });
    assert.equal(asRecord(asRecord(boundRetry.json).checks).idempotentDuplicate, true);
    const bobBound = await call(ts.base, 'PUT', '/tenants/acme/admins/u-bob');
    assert.equal(asRecord(asRecord(bobBound.json).checks).epoch, 3);

    assert.deepEqual(
      (resultsOf(await call(ts.base, 'GET', '/tenants', undefined, asPrincipal('u-alice'))).tenants as unknown[])
        .map((item) => asRecord(item).tenantId),
      ['acme'],
    );
    const aliceRead = await call(ts.base, 'GET', '/tenants/acme', undefined, asPrincipal('u-alice'));
    assert.equal(aliceRead.status, 200);
    assert.equal(asRecord(asRecord(aliceRead.json).checks).authorizedBy, 'u-alice');

    assertProblem(
      await call(ts.base, 'DELETE', '/tenants/acme/admins/u-bob', undefined, asPrincipal('u-alice')),
      403,
      'E_SUPERADMIN_REQUIRED',
    );
    assertProblem(await call(ts.base, 'DELETE', '/tenants/acme/admins/u-nobody'), 404, 'E_ADMIN_NOT_FOUND');
    assertProblem(await call(ts.base, 'DELETE', '/tenants/acme/admins/bad!'), 400, 'E_VALIDATION_FAILED');
    const revokedBob = await call(ts.base, 'DELETE', '/tenants/acme/admins/u-bob');
    assert.equal(revokedBob.status, 200);
    assert.deepEqual(resultsOf(revokedBob), { lastAdminRevoked: false, epoch: 4 });

    const roles = await call(ts.base, 'GET', '/tenants/acme/roles', undefined, asPrincipal('u-alice'));
    assert.equal(roles.status, 200);
    const roleList = resultsOf(roles).roles as Record<string, unknown>[];
    assert.deepEqual(
      roleList.map((role) => [role.roleId, role.reserved]),
      [
        ['tenant-admin', true],
        ['member', true],
      ],
    );
    assertProblem(
      await call(ts.base, 'GET', '/tenants/acme/roles', undefined, asPrincipal('carol@x')),
      403,
      'E_AUTHZ_FORBIDDEN',
    );
    const memberRole = await call(
      ts.base,
      'GET',
      '/tenants/acme/roles/member',
      undefined,
      asPrincipal('u-alice'),
    );
    assert.equal(memberRole.status, 200);
    assert.equal(asRecord(resultsOf(memberRole).role).reserved, true);
    assertProblem(
      await call(ts.base, 'GET', '/tenants/acme/roles/missing', undefined, asPrincipal('u-alice')),
      404,
      'E_ROLE_NOT_FOUND',
    );
    assertProblem(
      await call(ts.base, 'GET', '/tenants/acme/roles/Bad', undefined, asPrincipal('u-alice')),
      400,
      'E_VALIDATION_FAILED',
    );

    const analystBody = {
      operations: ['novadb.table:read', 'novadb.query:execute'],
      attributes: {
        clearance: 'internal',
        level: 1,
        active: true,
        list: ['a'],
        inner: { x: null },
      },
    };
    assertProblem(
      await call(ts.base, 'PUT', '/tenants/acme/roles/analyst', analystBody, asPrincipal('u-bob')),
      403,
      'E_TENANT_ADMIN_ONLY',
    );
    const defined = await call(
      ts.base,
      'PUT',
      '/tenants/acme/roles/analyst',
      analystBody,
      asPrincipal('u-alice'),
    );
    assert.equal(defined.status, 200);
    const definedRole = asRecord(resultsOf(defined).role);
    assert.equal(definedRole.roleId, 'analyst');
    assert.equal(definedRole.reserved, false);
    assert.equal(definedRole.epoch, 5);
    assert.equal(resultsOf(defined).replaced, false);
    assert.deepEqual(definedRole.attributes, analystBody.attributes);
    const sameRole = await call(
      ts.base,
      'PUT',
      '/tenants/acme/roles/analyst',
      analystBody,
      asPrincipal('u-alice'),
    );
    assert.equal(resultsOf(sameRole).replaced, false);
    assert.equal(asRecord(asRecord(sameRole.json).checks).idempotentDuplicate, true);
    assert.equal(asRecord(asRecord(sameRole.json).checks).epoch, 5);
    const replacedRole = await call(
      ts.base,
      'PUT',
      '/tenants/acme/roles/analyst',
      { operations: [...analystBody.operations, 'novadb.view:read'] },
      asPrincipal('u-alice'),
    );
    assert.equal(resultsOf(replacedRole).replaced, true);
    assert.equal(asRecord(asRecord(replacedRole.json).checks).epoch, 6);
    assertProblem(
      await call(
        ts.base,
        'PUT',
        '/tenants/acme/roles/tenant-admin',
        { operations: ['novadb.table:read'] },
        asPrincipal('u-alice'),
      ),
      409,
      'E_ROLE_RESERVED',
    );

    const invalidBindings: readonly unknown[] = [
      undefined,
      [],
      { effect: 'MAYBE' },
      { selector: 'x' },
      { selector: { foo: 1 } },
      { selector: {} },
      { selector: { type: 5 } },
      { selector: { type: 'BAD TYPE' } },
      { selector: { resource: 5 } },
    ];
    for (const body of invalidBindings) {
      assertProblem(
        await call(
          ts.base,
          'PUT',
          '/tenants/acme/bindings/u-anna/analyst',
          body,
          asPrincipal('u-alice'),
        ),
        400,
        'E_VALIDATION_FAILED',
      );
    }
    assertProblem(
      await call(ts.base, 'PUT', '/tenants/acme/bindings/u-anna/analyst', {}, asPrincipal('u-bob')),
      403,
      'E_TENANT_ADMIN_ONLY',
    );
    assertProblem(
      await call(ts.base, 'PUT', '/tenants/acme/bindings/u-anna/missing', {}, asPrincipal('u-alice')),
      404,
      'E_ROLE_NOT_FOUND',
    );
    assertProblem(
      await call(ts.base, 'PUT', '/tenants/acme/bindings/bad!/analyst', {}, asPrincipal('u-alice')),
      400,
      'E_VALIDATION_FAILED',
    );

    const grant1 = await call(ts.base, 'PUT', '/tenants/acme/bindings/u-anna/analyst', {}, asPrincipal('u-alice'));
    assert.equal(grant1.status, 200);
    const grant1Results = resultsOf(grant1);
    assert.equal(grant1Results.bound, true);
    assert.equal(grant1Results.duplicate, false);
    assert.equal(grant1Results.effect, 'ALLOW');
    const bindingId = String(grant1Results.bindingId);
    assert.match(bindingId, /^bind-[0-9a-f]{16}$/);
    assert.equal(asRecord(asRecord(grant1.json).checks).epoch, 7);
    const grant1Retry = await call(ts.base, 'PUT', '/tenants/acme/bindings/u-anna/analyst', {}, asPrincipal('u-alice'));
    assert.equal(asRecord(asRecord(grant1Retry.json).checks).idempotentDuplicate, true);
    assert.equal(resultsOf(grant1Retry).duplicate, true);
    assert.equal(resultsOf(grant1Retry).effect, 'ALLOW');
    assert.equal(asRecord(asRecord(grant1Retry.json).checks).epoch, 7);

    const deny = await call(
      ts.base,
      'PUT',
      '/tenants/acme/bindings/u-anna/analyst',
      {
        effect: 'DENY',
        selector: { type: 'novadb.table', resource: { eq: ['resource.classification', 'public'] } },
      },
      asPrincipal('u-alice'),
    );
    assert.equal(deny.status, 200);
    assert.equal(resultsOf(deny).effect, 'DENY');
    assert.notEqual(resultsOf(deny).bindingId, bindingId);
    assert.equal(asRecord(asRecord(deny.json).checks).epoch, 8);

    assert.deepEqual(
      (resultsOf(await call(ts.base, 'GET', '/tenants', undefined, asPrincipal('u-anna'))).tenants as unknown[])
        .map((item) => asRecord(item).tenantId),
      ['acme'],
    );
    assert.equal(
      (await call(ts.base, 'GET', '/tenants/acme', undefined, asPrincipal('u-anna'))).status,
      200,
    );
    assertProblem(
      await call(ts.base, 'PUT', '/tenants/acme/roles/x', { operations: ['novadb.table:read'] }, asPrincipal('u-anna')),
      403,
      'E_TENANT_ADMIN_ONLY',
    );
    assert.equal(
      (await call(ts.base, 'GET', '/tenants/acme/quotas', undefined, asPrincipal('u-anna'))).status,
      200,
    );

    assertProblem(
      await call(ts.base, 'DELETE', '/tenants/acme/bindings/u-anna/analyst?x=1', undefined, asPrincipal('u-alice')),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'DELETE', '/tenants/acme/bindings/u-anna/analyst', undefined, asPrincipal('u-bob')),
      403,
      'E_TENANT_ADMIN_ONLY',
    );
    const revokeAll = await call(
      ts.base,
      'DELETE',
      '/tenants/acme/bindings/u-anna/analyst',
      undefined,
      asPrincipal('u-alice'),
    );
    assert.equal(revokeAll.status, 200);
    assert.deepEqual(resultsOf(revokeAll), { revoked: 2, lastAdminRevoked: false });
    assertProblem(
      await call(
        ts.base,
        'DELETE',
        '/tenants/acme/bindings/u-anna/analyst',
        undefined,
        asPrincipal('u-alice'),
      ),
      404,
      'E_BINDING_NOT_FOUND',
    );

    const scoped = await call(
      ts.base,
      'PUT',
      '/tenants/acme/bindings/u-anna/analyst',
      { selector: { type: 'novadb.table' } },
      asPrincipal('u-alice'),
    );
    const scopedId = String(resultsOf(scoped).bindingId);
    await call(ts.base, 'PUT', '/tenants/acme/bindings/u-anna/analyst', {}, asPrincipal('u-alice'));
    assertProblem(
      await call(
        ts.base,
        'DELETE',
        '/tenants/acme/bindings/u-anna/analyst?bindingId=bind-0000000000000000',
        undefined,
        asPrincipal('u-alice'),
      ),
      404,
      'E_BINDING_NOT_FOUND',
    );
    const revokeOne = await call(
      ts.base,
      'DELETE',
      `/tenants/acme/bindings/u-anna/analyst?bindingId=${scopedId}`,
      undefined,
      asPrincipal('u-alice'),
    );
    assert.equal(resultsOf(revokeOne).revoked, 1);

    const temp = await call(
      ts.base,
      'PUT',
      '/tenants/acme/roles/temp',
      { operations: ['novadb.table:read'] },
      asPrincipal('u-alice'),
    );
    assert.equal(temp.status, 200);
    await call(ts.base, 'PUT', '/tenants/acme/bindings/u-temp/temp', {}, asPrincipal('u-alice'));
    const deleteRole = await call(ts.base, 'DELETE', '/tenants/acme/roles/temp', undefined, asPrincipal('u-alice'));
    assert.equal(deleteRole.status, 200);
    assert.deepEqual(resultsOf(deleteRole).revokedBindings, 1);
    assertProblem(
      await call(ts.base, 'DELETE', '/tenants/acme/roles/temp', undefined, asPrincipal('u-alice')),
      404,
      'E_ROLE_NOT_FOUND',
    );
    assertProblem(
      await call(ts.base, 'DELETE', '/tenants/acme/roles/member', undefined, asPrincipal('u-alice')),
      409,
      'E_ROLE_RESERVED',
    );
    assertProblem(
      await call(ts.base, 'DELETE', '/tenants/acme/roles/Bad', undefined, asPrincipal('u-alice')),
      400,
      'E_VALIDATION_FAILED',
    );

    const revokeAlice = await call(ts.base, 'DELETE', '/tenants/acme/admins/u-alice');
    assert.equal(revokeAlice.status, 200);
    assert.deepEqual(resultsOf(revokeAlice), { lastAdminRevoked: true, epoch: 16 });
    assertProblem(
      await call(ts.base, 'GET', '/tenants/acme', undefined, asPrincipal('u-alice')),
      403,
      'E_AUTHZ_FORBIDDEN',
    );
  } finally {
    await ts.close();
  }
});

test('role validation enforces platform-only, catalog and ceiling boundaries', async () => {
  const ts = await start();
  try {
    const narrow = await call(ts.base, 'POST', '/tenants', {
      tenantId: 'narrow',
      displayName: 'Narrow',
      quota: { concurrency: 4, rows: 100, bytes: 1000 },
      ceiling: { operations: ['novadb.table:read'] },
    });
    assert.equal(narrow.status, 201);
    await createAcme(ts);
    assertProblem(
      await call(
        ts.base,
        'PUT',
        '/tenants/narrow/roles/wide',
        { operations: ['novadb.extension.llm:invoke'] },
      ),
      422,
      'E_CEILING_EXCEEDED',
    );
    assertProblem(
      await call(
        ts.base,
        'PUT',
        '/tenants/acme/roles/wide',
        { operations: ['novadb.tenant:admin.assign'] },
      ),
      403,
      'E_PLATFORM_ONLY',
    );
    assertProblem(
      await call(ts.base, 'PUT', '/tenants/acme/roles/wide', { operations: ['novadb.nope:do'] }),
      400,
      'E_OPERATION_UNKNOWN',
    );
    const badBodies: readonly unknown[] = [
      [],
      { operations: ['novadb.table:read'], extra: 1 },
      { operations: [] },
      { operations: 'x' },
      { operations: [1] },
      { operations: [''] },
      { operations: ['novadb.table:read'], attributes: 'x' },
    ];
    for (const body of badBodies) {
      assertProblem(await call(ts.base, 'PUT', '/tenants/acme/roles/checker', body), 400, 'E_VALIDATION_FAILED');
    }
    assertProblem(await call(ts.base, 'PUT', '/tenants/acme/roles/Bad', { operations: [] }), 400, 'E_VALIDATION_FAILED');
    const llm = await call(ts.base, 'PUT', '/tenants/acme/roles/llm', {
      operations: ['novadb.extension.llm:invoke'],
    });
    assert.equal(llm.status, 200);
    assert.deepEqual(asRecord(resultsOf(llm).role).operations, ['novadb.extension.llm:invoke']);
  } finally {
    await ts.close();
  }
});

test('quotas declare subtrees bounded by the tenant root', async () => {
  const ts = await start();
  try {
    await createAcme(ts);
    await call(ts.base, 'PUT', '/tenants/acme/admins/u-alice');
    const alice = asPrincipal('u-alice');

    const initial = await call(ts.base, 'GET', '/tenants/acme/quotas', undefined, alice);
    assert.equal(initial.status, 200);
    const initialQuotas = resultsOf(initial).quotas as Record<string, unknown>[];
    assert.equal(initialQuotas.length, 1);
    assert.deepEqual(initialQuotas[0], { scope: 'acme', limits: QUOTA, epoch: 2 });
    assertProblem(
      await call(ts.base, 'GET', '/tenants/acme/quotas', undefined, asPrincipal('outsider')),
      403,
      'E_AUTHZ_FORBIDDEN',
    );

    const badBodies: readonly unknown[] = [
      [],
      [],
      { limits: { concurrency: 4, rows: 5000, bytes: 10485760 }, extra: 1 },
      {},
      { limits: { concurrency: 0, rows: 1, bytes: 1 } },
    ];
    for (const body of badBodies) {
      assertProblem(
        await call(ts.base, 'PUT', '/tenants/acme/quotas/reporting.daily', body, alice),
        400,
        'E_VALIDATION_FAILED',
      );
    }
    assertProblem(
      await call(
        ts.base,
        'PUT',
        '/tenants/acme/quotas/reporting.daily',
        { limits: { concurrency: 4, rows: 5000, bytes: 10485760 } },
        asPrincipal('outsider'),
      ),
      403,
      'E_TENANT_ADMIN_ONLY',
    );
    assertProblem(
      await call(
        ts.base,
        'PUT',
        '/tenants/acme/quotas/BAD%20SCOPE',
        { limits: { concurrency: 1, rows: 1, bytes: 1 } },
        alice,
      ),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(
        ts.base,
        'PUT',
        '/tenants/acme/quotas/bad..scope',
        { limits: { concurrency: 1, rows: 1, bytes: 1 } },
        alice,
      ),
      400,
      'E_VALIDATION_FAILED',
    );

    const declared = await call(
      ts.base,
      'PUT',
      '/tenants/acme/quotas/reporting.daily',
      { limits: { concurrency: 4, rows: 5000, bytes: 10485760 } },
      alice,
    );
    assert.equal(declared.status, 200);
    assert.deepEqual(resultsOf(declared), {
      scope: 'acme/reporting/daily',
      limits: { concurrency: 4, rows: 5000, bytes: 10485760 },
    });
    assert.equal(asRecord(asRecord(declared.json).checks).epoch, 3);
    const listed = await call(ts.base, 'GET', '/tenants/acme/quotas', undefined, alice);
    const quotas = resultsOf(listed).quotas as Record<string, unknown>[];
    assert.equal(quotas.length, 2);
    assert.equal(quotas[1]!.scope, 'acme/reporting/daily');

    assertProblem(
      await call(
        ts.base,
        'PUT',
        '/tenants/acme/quotas/greedy',
        { limits: { concurrency: 1, rows: 500000, bytes: 1024 } },
        alice,
      ),
      422,
      'E_QUOTA_CEILING',
    );
    const atRoot = await call(
      ts.base,
      'PUT',
      '/tenants/acme/quotas/root',
      { limits: QUOTA },
      alice,
    );
    assert.equal(atRoot.status, 200);
    const overwritten = await call(
      ts.base,
      'PUT',
      '/tenants/acme/quotas/reporting.daily',
      { limits: { concurrency: 2, rows: 1000, bytes: 1024 } },
      alice,
    );
    assert.equal(overwritten.status, 200);
  } finally {
    await ts.close();
  }
});

test('support grants require a tenant admin approver and revoke idempotently', async () => {
  const ts = await start();
  try {
    await createAcme(ts);
    await call(ts.base, 'PUT', '/tenants/acme/admins/u-alice');
    const validGrant = {
      operations: ['novadb.table:read'],
      ttlSeconds: 600,
      reason: 'ticket 4711: disputed row',
      approverId: 'u-alice',
    };
    assertProblem(
      await call(ts.base, 'POST', '/tenants/acme/support-grants', validGrant, asPrincipal('u-alice')),
      403,
      'E_SUPERADMIN_REQUIRED',
    );
    const badBodies: readonly unknown[] = [
      [],
      { ...validGrant, extra: 1 },
      { ...validGrant, operations: [] },
      { ...validGrant, operations: [1] },
      { ...validGrant, operations: [''] },
      { ...validGrant, ttlSeconds: 0 },
      { ...validGrant, ttlSeconds: 3601 },
      { ...validGrant, ttlSeconds: 'x' },
      { ...validGrant, reason: '' },
      { ...validGrant, reason: '   ' },
      { ...validGrant, reason: 'x'.repeat(513) },
      { ...validGrant, approverId: 'bad!' },
      { ...validGrant, approverId: 5 },
    ];
    for (const body of badBodies) {
      assertProblem(await call(ts.base, 'POST', '/tenants/acme/support-grants', body), 400, 'E_VALIDATION_FAILED');
    }
    assertProblem(
      await call(ts.base, 'POST', '/tenants/acme/support-grants', {
        ...validGrant,
        operations: ['novadb.tenant:create'],
      }),
      403,
      'E_PLATFORM_ONLY',
    );
    assertProblem(
      await call(ts.base, 'POST', '/tenants/acme/support-grants', {
        ...validGrant,
        operations: ['novadb.nope:do'],
      }),
      400,
      'E_OPERATION_UNKNOWN',
    );
    assertProblem(
      await call(ts.base, 'POST', '/tenants/acme/support-grants', {
        ...validGrant,
        approverId: 'u-nobody',
      }),
      422,
      'E_APPROVER_NOT_ADMIN',
    );

    const before = Date.now();
    const grant = await call(ts.base, 'POST', '/tenants/acme/support-grants', validGrant);
    assert.equal(grant.status, 200);
    const grantRecord = asRecord(resultsOf(grant).grant);
    assert.equal(grantRecord.grantId, 'sg-0001');
    assert.equal(grantRecord.tenantId, 'acme');
    assert.equal(grantRecord.status, 'ACTIVE');
    assert.equal(grantRecord.approvedBy, 'root@platform');
    assert.equal(grantRecord.createdAtEpoch, 3);
    assert.ok(Number(grantRecord.expiresAtMs) >= before + 600000);
    assert.equal(asRecord(asRecord(grant.json).checks).epoch, 3);
    const second = await call(ts.base, 'POST', '/tenants/acme/support-grants', {
      ...validGrant,
      operations: ['novadb.query:execute'],
      ttlSeconds: 60,
    });
    assert.equal(asRecord(resultsOf(second).grant).grantId, 'sg-0002');

    assertProblem(
      await call(ts.base, 'DELETE', '/tenants/acme/support-grants/sg-0001', undefined, asPrincipal('u-alice')),
      403,
      'E_SUPERADMIN_REQUIRED',
    );
    const revoked = await call(ts.base, 'DELETE', '/tenants/acme/support-grants/sg-0001');
    assert.equal(revoked.status, 200);
    assert.equal(asRecord(resultsOf(revoked).grant).status, 'REVOKED');
    const revokeRetry = await call(ts.base, 'DELETE', '/tenants/acme/support-grants/sg-0001');
    assert.equal(revokeRetry.status, 200);
    assert.equal(asRecord(asRecord(revokeRetry.json).checks).idempotentDuplicate, true);
    assertProblem(
      await call(ts.base, 'DELETE', '/tenants/acme/support-grants/sg-9999'),
      404,
      'E_SUPPORT_GRANT_NOT_FOUND',
    );
    const beta = await call(ts.base, 'POST', '/tenants', {
      tenantId: 'beta',
      displayName: 'Beta',
      quota: QUOTA,
    });
    assert.equal(beta.status, 201);
    assertProblem(
      await call(ts.base, 'DELETE', '/tenants/beta/support-grants/sg-0002'),
      404,
      'E_SUPPORT_GRANT_NOT_FOUND',
    );

    const narrow = await call(ts.base, 'POST', '/tenants', {
      tenantId: 'narrow',
      displayName: 'Narrow',
      quota: { concurrency: 1, rows: 10, bytes: 100 },
      ceiling: { operations: [] },
    });
    assert.equal(narrow.status, 201);
    await call(ts.base, 'PUT', '/tenants/narrow/admins/u-narrow');
    assertProblem(
      await call(ts.base, 'POST', '/tenants/narrow/support-grants', {
        ...validGrant,
        approverId: 'u-narrow',
      }),
      422,
      'E_CEILING_EXCEEDED',
    );
  } finally {
    await ts.close();
  }
});

test('tenant lifecycle transitions gate data-plane routes and tombstone deletion', async () => {
  const ts = await start();
  try {
    await createAcme(ts);
    await call(ts.base, 'PUT', '/tenants/acme/admins/u-alice');
    const capped = await call(ts.base, 'POST', '/tenants', {
      tenantId: 'capped',
      displayName: 'Capped',
      quota: { concurrency: 4, rows: 100, bytes: 1000 },
      ceiling: { rows: 100 },
    });
    assert.equal(capped.status, 201);

    const badPatches: readonly unknown[] = [
      [],
      { extra: 1 },
      {},
      { state: 'ZOMBIE' },
      { state: 5 },
      { quota: { concurrency: 0, rows: 1, bytes: 1 } },
      { state: 'SUSPENDED', receipt: 'x' },
      { state: 'SUSPENDED', receipt: { foo: 1 } },
      { state: 'SUSPENDED', receipt: { tenantId: 'BAD', objects: 1, digest: 'x' } },
      { state: 'SUSPENDED', receipt: { tenantId: 'acme', objects: -1, digest: 'x' } },
      { state: 'SUSPENDED', receipt: { tenantId: 'acme', objects: 1.5, digest: 'x' } },
      { state: 'SUSPENDED', receipt: { tenantId: 'acme', objects: 1, digest: '' } },
      { state: 'SUSPENDED', receipt: { tenantId: 'acme', objects: 1, digest: 5 } },
      { state: 'SUSPENDED', receipt: { tenantId: 'acme', objects: 1, digest: 'sha256:x' } },
    ];
    for (const body of badPatches) {
      assertProblem(await call(ts.base, 'PATCH', '/tenants/acme', body), 400, 'E_VALIDATION_FAILED');
    }
    assertProblem(
      await call(ts.base, 'PATCH', '/tenants/acme', { state: 'SUSPENDED' }, asPrincipal('u-alice')),
      403,
      'E_SUPERADMIN_REQUIRED',
    );
    assertProblem(
      await call(ts.base, 'PATCH', '/tenants/acme', { state: 'ACTIVE' }),
      409,
      'E_INVALID_TRANSITION',
    );
    assertProblem(
      await call(ts.base, 'PATCH', '/tenants/acme', { state: 'DELETED' }),
      409,
      'E_INVALID_TRANSITION',
    );
    assertProblem(
      await call(ts.base, 'PATCH', '/tenants/capped', {
        quota: { concurrency: 4, rows: 200, bytes: 1000 },
      }),
      422,
      'E_CEILING_EXCEEDED',
    );
    const quotaPatched = await call(ts.base, 'PATCH', '/tenants/capped', {
      quota: { concurrency: 4, rows: 50, bytes: 1000 },
    });
    assert.equal(quotaPatched.status, 200);
    assert.equal(asRecord(asRecord(resultsOf(quotaPatched).tenant).quota).rows, 50);

    const suspended = await call(ts.base, 'PATCH', '/tenants/acme', { state: 'SUSPENDED' });
    assert.equal(suspended.status, 200);
    const suspendedTenant = asRecord(resultsOf(suspended).tenant);
    assert.equal(suspendedTenant.state, 'SUSPENDED');
    assert.equal(suspendedTenant.epoch, 5);
    assertProblem(
      await call(ts.base, 'GET', '/tables', undefined, { 'X-Nova-Tenant': 'acme' }),
      403,
      'E_TENANT_SUSPENDED',
    );
    assertProblem(
      await call(ts.base, 'GET', '/manifests', undefined, { 'X-Nova-Tenant': 'acme' }),
      403,
      'E_TENANT_SUSPENDED',
    );
    assert.equal((await call(ts.base, 'GET', '/tenants/acme')).status, 200);

    const archiving = await call(ts.base, 'PATCH', '/tenants/acme', { state: 'ARCHIVING' });
    assert.equal(archiving.status, 200);
    assertProblem(
      await call(ts.base, 'GET', '/tables', undefined, { 'X-Nova-Tenant': 'acme' }),
      403,
      'E_TENANT_SUSPENDED',
    );
    assertProblem(
      await call(ts.base, 'PATCH', '/tenants/acme', { state: 'SUSPENDED' }),
      409,
      'E_INVALID_TRANSITION',
    );
    assertProblem(
      await call(ts.base, 'PATCH', '/tenants/acme', { state: 'DELETED' }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'PATCH', '/tenants/acme', {
        state: 'DELETED',
        receipt: { tenantId: 'other', objects: 1, digest: 'sha256:x' },
      }),
      400,
      'E_VALIDATION_FAILED',
    );
    const deleted = await call(ts.base, 'PATCH', '/tenants/acme', {
      state: 'DELETED',
      receipt: { tenantId: 'acme', objects: 42, digest: 'sha256:9f2c' },
    });
    assert.equal(deleted.status, 200);
    const deletedTenant = asRecord(resultsOf(deleted).tenant);
    assert.equal(deletedTenant.state, 'DELETED');
    assert.deepEqual(deletedTenant.erasureReceipt, {
      tenantId: 'acme',
      objects: 42,
      digest: 'sha256:9f2c',
    });
    assertProblem(
      await call(ts.base, 'GET', '/tables', undefined, { 'X-Nova-Tenant': 'acme' }),
      409,
      'E_TENANT_TOMBSTONED',
    );
    assertProblem(
      await call(ts.base, 'PATCH', '/tenants/acme', { state: 'ACTIVE' }),
      409,
      'E_TENANT_TOMBSTONED',
    );
    assertProblem(
      await call(ts.base, 'PATCH', '/tenants/acme', { quota: QUOTA }),
      409,
      'E_TENANT_TOMBSTONED',
    );
    assertProblem(
      await call(ts.base, 'PUT', '/tenants/acme/admins/u-new'),
      409,
      'E_TENANT_TOMBSTONED',
    );
    assertProblem(
      await call(ts.base, 'DELETE', '/tenants/acme/admins/u-alice'),
      409,
      'E_TENANT_TOMBSTONED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/tenants/acme/support-grants', { operations: ['novadb.table:read'] }),
      409,
      'E_TENANT_TOMBSTONED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/tenants', {
        tenantId: 'acme',
        displayName: 'Acme Again',
        quota: QUOTA,
      }),
      409,
      'E_TENANT_TOMBSTONED',
    );
    const readDeleted = await call(ts.base, 'GET', '/tenants/acme');
    assert.deepEqual(asRecord(resultsOf(readDeleted).tenant).erasureReceipt, {
      tenantId: 'acme',
      objects: 42,
      digest: 'sha256:9f2c',
    });

    const revive = await call(ts.base, 'POST', '/tenants', {
      tenantId: 'revive',
      displayName: 'Revive',
      quota: QUOTA,
    });
    assert.equal(revive.status, 201);
    await call(ts.base, 'PATCH', '/tenants/revive', { state: 'SUSPENDED' });
    assertProblem(
      await call(ts.base, 'GET', '/tables', undefined, { 'X-Nova-Tenant': 'revive' }),
      403,
      'E_TENANT_SUSPENDED',
    );
    await call(ts.base, 'PATCH', '/tenants/revive', { state: 'ACTIVE' });
    assert.equal(
      (await call(ts.base, 'GET', '/tables', undefined, { 'X-Nova-Tenant': 'revive' })).status,
      200,
    );

    const arch2 = await call(ts.base, 'POST', '/tenants', {
      tenantId: 'arch2',
      displayName: 'Arch',
      quota: QUOTA,
    });
    assert.equal(arch2.status, 201);
    await call(ts.base, 'PATCH', '/tenants/arch2', { state: 'SUSPENDED' });
    await call(ts.base, 'PATCH', '/tenants/arch2', { state: 'ARCHIVING' });
    const archDeleted = await call(ts.base, 'PATCH', '/tenants/arch2', {
      state: 'DELETED',
      receipt: { tenantId: 'arch2', objects: 0, digest: 'sha256:empty' },
    });
    assert.equal(archDeleted.status, 200);
  } finally {
    await ts.close();
  }
});

test('audit chains are hash-linked per writer and refuse cross-writer escape', async () => {
  const ts = await start();
  try {
    await createAcme(ts);
    await call(ts.base, 'PUT', '/tenants/acme/admins/u-alice');
    await call(ts.base, 'PUT', '/tenants/acme/roles/analyst', {
      operations: ['novadb.table:read'],
    });
    await call(ts.base, 'PUT', '/tenants/acme/bindings/u-anna/analyst', {});
    await call(ts.base, 'PUT', '/tenants/acme/quotas/reporting.daily', {
      limits: { concurrency: 2, rows: 100, bytes: 1024 },
    });
    await call(ts.base, 'POST', '/tenants/acme/support-grants', {
      operations: ['novadb.table:read'],
      ttlSeconds: 60,
      reason: 'audit check',
      approverId: 'u-alice',
    });
    const alice = asPrincipal('u-alice');

    const audit = await call(ts.base, 'GET', '/tenants/acme/audit', undefined, alice);
    assert.equal(audit.status, 200);
    const auditResults = resultsOf(audit);
    assert.equal(auditResults.writer, 'tenant/acme');
    const entries = auditResults.entries as Record<string, unknown>[];
    assert.deepEqual(
      entries.map((entry) => entry.operation),
      ['tenant.create', 'admin.bind', 'role.define', 'binding.grant', 'quota.declare', 'grant.create'],
    );
    let previous = ZERO_HASH;
    entries.forEach((entry, index) => {
      const chain = asRecord(entry.chain);
      assert.equal(entry.id, `evt-tenant-acme-${String(index + 1).padStart(5, '0')}`);
      assert.equal(entry.tenant, 'acme');
      assert.equal(entry.atEpoch, index + 1);
      assert.equal(chain.writer, 'tenant/acme');
      assert.equal(chain.seq, index + 1);
      assert.equal(chain.prev, previous);
      const expected = createHash('sha256')
        .update(
          `${previous}\n${canonicalJson({
            operation: entry.operation,
            tenant: 'acme',
            atEpoch: index + 1,
          })}`,
          'utf8',
        )
        .digest('hex');
      assert.equal(chain.hash, expected);
      previous = String(chain.hash);
    });

    const explicit = await call(ts.base, 'GET', '/tenants/acme/audit?writer=tenant', undefined, alice);
    assert.equal(explicit.status, 200);
    assert.deepEqual(resultsOf(explicit).entries, entries);
    assertProblem(
      await call(ts.base, 'GET', '/tenants/acme/audit?writer=platform', undefined, alice),
      403,
      'E_AUDIT_WRITER_ESCAPE',
    );
    const platform = await call(ts.base, 'GET', '/tenants/acme/audit?writer=platform');
    assert.equal(platform.status, 200);
    const platformResults = resultsOf(platform);
    assert.equal(platformResults.writer, 'platform');
    const platformEntries = platformResults.entries as Record<string, unknown>[];
    assert.deepEqual(
      platformEntries.map((entry) => entry.operation),
      ['tenant.create', 'admin.bind', 'grant.create'],
    );
    assert.equal(
      platformEntries.every((entry) => asRecord(entry.chain).writer === 'platform'),
      true,
    );
    assert.equal(asRecord(asRecord(platformEntries[0]).chain).prev, ZERO_HASH);
    assertProblem(
      await call(ts.base, 'GET', '/tenants/acme/audit?writer=bogus', undefined, alice),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'GET', '/tenants/acme/audit?x=1', undefined, alice),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'GET', '/tenants/acme/audit', undefined, asPrincipal('carol@x')),
      403,
      'E_AUTHZ_FORBIDDEN',
    );
  } finally {
    await ts.close();
  }
});

test('bearer tokens bind principals and tenant state survives WAL replay', async () => {
  const bearer = await start({
    auth: { mode: 'bearer', tokens: ['root-secret', 'alice@acme:alice-secret'] },
  });
  try {
    assertProblem(await call(bearer.base, 'GET', '/tenants'), 401, 'E_UNAUTHORIZED');
    assertProblem(
      await call(bearer.base, 'GET', '/tenants', undefined, { authorization: 'Bearer nope' }),
      401,
      'E_UNAUTHORIZED',
    );
    assertProblem(
      await call(bearer.base, 'GET', '/tenants', undefined, { authorization: 'Basic cm9vdA==' }),
      401,
      'E_UNAUTHORIZED',
    );
    const root = { authorization: 'Bearer root-secret' };
    const alice = { authorization: 'Bearer alice-secret' };
    const created = await call(
      bearer.base,
      'POST',
      '/tenants',
      { tenantId: 'acme', displayName: 'Acme', quota: QUOTA },
      root,
    );
    assert.equal(created.status, 201);
    const bound = await call(bearer.base, 'PUT', '/tenants/acme/admins/alice@acme', undefined, root);
    assert.equal(bound.status, 200);
    const role = await call(
      bearer.base,
      'PUT',
      '/tenants/acme/roles/analyst',
      { operations: ['novadb.table:read'] },
      alice,
    );
    assert.equal(role.status, 200);
    assertProblem(
      await call(
        bearer.base,
        'PUT',
        '/tenants/acme/roles/wide',
        { operations: ['novadb.tenant:admin.assign'] },
        alice,
      ),
      403,
      'E_PLATFORM_ONLY',
    );
    assertProblem(
      await call(
        bearer.base,
        'POST',
        '/tenants',
        { tenantId: 'beta', displayName: 'Beta', quota: QUOTA },
        alice,
      ),
      403,
      'E_SUPERADMIN_REQUIRED',
    );
  } finally {
    await bearer.close();
  }

  const dir = mkdtempSync(join(tmpdir(), 'novadb-replay-'));
  try {
    const first = await startOn(dir);
    await createAcme(first);
    await call(first.base, 'PUT', '/tenants/acme/admins/u-alice');
    await call(first.base, 'PUT', '/tenants/acme/roles/analyst', { operations: ['novadb.table:read'] });
    await call(first.base, 'PUT', '/tenants/acme/bindings/u-anna/analyst', {});
    await call(first.base, 'PUT', '/tenants/acme/quotas/reporting.daily', {
      limits: { concurrency: 2, rows: 100, bytes: 1024 },
    });
    await call(first.base, 'POST', '/tenants/acme/support-grants', {
      operations: ['novadb.table:read'],
      ttlSeconds: 60,
      reason: 'durable check',
      approverId: 'u-alice',
    });
    await call(first.base, 'POST', '/tables', { tableName: 'orders', key: { partitionKey: 'id' } });
    const epochBefore = first.server.engine.governanceEpoch;
    const manifestId = String(
      ((await call(first.base, 'GET', '/manifests')).json!.results as { manifests: { manifestId: string }[] })
        .manifests[0]!.manifestId,
    );
    const auditBefore = ((await call(first.base, 'GET', '/tenants/acme/audit')).json!.results as {
      entries: unknown[];
    }).entries.length;
    await first.close(false);

    const second = await startOn(dir);
    try {
      assert.equal(second.server.engine.governanceEpoch, epochBefore);
      const tenant = await call(second.base, 'GET', '/tenants/acme');
      assert.equal(tenant.status, 200);
      assert.equal(asRecord(resultsOf(tenant).tenant).epoch, 6);
      const roles = (resultsOf(
        await call(second.base, 'GET', '/tenants/acme/roles', undefined, asPrincipal('u-alice')),
      ).roles as Record<string, unknown>[]);
      assert.equal(roles.some((role) => role.roleId === 'analyst'), true);
      const quotas = (resultsOf(
        await call(second.base, 'GET', '/tenants/acme/quotas', undefined, asPrincipal('u-alice')),
      ).quotas as Record<string, unknown>[]);
      assert.equal(quotas.some((quota) => quota.scope === 'acme/reporting/daily'), true);
      const audit = await call(second.base, 'GET', '/tenants/acme/audit', undefined, asPrincipal('u-alice'));
      assert.equal((resultsOf(audit).entries as unknown[]).length, auditBefore);
      const manifest = await call(second.base, 'GET', `/manifests/${manifestId}`);
      assert.equal(manifest.status, 200);
      const revoked = await call(second.base, 'DELETE', '/tenants/acme/support-grants/sg-0001');
      assert.equal(revoked.status, 200);
      assert.equal(asRecord(resultsOf(revoked).grant).status, 'REVOKED');
      const annaRead = await call(second.base, 'GET', '/tenants/acme', undefined, asPrincipal('u-anna'));
      assert.equal(annaRead.status, 200);
      const deletedRole = await call(second.base, 'DELETE', '/tenants/acme/roles/analyst');
      assert.equal(deletedRole.status, 200);
      assert.equal(resultsOf(deletedRole).revokedBindings, 1);
      assertProblem(
        await call(second.base, 'GET', '/tenants/acme', undefined, asPrincipal('u-anna')),
        403,
        'E_AUTHZ_FORBIDDEN',
      );
    } finally {
      await second.close(false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('validation helpers reject non-JSON values and malformed identifiers', () => {
  assert.throws(() => assertJsonValue(Number.NaN, 'x'), /must be a finite number/);
  assert.throws(() => assertJsonValue(undefined, 'x'), /is not a JSON value/);
  assert.throws(() => parseRoleId(5), /roleId/);
  assert.throws(() => parsePrincipal(5), /principal/);
  assert.throws(() => parseTenantId(5), /tenantId/);
  for (const value of ['s', 1, true, null, [1, 'a'], { nested: { ok: true } }]) {
    assertJsonValue(value, 'value');
  }

  const dir = mkdtempSync(join(tmpdir(), 'novadb-wal-tenant-'));
  try {
    const options = {
      dataDir: dir,
      fsync: false,
      limits: { maxItemBytes: 1024, maxBatchItems: 10, defaultPageSize: 10, maxPageSize: 100 },
    };
    const engine = Engine.open(options);
    const epoch = engine.epoch;
    engine.close();
    const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')) as { epoch: string };
    assert.equal(meta.epoch, epoch);
    const record = {
      lsn: 1,
      epoch,
      mutations: [
        {
          type: 'PUT_ROLE',
          tenantId: 'ghost',
          role: { roleId: 'r', operations: [], attributes: {}, reserved: false, epoch: 1 },
        },
      ],
    };
    writeFileSync(join(dir, 'wal.log'), encodeFrame(record));
    assert.throws(() => Engine.open(options), /WAL mutation references unknown tenant ghost/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

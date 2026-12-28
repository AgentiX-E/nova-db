import type {
  BatchMutation,
  ClusterReadProof,
  ItemKey,
  JobRecord,
  JsonValue,
  TableDefinition,
  WriteCondition,
} from '@agentix-e/novadb-specs';
import {
  NovaError,
  Router,
  canonicalJson,
  chainDigest,
  isPlainObject,
  type CreateTableInput,
  type Engine,
  type IdempotencyContext,
  type OperationResult,
  type TenantMutationResult,
} from '@agentix-e/novadb-node';
import type { EngineForwardReply, EngineForwardRequest } from './protocol.ts';
import type { RaftGroup } from './raft.ts';

export interface EngineGatewayRoutePattern {
  readonly method: string;
  readonly pattern: string;
}

interface EngineRouteContext {
  readonly method: string;
  readonly path: string;
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
  readonly tenant: string;
  readonly principal: string;
  readonly idempotencyKey: string | undefined;
  readonly basePath: string;
}

interface ScanQueryFields {
  partitionValue?: string;
  sortFrom?: string;
  sortTo?: string;
  order?: 'asc' | 'desc';
  cursor?: string;
  limit?: number;
}

interface JobListQueryFields {
  state?: string;
  kind?: string;
  cursor?: string;
  limit?: number;
}

interface EngineWriteOutcome {
  readonly outcome: OperationResult<unknown> | TenantMutationResult;
  readonly status: number;
  readonly results: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  readonly readBarrier?: string;
  readonly finalize?: (engine: Engine) => {
    readonly via?: string;
    readonly extraChecks?: Readonly<Record<string, unknown>>;
  };
}

type EngineReadHandler = (
  engine: Engine,
  params: Readonly<Record<string, string>>,
  context: EngineRouteContext,
) => EngineForwardReply;

type EngineWriteHandler = (
  engine: Engine,
  params: Readonly<Record<string, string>>,
  context: EngineRouteContext,
) => EngineWriteOutcome;

type EngineRouteDefinition =
  | {
      readonly method: string;
      readonly pattern: string;
      readonly mode: 'read';
      readonly handler: EngineReadHandler;
    }
  | {
      readonly method: string;
      readonly pattern: string;
      readonly mode: 'write';
      readonly handler: EngineWriteHandler;
    };

type EngineRouteMatch =
  | {
      readonly kind: 'match';
      readonly definition: EngineRouteDefinition;
      readonly params: Readonly<Record<string, string>>;
    }
  | { readonly kind: 'method-not-allowed'; readonly allowed: readonly string[] }
  | { readonly kind: 'not-found' };

const TENANT_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const PRINCIPAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,47}$/;
const IF_MATCH_PATTERN = /^"?v?(\d+)"?$/;
const DEFAULT_PRINCIPAL = 'root@platform';
const NO_QUERY_KEYS: ReadonlySet<string> = new Set();
const LIST_QUERY_KEYS = new Set(['cursor', 'limit']);
const TABLE_QUERY_KEYS = new Set(['include']);
const ITEMS_QUERY_KEYS = new Set(['partitionValue', 'sortFrom', 'sortTo', 'order', 'cursor', 'limit']);
const ITEM_QUERY_KEYS = new Set(['sortKey']);
const JOBS_QUERY_KEYS = new Set(['cursor', 'limit', 'state', 'kind']);
const BINDING_DELETE_QUERY_KEYS = new Set(['bindingId']);
const AUDIT_QUERY_KEYS = new Set(['writer']);
const CONSISTENCY_LEVELS: readonly string[] = ['EVENTUAL', 'STRONG', 'READ_YOUR_WRITES'];

function headerValue(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  return headers[name];
}

function dataPlaneOperation(method: string, path: string): string | null {
  if (path === '/queries') return 'novadb.query:execute';
  if (path === '/views' || path.startsWith('/views/')) {
    return method === 'GET' ? 'novadb.view:read' : 'novadb.table:write';
  }
  if (
    path === '/tables' ||
    path.startsWith('/tables/') ||
    path === '/manifests' ||
    path.startsWith('/manifests/') ||
    path === '/jobs' ||
    path.startsWith('/jobs/') ||
    path === '/transactions'
  ) {
    return method === 'GET' ? 'novadb.table:read' : 'novadb.table:write';
  }
  return null;
}

/** Validate the tenant header, defaulting to the built-in default tenant. */
export function parseEngineTenant(value: string | undefined): string {
  if (value === undefined) return 'default';
  if (!TENANT_PATTERN.test(value)) {
    throw new NovaError('E_VALIDATION_FAILED', 'X-Nova-Tenant must match [a-z0-9][a-z0-9-]{0,31}');
  }
  return value;
}

/** Validate the principal header, defaulting to the platform superuser. */
export function parseEnginePrincipal(value: string | undefined): string {
  if (value === undefined) return DEFAULT_PRINCIPAL;
  if (!PRINCIPAL_PATTERN.test(value)) {
    throw new NovaError('E_VALIDATION_FAILED', 'X-Nova-Principal is malformed');
  }
  return value;
}

/** Parse an HTTP `If-Match` version tag such as `"v3"`. */
export function parseEngineIfMatch(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const match = IF_MATCH_PATTERN.exec(value.trim());
  if (match === null) {
    throw new NovaError('E_VALIDATION_FAILED', 'If-Match must carry a version such as "v3"');
  }
  return Number(match[1]);
}

/** Parse an HTTP `If-None-Match` create-only precondition. */
export function parseEngineIfNoneMatch(value: string | undefined): boolean {
  if (value === undefined) return false;
  if (value.trim() !== '*') {
    throw new NovaError('E_VALIDATION_FAILED', 'If-None-Match only accepts *');
  }
  return true;
}

function parseLimit(url: URL): number | undefined {
  const raw = url.searchParams.get('limit');
  if (raw === null) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new NovaError('E_VALIDATION_FAILED', 'limit must be a positive integer');
  }
  return Number(raw);
}

function queryValue(url: URL, name: string): string | undefined {
  const value = url.searchParams.get(name);
  return value === null ? undefined : value;
}

function checkQueryKeys(url: URL, allowed: ReadonlySet<string>): void {
  for (const name of url.searchParams.keys()) {
    if (!allowed.has(name)) {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${name} is not supported here`);
    }
  }
}

function rejectUnknownKeys(value: Record<string, unknown>, allowed: readonly string[], what: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `${what}.${key} is not a supported field`);
    }
  }
}

function requireObjectBody(body: unknown): Record<string, unknown> {
  if (!isPlainObject(body)) {
    throw new NovaError('E_VALIDATION_FAILED', 'request body must be a JSON object');
  }
  return body;
}

function requestDigest(method: string, path: string, search: string, body: unknown): string {
  return chainDigest(`${method}\n${path}\n${search}\n${canonicalJson(body)}`);
}

function idemContext(context: EngineRouteContext): IdempotencyContext | undefined {
  const key = context.idempotencyKey;
  if (key === undefined) return undefined;
  if (key.length === 0 || key.length > 128) {
    throw new NovaError('E_VALIDATION_FAILED', 'Idempotency-Key must be 1..128 characters');
  }
  return {
    scope: `tenant:${context.tenant}`,
    key,
    digest: requestDigest(context.method, context.path, context.url.search, context.body),
  };
}

/** Resolve an item key from the path plus the optional `sortKey` query parameter. */
export function engineItemPathKey(table: TableDefinition, pathKey: string, url: URL): ItemKey {
  const sortKey = url.searchParams.get('sortKey');
  if (table.key.sortKey !== undefined) {
    if (sortKey === null || sortKey.length === 0) {
      throw new NovaError('E_VALIDATION_FAILED', 'sortKey query parameter is required for this table');
    }
    return { partitionKey: pathKey, sortKey };
  }
  if (sortKey !== null) {
    throw new NovaError('E_VALIDATION_FAILED', 'this table has no sort key');
  }
  return { partitionKey: pathKey };
}

/** Validate the batch item mutation and condition payload of `POST /items`. */
export function parseEngineBatchBody(body: Record<string, unknown>): {
  readonly mutations: BatchMutation[];
  readonly conditions: WriteCondition[];
} {
  rejectUnknownKeys(body, ['items', 'conditions'], 'body');
  if (!Array.isArray(body.items)) {
    throw new NovaError('E_VALIDATION_FAILED', 'body.items must be a non-empty array');
  }
  const mutations: BatchMutation[] = body.items.map((raw, index) => {
    const item = requireObjectBody(raw);
    rejectUnknownKeys(item, ['key', 'op', 'value'], `items[${index}]`);
    const op = item.op ?? 'PUT';
    if (op !== 'PUT' && op !== 'DELETE') {
      throw new NovaError('E_VALIDATION_FAILED', `items[${index}].op must be PUT or DELETE`);
    }
    if (op === 'PUT') {
      if (!('value' in item)) {
        throw new NovaError('E_VALIDATION_FAILED', `items[${index}].value is required for PUT`);
      }
      return { op, key: item.key as ItemKey, value: item.value as JsonValue };
    }
    if ('value' in item) {
      throw new NovaError('E_VALIDATION_FAILED', `items[${index}].value must be absent for DELETE`);
    }
    return { op, key: item.key as ItemKey };
  });
  const rawConditions = body.conditions ?? [];
  if (!Array.isArray(rawConditions)) {
    throw new NovaError('E_VALIDATION_FAILED', 'body.conditions must be an array');
  }
  const conditions: WriteCondition[] = rawConditions.map((raw, index) => {
    const condition = requireObjectBody(raw);
    rejectUnknownKeys(condition, ['key', 'kind', 'version'], `conditions[${index}]`);
    const kind = condition.kind;
    if (kind !== 'NOT_EXISTS' && kind !== 'EXISTS' && kind !== 'VERSION_EQ') {
      throw new NovaError('E_VALIDATION_FAILED', `conditions[${index}].kind is not supported`);
    }
    return {
      key: condition.key as ItemKey,
      kind,
      ...(kind === 'VERSION_EQ' ? { version: condition.version as number } : {}),
    };
  });
  return { mutations, conditions };
}

function tableView(definition: TableDefinition, basePath: string): Record<string, unknown> {
  return {
    tableName: definition.name,
    state: 'ACTIVE',
    key: definition.key,
    indexes: definition.indexes,
    analyticsPolicy: definition.analyticsPolicy,
    createdAtLsn: definition.createdAtLsn,
    ...(definition.billingMode === undefined ? {} : { billingMode: definition.billingMode }),
    ...(definition.rcu === undefined ? {} : { rcu: definition.rcu }),
    ...(definition.wcu === undefined ? {} : { wcu: definition.wcu }),
    ...(definition.lifecycleRule === undefined ? {} : { lifecycleRule: definition.lifecycleRule }),
    ...(definition.archive === undefined ? {} : { archive: definition.archive }),
    links: { items: `${basePath}/tables/${definition.name}/items` },
  };
}

function reply(status: number, results: unknown, applied: number): EngineForwardReply {
  return { status, results, applied };
}

function withHeaders(
  replyBody: EngineForwardReply,
  headers: Readonly<Record<string, string>>,
): EngineForwardReply {
  return Object.keys(headers).length === 0 ? replyBody : { ...replyBody, headers };
}

function writeOutcome(
  outcome: OperationResult<unknown> | TenantMutationResult,
  status: number,
  results: unknown,
  headers?: Readonly<Record<string, string>>,
): EngineWriteOutcome {
  return {
    outcome,
    status,
    results,
    ...(headers === undefined ? {} : { headers }),
  };
}

function jobWrite(
  outcome: OperationResult<unknown> | TenantMutationResult,
  job: JobRecord,
  context: EngineRouteContext,
): EngineWriteOutcome {
  return writeOutcome(
    outcome,
    202,
    { jobId: job.jobId, state: job.state, kind: job.kind },
    { location: `${context.basePath}/jobs/${job.jobId}` },
  );
}

function tenancyChecks(
  engine: Engine,
  tenantId: string,
  actor: string,
  epoch: number,
): Readonly<Record<string, unknown>> {
  return {
    tenant: tenantId,
    epoch,
    authorizedBy: actor,
    chain: engine.auditHead(tenantId),
  };
}

function tenancyRead(
  engine: Engine,
  tenantId: string,
  context: EngineRouteContext,
  results: unknown,
  epoch: number,
): EngineForwardReply {
  return {
    status: 200,
    results,
    applied: epoch,
    via: 'tenancy',
    extraChecks: tenancyChecks(engine, tenantId, context.principal, epoch),
  };
}

function tenancyWrite(
  context: EngineRouteContext,
  tenantId: string,
  outcome: TenantMutationResult,
  status = 200,
): EngineWriteOutcome {
  return {
    outcome,
    status,
    results: outcome.results,
    finalize: (engine) => ({
      via: 'tenancy',
      extraChecks: tenancyChecks(engine, tenantId, context.principal, outcome.epoch),
    }),
  };
}

const DEFINITIONS: readonly EngineRouteDefinition[] = [
  {
    method: 'GET',
    pattern: '/tables',
    mode: 'read',
    handler: (engine, _params, context) => {
      checkQueryKeys(context.url, LIST_QUERY_KEYS);
      const list = engine.listTables(parseLimit(context.url), queryValue(context.url, 'cursor'), context.tenant);
      const headers: Record<string, string> = {};
      if (list.nextCursor !== null) {
        headers.link = `<${context.basePath}/tables?cursor=${encodeURIComponent(list.nextCursor)}>; rel="next"`;
      }
      return withHeaders(
        reply(200, { tables: list.tables, nextCursor: list.nextCursor }, engine.lsn),
        headers,
      );
    },
  },
  {
    method: 'GET',
    pattern: '/tables/:table',
    mode: 'read',
    handler: (engine, params, context) => {
      checkQueryKeys(context.url, TABLE_QUERY_KEYS);
      const include = context.url.searchParams.get('include');
      if (include !== null && include !== 'all') {
        throw new NovaError('E_VALIDATION_FAILED', "include must be 'all'");
      }
      const definition = engine.getTable(params['table'] as string, context.tenant);
      const table = tableView(definition, context.basePath);
      if (include === 'all') {
        table['diagnostics'] = engine.diagnostics(definition.name, context.tenant);
      }
      return reply(200, { table }, engine.lsn);
    },
  },
  {
    method: 'GET',
    pattern: '/tables/:table/diagnostics',
    mode: 'read',
    handler: (engine, params, context) =>
      reply(200, engine.diagnostics(params['table'] as string, context.tenant), engine.lsn),
  },
  {
    method: 'GET',
    pattern: '/tables/:table/items',
    mode: 'read',
    handler: (engine, params, context) => {
      checkQueryKeys(context.url, ITEMS_QUERY_KEYS);
      const order = context.url.searchParams.get('order');
      if (order !== null && order !== 'asc' && order !== 'desc') {
        throw new NovaError('E_VALIDATION_FAILED', "order must be 'asc' or 'desc'");
      }
      const query: ScanQueryFields = {};
      const partitionValue = context.url.searchParams.get('partitionValue');
      if (partitionValue !== null) query.partitionValue = partitionValue;
      const sortFrom = context.url.searchParams.get('sortFrom');
      if (sortFrom !== null) query.sortFrom = sortFrom;
      const sortTo = context.url.searchParams.get('sortTo');
      if (sortTo !== null) query.sortTo = sortTo;
      if (order !== null) query.order = order as 'asc' | 'desc';
      const cursor = context.url.searchParams.get('cursor');
      if (cursor !== null) query.cursor = cursor;
      const limit = parseLimit(context.url);
      if (limit !== undefined) query.limit = limit;
      const table = params['table'] as string;
      const scan = engine.scan(table, query, context.tenant);
      const headers: Record<string, string> = {};
      if (scan.nextCursor !== null) {
        const linkParams = new URLSearchParams(context.url.searchParams);
        linkParams.set('cursor', scan.nextCursor);
        headers.link = `<${context.basePath}/tables/${table}/items?${linkParams.toString()}>; rel="next"`;
      }
      return withHeaders(
        reply(200, { rows: scan.rows, nextCursor: scan.nextCursor }, scan.applied),
        headers,
      );
    },
  },
  {
    method: 'GET',
    pattern: '/tables/:table/items/:key',
    mode: 'read',
    handler: (engine, params, context) => {
      checkQueryKeys(context.url, ITEM_QUERY_KEYS);
      const tableName = params['table'] as string;
      const table = engine.getTable(tableName, context.tenant);
      const key = engineItemPathKey(table, params['key'] as string, context.url);
      const item = engine.getItem(tableName, key, context.tenant);
      if (item === null) {
        throw new NovaError('E_ITEM_NOT_FOUND', 'item does not exist');
      }
      return withHeaders(reply(200, { item }, engine.lsn), { etag: `"v${item.version}"` });
    },
  },
  {
    method: 'GET',
    pattern: '/views',
    mode: 'read',
    handler: (engine, _params, context) => {
      checkQueryKeys(context.url, LIST_QUERY_KEYS);
      const list = engine.listViews(parseLimit(context.url), queryValue(context.url, 'cursor'), context.tenant);
      const headers: Record<string, string> = {};
      if (list.nextCursor !== null) {
        headers.link = `<${context.basePath}/views?cursor=${encodeURIComponent(list.nextCursor)}>; rel="next"`;
      }
      return withHeaders(
        reply(
          200,
          {
            views: list.views.map((view) => ({
              name: view.name,
              lang: view.lang,
              state: 'ACTIVE',
              createdAtLsn: view.createdAtLsn,
            })),
            nextCursor: list.nextCursor,
          },
          engine.lsn,
        ),
        headers,
      );
    },
  },
  {
    method: 'GET',
    pattern: '/views/:name',
    mode: 'read',
    handler: (engine, params, context) => {
      checkQueryKeys(context.url, NO_QUERY_KEYS);
      const view = engine.getView(params['name'] as string, context.tenant);
      return reply(
        200,
        {
          view: {
            name: view.name,
            lang: view.lang,
            state: 'ACTIVE',
            declaration: view.declaration,
            digest: view.digest,
            createdAtLsn: view.createdAtLsn,
            usedBy: engine.viewUsage(view.name, context.tenant),
          },
        },
        engine.lsn,
      );
    },
  },
  {
    method: 'POST',
    pattern: '/queries',
    mode: 'read',
    handler: (engine, _params, context) => {
      checkQueryKeys(context.url, NO_QUERY_KEYS);
      const outcome = engine.query(context.body, context.tenant);
      return reply(200, outcome.results, outcome.applied);
    },
  },
  {
    method: 'POST',
    pattern: '/barriers',
    mode: 'read',
    handler: (engine, _params, context) => {
      checkQueryKeys(context.url, NO_QUERY_KEYS);
      let level: unknown;
      if (context.body !== undefined) {
        const body = requireObjectBody(context.body);
        rejectUnknownKeys(body, ['consistencyLevel'], 'body');
        level = body['consistencyLevel'];
      }
      const consistencyLevel = level === undefined ? 'STRONG' : level;
      if (typeof consistencyLevel !== 'string' || !CONSISTENCY_LEVELS.includes(consistencyLevel)) {
        throw new NovaError(
          'E_VALIDATION_FAILED',
          `consistencyLevel must be one of ${CONSISTENCY_LEVELS.join(', ')}`,
        );
      }
      const lsn = engine.lsn;
      return reply(
        201,
        {
          barrierId: `barrier-${lsn}`,
          readBarrier: 'READ_INDEX',
          consistencyLevel,
          lsn,
          epoch: engine.epoch,
        },
        lsn,
      );
    },
  },
  {
    method: 'GET',
    pattern: '/manifests',
    mode: 'read',
    handler: (engine, _params, context) => {
      checkQueryKeys(context.url, LIST_QUERY_KEYS);
      const page = engine.listManifests(parseLimit(context.url), queryValue(context.url, 'cursor'), context.tenant);
      const headers: Record<string, string> = {};
      if (page.nextCursor !== null) {
        headers.link = `<${context.basePath}/manifests?cursor=${encodeURIComponent(page.nextCursor)}>; rel="next"`;
      }
      return withHeaders(
        reply(200, { manifests: page.manifests, nextCursor: page.nextCursor }, engine.lsn),
        headers,
      );
    },
  },
  {
    method: 'GET',
    pattern: '/manifests/:id',
    mode: 'read',
    handler: (engine, params, context) => {
      checkQueryKeys(context.url, NO_QUERY_KEYS);
      return reply(
        200,
        { manifest: engine.getManifest(params['id'] as string, context.tenant) },
        engine.lsn,
      );
    },
  },
  {
    method: 'GET',
    pattern: '/jobs',
    mode: 'read',
    handler: (engine, _params, context) => {
      checkQueryKeys(context.url, JOBS_QUERY_KEYS);
      const query: JobListQueryFields = {};
      const state = context.url.searchParams.get('state');
      if (state !== null) query.state = state;
      const kind = context.url.searchParams.get('kind');
      if (kind !== null) query.kind = kind;
      const cursor = context.url.searchParams.get('cursor');
      if (cursor !== null) query.cursor = cursor;
      const limit = parseLimit(context.url);
      if (limit !== undefined) query.limit = limit;
      const list = engine.listJobs(query, context.tenant);
      const headers: Record<string, string> = {};
      if (list.nextCursor !== null) {
        const linkParams = new URLSearchParams(context.url.searchParams);
        linkParams.set('cursor', list.nextCursor);
        headers.link = `<${context.basePath}/jobs?${linkParams.toString()}>; rel="next"`;
      }
      return withHeaders(
        reply(200, { jobs: list.jobs, nextCursor: list.nextCursor }, engine.lsn),
        headers,
      );
    },
  },
  {
    method: 'GET',
    pattern: '/jobs/:jobId',
    mode: 'read',
    handler: (engine, params, context) => {
      checkQueryKeys(context.url, NO_QUERY_KEYS);
      return reply(
        200,
        { job: engine.getJob(params['jobId'] as string, context.tenant) },
        engine.lsn,
      );
    },
  },
  {
    method: 'GET',
    pattern: '/tenants',
    mode: 'read',
    handler: (engine, _params, context) => {
      checkQueryKeys(context.url, NO_QUERY_KEYS);
      return reply(200, { tenants: engine.listTenants(context.principal) }, engine.lsn);
    },
  },
  {
    method: 'GET',
    pattern: '/tenants/:tenant',
    mode: 'read',
    handler: (engine, params, context) => {
      checkQueryKeys(context.url, NO_QUERY_KEYS);
      const tenantId = params['tenant'] as string;
      const tenant = engine.getTenant(tenantId, context.principal);
      return tenancyRead(engine, tenantId, context, { tenant }, tenant.epoch);
    },
  },
  {
    method: 'GET',
    pattern: '/tenants/:tenant/roles',
    mode: 'read',
    handler: (engine, params, context) => {
      checkQueryKeys(context.url, NO_QUERY_KEYS);
      const tenantId = params['tenant'] as string;
      const page = engine.listRoles(tenantId, context.principal);
      return tenancyRead(engine, tenantId, context, { roles: page.roles }, page.epoch);
    },
  },
  {
    method: 'GET',
    pattern: '/tenants/:tenant/roles/:roleId',
    mode: 'read',
    handler: (engine, params, context) => {
      checkQueryKeys(context.url, NO_QUERY_KEYS);
      const tenantId = params['tenant'] as string;
      const page = engine.getRole(tenantId, params['roleId'], context.principal);
      return tenancyRead(engine, tenantId, context, { role: page.role }, page.epoch);
    },
  },
  {
    method: 'GET',
    pattern: '/tenants/:tenant/quotas',
    mode: 'read',
    handler: (engine, params, context) => {
      checkQueryKeys(context.url, NO_QUERY_KEYS);
      const tenantId = params['tenant'] as string;
      const page = engine.listQuotas(tenantId, context.principal);
      return tenancyRead(engine, tenantId, context, { quotas: page.quotas }, page.epoch);
    },
  },
  {
    method: 'GET',
    pattern: '/tenants/:tenant/audit',
    mode: 'read',
    handler: (engine, params, context) => {
      checkQueryKeys(context.url, AUDIT_QUERY_KEYS);
      const tenantId = params['tenant'] as string;
      const page = engine.getAudit(tenantId, queryValue(context.url, 'writer'), context.principal);
      return tenancyRead(
        engine,
        tenantId,
        context,
        { writer: page.writer, entries: page.entries },
        page.epoch,
      );
    },
  },
  {
    method: 'POST',
    pattern: '/tables',
    mode: 'write',
    handler: (engine, _params, context) => {
      const outcome = engine.createTableJob(context.body as CreateTableInput, context.tenant, idemContext(context));
      return jobWrite(outcome, outcome.result.job, context);
    },
  },
  {
    method: 'PATCH',
    pattern: '/tables/:table',
    mode: 'write',
    handler: (engine, params, context) => {
      checkQueryKeys(context.url, NO_QUERY_KEYS);
      const waitFor = isPlainObject(context.body) && context.body['waitFor'] === true;
      const outcome = engine.updateTable(
        params['table'] as string,
        context.body,
        context.tenant,
        idemContext(context),
      );
      const job = outcome.result.job;
      if (job === undefined) {
        return writeOutcome(outcome, 200, {
          table: tableView(outcome.result.table, context.basePath),
        });
      }
      if (waitFor) {
        return writeOutcome(outcome, 200, { job });
      }
      return jobWrite(outcome, job, context);
    },
  },
  {
    method: 'POST',
    pattern: '/tables/:table/items',
    mode: 'write',
    handler: (engine, params, context) => {
      const body = requireObjectBody(context.body);
      const { mutations, conditions } = parseEngineBatchBody(body);
      const outcome = engine.batchWrite(
        params['table'] as string,
        { mutations, conditions },
        idemContext(context),
        context.tenant,
      );
      return writeOutcome(outcome, 200, {
        committed: outcome.result.committed,
        entriesAdded: outcome.result.entriesAdded,
      });
    },
  },
  {
    method: 'PUT',
    pattern: '/tables/:table/items/:key',
    mode: 'write',
    handler: (engine, params, context) => {
      checkQueryKeys(context.url, ITEM_QUERY_KEYS);
      const tableName = params['table'] as string;
      const table = engine.getTable(tableName, context.tenant);
      const key = engineItemPathKey(table, params['key'] as string, context.url);
      if (context.body === undefined) {
        throw new NovaError('E_VALIDATION_FAILED', 'value is required');
      }
      const ifMatch = parseEngineIfMatch(headerValue(context.headers, 'if-match'));
      const ifNoneMatch = parseEngineIfNoneMatch(headerValue(context.headers, 'if-none-match'));
      const idem = idemContext(context);
      const outcome = engine.putItem(tableName, key, context.body as JsonValue, {
        ...(ifMatch === undefined ? {} : { ifMatch }),
        ifNoneMatch,
        ...(idem === undefined ? {} : { idem }),
        tenant: context.tenant,
      });
      return writeOutcome(
        outcome,
        200,
        { item: outcome.result.item },
        { etag: `"v${outcome.result.item.version}"` },
      );
    },
  },
  {
    method: 'PATCH',
    pattern: '/tables/:table/items/:key',
    mode: 'write',
    handler: (engine, params, context) => {
      checkQueryKeys(context.url, ITEM_QUERY_KEYS);
      const tableName = params['table'] as string;
      const table = engine.getTable(tableName, context.tenant);
      const key = engineItemPathKey(table, params['key'] as string, context.url);
      if (context.body === undefined) {
        throw new NovaError('E_VALIDATION_FAILED', 'patch body is required');
      }
      const ifMatch = parseEngineIfMatch(headerValue(context.headers, 'if-match'));
      const idem = idemContext(context);
      const outcome = engine.patchItem(tableName, key, context.body, {
        ...(ifMatch === undefined ? {} : { ifMatch }),
        ...(idem === undefined ? {} : { idem }),
        tenant: context.tenant,
      });
      return writeOutcome(
        outcome,
        200,
        { item: outcome.result.item },
        { etag: `"v${outcome.result.item.version}"` },
      );
    },
  },
  {
    method: 'DELETE',
    pattern: '/tables/:table/items/:key',
    mode: 'write',
    handler: (engine, params, context) => {
      checkQueryKeys(context.url, ITEM_QUERY_KEYS);
      const tableName = params['table'] as string;
      const table = engine.getTable(tableName, context.tenant);
      const key = engineItemPathKey(table, params['key'] as string, context.url);
      const ifMatch = parseEngineIfMatch(headerValue(context.headers, 'if-match'));
      const idem = idemContext(context);
      const outcome = engine.deleteItem(tableName, key, {
        ...(ifMatch === undefined ? {} : { ifMatch }),
        ...(idem === undefined ? {} : { idem }),
        tenant: context.tenant,
      });
      return writeOutcome(outcome, 204, null);
    },
  },
  {
    method: 'POST',
    pattern: '/views',
    mode: 'write',
    handler: (engine, _params, context) => {
      const outcome = engine.createView(context.body, idemContext(context), context.tenant);
      const view = outcome.result.view;
      return writeOutcome(
        outcome,
        201,
        {
          name: view.name,
          lang: view.lang,
          state: 'ACTIVE',
          declaration: view.declaration,
          digest: view.digest,
          createdAtLsn: view.createdAtLsn,
        },
        { location: `${context.basePath}/views/${view.name}` },
      );
    },
  },
  {
    method: 'DELETE',
    pattern: '/views/:name',
    mode: 'write',
    handler: (engine, params, context) => {
      checkQueryKeys(context.url, NO_QUERY_KEYS);
      const outcome = engine.deleteView(params['name'] as string, idemContext(context), context.tenant);
      return writeOutcome(outcome, 204, null);
    },
  },
  {
    method: 'POST',
    pattern: '/jobs',
    mode: 'write',
    handler: (engine, _params, context) => {
      const outcome = engine.createJob(context.body, context.tenant, idemContext(context));
      return jobWrite(outcome, outcome.result.job, context);
    },
  },
  {
    method: 'DELETE',
    pattern: '/jobs/:jobId',
    mode: 'write',
    handler: (engine, params, context) => {
      checkQueryKeys(context.url, NO_QUERY_KEYS);
      return engine.cancelJob(params['jobId'] as string, context.tenant);
    },
  },
  {
    method: 'POST',
    pattern: '/transactions',
    mode: 'write',
    handler: (engine, _params, context) => {
      checkQueryKeys(context.url, NO_QUERY_KEYS);
      const outcome = engine.transact(context.body, idemContext(context), context.tenant);
      const results = {
        state: outcome.result.state,
        prepared: outcome.result.prepared,
        entriesChanged: outcome.result.entriesChanged,
      };
      return {
        outcome,
        status: 200,
        results,
        readBarrier: 'READ_INDEX',
      };
    },
  },
  {
    method: 'POST',
    pattern: '/tenants',
    mode: 'write',
    handler: (engine, _params, context) => {
      checkQueryKeys(context.url, NO_QUERY_KEYS);
      const outcome = engine.createTenant(context.body, context.principal, idemContext(context));
      const tenantId = (outcome.results['tenant'] as { tenantId: string }).tenantId;
      return {
        ...tenancyWrite(context, tenantId, outcome, 201),
        headers: { location: `${context.basePath}/tenants/${tenantId}` },
      };
    },
  },
  {
    method: 'PATCH',
    pattern: '/tenants/:tenant',
    mode: 'write',
    handler: (engine, params, context) => {
      checkQueryKeys(context.url, NO_QUERY_KEYS);
      const tenantId = params['tenant'] as string;
      const outcome = engine.patchTenant(
        tenantId,
        context.body,
        context.principal,
        idemContext(context),
      );
      return tenancyWrite(context, tenantId, outcome);
    },
  },
  {
    method: 'PUT',
    pattern: '/tenants/:tenant/admins/:principal',
    mode: 'write',
    handler: (engine, params, context) => {
      checkQueryKeys(context.url, NO_QUERY_KEYS);
      const tenantId = params['tenant'] as string;
      const outcome = engine.bindTenantAdmin(
        tenantId,
        params['principal'] as string,
        context.principal,
        idemContext(context),
      );
      return tenancyWrite(context, tenantId, outcome);
    },
  },
  {
    method: 'DELETE',
    pattern: '/tenants/:tenant/admins/:principal',
    mode: 'write',
    handler: (engine, params, context) => {
      checkQueryKeys(context.url, NO_QUERY_KEYS);
      const tenantId = params['tenant'] as string;
      const outcome = engine.unbindTenantAdmin(
        tenantId,
        params['principal'] as string,
        context.principal,
        idemContext(context),
      );
      return tenancyWrite(context, tenantId, outcome);
    },
  },
  {
    method: 'PUT',
    pattern: '/tenants/:tenant/roles/:roleId',
    mode: 'write',
    handler: (engine, params, context) => {
      checkQueryKeys(context.url, NO_QUERY_KEYS);
      const tenantId = params['tenant'] as string;
      const outcome = engine.putRole(
        tenantId,
        params['roleId'] as string,
        context.body,
        context.principal,
        idemContext(context),
      );
      return tenancyWrite(context, tenantId, outcome);
    },
  },
  {
    method: 'DELETE',
    pattern: '/tenants/:tenant/roles/:roleId',
    mode: 'write',
    handler: (engine, params, context) => {
      checkQueryKeys(context.url, NO_QUERY_KEYS);
      const tenantId = params['tenant'] as string;
      const outcome = engine.deleteRole(
        tenantId,
        params['roleId'] as string,
        context.principal,
        idemContext(context),
      );
      return tenancyWrite(context, tenantId, outcome);
    },
  },
  {
    method: 'PUT',
    pattern: '/tenants/:tenant/bindings/:principal/:roleId',
    mode: 'write',
    handler: (engine, params, context) => {
      checkQueryKeys(context.url, NO_QUERY_KEYS);
      const tenantId = params['tenant'] as string;
      const outcome = engine.putBinding(
        tenantId,
        params['principal'] as string,
        params['roleId'] as string,
        context.body,
        context.principal,
        idemContext(context),
      );
      return tenancyWrite(context, tenantId, outcome);
    },
  },
  {
    method: 'DELETE',
    pattern: '/tenants/:tenant/bindings/:principal/:roleId',
    mode: 'write',
    handler: (engine, params, context) => {
      checkQueryKeys(context.url, BINDING_DELETE_QUERY_KEYS);
      const tenantId = params['tenant'] as string;
      const outcome = engine.deleteBinding(
        tenantId,
        params['principal'] as string,
        params['roleId'] as string,
        queryValue(context.url, 'bindingId'),
        context.principal,
        idemContext(context),
      );
      return tenancyWrite(context, tenantId, outcome);
    },
  },
  {
    method: 'PUT',
    pattern: '/tenants/:tenant/quotas/:scope',
    mode: 'write',
    handler: (engine, params, context) => {
      checkQueryKeys(context.url, NO_QUERY_KEYS);
      const tenantId = params['tenant'] as string;
      const outcome = engine.putQuota(
        tenantId,
        params['scope'] as string,
        context.body,
        context.principal,
        idemContext(context),
      );
      return tenancyWrite(context, tenantId, outcome);
    },
  },
  {
    method: 'POST',
    pattern: '/tenants/:tenant/support-grants',
    mode: 'write',
    handler: (engine, params, context) => {
      checkQueryKeys(context.url, NO_QUERY_KEYS);
      const tenantId = params['tenant'] as string;
      const outcome = engine.createSupportGrant(
        tenantId,
        context.body,
        context.principal,
        idemContext(context),
      );
      return tenancyWrite(context, tenantId, outcome);
    },
  },
  {
    method: 'DELETE',
    pattern: '/tenants/:tenant/support-grants/:grantId',
    mode: 'write',
    handler: (engine, params, context) => {
      checkQueryKeys(context.url, NO_QUERY_KEYS);
      const tenantId = params['tenant'] as string;
      const outcome = engine.revokeSupportGrant(
        tenantId,
        params['grantId'] as string,
        context.principal,
        idemContext(context),
      );
      return tenancyWrite(context, tenantId, outcome);
    },
  },
];

const router = new Router<null, EngineRouteDefinition>();
for (const definition of DEFINITIONS) {
  router.add(definition.method, definition.pattern, () => definition);
}

/** Route patterns the cluster HTTP gateway must expose under `/engine/:groupId`. */
export const ENGINE_GATEWAY_ROUTES: readonly EngineGatewayRoutePattern[] = DEFINITIONS.map(
  (definition) => ({ method: definition.method, pattern: definition.pattern }),
);

function matchEngineRoute(method: string, path: string): EngineRouteMatch {
  const matched = router.match(method, path);
  if (matched === null) return { kind: 'not-found' };
  if ('allowed' in matched) return { kind: 'method-not-allowed', allowed: matched.allowed };
  return {
    kind: 'match',
    definition: matched.handler(matched.params, null) as EngineRouteDefinition,
    params: matched.params,
  };
}

function requireEngineRoute(
  method: string,
  path: string,
): { readonly definition: EngineRouteDefinition; readonly params: Readonly<Record<string, string>> } {
  const matched = matchEngineRoute(method, path);
  if (matched.kind === 'not-found') {
    throw new NovaError('E_NOT_FOUND', `no engine route for ${method} ${path}`);
  }
  if (matched.kind === 'method-not-allowed') {
    throw new NovaError('E_METHOD_NOT_ALLOWED', `${method} is not allowed on ${path}`, {
      allowed: matched.allowed,
    });
  }
  return { definition: matched.definition, params: matched.params };
}

/** Validate that a method and relative path name a supported engine route. */
export function assertEngineRoute(method: string, path: string): 'read' | 'write' {
  return requireEngineRoute(method, path).definition.mode;
}

function buildContext(request: EngineForwardRequest, basePath: string): EngineRouteContext {
  const headers = request.headers;
  return {
    method: request.method,
    path: request.path,
    url: new URL(`http://engine${request.path}${request.search}`),
    headers,
    body: request.body,
    tenant: parseEngineTenant(headerValue(headers, 'x-nova-tenant')),
    principal: parseEnginePrincipal(headerValue(headers, 'x-nova-principal')),
    idempotencyKey: headerValue(headers, 'idempotency-key'),
    basePath,
  };
}

function runTenantScoped<T>(
  engine: Engine,
  method: string,
  path: string,
  context: EngineRouteContext,
  work: () => T,
): T {
  const operation = dataPlaneOperation(method, path);
  if (operation !== null) {
    engine.authorizeDataPlane(context.tenant, context.principal, operation);
  }
  const release = engine.enterTenant(context.tenant);
  try {
    return work();
  } finally {
    release();
  }
}

/** Options for executing one engine data-plane request on a group leader. */
export interface EngineRouteExecutionOptions {
  readonly basePath: string;
  readonly timeoutMs: number;
  readonly proveRead: () => Promise<ClusterReadProof>;
}

/**
 * Execute a declarative engine request on the local group. Reads first take the
 * supplied leader read proof and then serve the applied replica engine; writes
 * run the handler on the leader staging planner and commit every captured
 * record through the shared group log.
 */
export async function executeEngineRoute(
  group: RaftGroup,
  request: EngineForwardRequest,
  options: EngineRouteExecutionOptions,
): Promise<EngineForwardReply> {
  if (!request.path.startsWith('/')) {
    throw new NovaError('E_VALIDATION_FAILED', 'engine request path must start with /');
  }
  if (request.search.length > 0 && !request.search.startsWith('?')) {
    throw new NovaError('E_VALIDATION_FAILED', 'engine request search must be empty or start with ?');
  }
  const matched = requireEngineRoute(request.method, request.path);
  const context = buildContext(request, options.basePath);
  const definition = matched.definition;
  if (definition.mode === 'read') {
    const proof = await options.proveRead();
    const engine = group.resourceEngine();
    return runTenantScoped(engine, request.method, request.path, context, () => ({
      ...definition.handler(engine, matched.params, context),
      readBarrier: proof.mode,
    }));
  }
  let produced: EngineWriteOutcome | null = null;
  const committed = await group.executeResource(
    (planner) =>
      runTenantScoped(planner, request.method, request.path, context, () => {
        produced = definition.handler(planner, matched.params, context);
        return produced.outcome;
      }),
    options.timeoutMs,
  );
  const written = produced as unknown as EngineWriteOutcome;
  const meta = written.finalize === undefined ? {} : written.finalize(group.resourceEngine());
  return {
    status: written.status,
    results: written.results,
    applied: committed.lsn,
    duplicate: committed.duplicate,
    ...(written.headers === undefined ? {} : { headers: written.headers }),
    ...(written.readBarrier === undefined ? {} : { readBarrier: written.readBarrier }),
    ...(meta.via === undefined ? {} : { via: meta.via }),
    ...(meta.extraChecks === undefined ? {} : { extraChecks: meta.extraChecks }),
  };
}

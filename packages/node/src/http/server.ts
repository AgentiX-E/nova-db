import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type {
  BatchMutation,
  Envelope,
  ItemKey,
  JsonValue,
  TableDefinition,
  UserConfig,
  WriteCondition,
} from '@agentix-e/novadb-specs';
import { envelope, isPlainObject } from '../envelope.ts';
import { NovaError } from '../errors.ts';
import {
  Engine,
  type CreateTableInput,
  type IdempotencyContext,
  type ScanQuery,
} from '../store/engine.ts';
import { Router } from './router.ts';

const CAPABILITIES: readonly string[] = [
  'tables',
  'items',
  'batch-write',
  'range-scan',
  'idempotency',
  'persistent-wal',
];

const TENANT_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const IF_MATCH_PATTERN = /^"?v?(\d+)"?$/;
const TABLE_QUERY_KEYS = new Set(['include']);
const ITEMS_QUERY_KEYS = new Set(['partitionValue', 'sortFrom', 'sortTo', 'order', 'cursor', 'limit']);
const LIST_TABLES_QUERY_KEYS = new Set(['cursor', 'limit']);
const ITEM_QUERY_KEYS = new Set(['sortKey']);

interface RequestContext {
  readonly method: string;
  readonly pathname: string;
  readonly url: URL;
  readonly headers: IncomingMessage['headers'];
  readonly tenant: string;
  readonly body: unknown;
  readonly idempotencyKey: string | undefined;
}

interface Reply {
  readonly status: number;
  readonly applied: number;
  readonly results?: unknown;
  readonly duplicate?: boolean;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface NovaServer {
  readonly config: UserConfig;
  readonly engine: Engine;
  readonly server: Server;
  listen(): Promise<{ host: string; port: number }>;
  close(): Promise<void>;
}

function tableView(definition: TableDefinition): Record<string, unknown> {
  return {
    tableName: definition.name,
    state: 'ACTIVE',
    key: definition.key,
    indexes: definition.indexes,
    analyticsPolicy: definition.analyticsPolicy,
    createdAtLsn: definition.createdAtLsn,
    links: { items: `/tables/${definition.name}/items` },
  };
}

function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : 1,
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

function requestDigest(method: string, pathname: string, search: string, body: unknown): string {
  return createHash('sha256')
    .update(method)
    .update('\n')
    .update(pathname)
    .update('\n')
    .update(search)
    .update('\n')
    .update(canonicalJson(body))
    .digest('hex');
}

function headerValue(header: string | string[] | undefined): string | undefined {
  if (header === undefined) return undefined;
  return Array.isArray(header) ? header[0] : header;
}

function idemContext(ctx: RequestContext): IdempotencyContext | undefined {
  if (ctx.idempotencyKey === undefined) return undefined;
  if (ctx.idempotencyKey.length === 0 || ctx.idempotencyKey.length > 128) {
    throw new NovaError('E_VALIDATION_FAILED', 'Idempotency-Key must be 1..128 characters');
  }
  return {
    scope: `tenant:${ctx.tenant}`,
    key: ctx.idempotencyKey,
    digest: requestDigest(ctx.method, ctx.pathname, ctx.url.search, ctx.body),
  };
}

function parseIfMatch(header: string | string[] | undefined): number | undefined {
  const value = headerValue(header);
  if (value === undefined) return undefined;
  const match = IF_MATCH_PATTERN.exec(value.trim());
  if (match === null) {
    throw new NovaError('E_VALIDATION_FAILED', 'If-Match must carry a version such as "v3"');
  }
  return Number(match[1]);
}

function parseIfNoneMatch(header: string | string[] | undefined): boolean {
  const value = headerValue(header);
  if (value === undefined) return false;
  if (value.trim() !== '*') {
    throw new NovaError('E_VALIDATION_FAILED', 'If-None-Match only accepts *');
  }
  return true;
}

function parseTenant(header: string | string[] | undefined): string {
  const value = headerValue(header);
  if (value === undefined) return 'default';
  if (!TENANT_PATTERN.test(value)) {
    throw new NovaError('E_VALIDATION_FAILED', 'X-Nova-Tenant must match [a-z0-9][a-z0-9-]{0,31}');
  }
  return value;
}

function parseLimitParam(url: URL): number | undefined {
  const raw = url.searchParams.get('limit');
  if (raw === null) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new NovaError('E_VALIDATION_FAILED', 'limit must be a positive integer');
  }
  return Number(raw);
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

function itemPathKey(table: TableDefinition, pathKey: string, url: URL): ItemKey {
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

function checkQueryKeys(url: URL, allowed: ReadonlySet<string>): void {
  for (const name of url.searchParams.keys()) {
    if (!allowed.has(name)) {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${name} is not supported here`);
    }
  }
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const declared = req.headers['content-length'];
  if (declared !== undefined && Number(declared) > maxBytes) {
    throw new NovaError('E_PAYLOAD_TOO_LARGE', `request body exceeds ${maxBytes} bytes`);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk as Uint8Array);
    total += buffer.length;
    if (total > maxBytes) {
      throw new NovaError('E_PAYLOAD_TOO_LARGE', `request body exceeds ${maxBytes} bytes`);
    }
    chunks.push(buffer);
  }
  if (total === 0) return undefined;
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new NovaError('E_BAD_JSON', 'request body is not valid JSON');
  }
}

function authenticate(config: UserConfig, headers: IncomingMessage['headers']): void {
  if (config.auth.mode === 'none') return;
  const header = headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
    throw new NovaError('E_UNAUTHORIZED', 'Bearer token is required');
  }
  const presented = createHash('sha256').update(header.slice('Bearer '.length)).digest();
  let ok = false;
  for (const token of config.auth.tokens) {
    const expected = createHash('sha256').update(token).digest();
    if (timingSafeEqual(presented, expected)) {
      ok = true;
    }
  }
  if (!ok) {
    throw new NovaError('E_UNAUTHORIZED', 'Bearer token is not recognized');
  }
}

function writeProblem(res: ServerResponse, error: NovaError): void {
  const body = Buffer.from(JSON.stringify(error.toProblem()), 'utf8');
  res.writeHead(error.status, {
    'content-type': 'application/problem+json; charset=utf-8',
    'content-length': String(body.length),
  });
  res.end(body);
}

function writeEnvelope(res: ServerResponse, reply: Reply, capabilities: readonly string[]): void {
  if (reply.status === 204) {
    const headers: Record<string, string> = { ...reply.headers };
    headers['x-nova-applied'] = String(reply.applied);
    res.writeHead(204, headers);
    res.end();
    return;
  }
  const body: Envelope = envelope(reply.results, {
    applied: reply.applied,
    idempotentDuplicate: reply.duplicate ?? false,
    capabilities,
  });
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(reply.status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(payload.length),
    ...reply.headers,
  });
  res.end(payload);
}

function parseBatchBody(body: Record<string, unknown>): {
  mutations: BatchMutation[];
  conditions: WriteCondition[];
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

/**
 * Create a NovaDB HTTP gateway over the single-node engine.
 * Every success is a five-key envelope; every failure is problem+json.
 */
export function createNovaServer(config: UserConfig): NovaServer {
  const engine = Engine.open({
    dataDir: config.dataDir,
    fsync: config.storage.fsync,
    limits: config.limits,
  });
  const router = new Router<RequestContext, Reply>();

  router.add('GET', '/capabilities', () => ({
    status: 200,
    results: { profile: config.profile, capabilities: CAPABILITIES },
    applied: engine.lsn,
  }));

  router.add('POST', '/tables', (params, ctx) => {
    const body = requireObjectBody(ctx.body);
    rejectUnknownKeys(body, ['tableName', 'key', 'indexes', 'analyticsPolicy'], 'body');
    const input = body as unknown as CreateTableInput;
    const outcome = engine.createTable(input, idemContext(ctx));
    return {
      status: 201,
      results: { table: tableView(outcome.result.table) },
      applied: outcome.applied,
      duplicate: outcome.duplicate,
      headers: { location: `/tables/${outcome.result.table.name}` },
    };
  });

  router.add('GET', '/tables', (_params, ctx) => {
    checkQueryKeys(ctx.url, LIST_TABLES_QUERY_KEYS);
    const limit = parseLimitParam(ctx.url);
    const cursor = ctx.url.searchParams.get('cursor') ?? undefined;
    const list = engine.listTables(limit, cursor);
    const headers: Record<string, string> = {};
    if (list.nextCursor !== null) {
      headers.link = `</tables?cursor=${encodeURIComponent(list.nextCursor)}>; rel="next"`;
    }
    return {
      status: 200,
      results: { tables: list.tables, nextCursor: list.nextCursor },
      applied: engine.lsn,
      headers,
    };
  });

  router.add('GET', '/tables/:table', (params, ctx) => {
    checkQueryKeys(ctx.url, TABLE_QUERY_KEYS);
    const include = ctx.url.searchParams.get('include');
    if (include !== null && include !== 'all') {
      throw new NovaError('E_VALIDATION_FAILED', "include must be 'all'");
    }
    const definition = engine.getTable(params.table!);
    const view = tableView(definition);
    if (include === 'all') {
      view.diagnostics = engine.diagnostics(definition.name);
    }
    return { status: 200, results: { table: view }, applied: engine.lsn };
  });

  router.add('GET', '/tables/:table/diagnostics', (params) => ({
    status: 200,
    results: engine.diagnostics(params.table!),
    applied: engine.lsn,
  }));

  router.add('POST', '/tables/:table/items', (params, ctx) => {
    const body = requireObjectBody(ctx.body);
    const { mutations, conditions } = parseBatchBody(body);
    const outcome = engine.batchWrite(
      params.table!,
      { mutations, conditions },
      idemContext(ctx),
    );
    return {
      status: 200,
      results: {
        committed: outcome.result.committed,
        entriesAdded: outcome.result.entriesAdded,
      },
      applied: outcome.applied,
      duplicate: outcome.duplicate,
    };
  });

  router.add('GET', '/tables/:table/items', (params, ctx) => {
    checkQueryKeys(ctx.url, ITEMS_QUERY_KEYS);
    const order = ctx.url.searchParams.get('order');
    if (order !== null && order !== 'asc' && order !== 'desc') {
      throw new NovaError('E_VALIDATION_FAILED', "order must be 'asc' or 'desc'");
    }
    const query: ScanQuery = {
      ...(ctx.url.searchParams.get('partitionValue') === null
        ? {}
        : { partitionValue: ctx.url.searchParams.get('partitionValue')! }),
      ...(ctx.url.searchParams.get('sortFrom') === null
        ? {}
        : { sortFrom: ctx.url.searchParams.get('sortFrom')! }),
      ...(ctx.url.searchParams.get('sortTo') === null
        ? {}
        : { sortTo: ctx.url.searchParams.get('sortTo')! }),
      ...(order === null ? {} : { order }),
      ...(ctx.url.searchParams.get('cursor') === null
        ? {}
        : { cursor: ctx.url.searchParams.get('cursor')! }),
    };
    const limit = parseLimitParam(ctx.url);
    const scan = engine.scan(params.table!, { ...query, ...(limit === undefined ? {} : { limit }) });
    const headers: Record<string, string> = {};
    if (scan.nextCursor !== null) {
      const linkParams = new URLSearchParams(ctx.url.searchParams);
      linkParams.set('cursor', scan.nextCursor);
      headers.link = `</tables/${params.table}/items?${linkParams.toString()}>; rel="next"`;
    }
    return {
      status: 200,
      results: { rows: scan.rows, nextCursor: scan.nextCursor },
      applied: scan.applied,
      headers,
    };
  });

  router.add('PUT', '/tables/:table/items/:key', (params, ctx) => {
    checkQueryKeys(ctx.url, ITEM_QUERY_KEYS);
    const table = engine.getTable(params.table!);
    const key = itemPathKey(table, params.key!, ctx.url);
    if (ctx.body === undefined) {
      throw new NovaError('E_VALIDATION_FAILED', 'value is required');
    }
    const ifMatch = parseIfMatch(ctx.headers['if-match']);
    const ifNoneMatch = parseIfNoneMatch(ctx.headers['if-none-match']);
    const idem = idemContext(ctx);
    const outcome = engine.putItem(params.table!, key, ctx.body as JsonValue, {
      ...(ifMatch === undefined ? {} : { ifMatch }),
      ifNoneMatch,
      ...(idem === undefined ? {} : { idem }),
    });
    return {
      status: 200,
      results: { item: outcome.result.item },
      applied: outcome.applied,
      duplicate: outcome.duplicate,
      headers: { etag: `"v${outcome.result.item.version}"` },
    };
  });

  router.add('GET', '/tables/:table/items/:key', (params, ctx) => {
    checkQueryKeys(ctx.url, ITEM_QUERY_KEYS);
    const table = engine.getTable(params.table!);
    const key = itemPathKey(table, params.key!, ctx.url);
    const item = engine.getItem(params.table!, key);
    if (item === null) {
      throw new NovaError('E_ITEM_NOT_FOUND', 'item does not exist');
    }
    return {
      status: 200,
      results: { item },
      applied: engine.lsn,
      headers: { etag: `"v${item.version}"` },
    };
  });

  router.add('PATCH', '/tables/:table/items/:key', (params, ctx) => {
    checkQueryKeys(ctx.url, ITEM_QUERY_KEYS);
    const table = engine.getTable(params.table!);
    const key = itemPathKey(table, params.key!, ctx.url);
    if (ctx.body === undefined) {
      throw new NovaError('E_VALIDATION_FAILED', 'patch body is required');
    }
    const ifMatch = parseIfMatch(ctx.headers['if-match']);
    const idem = idemContext(ctx);
    const outcome = engine.patchItem(params.table!, key, ctx.body, {
      ...(ifMatch === undefined ? {} : { ifMatch }),
      ...(idem === undefined ? {} : { idem }),
    });
    return {
      status: 200,
      results: { item: outcome.result.item },
      applied: outcome.applied,
      duplicate: outcome.duplicate,
      headers: { etag: `"v${outcome.result.item.version}"` },
    };
  });

  router.add('DELETE', '/tables/:table/items/:key', (params, ctx) => {
    checkQueryKeys(ctx.url, ITEM_QUERY_KEYS);
    const table = engine.getTable(params.table!);
    const key = itemPathKey(table, params.key!, ctx.url);
    const ifMatch = parseIfMatch(ctx.headers['if-match']);
    const idem = idemContext(ctx);
    const outcome = engine.deleteItem(params.table!, key, {
      ...(ifMatch === undefined ? {} : { ifMatch }),
      ...(idem === undefined ? {} : { idem }),
    });
    return { status: 204, applied: outcome.applied, duplicate: outcome.duplicate };
  });

  const server = createServer((req, res) => {
    void handle(req, res);
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      authenticate(config, req.headers);
      const url = new URL(req.url as string, 'http://localhost');
      const method = req.method as string;
      const tenant = parseTenant(headerValue(req.headers['x-nova-tenant']));
      const keyHeader = headerValue(req.headers['idempotency-key']);
      let body: unknown;
      if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
        body = await readBody(req, config.limits.maxBodyBytes);
      }
      const ctx: RequestContext = {
        method,
        pathname: url.pathname,
        url,
        headers: req.headers,
        tenant,
        body,
        idempotencyKey: keyHeader,
      };
      const matched = router.match(method, url.pathname);
      if (matched === null) {
        throw new NovaError('E_NOT_FOUND', `no route for ${url.pathname}`);
      }
      if ('allowed' in matched) {
        throw new NovaError('E_METHOD_NOT_ALLOWED', `${method} is not allowed on ${url.pathname}`, {
          allowed: matched.allowed,
        });
      }
      const reply = await matched.handler(matched.params, ctx);
      writeEnvelope(res, reply, CAPABILITIES);
    } catch (error) {
      if (error instanceof NovaError) {
        writeProblem(res, error);
      } else {
        writeProblem(res, new NovaError('E_INTERNAL'));
      }
    }
  }

  return {
    config,
    engine,
    server,
    listen(): Promise<{ host: string; port: number }> {
      return new Promise((resolve, reject) => {
        const onError = (error: Error): void => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = (): void => {
          server.off('error', onError);
          const address = server.address() as { port: number };
          resolve({ host: config.listen.host, port: address.port });
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(config.listen.port, config.listen.host);
      });
    },
    close(): Promise<void> {
      return new Promise((resolve) => {
        server.close(() => {
          engine.close();
          resolve();
        });
        server.closeAllConnections();
      });
    },
  };
}

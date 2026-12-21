import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { chainDigest } from '@agentix-e/db-node/audit';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type {
  BatchMutation,
  Envelope,
  ItemKey,
  JobRecord,
  JsonValue,
  TableDefinition,
  TransactionResult,
  UserConfig,
  WriteCondition,
} from '@agentix-e/novadb-specs';
import { canonicalJson, envelope, isPlainObject } from '../envelope.ts';
import { NovaError } from '../errors.ts';
import {
  Engine,
  type CreateTableInput,
  type IdempotencyContext,
  type JobListQuery,
  type OperationResult,
  type ScanQuery,
} from '../store/engine.ts';
import { createPgServer, type PgServer } from '../pg/server.ts';
import {
  ServiceFederationClient,
  queryWithServiceFederation,
} from '../service/federation.ts';
import { Router } from './router.ts';
import { join } from 'node:path';
import { loadUiAsset, UI_SECURITY_HEADERS } from '../workbench/assets.ts';
import { WorkbenchService } from '../workbench/service.ts';
import { WORKBENCH_STATE_FILENAME } from '../workbench/state.ts';
import { createAiPlane, type AiPlaneOptions } from '../ai/service.ts';
import {
  formatOpenAiChatChunk,
  formatOpenAiChatCompletion,
  formatOpenAiEmbeddings,
  formatOpenAiError,
  formatOpenAiModels,
  formatOpenAiUsageChunk,
  isOpenAiPath,
  normalizeOpenAiError,
  parseOpenAiChat,
  parseOpenAiEmbeddings,
} from '../ai/openai.ts';
import { parseWindowQuery } from '../workbench/window.ts';

const CAPABILITIES: readonly string[] = [
  'tables',
  'items',
  'batch-write',
  'range-scan',
  'idempotency',
  'persistent-wal',
  'jobs',
  'views',
  'transactions',
  'read-barrier',
  'cluster',
  'runtime',
  'queries',
  'manifests',
  'tenancy',
  'workbench',
  'ai',
];

const TENANT_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const PRINCIPAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,47}$/;
const IF_MATCH_PATTERN = /^"?v?(\d+)"?$/;
const TABLE_QUERY_KEYS = new Set(['include']);
const ITEMS_QUERY_KEYS = new Set(['partitionValue', 'sortFrom', 'sortTo', 'order', 'cursor', 'limit']);
const LIST_TABLES_QUERY_KEYS = new Set(['cursor', 'limit']);
const ITEM_QUERY_KEYS = new Set(['sortKey']);
const NO_QUERY_KEYS: ReadonlySet<string> = new Set();
const VIEW_LIST_QUERY_KEYS = new Set(['cursor', 'limit']);
const JOBS_QUERY_KEYS = new Set(['cursor', 'limit', 'state', 'kind']);
const CLUSTER_QUERY_KEYS = new Set(['include']);
const BINDING_DELETE_QUERY_KEYS = new Set(['bindingId']);
const AUDIT_QUERY_KEYS = new Set(['writer']);
const CONSISTENCY_LEVELS: readonly string[] = ['EVENTUAL', 'STRONG', 'READ_YOUR_WRITES'];
const CLUSTER_INCLUDES: readonly string[] = [
  'topology',
  'balance',
  'liveness',
  'pools',
  'manifests',
  'views',
  'jobs',
  'groups',
  'federation',
  'dl',
  'drift',
  'capacity',
];

interface RequestContext {
  readonly method: string;
  readonly pathname: string;
  readonly url: URL;
  readonly headers: IncomingMessage['headers'];
  readonly tenant: string;
  readonly principal: string;
  readonly body: unknown;
  readonly idempotencyKey: string | undefined;
}

interface RawReply {
  readonly status: number;
  readonly contentType: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: string;
}

interface Reply {
  readonly status: number;
  readonly raw?: RawReply;
  readonly stream?: (res: ServerResponse) => Promise<void>;
  readonly applied: number;
  readonly results?: unknown;
  readonly duplicate?: boolean;
  readonly headers?: Readonly<Record<string, string>>;
  readonly barrier?: string;
  readonly shutdown?: boolean;
  readonly extraChecks?: Readonly<Record<string, unknown>>;
  readonly via?: string;
}

export interface NovaServer {
  readonly config: UserConfig;
  readonly engine: Engine;
  readonly server: Server;
  readonly pg: PgServer | null;
  listen(): Promise<{
    host: string;
    port: number;
    pg?: { readonly host: string; readonly port: number };
  }>;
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
    ...(definition.billingMode === undefined ? {} : { billingMode: definition.billingMode }),
    ...(definition.rcu === undefined ? {} : { rcu: definition.rcu }),
    ...(definition.wcu === undefined ? {} : { wcu: definition.wcu }),
    ...(definition.lifecycleRule === undefined ? {} : { lifecycleRule: definition.lifecycleRule }),
    links: { items: `/tables/${definition.name}/items` },
  };
}

function requestDigest(method: string, pathname: string, search: string, body: unknown): string {
  return chainDigest(`${method}\n${pathname}\n${search}\n${canonicalJson(body)}`);
}

function headerValue(header: string | string[] | undefined): string | undefined {
  // Node joins duplicate custom request headers into a single string.
  return header as string | undefined;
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

function canonicalPath(pathname: string): string {
  if (pathname.startsWith('/v1/llm/') || pathname.startsWith('/v1/embedding/')) {
    return pathname.slice(3);
  }
  return pathname;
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

function resolvePrincipal(config: UserConfig, headers: IncomingMessage['headers']): string {
  if (config.auth.mode === 'none') {
    const principal = headerValue(headers['x-nova-principal']);
    if (principal === undefined) return 'root@platform';
    if (!PRINCIPAL_PATTERN.test(principal)) {
      throw new NovaError('E_VALIDATION_FAILED', 'X-Nova-Principal is malformed');
    }
    return principal;
  }
  const header = headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
    throw new NovaError('E_UNAUTHORIZED', 'Bearer token is required');
  }
  const presented = createHash('sha256').update(header.slice('Bearer '.length)).digest();
  let matched: string | null = null;
  for (const entry of config.auth.tokens) {
    const separator = entry.indexOf(':');
    const principal = separator > 0 ? entry.slice(0, separator) : 'root@platform';
    const token = separator > 0 ? entry.slice(separator + 1) : entry;
    const expected = createHash('sha256').update(token).digest();
    if (timingSafeEqual(presented, expected)) {
      matched = principal;
    }
  }
  if (matched === null) {
    throw new NovaError('E_UNAUTHORIZED', 'Bearer token is not recognized');
  }
  return matched;
}

function dataPlaneOperation(method: string, pathname: string): string | null {
  if (pathname === '/queries' || pathname === '/workbench/charts/compile') return 'novadb.query:execute';
  if (pathname === '/v1/chat/completions' || pathname === '/v1/models') {
    return 'novadb.extension.llm:invoke';
  }
  if (pathname === '/v1/embeddings') return 'novadb.extension.embedding:query';
  if (
    pathname === '/llm/chat' ||
    pathname.startsWith('/llm/') ||
    pathname === '/ai/usage' ||
    pathname.startsWith('/admin/llm/')
  ) {
    return 'novadb.extension.llm:invoke';
  }
  if (pathname.startsWith('/embedding/') || pathname.startsWith('/admin/embedding/')) {
    return 'novadb.extension.embedding:query';
  }
  if (pathname === '/workbench' || pathname.startsWith('/workbench/')) return 'novadb.view:read';
  if (pathname === '/views' || pathname.startsWith('/views/')) {
    return method === 'GET' ? 'novadb.view:read' : 'novadb.table:write';
  }
  if (
    pathname === '/tables' ||
    pathname.startsWith('/tables/') ||
    pathname === '/manifests' ||
    pathname.startsWith('/manifests/') ||
    pathname === '/jobs' ||
    pathname.startsWith('/jobs/') ||
    pathname === '/transactions'
  ) {
    return method === 'GET' ? 'novadb.table:read' : 'novadb.table:write';
  }
  return null;
}

function writeProblem(res: ServerResponse, error: NovaError): void {
  const body = Buffer.from(JSON.stringify(error.toProblem()), 'utf8');
  const retryAfter = error.context?.retryAfterSeconds;
  res.writeHead(error.status, {
    'content-type': 'application/problem+json; charset=utf-8',
    'content-length': String(body.length),
    ...(typeof retryAfter === 'number' ? { 'retry-after': String(retryAfter) } : {}),
  });
  res.end(body);
}

function writeOpenAiError(res: ServerResponse, error: NovaError): void {
  const formatted = formatOpenAiError(error);
  const body = Buffer.from(JSON.stringify(formatted.body), 'utf8');
  res.writeHead(formatted.status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
  });
  res.end(body);
}

function writeEnvelope(res: ServerResponse, reply: Reply, capabilities: readonly string[]): void {
  if (reply.raw !== undefined) {
    const body = Buffer.from(reply.raw.body, 'utf8');
    res.writeHead(reply.raw.status, {
      'content-type': reply.raw.contentType,
      'content-length': String(body.length),
      ...(reply.raw.headers ?? {}),
    });
    res.end(body);
    return;
  }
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
    ...(reply.barrier === undefined ? {} : { readBarrier: reply.barrier }),
    ...(reply.via === undefined ? {} : { via: reply.via }),
    ...(reply.extraChecks === undefined ? {} : { extraChecks: reply.extraChecks }),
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

function parseClusterIncludes(url: URL): ReadonlySet<string> {
  const selected = new Set<string>();
  for (const value of url.searchParams.getAll('include')) {
    for (const token of value.split(',')) {
      if (token === 'all') {
        for (const name of CLUSTER_INCLUDES) selected.add(name);
        continue;
      }
      if (!CLUSTER_INCLUDES.includes(token)) {
        throw new NovaError('E_VALIDATION_FAILED', `include token ${token} is not supported`);
      }
      selected.add(token);
    }
  }
  return selected;
}

export interface NovaServerOptions {
  readonly ai?: AiPlaneOptions;
}

/**
 * Create a NovaDB HTTP gateway over the single-node engine.
 * Every success is a five-key envelope; every failure is problem+json.
 */
export function createNovaServer(config: UserConfig, options: NovaServerOptions = {}): NovaServer {
  const engine = Engine.open({
    dataDir: config.dataDir,
    fsync: config.storage.fsync,
    limits: config.limits,
  });
  const router = new Router<RequestContext, Reply>();
  const pgServer: PgServer | null = config.pg.enabled
    ? createPgServer({ engine, pg: config.pg, capabilities: CAPABILITIES })
    : null;
  const serviceFederation = new ServiceFederationClient(config.federation);
  const workbench = new WorkbenchService(engine, {
    linkMaxHops: config.workbench.link.maxHops,
    linkChannels: config.workbench.link.channels,
    transports: config.workbench.transports,
    auditEnabled: config.workbench.audit.enabled,
    supportedMajors: config.workbench.supportedMajors,
    allowThirdPartyRenderers: config.workbench.allowThirdPartyRenderers,
    rendererDefaultPriority: config.workbench.rendererDefaultPriority,
    actionForwarding: config.workbench.actionForwarding,
    copy: config.workbench.copy,
    statePath: join(config.dataDir, WORKBENCH_STATE_FILENAME),
    persistenceEnabled: config.workbench.persistence.enabled,
  });
  const ai = createAiPlane(config, options.ai);
  let rateWindow = -1;
  const rateCounts = new Map<string, number>();
  const consumeRate = (tenant: string, principal: string): void => {
    const now = Date.now();
    const windowId = Math.floor(now / 60_000);
    if (windowId !== rateWindow) {
      rateCounts.clear();
      rateWindow = windowId;
    }
    const key = `${tenant}\u0000${principal}`;
    const used = rateCounts.get(key) ?? 0;
    if (used >= config.limits.requestsPerMinute) {
      const retryAfterSeconds = Math.max(1, 60 - Math.floor((now % 60_000) / 1000));
      throw new NovaError('E_RATE_LIMITED', `rate limit exceeded for ${principal} in tenant ${tenant}`, {
        tenant,
        limitPerMinute: config.limits.requestsPerMinute,
        retryAfterSeconds,
      });
    }
    rateCounts.set(key, used + 1);
  };

  router.add('POST', '/llm/chat', async (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return { status: 200, results: await ai.chat(ctx.tenant, ctx.body), applied: engine.lsn };
  });

  router.add('POST', '/llm/chat/stream', async (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const session = await ai.chatStream(ctx.tenant, ctx.body);
    return {
      status: 200,
      applied: engine.lsn,
      results: null,
      stream: async (res) => {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          'x-accel-buffering': 'no',
        });
        try {
          for (;;) {
            const delta = await session.next();
            if (delta === null) break;
            res.write(`data: ${JSON.stringify(delta)}\n\n`);
          }
          res.write('data: [DONE]\n\n');
        } catch (error) {
          const failure = error as NovaError;
          res.write(
            `data: ${JSON.stringify({
              error: {
                code: failure.code,
                ...(failure.detail === undefined ? {} : { detail: failure.detail }),
                retryable: failure.retryable,
              },
            })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
        } finally {
          await session.close().catch(() => undefined);
          res.end();
        }
      },
    };
  });

  router.add('POST', '/embedding/embed', async (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return { status: 200, results: await ai.embed(ctx.tenant, ctx.body), applied: engine.lsn };
  });

  router.add('GET', '/ai/usage', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return { status: 200, results: ai.usage(ctx.tenant), applied: engine.lsn };
  });

  router.add('GET', '/admin/llm/capabilities', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return { status: 200, results: ai.llmCapabilities(), applied: engine.lsn };
  });

  router.add('POST', '/admin/llm/resolve', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return { status: 200, results: ai.resolveLlm(ctx.body), applied: engine.lsn };
  });

  router.add('POST', '/admin/llm/providers', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return { status: 200, results: ai.registerLlmProvider(ctx.body), applied: engine.lsn };
  });

  router.add('GET', '/admin/embedding/capabilities', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return {
      status: 200,
      results: ai.embeddingCapabilities(ctx.tenant),
      applied: engine.lsn,
    };
  });

  router.add('POST', '/admin/embedding/resolve', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return { status: 200, results: ai.resolveEmbedding(ctx.body), applied: engine.lsn };
  });

  router.add('POST', '/admin/embedding/providers', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return { status: 200, results: ai.registerEmbeddingProvider(ctx.body), applied: engine.lsn };
  });

  router.add('POST', '/v1/chat/completions', async (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const parsed = parseOpenAiChat(ctx.body);
    if (!parsed.stream) {
      const completion = await ai.chat(ctx.tenant, parsed.body);
      return {
        status: 200,
        applied: engine.lsn,
        results: null,
        raw: {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(
            formatOpenAiChatCompletion(
              `chatcmpl-${randomUUID().replace(/-/g, '')}`,
              Math.floor(Date.now() / 1000),
              completion,
            ),
          ),
        },
      };
    }
    const session = await ai.chatStream(ctx.tenant, parsed.body);
    const id = `chatcmpl-${randomUUID().replace(/-/g, '')}`;
    const created = Math.floor(Date.now() / 1000);
    return {
      status: 200,
      applied: engine.lsn,
      results: null,
      stream: async (res) => {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          'x-accel-buffering': 'no',
        });
        const frame = (payload: Record<string, unknown>): void => {
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        };
        frame(formatOpenAiChatChunk(id, created, parsed.model, { role: 'assistant' }, null));
        try {
          for (;;) {
            const delta = await session.next();
            if (delta === null) break;
            const body: Record<string, unknown> = {};
            if (delta.content !== undefined) body.content = delta.content;
            if (delta.reasoningContent !== undefined) {
              body.reasoning_content = delta.reasoningContent;
            }
            if (delta.toolCalls !== undefined) body.tool_calls = delta.toolCalls;
            frame(
              formatOpenAiChatChunk(id, created, parsed.model, body, delta.finishReason ?? null),
            );
          }
          if (parsed.includeUsage) {
            frame(formatOpenAiUsageChunk(id, created, parsed.model, session.usage()));
          }
          res.write('data: [DONE]\n\n');
        } catch (error) {
          frame(formatOpenAiError(normalizeOpenAiError(error)).body);
          res.write('data: [DONE]\n\n');
        } finally {
          await session.close().catch(() => undefined);
          res.end();
        }
      },
    };
  });

  router.add('POST', '/v1/embeddings', async (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const parsed = parseOpenAiEmbeddings(ctx.body);
    const result = await ai.embed(ctx.tenant, { model: parsed.model, input: [...parsed.input] });
    return {
      status: 200,
      applied: engine.lsn,
      results: null,
      raw: {
        status: 200,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify(formatOpenAiEmbeddings(result, parsed.encodingFormat)),
      },
    };
  });

  router.add('GET', '/v1/models', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return {
      status: 200,
      applied: engine.lsn,
      results: null,
      raw: {
        status: 200,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify(
          formatOpenAiModels(ai.openAiModels(), Math.floor(Date.now() / 1000)),
        ),
      },
    };
  });

  router.add('GET', '/capabilities', () => ({
    status: 200,
    results: { profile: config.profile, capabilities: CAPABILITIES },
    applied: engine.lsn,
  }));

  const jobAccepted = (job: JobRecord, duplicate: boolean): Reply => ({
    status: 202,
    results: { jobId: job.jobId, state: job.state, kind: job.kind },
    applied: job.createdAtLsn,
    duplicate,
    headers: { location: `/jobs/${job.jobId}` },
  });

  const readBarrier = (level: unknown): Reply => {
    const consistencyLevel = level === undefined ? 'STRONG' : level;
    if (typeof consistencyLevel !== 'string' || !CONSISTENCY_LEVELS.includes(consistencyLevel)) {
      throw new NovaError('E_VALIDATION_FAILED', `consistencyLevel must be one of ${CONSISTENCY_LEVELS.join(', ')}`);
    }
    const lsn = engine.lsn;
    return {
      status: 201,
      results: {
        barrierId: `barrier-${lsn}`,
        readBarrier: 'READ_INDEX',
        consistencyLevel,
        lsn,
        epoch: engine.epoch,
      },
      applied: lsn,
      barrier: 'READ_INDEX',
    };
  };

  const transactionReply = (outcome: OperationResult<TransactionResult>): Reply => ({
    status: 200,
    results: {
      state: outcome.result.state,
      prepared: outcome.result.prepared,
      entriesChanged: outcome.result.entriesChanged,
    },
    applied: outcome.applied,
    duplicate: outcome.duplicate,
    barrier: 'READ_INDEX',
  });

  const tenancyReply = (
    tenantId: string,
    actor: string,
    outcome: { results: Readonly<Record<string, unknown>>; epoch: number; duplicate: boolean },
    status = 200,
  ): Reply => ({
    status,
    results: outcome.results,
    applied: outcome.epoch,
    duplicate: outcome.duplicate,
    extraChecks: {
      tenant: tenantId,
      epoch: outcome.epoch,
      authorizedBy: actor,
      chain: engine.auditHead(tenantId),
    },
    via: 'tenancy',
  });

  const tenantRead = (
    tenantId: string,
    actor: string,
    results: unknown,
    epoch: number,
  ): Reply => ({
    status: 200,
    results,
    applied: epoch,
    extraChecks: {
      tenant: tenantId,
      epoch,
      authorizedBy: actor,
      chain: engine.auditHead(tenantId),
    },
    via: 'tenancy',
  });

  const clusterSnapshot = (includes: ReadonlySet<string>, tenant: string): Record<string, unknown> => ({
    mode: 'single-node',
    nodeId: 'node-1',
    epoch: engine.epoch,
    lsn: engine.lsn,
    groups: [{ groupId: '1', leaderId: 'node-1', term: 1, commitIndex: engine.lsn, replicas: 1 }],
    nodes: [{ nodeId: 'node-1', role: 'leader', appliedIndex: engine.lsn }],
    ...(includes.has('balance') ? { balance: { skew: 0, equal: true } } : {}),
    ...(includes.has('pools') ? { pools: { readSlots: config.readSlots, min: 1, max: 1 } } : {}),
    ...(includes.has('manifests')
      ? { manifests: { items: engine.listManifests(undefined, undefined, tenant).manifests } }
      : {}),
    ...(includes.has('views') ? { views: { count: engine.viewCount } } : {}),
    ...(includes.has('jobs') ? { jobs: { count: engine.jobCount } } : {}),
    ...(includes.has('federation')
      ? {
          federation: {
            allow: config.federation.allow,
            timeoutMs: config.federation.timeoutMs,
            quotaPerMinute: config.federation.quotaPerMinute,
            remoteKnowsLocalWatermark: false,
          },
        }
      : {}),
    ...(includes.has('dl') ? { dl: { items: [] } } : {}),
    ...(includes.has('drift') ? { drift: { drifts: [] } } : {}),
    ...(includes.has('capacity')
      ? {
          capacity: {
            tables: engine.tableCount,
            views: engine.viewCount,
            jobs: engine.jobCount,
            walBytes: engine.walBytes,
          },
        }
      : {}),
  });

  router.add('POST', '/tables', (_params, ctx) => {
    const outcome = engine.createTableJob(ctx.body as CreateTableInput, ctx.tenant, idemContext(ctx));
    return jobAccepted(outcome.result.job, outcome.duplicate);
  });

  router.add('PATCH', '/tables/:table', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const waitFor = isPlainObject(ctx.body) && ctx.body.waitFor === true;
    const outcome = engine.updateTable(params.table!, ctx.body, ctx.tenant, idemContext(ctx));
    const job = outcome.result.job;
    if (job === undefined) {
      return {
        status: 200,
        results: { table: tableView(outcome.result.table) },
        applied: outcome.applied,
        duplicate: outcome.duplicate,
      };
    }
    if (waitFor) {
      return { status: 200, results: { job }, applied: outcome.applied, duplicate: outcome.duplicate };
    }
    return jobAccepted(job, outcome.duplicate);
  });

  router.add('POST', '/views', (_params, ctx) => {
    const outcome = engine.createView(ctx.body, idemContext(ctx), ctx.tenant);
    const view = outcome.result.view;
    return {
      status: 201,
      results: {
        name: view.name,
        lang: view.lang,
        state: 'ACTIVE',
        declaration: view.declaration,
        digest: view.digest,
        createdAtLsn: view.createdAtLsn,
      },
      applied: outcome.applied,
      duplicate: outcome.duplicate,
      headers: { location: `/views/${view.name}` },
    };
  });

  router.add('GET', '/views', (_params, ctx) => {
    checkQueryKeys(ctx.url, VIEW_LIST_QUERY_KEYS);
    const list = engine.listViews(parseLimitParam(ctx.url), ctx.url.searchParams.get('cursor') ?? undefined, ctx.tenant);
    const headers: Record<string, string> = {};
    if (list.nextCursor !== null) {
      headers.link = `</views?cursor=${encodeURIComponent(list.nextCursor)}>; rel="next"`;
    }
    return {
      status: 200,
      results: {
        views: list.views.map((view) => ({
          name: view.name,
          lang: view.lang,
          state: 'ACTIVE',
          createdAtLsn: view.createdAtLsn,
        })),
        nextCursor: list.nextCursor,
      },
      applied: engine.lsn,
      headers,
    };
  });

  router.add('GET', '/views/:name', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const view = engine.getView(params.name!, ctx.tenant);
    return {
      status: 200,
      results: {
        view: {
          name: view.name,
          lang: view.lang,
          state: 'ACTIVE',
          declaration: view.declaration,
          digest: view.digest,
          createdAtLsn: view.createdAtLsn,
          usedBy: engine.viewUsage(view.name, ctx.tenant),
        },
      },
      applied: engine.lsn,
    };
  });

  router.add('DELETE', '/views/:name', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = engine.deleteView(params.name!, idemContext(ctx), ctx.tenant);
    return { status: 204, applied: outcome.applied, duplicate: outcome.duplicate };
  });

  router.add('POST', '/queries', async (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = await queryWithServiceFederation(engine, serviceFederation, ctx.body, ctx.tenant);
    return { status: 200, results: outcome.results, applied: outcome.applied, barrier: 'READ_INDEX' };
  });

  router.add('GET', '/manifests', (_params, ctx) => {
    checkQueryKeys(ctx.url, VIEW_LIST_QUERY_KEYS);
    const page = engine.listManifests(
      parseLimitParam(ctx.url),
      ctx.url.searchParams.get('cursor') ?? undefined,
      ctx.tenant,
    );
    const headers: Record<string, string> = {};
    if (page.nextCursor !== null) {
      headers.link = `</manifests?cursor=${encodeURIComponent(page.nextCursor)}>; rel="next"`;
    }
    return {
      status: 200,
      results: { manifests: page.manifests, nextCursor: page.nextCursor },
      applied: engine.lsn,
      headers,
    };
  });

  router.add('GET', '/manifests/:id', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return { status: 200, results: { manifest: engine.getManifest(params.id!, ctx.tenant) }, applied: engine.lsn };
  });

  router.add('POST', '/tenants', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = engine.createTenant(ctx.body, ctx.principal, idemContext(ctx));
    const tenantId = (outcome.results.tenant as { tenantId: string }).tenantId;
    return {
      ...tenancyReply(tenantId, ctx.principal, outcome, 201),
      headers: { location: `/tenants/${tenantId}` },
    };
  });

  router.add('GET', '/tenants', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return {
      status: 200,
      results: { tenants: engine.listTenants(ctx.principal) },
      applied: engine.lsn,
    };
  });

  router.add('GET', '/tenants/:tenant', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const tenant = engine.getTenant(params.tenant!, ctx.principal);
    return tenantRead(tenant.tenantId, ctx.principal, { tenant }, tenant.epoch);
  });

  router.add('PATCH', '/tenants/:tenant', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = engine.patchTenant(params.tenant!, ctx.body, ctx.principal, idemContext(ctx));
    return tenancyReply(params.tenant!, ctx.principal, outcome);
  });

  router.add('PUT', '/tenants/:tenant/admins/:principal', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = engine.bindTenantAdmin(
      params.tenant!,
      params.principal!,
      ctx.principal,
      idemContext(ctx),
    );
    return tenancyReply(params.tenant!, ctx.principal, outcome);
  });

  router.add('DELETE', '/tenants/:tenant/admins/:principal', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = engine.unbindTenantAdmin(
      params.tenant!,
      params.principal!,
      ctx.principal,
      idemContext(ctx),
    );
    return tenancyReply(params.tenant!, ctx.principal, outcome);
  });

  router.add('GET', '/tenants/:tenant/roles', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const page = engine.listRoles(params.tenant!, ctx.principal);
    return tenantRead(params.tenant!, ctx.principal, { roles: page.roles }, page.epoch);
  });

  router.add('PUT', '/tenants/:tenant/roles/:roleId', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = engine.putRole(
      params.tenant!,
      params.roleId!,
      ctx.body,
      ctx.principal,
      idemContext(ctx),
    );
    return tenancyReply(params.tenant!, ctx.principal, outcome);
  });

  router.add('GET', '/tenants/:tenant/roles/:roleId', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const page = engine.getRole(params.tenant!, params.roleId!, ctx.principal);
    return tenantRead(params.tenant!, ctx.principal, { role: page.role }, page.epoch);
  });

  router.add('DELETE', '/tenants/:tenant/roles/:roleId', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = engine.deleteRole(
      params.tenant!,
      params.roleId!,
      ctx.principal,
      idemContext(ctx),
    );
    return tenancyReply(params.tenant!, ctx.principal, outcome);
  });

  router.add('PUT', '/tenants/:tenant/bindings/:principal/:roleId', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = engine.putBinding(
      params.tenant!,
      params.principal!,
      params.roleId!,
      ctx.body,
      ctx.principal,
      idemContext(ctx),
    );
    return tenancyReply(params.tenant!, ctx.principal, outcome);
  });

  router.add('DELETE', '/tenants/:tenant/bindings/:principal/:roleId', (params, ctx) => {
    checkQueryKeys(ctx.url, BINDING_DELETE_QUERY_KEYS);
    const outcome = engine.deleteBinding(
      params.tenant!,
      params.principal!,
      params.roleId!,
      ctx.url.searchParams.get('bindingId') ?? undefined,
      ctx.principal,
      idemContext(ctx),
    );
    return tenancyReply(params.tenant!, ctx.principal, outcome);
  });

  router.add('GET', '/tenants/:tenant/quotas', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const page = engine.listQuotas(params.tenant!, ctx.principal);
    return tenantRead(params.tenant!, ctx.principal, { quotas: page.quotas }, page.epoch);
  });

  router.add('PUT', '/tenants/:tenant/quotas/:scope', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = engine.putQuota(
      params.tenant!,
      params.scope!,
      ctx.body,
      ctx.principal,
      idemContext(ctx),
    );
    return tenancyReply(params.tenant!, ctx.principal, outcome);
  });

  router.add('GET', '/tenants/:tenant/audit', (params, ctx) => {
    checkQueryKeys(ctx.url, AUDIT_QUERY_KEYS);
    const page = engine.getAudit(
      params.tenant!,
      ctx.url.searchParams.get('writer') ?? undefined,
      ctx.principal,
    );
    return tenantRead(params.tenant!, ctx.principal, { writer: page.writer, entries: page.entries }, page.epoch);
  });

  router.add('POST', '/tenants/:tenant/support-grants', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = engine.createSupportGrant(
      params.tenant!,
      ctx.body,
      ctx.principal,
      idemContext(ctx),
    );
    return tenancyReply(params.tenant!, ctx.principal, outcome);
  });

  router.add('DELETE', '/tenants/:tenant/support-grants/:grantId', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = engine.revokeSupportGrant(
      params.tenant!,
      params.grantId!,
      ctx.principal,
      idemContext(ctx),
    );
    return tenancyReply(params.tenant!, ctx.principal, outcome);
  });

  router.add('POST', '/jobs', (_params, ctx) => {
    const outcome = engine.createJob(ctx.body, ctx.tenant, idemContext(ctx));
    return jobAccepted(outcome.result.job, outcome.duplicate);
  });

  router.add('GET', '/jobs', (_params, ctx) => {
    checkQueryKeys(ctx.url, JOBS_QUERY_KEYS);
    const state = ctx.url.searchParams.get('state');
    const kind = ctx.url.searchParams.get('kind');
    const cursor = ctx.url.searchParams.get('cursor');
    const query: JobListQuery = {
      ...(state === null ? {} : { state }),
      ...(kind === null ? {} : { kind }),
      ...(cursor === null ? {} : { cursor }),
    };
    const limit = parseLimitParam(ctx.url);
    const list = engine.listJobs({ ...query, ...(limit === undefined ? {} : { limit }) }, ctx.tenant);
    const headers: Record<string, string> = {};
    if (list.nextCursor !== null) {
      const linkParams = new URLSearchParams(ctx.url.searchParams);
      linkParams.set('cursor', list.nextCursor);
      headers.link = `</jobs?${linkParams.toString()}>; rel="next"`;
    }
    return {
      status: 200,
      results: { jobs: list.jobs, nextCursor: list.nextCursor },
      applied: engine.lsn,
      headers,
    };
  });

  router.add('GET', '/jobs/:jobId', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return { status: 200, results: { job: engine.getJob(params.jobId!, ctx.tenant) }, applied: engine.lsn };
  });

  router.add('DELETE', '/jobs/:jobId', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return engine.cancelJob(params.jobId!, ctx.tenant);
  });

  router.add('POST', '/barriers', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    if (ctx.body === undefined) return readBarrier(undefined);
    const body = requireObjectBody(ctx.body);
    rejectUnknownKeys(body, ['consistencyLevel'], 'body');
    return readBarrier(body.consistencyLevel);
  });

  router.add('POST', '/transactions', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return transactionReply(engine.transact(ctx.body, idemContext(ctx), ctx.tenant));
  });

  router.add('GET', '/cluster', (_params, ctx) => {
    checkQueryKeys(ctx.url, CLUSTER_QUERY_KEYS);
    return {
      status: 200,
      results: { cluster: clusterSnapshot(parseClusterIncludes(ctx.url), ctx.tenant) },
      applied: engine.lsn,
    };
  });

  router.add('POST', '/cluster', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const body = requireObjectBody(ctx.body);
    const kind = body.kind;
    if (kind === 'READ_BARRIER') {
      rejectUnknownKeys(body, ['kind', 'consistencyLevel'], 'body');
      return readBarrier(body.consistencyLevel);
    }
    if (kind === 'CROSS_GROUP_TX') {
      const rest: Record<string, unknown> = { ...body };
      delete rest.kind;
      return transactionReply(engine.transact(rest, idemContext(ctx), ctx.tenant));
    }
    if (kind === 'SHUTDOWN') {
      rejectUnknownKeys(body, ['kind', 'drain'], 'body');
      if (body.drain !== undefined && typeof body.drain !== 'boolean') {
        throw new NovaError('E_VALIDATION_FAILED', 'drain must be a boolean');
      }
      return { status: 204, applied: engine.lsn, shutdown: true };
    }
    throw new NovaError('E_VALIDATION_FAILED', "kind must be 'READ_BARRIER', 'CROSS_GROUP_TX' or 'SHUTDOWN'");
  });

  router.add('DELETE', '/runtime', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return { status: 204, applied: engine.lsn, shutdown: true };
  });

  router.add('GET', '/tables', (_params, ctx) => {
    checkQueryKeys(ctx.url, LIST_TABLES_QUERY_KEYS);
    const limit = parseLimitParam(ctx.url);
    const cursor = ctx.url.searchParams.get('cursor') ?? undefined;
    const list = engine.listTables(limit, cursor, ctx.tenant);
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
    const definition = engine.getTable(params.table!, ctx.tenant);
    const view = tableView(definition);
    if (include === 'all') {
      view.diagnostics = engine.diagnostics(definition.name, ctx.tenant);
    }
    return { status: 200, results: { table: view }, applied: engine.lsn };
  });

  router.add('GET', '/tables/:table/diagnostics', (params, ctx) => ({
    status: 200,
    results: engine.diagnostics(params.table!, ctx.tenant),
    applied: engine.lsn,
  }));

  router.add('POST', '/tables/:table/items', (params, ctx) => {
    const body = requireObjectBody(ctx.body);
    const { mutations, conditions } = parseBatchBody(body);
    const outcome = engine.batchWrite(
      params.table!,
      { mutations, conditions },
      idemContext(ctx),
      ctx.tenant,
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
    const scan = engine.scan(
      params.table!,
      { ...query, ...(limit === undefined ? {} : { limit }) },
      ctx.tenant,
    );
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
    const table = engine.getTable(params.table!, ctx.tenant);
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
      tenant: ctx.tenant,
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
    const table = engine.getTable(params.table!, ctx.tenant);
    const key = itemPathKey(table, params.key!, ctx.url);
    const item = engine.getItem(params.table!, key, ctx.tenant);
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
    const table = engine.getTable(params.table!, ctx.tenant);
    const key = itemPathKey(table, params.key!, ctx.url);
    if (ctx.body === undefined) {
      throw new NovaError('E_VALIDATION_FAILED', 'patch body is required');
    }
    const ifMatch = parseIfMatch(ctx.headers['if-match']);
    const idem = idemContext(ctx);
    const outcome = engine.patchItem(params.table!, key, ctx.body, {
      ...(ifMatch === undefined ? {} : { ifMatch }),
      ...(idem === undefined ? {} : { idem }),
      tenant: ctx.tenant,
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
    const table = engine.getTable(params.table!, ctx.tenant);
    const key = itemPathKey(table, params.key!, ctx.url);
    const ifMatch = parseIfMatch(ctx.headers['if-match']);
    const idem = idemContext(ctx);
    const outcome = engine.deleteItem(params.table!, key, {
      ...(ifMatch === undefined ? {} : { ifMatch }),
      ...(idem === undefined ? {} : { idem }),
      tenant: ctx.tenant,
    });
    return { status: 204, applied: outcome.applied, duplicate: outcome.duplicate };
  });


  const parseCapabilityParam = (url: URL, name: string): readonly string[] | undefined => {
    const raw = url.searchParams.get(name);
    if (raw === null) return undefined;
    return raw.split(',').map((entry) => entry.trim());
  };

  const parseRolesHeader = (headers: IncomingMessage['headers']): readonly string[] => {
    const roleHeader = headerValue(headers['x-novadb-roles']);
    return roleHeader === undefined
      ? []
      : roleHeader
          .split(',')
          .map((role) => role.trim())
          .filter((role) => role.length > 0);
  };

  router.add('GET', '/workbench/capabilities', () => ({
    status: 200,
    results: workbench.capabilities(),
    applied: engine.lsn,
  }));

  router.add('GET', '/workbench/renderers', () => ({
    status: 200,
    results: { renderers: workbench.renderers() },
    applied: engine.lsn,
  }));

  router.add('POST', '/workbench/renderers', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return {
      status: 201,
      results: workbench.registerRenderer(ctx.body),
      applied: engine.lsn,
    };
  });

  router.add('DELETE', '/workbench/renderers/:name', (params, ctx) => {
    checkQueryKeys(ctx.url, new Set(['force']));
    const forceRaw = ctx.url.searchParams.get('force');
    if (forceRaw !== null && forceRaw !== 'true' && forceRaw !== 'false') {
      throw new NovaError('E_VIEW_BAD_INPUT', "force must be 'true' or 'false'");
    }
    return {
      status: 200,
      results: workbench.removeRenderer(params.name!, forceRaw === 'true'),
      applied: engine.lsn,
    };
  });

  router.add('GET', '/workbench/charts/contract', () => ({
    status: 200,
    results: workbench.chartContract(),
    applied: engine.lsn,
  }));

  router.add('POST', '/workbench/charts/compile', (_params, ctx) => {
    const compiled = workbench.compileChart(ctx.tenant, ctx.body);
    return {
      status: 200,
      results: { view: compiled.view, numericProps: compiled.numericProps },
      applied: engine.lsn,
    };
  });

  router.add('GET', '/workbench/data/:queryRef', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return {
      status: 200,
      results: workbench.getData(ctx.tenant, params.queryRef!),
      applied: engine.lsn,
    };
  });

  router.add('GET', '/workbench/views', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return {
      status: 200,
      results: { views: workbench.listViews(ctx.tenant) },
      applied: engine.lsn,
    };
  });

  router.add('POST', '/workbench/views', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return {
      status: 201,
      results: { view: workbench.storeDescriptor(ctx.tenant, ctx.body) },
      applied: engine.lsn,
    };
  });

  router.add('GET', '/workbench/views/:viewId', (params, ctx) => {
    checkQueryKeys(ctx.url, new Set(['require', 'prefer', 'mode', 'field', 'cursor', 'limit', 'locale']));
    const required = parseCapabilityParam(ctx.url, 'require');
    const preferred = parseCapabilityParam(ctx.url, 'prefer');
    const mode = ctx.url.searchParams.get('mode');
    if (mode !== null && mode !== 'strict' && mode !== 'degrade') {
      throw new NovaError('E_RENDER_CAPABILITY_MALFORMED', "mode must be 'strict' or 'degrade'");
    }
    const roles = parseRolesHeader(ctx.headers);
    const window = parseWindowQuery((name) => ctx.url.searchParams.get(name));
    const locale = ctx.url.searchParams.get('locale');
    return {
      status: 200,
      results: workbench.getView(
        ctx.tenant,
        params.viewId!,
        {
          ...(required === undefined ? {} : { require: required }),
          ...(preferred === undefined ? {} : { prefer: preferred }),
          ...(mode === null ? {} : { mode }),
        },
        roles,
        {
          ...(window === undefined ? {} : { window }),
          ...(locale === null ? {} : { locale }),
        },
      ),
      applied: engine.lsn,
    };
  });

  router.add('GET', '/workbench/adapters', () => ({
    status: 200,
    results: { adapters: workbench.adapters() },
    applied: engine.lsn,
  }));

  router.add('POST', '/workbench/compile', (_params, ctx) => ({
    status: 200,
    results: workbench.compileView(ctx.tenant, ctx.body),
    applied: engine.lsn,
  }));

  router.add('POST', '/workbench/layouts', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return {
      status: 201,
      results: workbench.createLayout(ctx.tenant, ctx.body),
      applied: engine.lsn,
    };
  });

  router.add('GET', '/workbench/layouts/:layoutId', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return {
      status: 200,
      results: workbench.getLayout(ctx.tenant, params.layoutId!, parseRolesHeader(ctx.headers)),
      applied: engine.lsn,
    };
  });

  router.add('POST', '/workbench/actions', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return {
      status: 200,
      results: workbench.dispatchAction(ctx.tenant, ctx.body, parseRolesHeader(ctx.headers)),
      applied: engine.lsn,
    };
  });

  router.add('GET', '/workbench/ui/manifest', () => ({
    status: 200,
    results: workbench.manifest(),
    applied: engine.lsn,
  }));

  router.add('GET', '/workbench/transports', (_params, ctx) => {
    checkQueryKeys(ctx.url, new Set(['accept', 'require', 'prefer', 'mode']));
    const accept = parseCapabilityParam(ctx.url, 'accept');
    const required = parseCapabilityParam(ctx.url, 'require');
    const preferred = parseCapabilityParam(ctx.url, 'prefer');
    const mode = ctx.url.searchParams.get('mode');
    if (mode !== null && mode !== 'strict' && mode !== 'degrade') {
      throw new NovaError('E_TRANSPORT_MALFORMED', "mode must be 'strict' or 'degrade'");
    }
    const decision = workbench.negotiateTransport({
      ...(accept === undefined ? {} : { accept }),
      ...(required === undefined ? {} : { require: required }),
      ...(preferred === undefined ? {} : { prefer: preferred }),
      ...(mode === null ? {} : { mode }),
    });
    return {
      status: 200,
      results: {
        transport: decision.transport,
        considered: decision.considered,
        ...(decision.degraded === undefined ? {} : { degraded: decision.degraded }),
        catalog: workbench.transportCatalog(),
      },
      applied: engine.lsn,
    };
  });

  router.add('GET', '/workbench/link', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return { status: 200, results: workbench.linkSnapshot(ctx.tenant), applied: engine.lsn };
  });

  router.add('POST', '/workbench/link', (_params, ctx) => ({
    status: 200,
    results: workbench.linkPublish(ctx.tenant, ctx.body),
    applied: engine.lsn,
  }));

  router.add('POST', '/workbench/link/rebase', (_params, ctx) => ({
    status: 200,
    results: workbench.linkRebase(ctx.tenant, ctx.body),
    applied: engine.lsn,
  }));

  router.add('GET', '/workbench/audit', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return { status: 200, results: workbench.audit(ctx.tenant), applied: engine.lsn };
  });

  router.add('POST', '/workbench/replay', (_params, ctx) => ({
    status: 200,
    results: workbench.replay(ctx.tenant),
    applied: engine.lsn,
  }));

  router.add('GET', '/workbench/stream', (_params, ctx) => {
    checkQueryKeys(ctx.url, new Set(['viewId', 'transport', 'accept', 'require', 'prefer', 'mode']));
    const viewId = ctx.url.searchParams.get('viewId');
    if (viewId === null || viewId.length === 0) {
      throw new NovaError('E_VIEW_BAD_INPUT', 'viewId query parameter is required');
    }
    const accept = parseCapabilityParam(ctx.url, 'accept');
    const transportName = ctx.url.searchParams.get('transport');
    const required = parseCapabilityParam(ctx.url, 'require');
    const preferred = parseCapabilityParam(ctx.url, 'prefer');
    const mode = ctx.url.searchParams.get('mode');
    if (mode !== null && mode !== 'strict' && mode !== 'degrade') {
      throw new NovaError('E_TRANSPORT_MALFORMED', "mode must be 'strict' or 'degrade'");
    }
    const effectiveAccept = accept ?? (transportName === null ? undefined : [transportName]);
    const lastEventId = headerValue(ctx.headers['last-event-id']);
    return {
      status: 200,
      applied: engine.lsn,
      results: null,
      raw: {
        status: 200,
        contentType: 'text/event-stream; charset=utf-8',
        headers: { 'cache-control': 'no-store', 'x-workbench-transport': 'sse' },
        body: workbench.stream(ctx.tenant, viewId, parseRolesHeader(ctx.headers), {
          requirements: {
            ...(effectiveAccept === undefined ? {} : { accept: effectiveAccept }),
            ...(required === undefined ? {} : { require: required }),
            ...(preferred === undefined ? {} : { prefer: preferred }),
            ...(mode === null ? {} : { mode }),
          },
          ...(lastEventId === undefined ? {} : { lastEventId }),
        }),
      },
    };
  });

  const server = createServer((req, res) => {
    void handle(req, res);
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let releaseTenant: (() => void) | null = null;
    let openAiFacade = false;
    try {
      const url = new URL(req.url as string, 'http://localhost');
      openAiFacade = isOpenAiPath(url.pathname);
      const method = req.method as string;
      const pathname = canonicalPath(url.pathname);
      if (
        (url.pathname === '/workbench/ui' || url.pathname.startsWith('/workbench/ui/')) &&
        url.pathname !== '/workbench/ui/manifest'
      ) {
        if (method !== 'GET') {
          throw new NovaError('E_METHOD_NOT_ALLOWED', `${method} is not allowed on ${url.pathname}`, {
            allowed: ['GET'],
          });
        }
        const asset = loadUiAsset(url.pathname);
        if (asset === null) throw new NovaError('E_NOT_FOUND', `no route for ${url.pathname}`);
        const body = Buffer.from(asset.body, 'utf8');
        res.writeHead(200, {
          'content-type': asset.contentType,
          'content-length': String(body.length),
          ...UI_SECURITY_HEADERS,
        });
        res.end(body);
        return;
      }
      const principal = resolvePrincipal(config, req.headers);
      const tenant = parseTenant(headerValue(req.headers['x-nova-tenant']));
      consumeRate(tenant, principal);
      const operation = dataPlaneOperation(method, pathname);
      if (operation !== null) {
        engine.authorizeDataPlane(tenant, principal, operation);
        releaseTenant = engine.enterTenant(tenant);
      }
      const keyHeader = headerValue(req.headers['idempotency-key']);
      let body: unknown;
      if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
        body = await readBody(req, config.limits.maxBodyBytes);
      }
      const ctx: RequestContext = {
        method,
        pathname,
        url,
        headers: req.headers,
        tenant,
        principal,
        body,
        idempotencyKey: keyHeader,
      };
      const matched = router.match(method, pathname);
      if (matched === null) {
        throw new NovaError('E_NOT_FOUND', `no route for ${url.pathname}`);
      }
      if ('allowed' in matched) {
        throw new NovaError('E_METHOD_NOT_ALLOWED', `${method} is not allowed on ${url.pathname}`, {
          allowed: matched.allowed,
        });
      }
      const reply = await matched.handler(matched.params, ctx);
      if (reply.shutdown === true) {
        res.once('finish', () => {
          setImmediate(() => {
            void closeOnce();
          });
        });
      }
      if (reply.stream !== undefined) {
        await reply.stream(res);
      } else {
        writeEnvelope(res, reply, CAPABILITIES);
      }
    } catch (error) {
      const failure = error instanceof NovaError ? error : new NovaError('E_INTERNAL');
      if (openAiFacade) writeOpenAiError(res, failure);
      else writeProblem(res, failure);
    } finally {
      if (releaseTenant !== null) releaseTenant();
    }
  }

  let closing: Promise<void> | null = null;
  const closeOnce = (): Promise<void> => {
    if (closing !== null) return closing;
    closing = (async (): Promise<void> => {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      });
      if (pgServer !== null) await pgServer.close();
      engine.close();
    })();
    return closing;
  };

  return {
    config,
    engine,
    server,
    pg: pgServer,
    listen(): Promise<{
      host: string;
      port: number;
      pg?: { readonly host: string; readonly port: number };
    }> {
      return new Promise((resolve, reject) => {
        const onError = (error: Error): void => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = (): void => {
          server.off('error', onError);
          const address = server.address() as { port: number };
          const httpInfo = { host: config.listen.host, port: address.port };
          if (pgServer === null) {
            resolve(httpInfo);
            return;
          }
          pgServer.listen().then(
            (pgInfo) => {
              resolve({ ...httpInfo, pg: pgInfo });
            },
            (error: unknown) => {
              server.close();
              reject(error instanceof Error ? error : new Error('pg listener failed'));
            },
          );
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(config.listen.port, config.listen.host);
      });
    },
    close: closeOnce,
  };
}

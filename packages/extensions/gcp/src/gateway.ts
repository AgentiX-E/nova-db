import {
  gcpCredentialDescriptor,
  parseGcpCredentialsUpdate,
  parseStoredGcpCredentials,
  type GcpConnectorKind,
  type GcpCredentialsConfig,
  type GcpCredentialsPersistence,
} from './credentials.ts';
import {
  GCP_CONNECTOR_AUDIT_ACTIONS,
  GCP_CONNECTOR_AUDIT_FORMATS,
  MAX_GCP_CONNECTOR_AUDIT_LIMIT,
  formatGcpConnectorAuditJsonl,
  type GcpConnectorAuditAction,
  type GcpConnectorAuditFormat,
  type GcpConnectorAuditQuery,
} from './connector-audit.ts';
import {
  GCP_CONNECTOR_ID_PATTERN,
  createGcpConnectorRegistry,
  parseGcpConnectorLocation,
  parseGcpConnectorResolve,
  type GcpConnectorListEntry,
  type GcpConnectorRegistry,
  type GcpConnectorSnapshot,
} from './connectors.ts';
import {
  createGcpDrivers,
  DEFAULT_GCP_REQUEST_TIMEOUT_MS,
  type GcpConnectorDriver,
  type GcpDriverContext,
  type GcpTokenSource,
} from './drivers.ts';
import { NovaError } from './errors.ts';
import {
  DEFAULT_GCP_HEALTH_PROBE_LIMIT,
  MAX_GCP_HEALTH_PROBE_LIMIT,
  createGcpHealthHistory,
  type GcpHealthHistory,
  type GcpHealthHistoryPersistence,
  type GcpHealthProbeQuery,
} from './health-history.ts';

export interface GcpHttpContext {
  readonly tenant: string;
  readonly body: unknown;
  readonly url: URL;
  readonly params: Readonly<Record<string, string>>;
}

export interface GcpHttpRawReply {
  readonly status: number;
  readonly contentType: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface GcpHttpReply {
  readonly status: number;
  readonly results: unknown;
  readonly applied: number;
  readonly raw?: GcpHttpRawReply;
}

export interface GcpGatewayHost {
  add(
    method: string,
    pattern: string,
    handler: (ctx: GcpHttpContext) => GcpHttpReply | Promise<GcpHttpReply>,
  ): void;
  lsn(): number;
}

/** Second-party extension hooks: wrap the token chain and override connector drivers. */
export interface GcpExtensionOptions {
  readonly credentials?: (base: GcpTokenSource | null) => GcpTokenSource | null;
  readonly overrides?: Partial<Record<GcpConnectorKind, GcpConnectorDriver>>;
}

export function defineGcpExtension(options: GcpExtensionOptions): GcpExtensionOptions {
  return Object.freeze({ ...options });
}

/** Durable connector registry supplied by the host (for example a file in the data directory). */
export interface GcpConnectorPersistence {
  /** Stored snapshot, or null when nothing was persisted yet. */
  load(): unknown;
  /** Persist the full snapshot after an accepted registration. */
  save(snapshot: GcpConnectorSnapshot): void;
}

export interface GcpGatewayOptions {
  /** Custom upstream REST endpoint (emulators and tests); null uses the official GCP hosts. */
  readonly endpoint?: string | null;
  readonly requestTimeoutMs?: number;
  /** Bearer token source for upstream calls; null sends unauthenticated requests. */
  readonly tokenSource?: GcpTokenSource | null;
  /** Second-party extension hooks: credential wrapper and driver overrides. */
  readonly extension?: GcpExtensionOptions;
  /** Durable connector registry supplied by the host; omitted keeps connectors in memory. */
  readonly connectorPersistence?: GcpConnectorPersistence;
  /** Durable credential descriptor supplied by the host; omitted keeps it in memory. */
  readonly credentialPersistence?: GcpCredentialsPersistence;
  /** Durable health probe history supplied by the host; omitted keeps it in memory. */
  readonly healthHistoryPersistence?: GcpHealthHistoryPersistence;
  /** Clock used for probe timestamps and latency; defaults to the wall clock. */
  readonly now?: () => number;
}

/** Health probe answer for one GCP connector. */
export interface GcpConnectorHealthObservation {
  readonly ok: boolean;
  readonly capabilities: readonly string[];
  readonly message: string | null;
}

export interface GcpGateway {
  readonly capability: 'gcp';
  readonly connectors: readonly string[];
  readonly registry: GcpConnectorRegistry;
  /** Bounded history of recorded connector health probes. */
  readonly healthHistory: GcpHealthHistory;
  /** Probe one registered connector through its driver and record the result. */
  probeHealth(id: string): Promise<GcpConnectorHealthObservation>;
  register(host: GcpGatewayHost): void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function connectorFailure(id: string, kind: string, error: unknown): NovaError {
  if (error instanceof NovaError) return error;
  return new NovaError(
    'E_GCP_CONNECTOR_FAILED',
    `GCP connector ${id} (${kind}) call failed: ${errorMessage(error)}`,
    { id, kind },
  );
}

function parsePullBody(body: unknown): { readonly query: unknown; readonly cursor: string | null } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new NovaError('E_GCP_BAD_QUERY', 'pull request body must be an object');
  }
  const record = body as Record<string, unknown>;
  const query = record['query'] === undefined ? {} : record['query'];
  const cursorRaw = record['cursor'];
  if (cursorRaw !== undefined && (typeof cursorRaw !== 'string' || cursorRaw.length === 0)) {
    throw new NovaError('E_GCP_BAD_QUERY', 'cursor must be a non-empty string', {
      field: 'cursor',
    });
  }
  return { query, cursor: cursorRaw === undefined ? null : (cursorRaw as string) };
}

const AUDIT_QUERY_KEYS = new Set(['action', 'connectorId', 'after', 'limit', 'format']);

interface ParsedAuditQuery {
  readonly query: GcpConnectorAuditQuery;
  readonly format: GcpConnectorAuditFormat;
}

function badAuditQuery(detail: string, field: string): NovaError {
  return new NovaError('E_GCP_BAD_CONNECTORS', detail, { field });
}

function parseAuditQuery(url: URL): ParsedAuditQuery {
  for (const key of url.searchParams.keys()) {
    if (!AUDIT_QUERY_KEYS.has(key)) {
      throw badAuditQuery(`audit query parameter ${key} is not declared`, key);
    }
  }
  const actionRaw = url.searchParams.get('action');
  let action: GcpConnectorAuditAction | undefined;
  if (actionRaw !== null) {
    if (!(GCP_CONNECTOR_AUDIT_ACTIONS as readonly string[]).includes(actionRaw)) {
      throw badAuditQuery(`action must be one of ${GCP_CONNECTOR_AUDIT_ACTIONS.join(', ')}`, 'action');
    }
    action = actionRaw as GcpConnectorAuditAction;
  }
  const connectorIdRaw = url.searchParams.get('connectorId');
  let connectorId: string | undefined;
  if (connectorIdRaw !== null) {
    if (connectorIdRaw.length === 0 || connectorIdRaw.length > 64) {
      throw badAuditQuery('connectorId must be a non-empty string of at most 64 characters', 'connectorId');
    }
    connectorId = connectorIdRaw;
  }
  const afterRaw = url.searchParams.get('after');
  let after: number | undefined;
  if (afterRaw !== null) {
    if (!/^\d{1,10}$/.test(afterRaw)) {
      throw badAuditQuery('after must be a non-negative integer of at most 10 digits', 'after');
    }
    after = Number(afterRaw);
  }
  const limitRaw = url.searchParams.get('limit');
  let limit: number | undefined;
  if (limitRaw !== null) {
    if (!/^\d{1,3}$/.test(limitRaw)) {
      throw badAuditQuery('limit must be an integer between 1 and 200', 'limit');
    }
    const parsed = Number(limitRaw);
    if (parsed < 1 || parsed > MAX_GCP_CONNECTOR_AUDIT_LIMIT) {
      throw badAuditQuery('limit must be an integer between 1 and 200', 'limit');
    }
    limit = parsed;
  }
  const formatRaw = url.searchParams.get('format');
  let format: GcpConnectorAuditFormat = 'json';
  if (formatRaw !== null) {
    if (!(GCP_CONNECTOR_AUDIT_FORMATS as readonly string[]).includes(formatRaw)) {
      throw badAuditQuery(`format must be one of ${GCP_CONNECTOR_AUDIT_FORMATS.join(', ')}`, 'format');
    }
    format = formatRaw as GcpConnectorAuditFormat;
  }
  return {
    query: {
      ...(action === undefined ? {} : { action }),
      ...(connectorId === undefined ? {} : { connectorId }),
      ...(after === undefined ? {} : { after }),
      ...(limit === undefined ? {} : { limit }),
    },
    format,
  };
}

function parsePushBody(body: unknown): unknown {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new NovaError('E_GCP_BAD_QUERY', 'push request body must be an object');
  }
  const record = body as Record<string, unknown>;
  return record['items'];
}

const HEALTH_HISTORY_QUERY_KEYS = new Set(['connectorId', 'limit']);

function parseHealthHistoryQuery(url: URL): GcpHealthProbeQuery {
  for (const key of url.searchParams.keys()) {
    if (!HEALTH_HISTORY_QUERY_KEYS.has(key)) {
      throw badAuditQuery(`health history query parameter ${key} is not declared`, key);
    }
  }
  const connectorIdRaw = url.searchParams.get('connectorId');
  let connectorId: string | undefined;
  if (connectorIdRaw !== null) {
    if (!GCP_CONNECTOR_ID_PATTERN.test(connectorIdRaw)) {
      throw badAuditQuery(
        `connectorId must match a lowercase kebab identifier of at most 64 characters`,
        'connectorId',
      );
    }
    connectorId = connectorIdRaw;
  }
  const limitRaw = url.searchParams.get('limit');
  let limit = DEFAULT_GCP_HEALTH_PROBE_LIMIT;
  if (limitRaw !== null) {
    if (!/^\d{1,3}$/.test(limitRaw)) {
      throw badAuditQuery('limit must be an integer between 1 and 200', 'limit');
    }
    const parsed = Number(limitRaw);
    if (parsed < 1 || parsed > MAX_GCP_HEALTH_PROBE_LIMIT) {
      throw badAuditQuery('limit must be an integer between 1 and 200', 'limit');
    }
    limit = parsed;
  }
  return {
    ...(connectorId === undefined ? {} : { connectorId }),
    limit,
  };
}

export function createGcpGateway(options: GcpGatewayOptions = {}): GcpGateway {
  const endpoint = options.endpoint ?? null;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_GCP_REQUEST_TIMEOUT_MS;
  const extension = options.extension;
  const baseTokenSource = options.tokenSource ?? null;
  const tokenSource =
    extension?.credentials === undefined ? baseTokenSource : extension.credentials(baseTokenSource);
  const drivers = createGcpDrivers(extension?.overrides);
  const persistence = options.connectorPersistence;
  const credentialPersistence = options.credentialPersistence;
  const healthHistoryPersistence = options.healthHistoryPersistence;
  const now = options.now ?? (() => Date.now());
  const registry = createGcpConnectorRegistry(
    persistence === undefined
      ? {}
      : {
          snapshot: persistence.load(),
          onChange: (snapshot) => persistence.save(snapshot),
        },
  );
  let credentials: GcpCredentialsConfig =
    credentialPersistence === undefined
      ? parseStoredGcpCredentials(undefined)
      : parseStoredGcpCredentials(credentialPersistence.load());
  const healthHistory = createGcpHealthHistory({
    ...(healthHistoryPersistence === undefined
      ? {}
      : {
          snapshot: healthHistoryPersistence.load(),
          onChange: (snapshot) => healthHistoryPersistence.save(snapshot),
        }),
  });

  const contextFor = (entry: GcpConnectorListEntry): GcpDriverContext => {
    return {
      endpoint,
      requestTimeoutMs,
      tokenSource,
      target: parseGcpConnectorLocation(entry.kind, entry.location),
    };
  };

  const probeHealth = async (id: string): Promise<GcpConnectorHealthObservation> => {
    const entry = registry.get(id);
    const driver = drivers.get(entry.kind)!;
    const startedAt = now();
    try {
      const health = await driver.health(contextFor(entry));
      const finishedAt = now();
      healthHistory.record({
        at: finishedAt,
        connectorId: entry.id,
        connectorKind: entry.kind,
        ok: health.ok,
        latencyMs: Math.max(0, finishedAt - startedAt),
        message: health.message,
      });
      return { ok: health.ok, capabilities: entry.capabilities, message: health.message };
    } catch (error) {
      const finishedAt = now();
      const message = errorMessage(error);
      healthHistory.record({
        at: finishedAt,
        connectorId: entry.id,
        connectorKind: entry.kind,
        ok: false,
        latencyMs: Math.max(0, finishedAt - startedAt),
        message,
      });
      return { ok: false, capabilities: entry.capabilities, message };
    }
  };

  return {
    capability: 'gcp',
    connectors: ['pubsub', 'bigquery', 'gcs'],
    registry,
    healthHistory,
    probeHealth,
    register(host: GcpGatewayHost): void {
      host.add('GET', '/admin/gcp/credentials', () => ({
        status: 200,
        results: gcpCredentialDescriptor(credentials),
        applied: host.lsn(),
      }));
      host.add('POST', '/admin/gcp/credentials', (ctx) => {
        credentials = parseGcpCredentialsUpdate(ctx.body);
        if (credentialPersistence !== undefined) credentialPersistence.save(credentials);
        return { status: 200, results: gcpCredentialDescriptor(credentials), applied: host.lsn() };
      });
      host.add('GET', '/admin/gcp/connectors', () => ({
        status: 200,
        results: { connectors: registry.list() },
        applied: host.lsn(),
      }));
      host.add('POST', '/admin/gcp/connectors', (ctx) => {
        const connector = registry.register(ctx.body);
        return { status: 200, results: { connector }, applied: host.lsn() };
      });
      host.add('PUT', '/admin/gcp/connectors/:id', (ctx) => {
        const id = String(ctx.params['id']);
        const connector = registry.update(id, ctx.body);
        return { status: 200, results: { connector }, applied: host.lsn() };
      });
      host.add('DELETE', '/admin/gcp/connectors/:id', (ctx) => {
        const id = String(ctx.params['id']);
        registry.remove(id);
        return { status: 200, results: { id, removed: true }, applied: host.lsn() };
      });
      host.add('POST', '/admin/gcp/connectors/resolve', (ctx) => {
        const kind = parseGcpConnectorResolve(ctx.body);
        return { status: 200, results: registry.resolve(kind), applied: host.lsn() };
      });
      host.add('GET', '/admin/gcp/connectors/audit', (ctx) => {
        const { query, format } = parseAuditQuery(ctx.url);
        const page = registry.audit(query);
        if (format === 'json') {
          return { status: 200, results: { audit: page }, applied: host.lsn() };
        }
        return {
          status: 200,
          results: null,
          applied: host.lsn(),
          raw: {
            status: 200,
            contentType: 'application/x-ndjson; charset=utf-8',
            headers: {
              'content-disposition': 'attachment; filename="gcp-connector-audit.jsonl"',
              'x-nova-applied': String(host.lsn()),
            },
            body: formatGcpConnectorAuditJsonl(page.entries),
          },
        };
      });
      host.add('GET', '/admin/gcp/connectors/audit/verify', (ctx) => {
        for (const key of ctx.url.searchParams.keys()) {
          throw badAuditQuery(`audit verification does not take query parameter ${key}`, key);
        }
        return {
          status: 200,
          results: { verification: registry.verifyAudit() },
          applied: host.lsn(),
        };
      });
      host.add('POST', '/gcp/connectors/:id/pull', async (ctx) => {
        const entry = registry.get(String(ctx.params['id']));
        const driver = drivers.get(entry.kind)!;
        if (driver.pull === undefined) {
          throw new NovaError(
            'E_CAPABILITY_UNSUPPORTED',
            `GCP connector ${entry.id} (${entry.kind}) does not support pull`,
            { id: entry.id, kind: entry.kind },
          );
        }
        const body = parsePullBody(ctx.body);
        try {
          const result = await driver.pull(body.query, body.cursor, contextFor(entry));
          return {
            status: 200,
            results: {
              rows: result.rows,
              nextCursor: result.nextCursor,
              degraded: result.degraded,
            },
            applied: host.lsn(),
          };
        } catch (error) {
          throw connectorFailure(entry.id, entry.kind, error);
        }
      });
      host.add('POST', '/gcp/connectors/:id/push', async (ctx) => {
        const entry = registry.get(String(ctx.params['id']));
        const driver = drivers.get(entry.kind)!;
        if (driver.push === undefined) {
          throw new NovaError(
            'E_CAPABILITY_UNSUPPORTED',
            `GCP connector ${entry.id} (${entry.kind}) does not support push`,
            { id: entry.id, kind: entry.kind },
          );
        }
        const items = parsePushBody(ctx.body);
        try {
          const result = await driver.push(items, contextFor(entry));
          return {
            status: 200,
            results: { applied: result.applied, degraded: result.degraded },
            applied: host.lsn(),
          };
        } catch (error) {
          throw connectorFailure(entry.id, entry.kind, error);
        }
      });
      host.add('GET', '/gcp/connectors/:id/health', async (ctx) => {
        const health = await probeHealth(String(ctx.params['id']));
        return { status: 200, results: health, applied: host.lsn() };
      });
      host.add('GET', '/admin/gcp/connectors/health-history', (ctx) => {
        const query = parseHealthHistoryQuery(ctx.url);
        return {
          status: 200,
          results: { history: healthHistory.list(query) },
          applied: host.lsn(),
        };
      });
    },
  };
}

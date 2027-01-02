import {
  DEFAULT_GCP_CREDENTIALS,
  gcpCredentialDescriptor,
  parseGcpCredentialsUpdate,
  type GcpConnectorKind,
  type GcpCredentialsConfig,
} from './credentials.ts';
import {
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

export interface GcpHttpContext {
  readonly tenant: string;
  readonly body: unknown;
  readonly params: Readonly<Record<string, string>>;
}

export interface GcpHttpReply {
  readonly status: number;
  readonly results: unknown;
  readonly applied: number;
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
}

export interface GcpGateway {
  readonly capability: 'gcp';
  readonly connectors: readonly string[];
  readonly registry: GcpConnectorRegistry;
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

function parsePushBody(body: unknown): unknown {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new NovaError('E_GCP_BAD_QUERY', 'push request body must be an object');
  }
  const record = body as Record<string, unknown>;
  return record['items'];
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
  const registry = createGcpConnectorRegistry(
    persistence === undefined
      ? {}
      : {
          snapshot: persistence.load(),
          onChange: (snapshot) => persistence.save(snapshot),
        },
  );
  let credentials: GcpCredentialsConfig = DEFAULT_GCP_CREDENTIALS;

  const contextFor = (entry: GcpConnectorListEntry): GcpDriverContext => {
    return {
      endpoint,
      requestTimeoutMs,
      tokenSource,
      target: parseGcpConnectorLocation(entry.kind, entry.location),
    };
  };

  return {
    capability: 'gcp',
    connectors: ['pubsub', 'bigquery', 'gcs'],
    registry,
    register(host: GcpGatewayHost): void {
      host.add('GET', '/admin/gcp/credentials', () => ({
        status: 200,
        results: gcpCredentialDescriptor(credentials),
        applied: host.lsn(),
      }));
      host.add('POST', '/admin/gcp/credentials', (ctx) => {
        credentials = parseGcpCredentialsUpdate(ctx.body);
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
        const entry = registry.get(String(ctx.params['id']));
        const driver = drivers.get(entry.kind)!;
        try {
          const health = await driver.health(contextFor(entry));
          return {
            status: 200,
            results: {
              ok: health.ok,
              capabilities: entry.capabilities,
              message: health.message,
            },
            applied: host.lsn(),
          };
        } catch (error) {
          return {
            status: 200,
            results: { ok: false, capabilities: entry.capabilities, message: errorMessage(error) },
            applied: host.lsn(),
          };
        }
      });
    },
  };
}

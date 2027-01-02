import {
  DVS_CONNECTOR_AUDIT_ACTIONS,
  DVS_CONNECTOR_AUDIT_FORMATS,
  MAX_DVS_CONNECTOR_AUDIT_LIMIT,
  formatDvsConnectorAuditJsonl,
  type DvsConnectorAuditAction,
  type DvsConnectorAuditFormat,
  type DvsConnectorAuditQuery,
} from './connector-audit.ts';
import { createConnectorDataPlane } from './data-plane.ts';
import { createDvsDrivers, isValidDvsTableName } from './drivers.ts';
import type { DvsConnectorDriver, DvsTokenSource } from './drivers.ts';
import { NovaError } from './errors.ts';
import { createConnectorRegistry } from './registry.ts';
import type { ConnectorRegistry, ConnectorSnapshot } from './registry.ts';

export const MAX_DVS_PUSH_ITEMS = 100;

export interface VirtualizationHttpContext {
  readonly tenant: string;
  readonly body: unknown;
  readonly url: URL;
  readonly params: Readonly<Record<string, string>>;
}

export interface VirtualizationHttpRawReply {
  readonly status: number;
  readonly contentType: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface VirtualizationHttpReply {
  readonly status: number;
  readonly results: unknown;
  readonly applied: number;
  readonly raw?: VirtualizationHttpRawReply;
}

export type VirtualizationHttpHandler = (
  ctx: VirtualizationHttpContext,
) => VirtualizationHttpReply | Promise<VirtualizationHttpReply>;

export interface VirtualizationGatewayHost {
  add(method: string, pattern: string, handler: VirtualizationHttpHandler): void;
  lsn(): number;
}

/** Durable connector registry supplied by the host (for example a file in the data directory). */
export interface DvsConnectorPersistence {
  /** Stored snapshot, or null when nothing was persisted yet. */
  load(): unknown;
  /** Persist the full snapshot after an accepted mutation or freeze. */
  save(snapshot: ConnectorSnapshot): void;
}

export interface VirtualizationGatewayOptions {
  readonly registry?: ConnectorRegistry;
  /** Durable connector registry used when `registry` is omitted. */
  readonly connectorPersistence?: DvsConnectorPersistence;
  readonly drivers?: ReadonlyMap<string, DvsConnectorDriver>;
  readonly tokenSource?: DvsTokenSource | null;
  readonly requestTimeoutMs?: number;
}

export interface VirtualizationGateway {
  readonly capability: 'virtualization';
  readonly registry: ConnectorRegistry;
  register(host: VirtualizationGatewayHost): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePullBody(body: unknown): { readonly table: string } {
  if (!isRecord(body)) {
    throw new NovaError('E_VIRTUALIZATION_BAD_REQUEST', 'pull body must be an object');
  }
  for (const key of Object.keys(body)) {
    if (key !== 'table') {
      throw new NovaError('E_VIRTUALIZATION_BAD_REQUEST', `pull body field ${key} is not declared`, { field: key });
    }
  }
  const table = body['table'];
  if (typeof table !== 'string' || !isValidDvsTableName(table)) {
    throw new NovaError('E_VIRTUALIZATION_BAD_REQUEST', 'table must be a simple identifier');
  }
  return { table };
}

function parsePushBody(body: unknown): readonly unknown[] {
  if (!isRecord(body)) {
    throw new NovaError('E_VIRTUALIZATION_BAD_REQUEST', 'push body must be an object');
  }
  for (const key of Object.keys(body)) {
    if (key !== 'items') {
      throw new NovaError('E_VIRTUALIZATION_BAD_REQUEST', `push body field ${key} is not declared`, { field: key });
    }
  }
  const items = body['items'];
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_DVS_PUSH_ITEMS) {
    throw new NovaError(
      'E_VIRTUALIZATION_BAD_REQUEST',
      `items must be an array of 1 to ${MAX_DVS_PUSH_ITEMS} entries`,
    );
  }
  return items;
}

const AUDIT_QUERY_KEYS = new Set(['action', 'connectorId', 'after', 'limit', 'format']);

interface ParsedAuditQuery {
  readonly query: DvsConnectorAuditQuery;
  readonly format: DvsConnectorAuditFormat;
}

function badAuditQuery(detail: string, field: string): NovaError {
  return new NovaError('E_VIRTUALIZATION_BAD_REQUEST', detail, { field });
}

function parseAuditQuery(url: URL): ParsedAuditQuery {
  for (const key of url.searchParams.keys()) {
    if (!AUDIT_QUERY_KEYS.has(key)) {
      throw badAuditQuery(`audit query parameter ${key} is not declared`, key);
    }
  }
  const actionRaw = url.searchParams.get('action');
  let action: DvsConnectorAuditAction | undefined;
  if (actionRaw !== null) {
    if (!(DVS_CONNECTOR_AUDIT_ACTIONS as readonly string[]).includes(actionRaw)) {
      throw badAuditQuery(`action must be one of ${DVS_CONNECTOR_AUDIT_ACTIONS.join(', ')}`, 'action');
    }
    action = actionRaw as DvsConnectorAuditAction;
  }
  const connectorIdRaw = url.searchParams.get('connectorId');
  let connectorId: string | undefined;
  if (connectorIdRaw !== null) {
    if (connectorIdRaw.length === 0 || connectorIdRaw.length > 128) {
      throw badAuditQuery('connectorId must be a non-empty string of at most 128 characters', 'connectorId');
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
    if (parsed < 1 || parsed > MAX_DVS_CONNECTOR_AUDIT_LIMIT) {
      throw badAuditQuery('limit must be an integer between 1 and 200', 'limit');
    }
    limit = parsed;
  }
  const formatRaw = url.searchParams.get('format');
  let format: DvsConnectorAuditFormat = 'json';
  if (formatRaw !== null) {
    if (!(DVS_CONNECTOR_AUDIT_FORMATS as readonly string[]).includes(formatRaw)) {
      throw badAuditQuery(`format must be one of ${DVS_CONNECTOR_AUDIT_FORMATS.join(', ')}`, 'format');
    }
    format = formatRaw as DvsConnectorAuditFormat;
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

export function createVirtualizationGateway(options: VirtualizationGatewayOptions = {}): VirtualizationGateway {
  const persistence = options.connectorPersistence;
  const registry =
    options.registry ??
    createConnectorRegistry(
      persistence === undefined
        ? {}
        : {
            snapshot: persistence.load(),
            onChange: (snapshot) => persistence.save(snapshot),
          },
    );
  const drivers = createDvsDrivers(options.drivers);
  const plane = createConnectorDataPlane({
    registry,
    drivers,
    tokenSource: options.tokenSource ?? null,
    ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
  });

  return {
    capability: 'virtualization',
    registry,
    register(host: VirtualizationGatewayHost): void {
      host.add('GET', '/control/connectors', (ctx) => {
        const kindParam = ctx.url.searchParams.get('kind');
        const kind = kindParam === null ? undefined : kindParam;
        const connectors = registry.list(kind).map((entry) => ({
          ...entry,
          location: '[redacted]',
          credentialsRef: entry.credentialsRef === null ? null : '[redacted]',
        }));
        return { status: 200, results: { connectors }, applied: host.lsn() };
      });
      host.add('POST', '/control/connectors', (ctx) => {
        const registration = registry.register(ctx.body);
        return { status: 200, results: { connector: registration }, applied: host.lsn() };
      });
      host.add('PUT', '/control/connectors/:id', (ctx) => {
        const id = String(ctx.params['id']);
        const connector = registry.update(id, ctx.body);
        return { status: 200, results: { connector }, applied: host.lsn() };
      });
      host.add('DELETE', '/control/connectors/:id', (ctx) => {
        const id = String(ctx.params['id']);
        registry.remove(id);
        return { status: 200, results: { id, removed: true }, applied: host.lsn() };
      });
      host.add('POST', '/control/connectors/resolve', (ctx) => {
        const body = ctx.body as { kind?: unknown } | null;
        const kind = typeof body === 'object' && body !== null ? body.kind : undefined;
        return { status: 200, results: registry.resolve(String(kind ?? '')), applied: host.lsn() };
      });
      host.add('POST', '/control/connectors/:id/health', async (ctx) => ({
        status: 200,
        results: await plane.health(String(ctx.params['id'])),
        applied: host.lsn(),
      }));
      host.add('POST', '/control/connectors/:id/pull', async (ctx) => {
        const { table } = parsePullBody(ctx.body);
        const { snapshot, decision } = await plane.pull(String(ctx.params['id']), table);
        return {
          status: 200,
          results: {
            connectorId: decision.connectorId,
            decisionId: decision.decisionId,
            table: snapshot.table,
            columns: snapshot.columns,
            rows: snapshot.rows,
            watermark: snapshot.watermark,
            replayDigest: snapshot.replayDigest,
          },
          applied: host.lsn(),
        };
      });
      host.add('POST', '/control/connectors/:id/push', async (ctx) => {
        const items = parsePushBody(ctx.body);
        const id = String(ctx.params['id']);
        const result = await plane.push(id, items);
        return {
          status: 200,
          results: { connectorId: id, applied: result.applied },
          applied: host.lsn(),
        };
      });
      host.add('GET', '/control/connectors/audit', (ctx) => {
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
              'content-disposition': 'attachment; filename="dvs-connector-audit.jsonl"',
              'x-nova-applied': String(host.lsn()),
            },
            body: formatDvsConnectorAuditJsonl(page.entries),
          },
        };
      });
      host.add('GET', '/control/connectors/audit/verify', (ctx) => {
        for (const key of ctx.url.searchParams.keys()) {
          throw badAuditQuery(`audit verification does not take query parameter ${key}`, key);
        }
        return {
          status: 200,
          results: { verification: registry.verifyAudit() },
          applied: host.lsn(),
        };
      });
      host.add('GET', '/control/usage', () => ({
        status: 200,
        results: plane.usage(),
        applied: host.lsn(),
      }));
      host.add('GET', '/control/decisions', () => ({
        status: 200,
        results: plane.decisions(),
        applied: host.lsn(),
      }));
      host.add('GET', '/control/decisions/:id', (ctx) => ({
        status: 200,
        results: plane.decision(String(ctx.params['id'])),
        applied: host.lsn(),
      }));
    },
  };
}

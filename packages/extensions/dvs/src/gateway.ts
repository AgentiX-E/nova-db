import { createConnectorDataPlane } from './data-plane.ts';
import { createDvsDrivers, isValidDvsTableName } from './drivers.ts';
import type { DvsConnectorDriver, DvsTokenSource } from './drivers.ts';
import { NovaError } from './errors.ts';
import { createConnectorRegistry } from './registry.ts';
import type { ConnectorRegistry } from './registry.ts';

export const MAX_DVS_PUSH_ITEMS = 100;

export interface VirtualizationHttpContext {
  readonly tenant: string;
  readonly body: unknown;
  readonly url: URL;
  readonly params: Readonly<Record<string, string>>;
}

export interface VirtualizationHttpReply {
  readonly status: number;
  readonly results: unknown;
  readonly applied: number;
}

export type VirtualizationHttpHandler = (
  ctx: VirtualizationHttpContext,
) => VirtualizationHttpReply | Promise<VirtualizationHttpReply>;

export interface VirtualizationGatewayHost {
  add(method: string, pattern: string, handler: VirtualizationHttpHandler): void;
  lsn(): number;
}

export interface VirtualizationGatewayOptions {
  readonly registry?: ConnectorRegistry;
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

export function createVirtualizationGateway(options: VirtualizationGatewayOptions = {}): VirtualizationGateway {
  const registry = options.registry ?? createConnectorRegistry();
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

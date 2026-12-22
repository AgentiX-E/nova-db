import type { ConnectorRegistry } from './registry.ts';
import { createConnectorRegistry } from './registry.ts';

export interface VirtualizationHttpContext {
  readonly tenant: string;
  readonly body: unknown;
  readonly url: URL;
}

export interface VirtualizationHttpReply {
  readonly status: number;
  readonly results: unknown;
  readonly applied: number;
}

export interface VirtualizationGatewayHost {
  add(method: string, pattern: string, handler: (ctx: VirtualizationHttpContext) => VirtualizationHttpReply): void;
  lsn(): number;
}

export interface VirtualizationGateway {
  readonly capability: 'virtualization';
  readonly registry: ConnectorRegistry;
  register(host: VirtualizationGatewayHost): void;
}

export function createVirtualizationGateway(registry: ConnectorRegistry = createConnectorRegistry()): VirtualizationGateway {
  return {
    capability: 'virtualization',
    registry,
    register(host: VirtualizationGatewayHost): void {
      host.add('GET', '/control/connectors', (ctx) => {
        const kindParam = ctx.url.searchParams.get('kind');
        const kind = kindParam === null ? undefined : kindParam;
        return { status: 200, results: { connectors: registry.list(kind) }, applied: host.lsn() };
      });
      host.add('POST', '/control/connectors', (ctx) => {
        const registration = registry.register(ctx.body);
        return { status: 200, results: { connector: registration }, applied: host.lsn() };
      });
      host.add('POST', '/control/connectors/resolve', (ctx) => {
        const body = ctx.body as { kind?: unknown } | null;
        const kind = typeof body === 'object' && body !== null ? body.kind : undefined;
        return { status: 200, results: registry.resolve(String(kind ?? '')), applied: host.lsn() };
      });
    },
  };
}

import {
  DEFAULT_GCP_CREDENTIALS,
  gcpCredentialDescriptor,
  parseGcpCredentialsUpdate,
  type GcpCredentialsConfig,
} from './credentials.ts';

export interface GcpHttpContext {
  readonly tenant: string;
  readonly body: unknown;
}

export interface GcpHttpReply {
  readonly status: number;
  readonly results: unknown;
  readonly applied: number;
}

export interface GcpGatewayHost {
  add(method: string, pattern: string, handler: (ctx: GcpHttpContext) => GcpHttpReply): void;
  lsn(): number;
}

export interface GcpGateway {
  readonly capability: 'gcp';
  readonly connectors: readonly string[];
  register(host: GcpGatewayHost): void;
}

export function createGcpGateway(): GcpGateway {
  let credentials: GcpCredentialsConfig = DEFAULT_GCP_CREDENTIALS;
  return {
    capability: 'gcp',
    connectors: ['pubsub', 'bigquery', 'gcs'],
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
    },
  };
}

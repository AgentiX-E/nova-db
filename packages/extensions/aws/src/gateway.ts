import {
  AWS_CONNECTOR_KINDS,
  DEFAULT_AWS_CREDENTIALS,
  awsCredentialDescriptor,
  parseAwsCredentialsUpdate,
  type AwsConnectorKind,
  type AwsCredentialsConfig,
} from './credentials.ts';
import {
  createAwsConnectorRegistry,
  parseAwsConnectorLocation,
  type AwsConnectorRegistration,
  type AwsConnectorRegistry,
} from './connectors.ts';
import { createAwsDrivers, type AwsConnectorDriver, type AwsDriverContext } from './drivers.ts';
import { NovaError } from './errors.ts';
import { createAwsCredentialSource, type AwsCredentialSourceHook } from './providers.ts';

export const DEFAULT_AWS_REGION = 'us-east-1';
export const DEFAULT_AWS_REQUEST_TIMEOUT_MS = 5000;
export const MIN_AWS_REQUEST_TIMEOUT_MS = 100;
export const MAX_AWS_REQUEST_TIMEOUT_MS = 60000;

export interface AwsHttpContext {
  readonly tenant: string;
  readonly body: unknown;
  readonly params: Readonly<Record<string, string>>;
}

export interface AwsHttpReply {
  readonly status: number;
  readonly results: unknown;
  readonly applied: number;
}

export interface AwsGatewayHost {
  add(method: string, pattern: string, handler: (ctx: AwsHttpContext) => Promise<AwsHttpReply> | AwsHttpReply): void;
  lsn(): number;
}

/** Second-party extension hooks: wrap the credential chain and override connector drivers. */
export interface AwsExtensionOptions {
  readonly credentials?: AwsCredentialSourceHook;
  readonly overrides?: Partial<Record<AwsConnectorKind, AwsConnectorDriver>>;
}

export function defineAwsExtension(options: AwsExtensionOptions): AwsExtensionOptions {
  return Object.freeze({ ...options });
}

export interface AwsGatewayOptions {
  readonly region?: string;
  readonly endpoint?: string | null;
  readonly requestTimeoutMs?: number;
  readonly extension?: AwsExtensionOptions;
}

export interface AwsGateway {
  readonly capability: 'aws';
  readonly connectors: readonly string[];
  readonly registry: AwsConnectorRegistry;
  register(host: AwsGatewayHost): void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function connectorFailure(id: string, kind: string, error: unknown): NovaError {
  if (error instanceof NovaError) return error;
  return new NovaError('E_AWS_CONNECTOR_FAILED', `AWS connector ${id} (${kind}) call failed: ${errorMessage(error)}`, {
    id,
    kind,
  });
}

function parsePullBody(body: unknown): { readonly query: unknown; readonly cursor: string | null } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new NovaError('E_AWS_BAD_QUERY', 'pull request body must be an object');
  }
  const record = body as Record<string, unknown>;
  const query = record['query'] === undefined ? {} : record['query'];
  const cursorRaw = record['cursor'];
  if (cursorRaw !== undefined && (typeof cursorRaw !== 'string' || cursorRaw.length === 0)) {
    throw new NovaError('E_AWS_BAD_QUERY', 'cursor must be a non-empty string', { field: 'cursor' });
  }
  return { query, cursor: cursorRaw === undefined ? null : (cursorRaw as string) };
}

function parsePushBody(body: unknown): unknown {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new NovaError('E_AWS_BAD_QUERY', 'push request body must be an object');
  }
  return (body as Record<string, unknown>)['items'];
}

/**
 * AWS extension gateway: credential descriptor routes, connector registry routes
 * and the capability-gated connector data plane (pull, push, health).
 */
export function createAwsGateway(options: AwsGatewayOptions = {}): AwsGateway {
  const region = options.region ?? DEFAULT_AWS_REGION;
  const endpoint = options.endpoint ?? null;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_AWS_REQUEST_TIMEOUT_MS;
  const extension = options.extension;
  let credentials: AwsCredentialsConfig = DEFAULT_AWS_CREDENTIALS;
  let credentialSource = createAwsCredentialSource(credentials, extension?.credentials);
  const drivers = createAwsDrivers(extension?.overrides);
  const registry = createAwsConnectorRegistry();

  const contextFor = (registration: AwsConnectorRegistration): AwsDriverContext => {
    return {
      region,
      endpoint,
      requestTimeoutMs,
      credentials: credentialSource,
      target: parseAwsConnectorLocation(registration.kind, registration.location),
    };
  };

  return {
    capability: 'aws',
    connectors: AWS_CONNECTOR_KINDS,
    registry,
    register(host: AwsGatewayHost): void {
      host.add('GET', '/admin/aws/credentials', () => ({
        status: 200,
        results: awsCredentialDescriptor(credentials),
        applied: host.lsn(),
      }));
      host.add('POST', '/admin/aws/credentials', (ctx) => {
        credentials = parseAwsCredentialsUpdate(ctx.body);
        credentialSource = createAwsCredentialSource(credentials, extension?.credentials);
        return { status: 200, results: awsCredentialDescriptor(credentials), applied: host.lsn() };
      });
      host.add('GET', '/admin/connectors', () => ({
        status: 200,
        results: { connectors: registry.list() },
        applied: host.lsn(),
      }));
      host.add('POST', '/admin/connectors', (ctx) => {
        const connector = registry.register(ctx.body);
        return { status: 200, results: { connector }, applied: host.lsn() };
      });
      host.add('POST', '/connectors/:id/pull', async (ctx) => {
        const entry = registry.get(String(ctx.params['id']));
        const driver = drivers.get(entry.kind)!;
        if (driver.pull === undefined || !entry.capabilities.includes('batch-read')) {
          throw new NovaError(
            'E_CAPABILITY_UNSUPPORTED',
            `AWS connector ${entry.id} (${entry.kind}) does not support pull`,
            { id: entry.id, kind: entry.kind },
          );
        }
        const body = parsePullBody(ctx.body);
        try {
          const result = await driver.pull(body.query, body.cursor, contextFor(entry));
          return {
            status: 200,
            results: { rows: result.rows, nextCursor: result.nextCursor, degraded: result.degraded },
            applied: host.lsn(),
          };
        } catch (error) {
          throw connectorFailure(entry.id, entry.kind, error);
        }
      });
      host.add('POST', '/connectors/:id/push', async (ctx) => {
        const entry = registry.get(String(ctx.params['id']));
        const driver = drivers.get(entry.kind)!;
        if (driver.push === undefined || !entry.capabilities.includes('batch-write')) {
          throw new NovaError(
            'E_CAPABILITY_UNSUPPORTED',
            `AWS connector ${entry.id} (${entry.kind}) does not support push`,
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
      host.add('GET', '/connectors/:id/health', async (ctx) => {
        const entry = registry.get(String(ctx.params['id']));
        const driver = drivers.get(entry.kind)!;
        try {
          const health = await driver.health(contextFor(entry));
          return { status: 200, results: { ok: health.ok, message: health.message }, applied: host.lsn() };
        } catch (error) {
          return { status: 200, results: { ok: false, message: errorMessage(error) }, applied: host.lsn() };
        }
      });
    },
  };
}

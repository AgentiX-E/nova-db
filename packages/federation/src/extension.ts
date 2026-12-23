import type { IncomingMessage } from 'node:http';
import type { FederationConfig } from '@agentix-e/novadb-specs';
import {
  type ClusterFederationExtension,
  type ClusterFederationFactory,
  type ClusterFederationHost,
  type ClusterFederationSummary,
  type ClusterRouteRegistrar,
  type RaftLogEntry,
  type AppliedOutcome,
} from '@agentix-e/novadb-cluster';
import { NovaError, isPlainObject } from '@agentix-e/novadb-node';
import {
  FEDERATION_HEADER,
  FederationConfigError,
  parseFederationConfig,
  parseFederationTlsCredentials,
  type ResolvedFederationConfig,
} from './federation.ts';
import { FederationRuntime } from './federation-runtime.ts';

function rejectUnknown(body: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `body.${key} is not a supported field`);
    }
  }
}

class FederationClusterExtension implements ClusterFederationExtension {
  readonly acceptLocalWrites: boolean;
  readonly #config: ResolvedFederationConfig;
  readonly #runtime: FederationRuntime;

  constructor(config: ResolvedFederationConfig, host: ClusterFederationHost) {
    this.acceptLocalWrites = config.acceptLocalWrites;
    this.#config = config;
    this.#runtime = new FederationRuntime({
      config,
      groups: host.groups,
      dataDir: host.dataDir,
      propose: (groupId, command, options) => host.propose(groupId, command, options),
      dump: (groupId) => host.dump(groupId),
    });
  }

  ownsPath(pathname: string): boolean {
    return pathname.startsWith('/federation/');
  }

  authorize(headers: IncomingMessage['headers']): void {
    this.#runtime.verifyAuth(headers.authorization);
    this.#runtime.verifyProtocolHeader(headers[FEDERATION_HEADER] as string | undefined);
  }

  async start(): Promise<void> {
    await this.#runtime.startTransport();
    this.#runtime.start();
  }

  stop(): Promise<void> {
    return this.#runtime.stop();
  }

  /**
   * Validate replacement PEM credentials and rotate the federation peer
   * transport. Rejects with a FederationConfigError when this federation is
   * not configured with TLS, and with a named NovaError when the transport is
   * not active.
   */
  async reloadTransportTls(input: unknown): Promise<{ readonly tlsReloads: number }> {
    if (this.#config.tls === null) {
      throw new FederationConfigError('federation is not configured with tls');
    }
    const credentials = parseFederationTlsCredentials(input);
    return this.#runtime.reloadTransportTls(credentials);
  }

  onApplied(groupId: string, entry: RaftLogEntry, outcome: AppliedOutcome): void {
    this.#runtime.recordApplied(groupId, entry, outcome);
  }

  summary(): ClusterFederationSummary {
    return {
      allow: this.#config.allow,
      timeoutMs: this.#config.timeoutMs,
      quotaPerMinute: this.#config.quotaPerMinute,
      remoteKnowsLocalWatermark: false,
    };
  }

  registerRoutes(registrar: ClusterRouteRegistrar): void {
    const runtime = this.#runtime;
    registrar.get('/federation/status', () => runtime.status());
    registrar.get('/federation/cdc', () => runtime.cdcWatermarks());
    registrar.post('/federation/sync', async (context) => {
      if (context.body !== undefined) {
        if (!isPlainObject(context.body)) {
          throw new NovaError('E_VALIDATION_FAILED', 'request body must be an object');
        }
        rejectUnknown(context.body, []);
      }
      return runtime.sync();
    });
    registrar.post('/federation/retry', (context) => {
      if (!isPlainObject(context.body)) {
        throw new NovaError('E_VALIDATION_FAILED', 'request body must be an object');
      }
      rejectUnknown(context.body, ['peer']);
      if (typeof context.body.peer !== 'string' || context.body.peer.length === 0) {
        throw new NovaError('E_VALIDATION_FAILED', 'peer must be a non-empty string');
      }
      const peer = context.body.peer;
      return { peer, requeued: runtime.retryDeadLetters(peer) };
    });
    const rejectHttpPeerBridge = (): void => {
      if (this.#config.tls !== null) {
        throw new NovaError(
          'E_FEDERATION_FORBIDDEN',
          'federation peer traffic requires the configured mTLS transport',
        );
      }
    };
    registrar.post('/federation/envelopes', (context) => {
      rejectHttpPeerBridge();
      return runtime.ingest(context.body);
    });
    registrar.post('/federation/digest', (context) => {
      rejectHttpPeerBridge();
      return runtime.digest(context.body);
    });
    registrar.post('/federation/bucket-keys', (context) => {
      rejectHttpPeerBridge();
      return runtime.bucketKeys(context.body);
    });
    registrar.post('/federation/watermark', (context) => {
      rejectHttpPeerBridge();
      return runtime.watermark(context.body);
    });
  }
}

/**
 * Build the extension factory injected into a cluster node. The federation
 * configuration is validated when the cluster constructs the extension.
 */
export function createFederationExtension(config: FederationConfig): ClusterFederationFactory {
  return (host) => new FederationClusterExtension(parseFederationConfig(config), host);
}

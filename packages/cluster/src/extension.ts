import type { IncomingMessage } from 'node:http';
import type { ClusterCommand, ClusterCommandResult, ClusterKvDump } from '@agentix-e/novadb-specs';
import type { RaftLogEntry } from './raft.ts';
import type { AppliedOutcome } from './state.ts';

/** Settled HTTP request fields handed to an extension-owned route. */
export interface ClusterRouteContext {
  readonly method: string;
  readonly url: URL;
  readonly headers: IncomingMessage['headers'];
  readonly body: unknown;
}

export type ClusterExtensionHandler = (context: ClusterRouteContext) => unknown | Promise<unknown>;

/** Narrow route registrar exposed to an extension layered above the cluster package. */
export interface ClusterRouteRegistrar {
  get(pattern: string, handler: ClusterExtensionHandler): void;
  post(pattern: string, handler: ClusterExtensionHandler): void;
  applied(): number;
}

/** Cluster-owned capabilities supplied to an extension factory at construction time. */
export interface ClusterFederationHost {
  readonly dataDir: string;
  readonly groups: readonly string[];
  propose(
    groupId: string,
    command: ClusterCommand,
    options?: { readonly requestId?: string; readonly fencingToken?: string },
  ): Promise<ClusterCommandResult>;
  dump(groupId: string): ClusterKvDump;
}

export interface ClusterFederationSummary {
  readonly allow: readonly string[];
  readonly timeoutMs: number | null;
  readonly quotaPerMinute: number | null;
  readonly remoteKnowsLocalWatermark: false;
}

/**
 * Extension port implemented by a package layered above this cluster package.
 * The cluster never imports the upper package; the upper package injects a
 * factory that receives the host capabilities.
 */
export interface ClusterFederationExtension {
  /** Whether the layered federation topology accepts local data-plane writes. */
  readonly acceptLocalWrites: boolean;
  ownsPath(pathname: string): boolean;
  authorize(headers: IncomingMessage['headers']): void;
  start(): void | Promise<void>;
  stop(): Promise<void>;
  /**
   * Rotate the credentials of the layered federation peer transport when the
   * extension runs one. The cluster forwards an operator-supplied value and
   * returns the extension's reload summary; the extension validates it.
   */
  reloadTransportTls(input: unknown): Promise<{ readonly tlsReloads: number }>;
  onApplied(groupId: string, entry: RaftLogEntry, outcome: AppliedOutcome): void;
  summary(): ClusterFederationSummary;
  registerRoutes(registrar: ClusterRouteRegistrar): void;
}

export type ClusterFederationFactory = (host: ClusterFederationHost) => ClusterFederationExtension;

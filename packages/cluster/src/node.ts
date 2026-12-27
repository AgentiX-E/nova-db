import { createHash, createPrivateKey, timingSafeEqual, X509Certificate } from 'node:crypto';
import { createSecureContext } from 'node:tls';
import { createServer } from 'node:http';
import { join } from 'node:path';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { Server as HttpsServer } from 'node:https';
import type {
  ClusterCheckpointResult,
  ClusterCommand,
  ClusterCommandResult,
  ClusterConsistency,
  ClusterGroupLeader,
  ClusterGroupStatus,
  ClusterKvDump,
  ClusterPartitionRecord,
  ClusterPeerConfig,
  ClusterReadProof,
  ClusterReadResult,
  ClusterRole,
} from '@agentix-e/novadb-specs';
import {
  NovaError,
  Router,
  envelope,
  isNovaErrorCode,
  isPlainObject,
  type NovaErrorCode,
} from '@agentix-e/novadb-node';
import type {
  ClusterFederationExtension,
  ClusterFederationFactory,
  ClusterFederationSummary,
} from './extension.ts';
import {
  ClusterConfigError,
  DEFAULT_RAFT_CONFIG,
  RaftGroup,
  parseFencingToken,
  parseRaftConfig,
  type RaftConfig,
} from './raft.ts';
import type {
  ClusterMessage,
  EngineForwardReply,
  EngineForwardRequest,
  ForwardCommandMessage,
  ForwardCommandReply,
  ForwardEngineMessage,
  ForwardEngineReply,
  ForwardReadMessage,
  ForwardReadReply,
} from './protocol.ts';
import { ENGINE_GATEWAY_ROUTES, assertEngineRoute, executeEngineRoute } from './engine-gateway.ts';
import { ClusterRaftTransport, assignNodeNumbers } from './raft-transport.ts';
import { ClusterTransport, ClusterTransportError } from './transport.ts';
import {
  ClusterUpgradeSurface,
  parseClusterUpgradePorts,
  parseUpgradeRecoveryRequest,
  translateUpgradeControlError,
  type ClusterUpgradeAutoRecoveryReport,
  type ClusterUpgradePorts,
} from './upgrade.ts';
import {
  CLUSTER_UPGRADE_JOURNAL_FILE,
  parseUpgradeJournalSettings,
  type ClusterUpgradeJournalSettings,
} from './upgrade-journal.ts';
import type { ClusterMember } from '@agentix-e/db-cluster/assemblers';
import type { RollingUpgradeStatus } from '@agentix-e/db-node/rollingupgrade';

const NODE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const GROUP_INCLUDE_VALUES: readonly string[] = [
  'groups',
  'topology',
  'liveness',
  'federation',
  'capacity',
];
const MAX_CLUSTER_BODY_BYTES = 2 * 1024 * 1024;
const CONSISTENCY_VALUES: readonly string[] = ['lease', 'readindex', 'auto'];
const CLUSTER_CAPABILITIES: readonly string[] = [
  'cluster',
  'multi-raft',
  'read-index',
  'lease-read',
  'snapshots',
  'fencing',
  'idempotency',
  'kv',
  'engine',
  'tables',
  'items',
  'views',
  'tenancy',
];
const ENGINE_FORWARD_HEADER_NAMES: readonly string[] = [
  'idempotency-key',
  'if-match',
  'if-none-match',
  'x-nova-tenant',
  'x-nova-principal',
];

/** Raised internally for a malformed cluster configuration; surfaced by the CLI. */
export interface ClusterTlsConfig {
  readonly cert: string;
  readonly key: string;
  readonly ca: string;
  /** Optional PEM-encoded X.509 revocation list enforced on both directions. */
  readonly crl?: string;
}

export interface ClusterHttpTlsConfig {
  readonly cert: string;
  readonly key: string;
  /** Optional trust anchors for client certificates; when present the gateway requires mTLS. */
  readonly ca?: string;
  /** Optional PEM-encoded X.509 revocation list enforced when client certificates are required. */
  readonly crl?: string;
}

export interface ClusterNodeConfig {
  readonly nodeId: string;
  readonly host: string;
  readonly raftPort: number;
  readonly httpPort: number;
  readonly peers: readonly ClusterPeerConfig[];
  readonly groups: number;
  readonly dataDir: string;
  readonly raft?: Partial<RaftConfig>;
  readonly authToken?: string;
  readonly operationTimeoutMs?: number;
  readonly federation?: ClusterFederationFactory;
  readonly upgrade?: ClusterUpgradePorts;
  /** Durable upgrade journal path; `null` disables it; defaults inside `dataDir`. */
  readonly upgradeJournalFile?: string | null;
  /** Retention, compaction and durability tuning for the upgrade journal. */
  readonly upgradeJournal?: ClusterUpgradeJournalSettings;
  /** Attempt to resume the newest interrupted upgrade plan when the node starts. */
  readonly upgradeAutoRecover?: boolean;
  readonly tls?: ClusterTlsConfig;
  readonly httpTls?: ClusterHttpTlsConfig;
}

export interface ResolvedNodeConfig {
  readonly nodeId: string;
  readonly host: string;
  readonly raftPort: number;
  readonly httpPort: number;
  readonly peers: readonly ClusterPeerConfig[];
  readonly groups: number;
  readonly dataDir: string;
  readonly raft: RaftConfig;
  readonly authToken?: string;
  readonly operationTimeoutMs: number;
  readonly federation?: ClusterFederationFactory;
  readonly upgrade?: ClusterUpgradePorts;
  readonly upgradeJournalFile?: string | null;
  readonly upgradeJournal?: ClusterUpgradeJournalSettings;
  readonly upgradeAutoRecover?: boolean;
  readonly tls: ClusterTlsConfig | null;
  readonly httpTls: ClusterHttpTlsConfig | null;
}

interface HttpContext {
  readonly method: string;
  readonly url: URL;
  readonly headers: IncomingMessage['headers'];
  readonly body: unknown;
}

interface ClusterReply {
  readonly status: number;
  readonly results?: unknown;
  readonly applied: number;
  readonly duplicate?: boolean;
  readonly headers?: Readonly<Record<string, string>>;
  readonly readBarrier?: string;
  readonly via?: string;
  readonly extraChecks?: Readonly<Record<string, unknown>>;
  readonly shutdown?: boolean;
}

export interface ClusterNodeAddress {
  readonly host: string;
  readonly raftPort: number;
  readonly httpPort: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function tlsPem(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ClusterConfigError(`${path} must be a non-empty PEM string`);
  }
  return value;
}

function certificateCommonName(certificate: X509Certificate): string | null {
  for (const line of certificate.subject.split('\n')) {
    if (line.startsWith('CN=')) return line.slice(3);
  }
  return null;
}

function parseClusterTls(value: unknown, nodeId: string): ClusterTlsConfig | null {
  if (value === undefined) return null;
  if (!isRecord(value)) throw new ClusterConfigError('tls must be an object');
  for (const key of Object.keys(value)) {
    if (key !== 'cert' && key !== 'key' && key !== 'ca' && key !== 'crl') {
      throw new ClusterConfigError(`tls.${key} is not a supported field`);
    }
  }
  const cert = tlsPem(value['cert'], 'tls.cert');
  const key = tlsPem(value['key'], 'tls.key');
  const ca = tlsPem(value['ca'], 'tls.ca');
  const crl = 'crl' in value ? tlsPem(value['crl'], 'tls.crl') : undefined;
  try {
    const certificate = new X509Certificate(cert);
    new X509Certificate(ca);
    if (!certificate.checkPrivateKey(createPrivateKey(key))) {
      throw new ClusterConfigError('tls.cert does not match tls.key');
    }
    if (certificateCommonName(certificate) !== nodeId) {
      throw new ClusterConfigError(`tls.cert common name must equal nodeId ${nodeId}`);
    }
  } catch (error) {
    if (error instanceof ClusterConfigError) throw error;
    throw new ClusterConfigError('tls must carry valid certificate, key and CA PEM blocks');
  }
  if (crl !== undefined) {
    try {
      createSecureContext({ crl });
    } catch {
      throw new ClusterConfigError('tls.crl must be a valid PEM X.509 CRL');
    }
  }
  return Object.freeze({ cert, key, ca, ...(crl === undefined ? {} : { crl }) });
}

function parseClusterHttpTls(value: unknown, nodeId: string): ClusterHttpTlsConfig | null {
  if (value === undefined) return null;
  if (!isRecord(value)) throw new ClusterConfigError('httpTls must be an object');
  for (const key of Object.keys(value)) {
    if (key !== 'cert' && key !== 'key' && key !== 'ca' && key !== 'crl') {
      throw new ClusterConfigError(`httpTls.${key} is not a supported field`);
    }
  }
  const cert = tlsPem(value['cert'], 'httpTls.cert');
  const key = tlsPem(value['key'], 'httpTls.key');
  const ca = 'ca' in value ? tlsPem(value['ca'], 'httpTls.ca') : undefined;
  const crl = 'crl' in value ? tlsPem(value['crl'], 'httpTls.crl') : undefined;
  if (crl !== undefined && ca === undefined) {
    throw new ClusterConfigError('httpTls.crl requires httpTls.ca');
  }
  try {
    const certificate = new X509Certificate(cert);
    if (!certificate.checkPrivateKey(createPrivateKey(key))) {
      throw new ClusterConfigError('httpTls.cert does not match httpTls.key');
    }
    if (certificateCommonName(certificate) !== nodeId) {
      throw new ClusterConfigError(`httpTls.cert common name must equal nodeId ${nodeId}`);
    }
  } catch (error) {
    if (error instanceof ClusterConfigError) throw error;
    throw new ClusterConfigError('httpTls must carry valid certificate and key PEM blocks');
  }
  if (ca !== undefined) {
    try {
      new X509Certificate(ca);
    } catch {
      throw new ClusterConfigError('httpTls.ca must be a valid PEM X.509 certificate');
    }
  }
  if (crl !== undefined) {
    try {
      createSecureContext({ crl });
    } catch {
      throw new ClusterConfigError('httpTls.crl must be a valid PEM X.509 CRL');
    }
  }
  return Object.freeze({
    cert,
    key,
    ...(ca === undefined ? {} : { ca }),
    ...(crl === undefined ? {} : { crl }),
  });
}

function httpTlsOptions(tls: ClusterHttpTlsConfig): {
  readonly cert: string;
  readonly key: string;
  readonly minVersion: 'TLSv1.3';
  readonly ca?: string;
  readonly crl?: string;
  readonly requestCert?: boolean;
  readonly rejectUnauthorized?: boolean;
} {
  return {
    cert: tls.cert,
    key: tls.key,
    minVersion: 'TLSv1.3',
    ...(tls.ca === undefined
      ? {}
      : { ca: tls.ca, requestCert: true, rejectUnauthorized: true }),
    ...(tls.crl === undefined ? {} : { crl: tls.crl }),
  };
}

function expectNodeId(value: unknown, path: string): string {
  if (typeof value !== 'string' || !NODE_ID_PATTERN.test(value)) {
    throw new ClusterConfigError(`${path} must match [A-Za-z0-9][A-Za-z0-9_-]{0,63}`);
  }
  return value;
}

function expectPort(value: unknown, path: string, min: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > 65535) {
    throw new ClusterConfigError(`${path} must be an integer in [${min}, 65535]`);
  }
  return value;
}

/** Validate and freeze the cluster node configuration. */
export function parseClusterNodeConfig(config: ClusterNodeConfig): ResolvedNodeConfig {
  const nodeId = expectNodeId(config.nodeId, 'nodeId');
  if (typeof config.host !== 'string' || config.host.length === 0) {
    throw new ClusterConfigError('host must be a non-empty string');
  }
  if (typeof config.dataDir !== 'string' || config.dataDir.length === 0) {
    throw new ClusterConfigError('dataDir must be a non-empty string');
  }
  if (!Number.isInteger(config.groups) || config.groups < 1 || config.groups > 1024) {
    throw new ClusterConfigError('groups must be an integer in [1, 1024]');
  }
  if (!Array.isArray(config.peers)) throw new ClusterConfigError('peers must be an array');
  const seen = new Set<string>([nodeId]);
  const peers: ClusterPeerConfig[] = config.peers.map((peer, index) => {
    if (!isRecord(peer)) throw new ClusterConfigError(`peers[${index}] must be an object`);
    const peerId = expectNodeId(peer.nodeId, `peers[${index}].nodeId`);
    if (seen.has(peerId)) {
      throw new ClusterConfigError(`peers[${index}].nodeId duplicates ${peerId}`);
    }
    seen.add(peerId);
    if (typeof peer.host !== 'string' || peer.host.length === 0) {
      throw new ClusterConfigError(`peers[${index}].host must be a non-empty string`);
    }
    const port = expectPort(peer.port, `peers[${index}].port`, 1);
    return { nodeId: peerId, host: peer.host, port };
  });
  const raftPort = expectPort(config.raftPort, 'raftPort', 0);
  const httpPort = expectPort(config.httpPort, 'httpPort', 0);
  const operationTimeoutMs = config.operationTimeoutMs ?? 3000;
  if (
    typeof operationTimeoutMs !== 'number' ||
    !Number.isInteger(operationTimeoutMs) ||
    operationTimeoutMs < 1 ||
    operationTimeoutMs > 600_000
  ) {
    throw new ClusterConfigError('operationTimeoutMs must be an integer in [1, 600000]');
  }
  if (
    config.authToken !== undefined &&
    (typeof config.authToken !== 'string' || config.authToken.length === 0)
  ) {
    throw new ClusterConfigError('authToken must be a non-empty string when provided');
  }
  if (config.federation !== undefined && typeof config.federation !== 'function') {
    throw new ClusterConfigError('federation must be an extension factory function');
  }
  const upgrade = config.upgrade === undefined ? undefined : parseClusterUpgradePorts(config.upgrade);
  if (
    config.upgradeJournalFile !== undefined &&
    config.upgradeJournalFile !== null &&
    (typeof config.upgradeJournalFile !== 'string' || config.upgradeJournalFile.length === 0)
  ) {
    throw new ClusterConfigError('upgradeJournalFile must be a non-empty string or null');
  }
  const upgradeJournal =
    config.upgradeJournal === undefined
      ? undefined
      : parseUpgradeJournalSettings(config.upgradeJournal);
  if (config.upgradeAutoRecover !== undefined && typeof config.upgradeAutoRecover !== 'boolean') {
    throw new ClusterConfigError('upgradeAutoRecover must be a boolean');
  }
  if (config.upgradeAutoRecover === true && upgrade === undefined) {
    throw new ClusterConfigError('upgradeAutoRecover requires upgrade ports');
  }
  return Object.freeze({
    nodeId,
    host: config.host,
    raftPort,
    httpPort,
    peers: Object.freeze(peers),
    groups: config.groups,
    dataDir: config.dataDir,
    raft: parseRaftConfig(config.raft),
    ...(config.authToken === undefined ? {} : { authToken: config.authToken }),
    operationTimeoutMs,
    ...(config.federation === undefined ? {} : { federation: config.federation }),
    ...(upgrade === undefined ? {} : { upgrade }),
    ...(config.upgradeJournalFile === undefined
      ? {}
      : { upgradeJournalFile: config.upgradeJournalFile }),
    ...(upgradeJournal === undefined ? {} : { upgradeJournal }),
    ...(config.upgradeAutoRecover === undefined
      ? {}
      : { upgradeAutoRecover: config.upgradeAutoRecover }),
    tls: parseClusterTls(config.tls, nodeId),
    httpTls: parseClusterHttpTls(config.httpTls, nodeId),
  });
}

/** Map a transport or forwarded error code onto the product error catalog. */
export function mapTransportCode(code: string): NovaErrorCode {
  switch (code) {
    case 'E_NOT_LEADER':
    case 'E_NO_QUORUM':
    case 'E_QUORUM_UNCONFIRMED':
    case 'E_STORAGE_EPOCH_FENCED':
    case 'E_VALIDATION_FAILED':
    case 'E_NOT_FOUND':
    case 'E_UNAUTHORIZED':
      return code;
    default:
      return 'E_NO_QUORUM';
  }
}

/** Convert any transport failure into a named NovaError. */
export function toNovaTransportError(error: unknown, context: Record<string, unknown>): NovaError {
  if (error instanceof NovaError) return error;
  if (error instanceof ClusterTransportError) {
    return new NovaError(mapTransportCode(error.code), error.message, {
      ...context,
      transport: error.code,
    });
  }
  return new NovaError('E_INTERNAL', error instanceof Error ? error.message : 'cluster operation failed', context);
}

/** Rebuild a forwarded engine error as a named NovaError, preserving catalog codes. */
export function forwardedNovaError(
  code: string,
  detail: string,
  context: Readonly<Record<string, unknown>>,
): NovaError {
  if (isNovaErrorCode(code)) return new NovaError(code, detail, context);
  return new NovaError(mapTransportCode(code), detail, context);
}

/** Convert a handler failure into the structured forwarded-error fields. */
export function forwardErrorFields(error: unknown): { readonly code: string; readonly detail: string } {
  if (error instanceof NovaError) {
    return { code: error.code, detail: error.message };
  }
  return {
    code: 'E_INTERNAL',
    detail: error instanceof Error ? error.message : 'cluster request failed',
  };
}

/** Deterministic FNV-1a group selection for key-hashed Multi-Raft sharding. */
export function groupForKey(key: string, groups: number): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return String((hash % groups) + 1);
}

function rejectUnknown(body: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `body.${key} is not a supported field`);
    }
  }
}

function validKey(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) {
    throw new NovaError('E_VALIDATION_FAILED', 'key must be a non-empty string of at most 256 characters');
  }
  return value;
}

/** Validate an HTTP command body and return the command plus optional fencing token. */
export function parseClusterCommand(body: unknown): {
  readonly command: ClusterCommand;
  readonly fencingToken?: string;
} {
  if (!isPlainObject(body)) {
    throw new NovaError('E_VALIDATION_FAILED', 'request body must be an object');
  }
  const fencingToken = body.fencingToken;
  if (fencingToken !== undefined) {
    if (typeof fencingToken !== 'string' || parseFencingToken(fencingToken) === null) {
      throw new NovaError('E_VALIDATION_FAILED', 'fencingToken must be <term>:<index>');
    }
  }
  const op = body.op;
  if (op === 'SET') {
    rejectUnknown(body, ['op', 'key', 'value', 'fencingToken']);
    const key = validKey(body.key);
    if (typeof body.value !== 'string') {
      throw new NovaError('E_VALIDATION_FAILED', 'value must be a string for SET');
    }
    return {
      command: { op: 'SET', key, value: body.value },
      ...(fencingToken === undefined ? {} : { fencingToken: fencingToken as string }),
    };
  }
  if (op === 'DELETE') {
    rejectUnknown(body, ['op', 'key', 'fencingToken']);
    const key = validKey(body.key);
    return {
      command: { op: 'DELETE', key },
      ...(fencingToken === undefined ? {} : { fencingToken: fencingToken as string }),
    };
  }
  if (op === 'CAS') {
    rejectUnknown(body, ['op', 'key', 'expected', 'value', 'fencingToken']);
    const key = validKey(body.key);
    if (typeof body.value !== 'string') {
      throw new NovaError('E_VALIDATION_FAILED', 'value must be a string for CAS');
    }
    const expected = body.expected ?? null;
    if (expected !== null && typeof expected !== 'string') {
      throw new NovaError('E_VALIDATION_FAILED', 'expected must be a string or null for CAS');
    }
    return {
      command: { op: 'CAS', key, expected, value: body.value },
      ...(fencingToken === undefined ? {} : { fencingToken: fencingToken as string }),
    };
  }
  throw new NovaError('E_VALIDATION_FAILED', "op must be 'SET', 'DELETE' or 'CAS'");
}

async function readClusterBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk as Uint8Array);
    total += buffer.length;
    if (total > MAX_CLUSTER_BODY_BYTES) {
      throw new NovaError('E_PAYLOAD_TOO_LARGE', `request body exceeds ${MAX_CLUSTER_BODY_BYTES} bytes`);
    }
    chunks.push(buffer);
  }
  if (total === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new NovaError('E_BAD_JSON', 'request body is not valid JSON');
  }
}

function checkBearer(header: string | undefined, expectedToken: string): void {
  if (header === undefined || !header.startsWith('Bearer ')) {
    throw new NovaError('E_UNAUTHORIZED', 'Bearer token is required');
  }
  const presented = createHash('sha256').update(header.slice('Bearer '.length)).digest();
  const expected = createHash('sha256').update(expectedToken).digest();
  if (!timingSafeEqual(presented, expected)) {
    throw new NovaError('E_UNAUTHORIZED', 'Bearer token is not recognized');
  }
}

/**
 * A complete Multi-Raft single-cluster node: several consensus groups share a
 * real TCP transport, durable group state and an HTTP gateway that forwards
 * writes and reads to each group's leader.
 */
export class ClusterNode {
  readonly config: ResolvedNodeConfig;
  readonly #transport: ClusterTransport;
  readonly #raftTransport: ClusterRaftTransport;
  readonly #groups = new Map<string, RaftGroup>();
  readonly #peerById = new Map<string, ClusterPeerConfig>();
  readonly #partitions = new Map<string, ClusterPartitionRecord>();
  readonly #router = new Router<HttpContext, ClusterReply>();
  readonly #federation: ClusterFederationExtension | null;
  readonly #upgrade: ClusterUpgradeSurface | null;
  #autoRecovery: ClusterUpgradeAutoRecoveryReport | null = null;
  #capabilities: readonly string[];
  #tls: ClusterTlsConfig | null;
  #tlsReloads = 0;
  #httpTls: ClusterHttpTlsConfig | null;
  #httpTlsReloads = 0;
  #httpServer: Server | HttpsServer | null = null;
  #httpPort: number | null = null;
  #closing: Promise<void> | null = null;
  #started = false;

  constructor(config: ClusterNodeConfig) {
    this.config = parseClusterNodeConfig(config);
    this.#tls = this.config.tls;
    this.#httpTls = this.config.httpTls;
    for (const peer of this.config.peers) this.#peerById.set(peer.nodeId, peer);
    this.#transport = new ClusterTransport({
      nodeId: this.config.nodeId,
      host: this.config.host,
      port: this.config.raftPort,
      peers: this.config.peers,
      handler: (from, message) => this.#onMessage(from, message),
      ...(this.#tls === null ? {} : { tls: this.#tls }),
    });
    const members = [this.config.nodeId, ...this.config.peers.map((peer) => peer.nodeId)];
    const identity = assignNodeNumbers(members);
    this.#raftTransport = new ClusterRaftTransport({
      identity,
      nodeId: this.config.nodeId,
      sendFrame: (peerId, message) => this.#transport.send(peerId, message),
      isPartitioned: (groupId, peerId) => this.#isPartitioned(groupId, peerId),
    });
    const groupIds = Array.from({ length: this.config.groups }, (_value, index) => String(index + 1));
    this.#capabilities = this.#collectCapabilities();
    this.#federation =
      this.config.federation === undefined
        ? null
        : this.config.federation({
            dataDir: this.config.dataDir,
            groups: groupIds,
            propose: (groupId, command, options) =>
              this.#proposeLocal(groupId, command, options ?? {}),
            dump: (groupId) => this.dump(groupId),
          });
    for (const groupId of groupIds) {
      const group = new RaftGroup({
        groupId,
        nodeId: this.config.nodeId,
        members,
        dataDir: this.config.dataDir,
        config: this.config.raft,
        transport: this.#raftTransport,
        onApplied: (entry, outcome) => this.#federation?.onApplied(groupId, entry, outcome),
      });
      this.#groups.set(groupId, group);
    }
    this.#upgrade =
      this.config.upgrade === undefined
        ? null
        : new ClusterUpgradeSurface({
            ports: this.config.upgrade,
            members: () => this.#upgradeMembers(),
            isAlive: (member) =>
              this.config.upgrade?.isAlive === undefined
                ? this.#memberAlive(member)
                : this.config.upgrade.isAlive(member),
            journalFile:
              this.config.upgradeJournalFile === undefined
                ? join(this.config.dataDir, CLUSTER_UPGRADE_JOURNAL_FILE)
                : this.config.upgradeJournalFile,
            ...(this.config.upgradeJournal === undefined
              ? {}
              : { journalSettings: this.config.upgradeJournal }),
          });
    this.#registerRoutes();
    this.#registerEngineRoutes();
  }

  get httpPort(): number | null {
    return this.#httpPort;
  }

  get raftPort(): number | null {
    return this.#transport.boundPort;
  }

  /**
   * Validate and hot-rotate the consensus transport TLS material (certificate,
   * private key, trust anchors and optional revocation list). The listener and
   * every new dial switch to the new material and existing connections are
   * dropped so all peers re-authenticate. Invalid material throws a
   * ClusterConfigError while the active credentials keep serving.
   */
  reloadTls(tls: ClusterTlsConfig): void {
    if (this.#closing !== null) {
      throw new ClusterConfigError('cluster node is closed');
    }
    if (this.#tls === null) {
      throw new ClusterConfigError('cluster node was not configured with tls');
    }
    const next = parseClusterTls(tls, this.config.nodeId);
    if (next === null) {
      throw new ClusterConfigError('tls must be an object');
    }
    this.#transport.updateTls(next);
    this.#tls = next;
    this.#tlsReloads += 1;
    this.#capabilities = this.#collectCapabilities();
  }

  /**
   * Validate and hot-rotate the HTTP gateway TLS material. The gateway keeps
   * its Bearer token check in every mode; configuring trust anchors additionally
   * requires a CA-verified client certificate. Invalid material throws a
   * ClusterConfigError while the active context keeps serving.
   */
  reloadHttpTls(input: ClusterHttpTlsConfig): void {
    if (this.#closing !== null) {
      throw new ClusterConfigError('cluster node is closed');
    }
    if (this.#httpTls === null) {
      throw new ClusterConfigError('cluster node was not configured with http tls');
    }
    const next = parseClusterHttpTls(input, this.config.nodeId);
    if (next === null) {
      throw new ClusterConfigError('httpTls must be an object');
    }
    if (this.#httpServer !== null) {
      (this.#httpServer as HttpsServer).setSecureContext(httpTlsOptions(next));
    }
    this.#httpTls = next;
    this.#httpTlsReloads += 1;
    this.#capabilities = this.#collectCapabilities();
  }

  /**
   * Validate and hot-rotate the federation peer transport credentials when the
   * node hosts a federation extension. The extension owns validation and
   * rotation; the node only rejects closed nodes and nodes without federation.
   */
  async reloadFederationTls(input: unknown): Promise<{ readonly tlsReloads: number }> {
    if (this.#closing !== null) {
      throw new ClusterConfigError('cluster node is closed');
    }
    const federation = this.#federation;
    if (federation === null) {
      throw new ClusterConfigError('cluster node has no federation extension');
    }
    return federation.reloadTransportTls(input);
  }

  #collectCapabilities(): readonly string[] {
    const capabilities = [...CLUSTER_CAPABILITIES];
    if (this.#tls !== null) {
      capabilities.push('mtls');
      if (this.#tls.crl !== undefined) capabilities.push('mtls-crl');
    }
    if (this.#httpTls !== null) {
      capabilities.push('https');
      if (this.#httpTls.ca !== undefined) {
        capabilities.push('http-mtls');
        if (this.#httpTls.crl !== undefined) capabilities.push('http-mtls-crl');
      }
    }
    if (this.config.federation !== undefined) capabilities.push('federation');
    if (this.config.upgrade !== undefined) capabilities.push('rolling-upgrade');
    if (this.config.upgradeAutoRecover === true) capabilities.push('upgrade-auto-recovery');
    return Object.freeze(capabilities);
  }

  async start(): Promise<ClusterNodeAddress> {
    if (this.#started) {
      throw new ClusterConfigError('cluster node is already started');
    }
    const raftPort = await this.#transport.start();
    const handler = (req: IncomingMessage, res: ServerResponse): void => {
      void this.#handleHttp(req, res);
    };
    const server: Server | HttpsServer =
      this.#httpTls === null
        ? createServer(handler)
        : createHttpsServer(httpTlsOptions(this.#httpTls), handler);
    let httpPort: number;
    try {
      httpPort = await new Promise<number>((resolve, reject) => {
        const onError = (error: Error): void => {
          server.off('listening', onListening);
          reject(new ClusterConfigError(`cluster HTTP listen failed: ${error.message}`));
        };
        const onListening = (): void => {
          server.off('error', onError);
          const address = server.address() as { port: number };
          resolve(address.port);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(this.config.httpPort, this.config.host);
      });
    } catch (error) {
      await this.#transport.close();
      throw error;
    }
    this.#httpServer = server;
    this.#httpPort = httpPort;
    try {
      for (const group of this.#groups.values()) await group.start();
    } catch (error) {
      await Promise.all([...this.#groups.values()].map((group) => group.stop()));
      this.#httpServer = null;
      this.#httpPort = null;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await this.#transport.close();
      throw error;
    }
    this.#started = true;
    await this.#federation?.start();
    const upgrade = this.#upgrade;
    if (upgrade !== null && this.config.upgradeAutoRecover === true) {
      this.#autoRecovery = upgrade.autoRecover();
    }
    return { host: this.config.host, raftPort, httpPort };
  }

  close(): Promise<void> {
    if (this.#closing !== null) return this.#closing;
    this.#closing = (async () => {
      await this.#federation?.stop();
      await Promise.all([...this.#groups.values()].map((group) => group.stop()));
      const server = this.#httpServer;
      this.#httpServer = null;
      this.#started = false;
      if (server !== null) {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
      }
      await this.#transport.close();
    })();
    return this.#closing;
  }

  #partitionId(groupId: string, nodeId: string): string {
    return `${groupId}-${nodeId}`;
  }

  #isPartitioned(groupId: string, peerId: string): boolean {
    return this.#partitions.has(this.#partitionId(groupId, peerId));
  }

  #requireGroup(groupId: string): RaftGroup {
    const group = this.#groups.get(groupId);
    if (group === undefined) {
      throw new NovaError('E_NOT_FOUND', `unknown cluster group ${groupId}`, { groupId });
    }
    return group;
  }

  async #onMessage(from: string, message: ClusterMessage): Promise<ClusterMessage | null> {
    switch (message.type) {
      case 'raftFrame': {
        this.#raftTransport.deliver(from, message);
        return null;
      }
      case 'forwardCommand':
        return this.#handleForwardCommand(message);
      case 'forwardRead':
        return this.#handleForwardRead(message);
      case 'forwardEngine':
        return this.#handleForwardEngine(message);
      default:
        return { type: 'rpcError', code: 'E_BAD_REQUEST', detail: 'unexpected message type' };
    }
  }

  async #handleForwardCommand(message: ForwardCommandMessage): Promise<ForwardCommandReply> {
    try {
      const result = await this.#proposeLocal(message.groupId, message.command, {
        ...(message.requestId === undefined ? {} : { requestId: message.requestId }),
        ...(message.fencingToken === undefined ? {} : { fencingToken: message.fencingToken }),
      });
      return { type: 'forwardCommandReply', ok: true, result };
    } catch (error) {
      return { type: 'forwardCommandReply', ok: false, ...forwardErrorFields(error) };
    }
  }

  async #handleForwardRead(message: ForwardReadMessage): Promise<ForwardReadReply> {
    try {
      const result = await this.#readLocal(message.groupId, message.key, message.consistency);
      return { type: 'forwardReadReply', ok: true, result };
    } catch (error) {
      return { type: 'forwardReadReply', ok: false, ...forwardErrorFields(error) };
    }
  }

  async #handleForwardEngine(message: ForwardEngineMessage): Promise<ForwardEngineReply> {
    try {
      const group = this.#requireGroup(message.groupId);
      const mode = assertEngineRoute(message.request.method, message.request.path);
      this.#assertEngineWritable(message.groupId, mode);
      const reply = await this.#executeEngineRequest(group, message.request);
      return { type: 'forwardEngineReply', ok: true, reply };
    } catch (error) {
      return { type: 'forwardEngineReply', ok: false, ...forwardErrorFields(error) };
    }
  }

  async #proposeLocal(
    groupId: string,
    command: ClusterCommand,
    options: { readonly requestId?: string; readonly fencingToken?: string },
  ): Promise<ClusterCommandResult> {
    const group = this.#requireGroup(groupId);
    if (group.role === 'leader') {
      return group.propose(command, { ...options, timeoutMs: this.config.operationTimeoutMs });
    }
    const leaderId = await group.leaderNodeId();
    if (leaderId === null) {
      throw new NovaError('E_NOT_LEADER', `no known leader for group ${groupId}`, { groupId, leaderId });
    }
    if (this.#isPartitioned(groupId, leaderId)) {
      throw new NovaError('E_NO_QUORUM', `leader ${leaderId} is partitioned from this replica`, {
        groupId,
        leaderId,
      });
    }
    const message: ForwardCommandMessage = {
      type: 'forwardCommand',
      groupId,
      command,
      ...(options.requestId === undefined ? {} : { requestId: options.requestId }),
      ...(options.fencingToken === undefined ? {} : { fencingToken: options.fencingToken }),
    };
    try {
      const reply = await this.#transport.request(leaderId, message, this.config.operationTimeoutMs);
      const forward = reply as ForwardCommandReply;
      if (!forward.ok) {
        throw new NovaError(mapTransportCode(forward.code), forward.detail, { groupId });
      }
      return forward.result;
    } catch (error) {
      throw toNovaTransportError(error, { groupId, leaderId });
    }
  }

  async #readLocal(
    groupId: string,
    key: string,
    consistency: ClusterConsistency,
  ): Promise<ClusterReadResult> {
    const group = this.#requireGroup(groupId);
    if (key.length === 0) {
      throw new NovaError('E_VALIDATION_FAILED', 'key must be a non-empty string');
    }
    if (group.role === 'leader') {
      const proof = await this.#proveRead(group, consistency);
      return { key, value: group.localValue(key), applied: proof.index, proof };
    }
    const leaderId = await group.leaderNodeId();
    if (leaderId === null) {
      throw new NovaError('E_NOT_LEADER', `no known leader for group ${groupId}`, { groupId, leaderId });
    }
    if (this.#isPartitioned(groupId, leaderId)) {
      throw new NovaError('E_NO_QUORUM', `leader ${leaderId} is partitioned from this replica`, {
        groupId,
        leaderId,
      });
    }
    const message: ForwardReadMessage = { type: 'forwardRead', groupId, key, consistency };
    try {
      const reply = await this.#transport.request(leaderId, message, this.config.operationTimeoutMs);
      const forward = reply as ForwardReadReply;
      if (!forward.ok) {
        throw new NovaError(mapTransportCode(forward.code), forward.detail, { groupId });
      }
      return forward.result;
    } catch (error) {
      throw toNovaTransportError(error, { groupId, leaderId });
    }
  }

  async #proveRead(group: RaftGroup, consistency: ClusterConsistency): Promise<ClusterReadProof> {
    if (consistency === 'lease') return group.leaseRead(this.config.operationTimeoutMs);
    if (consistency === 'readindex') return group.readIndex(this.config.operationTimeoutMs);
    try {
      return await group.leaseRead(this.config.operationTimeoutMs);
    } catch {
      return group.readIndex(this.config.operationTimeoutMs);
    }
  }

  /** Propose a validated command on a group, forwarding to its leader when needed. */
  propose(
    groupId: string,
    command: ClusterCommand,
    options: { readonly requestId?: string; readonly fencingToken?: string } = {},
  ): Promise<ClusterCommandResult> {
    return this.#proposeLocal(groupId, command, options);
  }

  /** Linearizable or lease read from a group, forwarding to its leader when needed. */
  read(groupId: string, key: string, consistency: ClusterConsistency = 'auto'): Promise<ClusterReadResult> {
    return this.#readLocal(groupId, key, consistency);
  }

  #assertEngineWritable(groupId: string, mode: 'read' | 'write'): void {
    if (mode === 'write' && this.#federation !== null && !this.#federation.acceptLocalWrites) {
      throw new NovaError(
        'E_FEDERATION_READ_ONLY',
        `group ${groupId} is served read-only because this federation topology rejects local writes`,
        { groupId },
      );
    }
  }

  #executeEngineRequest(group: RaftGroup, request: EngineForwardRequest): Promise<EngineForwardReply> {
    return executeEngineRoute(group, request, {
      basePath: `/engine/${group.groupId}`,
      timeoutMs: this.config.operationTimeoutMs,
      proveRead: () => this.#proveRead(group, 'auto'),
    });
  }

  /**
   * Execute a declarative engine data-plane request against a group. Writes
   * and reads are forwarded to the group leader when this node is a follower.
   */
  async engineRequest(groupId: string, request: EngineForwardRequest): Promise<EngineForwardReply> {
    const group = this.#requireGroup(groupId);
    const mode = assertEngineRoute(request.method, request.path);
    this.#assertEngineWritable(groupId, mode);
    if (group.role === 'leader') {
      return this.#executeEngineRequest(group, request);
    }
    const leaderId = await group.leaderNodeId();
    if (leaderId === null) {
      throw new NovaError('E_NOT_LEADER', `no known leader for group ${groupId}`, { groupId, leaderId });
    }
    if (this.#isPartitioned(groupId, leaderId)) {
      throw new NovaError('E_NO_QUORUM', `leader ${leaderId} is partitioned from this replica`, {
        groupId,
        leaderId,
      });
    }
    const message: ForwardEngineMessage = { type: 'forwardEngine', groupId, request };
    try {
      const reply = await this.#transport.request(leaderId, message, this.config.operationTimeoutMs);
      const forward = reply as ForwardEngineReply;
      if (!forward.ok) {
        throw forwardedNovaError(forward.code, forward.detail, { groupId, leaderId });
      }
      return forward.reply;
    } catch (error) {
      throw toNovaTransportError(error, { groupId, leaderId });
    }
  }

  /** Local state dump used for cross-replica convergence checks. */
  dump(groupId: string): ClusterKvDump {
    const group = this.#requireGroup(groupId);
    const status = group.status();
    const state = group.kvState();
    return {
      groupId,
      nodeId: this.config.nodeId,
      role: status.role,
      term: status.term,
      appliedIndex: status.appliedIndex,
      commitIndex: status.commitIndex,
      digest: group.stateDigest(),
      kv: state.kv,
    };
  }

  /** Compact a group's applied state into a snapshot. */
  async snapshot(groupId: string): Promise<ClusterCheckpointResult> {
    const group = this.#requireGroup(groupId);
    const result = await group.createSnapshot();
    return {
      groupId,
      bytes: result.bytes,
      version: 'cluster-v1',
      appliedIndex: result.appliedIndex,
    };
  }

  /** Partition a group from specific peers in both directions. */
  setPartition(groupId: string, nodeIds: readonly string[], on: boolean): readonly ClusterPartitionRecord[] {
    this.#requireGroup(groupId);
    const added: ClusterPartitionRecord[] = [];
    for (const nodeId of nodeIds) {
      if (nodeId === this.config.nodeId) {
        throw new NovaError('E_VALIDATION_FAILED', 'cannot partition a node from itself');
      }
      if (!this.#peerById.has(nodeId)) {
        throw new NovaError('E_VALIDATION_FAILED', `unknown peer ${nodeId}`);
      }
      const partitionId = this.#partitionId(groupId, nodeId);
      if (on) {
        const record: ClusterPartitionRecord = { partitionId, groupId, nodeId };
        this.#partitions.set(partitionId, record);
        added.push(record);
      } else {
        this.#partitions.delete(partitionId);
      }
    }
    return added;
  }

  /** Remove one partition entry; returns whether it existed. */
  removePartition(partitionId: string): boolean {
    return this.#partitions.delete(partitionId);
  }

  /** Current partition records on this node. */
  partitions(): readonly ClusterPartitionRecord[] {
    return [...this.#partitions.values()];
  }

  groupStatuses(): readonly ClusterGroupStatus[] {
    return [...this.#groups.values()]
      .map((group) => group.status())
      .sort((left, right) => Number(left.groupId) - Number(right.groupId));
  }

  async #settleLeaders(): Promise<void> {
    await Promise.all(
      [...this.#groups.values()].map(async (group) => {
        if (group.role === 'leader') {
          await group.ensureElectionNoop(this.config.operationTimeoutMs);
        }
      }),
    );
  }

  async groupDetail(groupId: string): Promise<Record<string, unknown>> {
    const group = this.#requireGroup(groupId);
    if (group.role === 'leader') {
      await group.ensureElectionNoop(this.config.operationTimeoutMs);
    }
    const status = group.status();
    const replication = await group.replicationState();
    const partitionedPeers = [...this.#partitions.values()]
      .filter((record) => record.groupId === groupId)
      .map((record) => record.nodeId)
      .sort();
    return {
      status,
      replication,
      partitionedPeers,
    };
  }

  groupLeader(groupId: string): ClusterGroupLeader {
    const group = this.#requireGroup(groupId);
    const status = group.status();
    let leaderPort: number | null = null;
    if (status.leaderId === this.config.nodeId) {
      leaderPort = this.#transport.boundPort;
    } else if (status.leaderId !== null) {
      leaderPort = this.#peerById.get(status.leaderId)?.port ?? null;
    }
    return {
      groupId,
      leaderId: status.leaderId,
      leaderPort,
      term: status.term,
      partitioned: this.#majorityPartitioned(groupId),
    };
  }

  #majorityPartitioned(groupId: string): boolean {
    let reachable = 1;
    for (const peer of this.config.peers) {
      if (!this.#isPartitioned(groupId, peer.nodeId)) reachable += 1;
    }
    return reachable < Math.floor((this.config.peers.length + 1) / 2) + 1;
  }

  /**
   * Membership snapshot for rollout ordering and quorum health: this node plus
   * its configured peers. A node that leads any group is marked leader and is
   * therefore upgraded last; every other node is a follower and the host is the
   * failure domain.
   */
  #upgradeMembers(): readonly ClusterMember[] {
    const leaders = new Set<string>();
    for (const status of this.groupStatuses()) {
      if (status.leaderId !== null) leaders.add(status.leaderId);
    }
    return [
      {
        id: this.config.nodeId,
        role: leaders.has(this.config.nodeId) ? 'leader' : 'follower',
        zone: this.config.host,
      },
      ...this.config.peers.map((peer): ClusterMember => ({
        id: peer.nodeId,
        role: leaders.has(peer.nodeId) ? 'leader' : 'follower',
        zone: peer.host,
      })),
    ];
  }

  /**
   * Default quorum liveness: this node is local, and a peer counts as
   * unreachable while any group partition record on this node names it. A host
   * that can prove liveness more strongly supplies `upgrade.isAlive`.
   */
  #memberAlive(member: ClusterMember): boolean {
    if (member.id === this.config.nodeId) return true;
    for (const record of this.#partitions.values()) {
      if (record.nodeId === member.id) return false;
    }
    return true;
  }

  replicaSummary(): Record<string, unknown> {
    return {
      nodeId: this.config.nodeId,
      host: this.config.host,
      raftPort: this.#transport.boundPort,
      httpPort: this.#httpPort,
      transport: this.#tls === null ? 'tcp' : 'mtls',
      ...(this.#tls === null
        ? {}
        : {
            tlsReloads: this.#tlsReloads,
            revocation: this.#tls.crl === undefined ? 'none' : 'crl',
          }),
      httpTransport: this.#httpTls === null ? 'http' : 'https',
      ...(this.#httpTls === null
        ? {}
        : {
            httpTlsReloads: this.#httpTlsReloads,
            httpClientAuth: this.#httpTls.ca === undefined ? 'none' : 'mtls',
          }),
      groups: this.groupStatuses().map((status) => ({
        groupId: status.groupId,
        role: status.role,
        term: status.term,
        appliedIndex: status.appliedIndex,
        leaderId: status.leaderId,
      })),
    };
  }

  #writeReply(res: ServerResponse, reply: ClusterReply): void {
    if (reply.status === 204) {
      res.writeHead(204, {
        ...reply.headers,
        'x-nova-applied': String(reply.applied),
      });
      res.end();
      return;
    }
    const body = envelope(reply.results, {
      applied: reply.applied,
      idempotentDuplicate: reply.duplicate ?? false,
      capabilities: this.#capabilities,
      ...(reply.readBarrier === undefined ? {} : { readBarrier: reply.readBarrier }),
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

  async #handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url as string, 'http://localhost');
      const federationPath = this.#federation !== null && this.#federation.ownsPath(url.pathname);
      if (this.config.authToken !== undefined && !federationPath) {
        checkBearer(req.headers.authorization, this.config.authToken);
      }
      if (federationPath && this.#federation !== null) {
        this.#federation.authorize(req.headers);
      }
      const method = req.method as string;
      let body: unknown;
      if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
        body = await readClusterBody(req);
      }
      const matched = this.#router.match(method, url.pathname);
      if (matched === null) {
        throw new NovaError('E_NOT_FOUND', `no route for ${url.pathname}`);
      }
      if ('allowed' in matched) {
        throw new NovaError('E_METHOD_NOT_ALLOWED', `${method} is not allowed on ${url.pathname}`, {
          allowed: matched.allowed,
        });
      }
      const reply = await matched.handler(matched.params, {
        method,
        url,
        headers: req.headers,
        body,
      });
      if (reply.shutdown === true) {
        res.once('finish', () => {
          setImmediate(() => {
            void this.close();
          });
        });
      }
      this.#writeReply(res, reply);
    } catch (error) {
      const problem = toNovaTransportError(error, {});
      const payload = Buffer.from(JSON.stringify(problem.toProblem()), 'utf8');
      const headers: Record<string, string> = {
        'content-type': 'application/problem+json; charset=utf-8',
        'content-length': String(payload.length),
      };
      const retryAfter = problem.context?.['retryAfterSeconds'];
      if (typeof retryAfter === 'number') headers['retry-after'] = String(retryAfter);
      res.writeHead(problem.status, headers);
      res.end(payload);
    }
  }

  #requireGroupParam(groupId: string): string {
    this.#requireGroup(groupId);
    return groupId;
  }

  #parseConsistency(value: string | null): ClusterConsistency {
    if (value === null) return 'auto';
    if (!CONSISTENCY_VALUES.includes(value)) {
      throw new NovaError('E_VALIDATION_FAILED', `consistency must be one of ${CONSISTENCY_VALUES.join(', ')}`);
    }
    return value as ClusterConsistency;
  }

  #registerRoutes(): void {
    this.#router.add('GET', '/capabilities', () => ({
      status: 200,
      results: {
        profile: 'cluster',
        capabilities: this.#capabilities,
        nodeId: this.config.nodeId,
        groups: this.config.groups,
      },
      applied: this.#maxApplied(),
    }));

    this.#router.add('GET', '/cluster', (_params, ctx) => {
      const includes = new Set<string>();
      for (const raw of ctx.url.searchParams.getAll('include')) {
        for (const token of raw.split(',')) {
          if (token === 'all') {
            for (const name of GROUP_INCLUDE_VALUES) includes.add(name);
            continue;
          }
          if (!GROUP_INCLUDE_VALUES.includes(token)) {
            throw new NovaError('E_VALIDATION_FAILED', `include token ${token} is not supported`);
          }
          includes.add(token);
        }
      }
      const groups = this.groupStatuses();
      return {
        status: 200,
        results: {
          cluster: {
            mode: 'multi-raft',
            nodeId: this.config.nodeId,
            groups: includes.has('groups') ? groups : groups.length,
            ...(includes.has('topology')
              ? {
                  topology: {
                    nodes: [this.config.nodeId, ...this.config.peers.map((peer) => peer.nodeId)],
                    groups: this.config.groups,
                  },
                }
              : {}),
            ...(includes.has('liveness')
              ? {
                  liveness: {
                    leaderKnown: groups.every((status) => status.leaderId !== null),
                    leaders: groups.map((status) => status.leaderId),
                  },
                }
              : {}),
            ...(includes.has('federation') ? { federation: this.#federationSummary() } : {}),
            ...(includes.has('capacity')
              ? { capacity: { groups: this.config.groups, peers: this.config.peers.length } }
              : {}),
          },
        },
        applied: this.#maxApplied(),
      };
    });

    this.#router.add('POST', '/cluster', (_params, ctx) => {
      const body = ctx.body;
      if (!isPlainObject(body)) {
        throw new NovaError('E_VALIDATION_FAILED', 'request body must be an object');
      }
      const kind = body.kind;
      if (kind === 'READ_BARRIER') {
        rejectUnknown(body, ['kind', 'consistencyLevel', 'groupId']);
        const groupId = this.#requireGroupParam(
          body.groupId === undefined ? '1' : String(body.groupId),
        );
        return this.#readBarrier(groupId, body.consistencyLevel);
      }
      if (kind === 'SHUTDOWN') {
        rejectUnknown(body, ['kind', 'drain']);
        if (body.drain !== undefined && typeof body.drain !== 'boolean') {
          throw new NovaError('E_VALIDATION_FAILED', 'drain must be a boolean');
        }
        return { status: 204, applied: this.#maxApplied(), shutdown: true };
      }
      if (kind === 'CROSS_GROUP_TX') {
        throw new NovaError(
          'E_CROSS_GROUP_ATOMIC_DISABLED',
          'cross-group atomic coordination is not enabled in this cluster profile',
        );
      }
      throw new NovaError(
        'E_VALIDATION_FAILED',
        "kind must be 'READ_BARRIER', 'CROSS_GROUP_TX' or 'SHUTDOWN'",
      );
    });

    this.#router.add('POST', '/barriers', (_params, ctx) => {
      const body = ctx.body;
      if (body === undefined) return this.#readBarrier('1', undefined);
      if (!isPlainObject(body)) {
        throw new NovaError('E_VALIDATION_FAILED', 'request body must be an object');
      }
      rejectUnknown(body, ['consistencyLevel', 'groupId']);
      const groupId = this.#requireGroupParam(
        body.groupId === undefined ? '1' : String(body.groupId),
      );
      return this.#readBarrier(groupId, body.consistencyLevel);
    });

    this.#router.add('GET', '/control/cluster/groups', async () => {
      await this.#settleLeaders();
      return {
        status: 200,
        results: {
          groups: this.groupStatuses().map((status) => ({
            groupId: status.groupId,
            replicas: status.replicas.length,
            leaderId: status.leaderId,
            term: status.term,
            commitIndex: status.commitIndex,
            role: status.role,
          })),
        },
        applied: this.#maxApplied(),
      };
    });

    this.#router.add('GET', '/control/cluster/groups/:groupId', async (params) => {
      const groupId = this.#requireGroupParam(params.groupId as string);
      return {
        status: 200,
        results: { group: await this.groupDetail(groupId) },
        applied: this.#maxApplied(),
      };
    });

    this.#router.add('GET', '/control/cluster/groups/:groupId/leader', async (params) => {
      const groupId = this.#requireGroupParam(params.groupId as string);
      const group = this.#requireGroup(groupId);
      if (group.role === 'leader') {
        await group.ensureElectionNoop(this.config.operationTimeoutMs);
      }
      const leader = this.groupLeader(groupId);
      return {
        status: 200,
        results: { leader },
        applied: this.#maxApplied(),
      };
    });

    this.#router.add('GET', '/control/cluster/replicas', () => ({
      status: 200,
      results: { replicas: [this.replicaSummary()] },
      applied: this.#maxApplied(),
    }));

    this.#router.add('POST', '/control/cluster/checkpoint', async (_params, ctx) => {
      if (!isPlainObject(ctx.body)) {
        throw new NovaError('E_VALIDATION_FAILED', 'request body must be an object');
      }
      rejectUnknown(ctx.body, ['groupId']);
      if (typeof ctx.body.groupId !== 'string') {
        throw new NovaError('E_VALIDATION_FAILED', 'groupId must be a string');
      }
      const checkpoint = await this.snapshot(ctx.body.groupId);
      return {
        status: 200,
        results: { checkpoint },
        applied: checkpoint.appliedIndex,
      };
    });

    this.#router.add('POST', '/control/cluster/partitions', (_params, ctx) => {
      if (!isPlainObject(ctx.body)) {
        throw new NovaError('E_VALIDATION_FAILED', 'request body must be an object');
      }
      rejectUnknown(ctx.body, ['groupId', 'nodeIds', 'on']);
      if (typeof ctx.body.groupId !== 'string') {
        throw new NovaError('E_VALIDATION_FAILED', 'groupId must be a string');
      }
      if (!Array.isArray(ctx.body.nodeIds) || ctx.body.nodeIds.some((id) => typeof id !== 'string')) {
        throw new NovaError('E_VALIDATION_FAILED', 'nodeIds must be an array of strings');
      }
      if (typeof ctx.body.on !== 'boolean') {
        throw new NovaError('E_VALIDATION_FAILED', 'on must be a boolean');
      }
      this.setPartition(ctx.body.groupId, ctx.body.nodeIds as string[], ctx.body.on);
      return {
        status: 200,
        results: { partitioned: this.partitions() },
        applied: this.#maxApplied(),
      };
    });

    this.#router.add('DELETE', '/control/cluster/partitions/:partitionId', (params) => ({
      status: 200,
      results: { removed: this.removePartition(params.partitionId as string) },
      applied: this.#maxApplied(),
    }));

    this.#router.add('POST', '/kv/:groupId', async (params, ctx) => {
      const groupId = this.#requireGroupParam(params.groupId as string);
      if (this.#federation !== null && !this.#federation.acceptLocalWrites) {
        throw new NovaError(
          'E_FEDERATION_READ_ONLY',
          `group ${groupId} is served read-only because this federation topology rejects local writes`,
          { groupId },
        );
      }
      const parsed = parseClusterCommand(ctx.body);
      const keyHeader = ctx.headers['idempotency-key'];
      const requestId =
        typeof keyHeader === 'string' && keyHeader.length > 0 ? keyHeader : undefined;
      if (requestId !== undefined && requestId.length > 128) {
        throw new NovaError('E_VALIDATION_FAILED', 'Idempotency-Key must be 1..128 characters');
      }
      const result = await this.propose(groupId, parsed.command, {
        ...(requestId === undefined ? {} : { requestId }),
        ...(parsed.fencingToken === undefined ? {} : { fencingToken: parsed.fencingToken }),
      });
      return {
        status: 200,
        results: { result },
        applied: result.applied,
      };
    });

    this.#router.add('GET', '/kv/:groupId/:key', async (params, ctx) => {
      const groupId = this.#requireGroupParam(params.groupId as string);
      for (const name of ctx.url.searchParams.keys()) {
        if (name !== 'consistency') {
          throw new NovaError('E_VALIDATION_FAILED', `query parameter ${name} is not supported here`);
        }
      }
      const consistency = this.#parseConsistency(ctx.url.searchParams.get('consistency'));
      const key = params.key as string;
      const result = await this.read(groupId, key, consistency);
      return {
        status: 200,
        results: { key: result.key, value: result.value, proof: result.proof },
        applied: result.applied,
        readBarrier: 'READ_INDEX',
      };
    });

    this.#router.add('GET', '/kv/:groupId', (params) => {
      const groupId = this.#requireGroupParam(params.groupId as string);
      const dump = this.dump(groupId);
      return {
        status: 200,
        results: { dump },
        applied: dump.appliedIndex,
      };
    });

    if (this.#federation !== null) this.#registerFederationRoutes(this.#federation);
    this.#registerUpgradeRoutes();
  }

  #upgradeOrThrow(): ClusterUpgradeSurface {
    const upgrade = this.#upgrade;
    if (upgrade === null) {
      throw new NovaError(
        'E_UPGRADE_UNAVAILABLE',
        'rolling upgrade control requires upgrade probe ports on this node',
      );
    }
    return upgrade;
  }

  #upgradeStatusOrNotFound(status: RollingUpgradeStatus | null, planId: string): RollingUpgradeStatus {
    if (status === null) {
      throw new NovaError('E_NOT_FOUND', `no upgrade plan named ${planId}`, { planId });
    }
    return status;
  }

  #registerUpgradeRoutes(): void {
    this.#router.add('POST', '/control/upgrades', (_params, ctx) => {
      const upgrade = this.#upgradeOrThrow();
      try {
        const started = upgrade.start(ctx.body);
        return { status: 200, results: { upgrade: started }, applied: this.#maxApplied() };
      } catch (error) {
        throw translateUpgradeControlError(error);
      }
    });

    this.#router.add('GET', '/control/upgrades', () => {
      const upgrade = this.#upgradeOrThrow();
      return {
        status: 200,
        results: { upgrades: upgrade.plans() },
        applied: this.#maxApplied(),
      };
    });

    this.#router.add('POST', '/control/upgrades/recover', (_params, ctx) => {
      const upgrade = this.#upgradeOrThrow();
      const planId = parseUpgradeRecoveryRequest(ctx.body);
      let recovery;
      try {
        recovery = upgrade.recover(planId);
      } catch (error) {
        throw translateUpgradeControlError(error);
      }
      if (recovery === null) {
        throw new NovaError(
          'E_NOT_FOUND',
          planId === undefined
            ? 'no interrupted upgrade plan to recover'
            : `no recoverable upgrade plan named ${planId}`,
          planId === undefined ? {} : { planId },
        );
      }
      return { status: 200, results: { recovery }, applied: this.#maxApplied() };
    });

    this.#router.add('GET', '/control/upgrades/recovery', () => {
      this.#upgradeOrThrow();
      return {
        status: 200,
        results: { recovery: this.#autoRecovery },
        applied: this.#maxApplied(),
      };
    });

    this.#router.add('GET', '/control/upgrades/:planId', (params) => {
      const upgrade = this.#upgradeOrThrow();
      const planId = params.planId as string;
      const status = upgrade.status(planId);
      return {
        status: 200,
        results: { upgrade: this.#upgradeStatusOrNotFound(status, planId) },
        applied: this.#maxApplied(),
      };
    });

    this.#router.add('POST', '/control/upgrades/:planId/pause', async (params) => {
      const upgrade = this.#upgradeOrThrow();
      const planId = params.planId as string;
      const status = await upgrade.pause(planId);
      return {
        status: 200,
        results: { upgrade: this.#upgradeStatusOrNotFound(status, planId) },
        applied: this.#maxApplied(),
      };
    });

    this.#router.add('POST', '/control/upgrades/:planId/resume', async (params) => {
      const upgrade = this.#upgradeOrThrow();
      const planId = params.planId as string;
      const status = await upgrade.resume(planId);
      return {
        status: 200,
        results: { upgrade: this.#upgradeStatusOrNotFound(status, planId) },
        applied: this.#maxApplied(),
      };
    });

    this.#router.add('POST', '/control/upgrades/:planId/rollback', async (params) => {
      const upgrade = this.#upgradeOrThrow();
      const planId = params.planId as string;
      const status = await upgrade.rollback(planId);
      return {
        status: 200,
        results: { upgrade: this.#upgradeStatusOrNotFound(status, planId) },
        applied: this.#maxApplied(),
      };
    });
  }

  #registerEngineRoutes(): void {
    for (const route of ENGINE_GATEWAY_ROUTES) {
      this.#router.add(route.method, `/engine/:groupId${route.pattern}`, async (params, ctx) => {
        const groupId = this.#requireGroupParam(params['groupId'] as string);
        return this.#handleEngineHttp(groupId, route.method, ctx);
      });
    }
  }

  #handleEngineHttp(
    groupId: string,
    method: string,
    ctx: HttpContext,
  ): Promise<ClusterReply> {
    const groupPrefix = `/engine/${groupId}`;
    const headers: Record<string, string> = {};
    for (const name of ENGINE_FORWARD_HEADER_NAMES) {
      const value = ctx.headers[name];
      if (typeof value === 'string') headers[name] = value;
    }
    const request: EngineForwardRequest = {
      method,
      path: ctx.url.pathname.slice(groupPrefix.length),
      search: ctx.url.search,
      headers,
      ...(ctx.body === undefined ? {} : { body: ctx.body }),
    };
    return this.engineRequest(groupId, request);
  }

  #federationSummary(): ClusterFederationSummary {
    if (this.#federation === null) {
      return { allow: [], timeoutMs: null, quotaPerMinute: null, remoteKnowsLocalWatermark: false };
    }
    return this.#federation.summary();
  }

  #registerFederationRoutes(federation: ClusterFederationExtension): void {
    const register = (method: 'GET' | 'POST', pattern: string, handler: (context: {
      readonly method: string;
      readonly url: URL;
      readonly headers: IncomingMessage['headers'];
      readonly body: unknown;
    }) => unknown | Promise<unknown>): void => {
      this.#router.add(method, pattern, async (_params, ctx) => ({
        status: 200,
        results: await handler({
          method: ctx.method,
          url: ctx.url,
          headers: ctx.headers,
          body: ctx.body,
        }),
        applied: this.#maxApplied(),
      }));
    };
    federation.registerRoutes({
      get: (pattern, handler) => register('GET', pattern, handler),
      post: (pattern, handler) => register('POST', pattern, handler),
      applied: () => this.#maxApplied(),
    });
  }

  #maxApplied(): number {
    let max = 0;
    for (const group of this.#groups.values()) {
      if (group.appliedIndex > max) max = group.appliedIndex;
    }
    return max;
  }

  async #readBarrier(groupId: string, consistencyLevel: unknown): Promise<ClusterReply> {
    const level = consistencyLevel ?? 'STRONG';
    if (level !== 'EVENTUAL' && level !== 'STRONG' && level !== 'READ_YOUR_WRITES') {
      throw new NovaError('E_VALIDATION_FAILED', 'consistencyLevel must be EVENTUAL, STRONG or READ_YOUR_WRITES');
    }
    const group = this.#requireGroup(groupId);
    const proof =
      level === 'EVENTUAL'
        ? await this.#proveRead(group, 'auto')
        : await this.#proveRead(group, 'readindex');
    return {
      status: 201,
      results: {
        barrierId: `rb-${groupId}-${proof.index}-${proof.term}`,
        readBarrier: 'READ_INDEX',
        consistencyLevel: level,
        lsn: proof.index,
        epoch: String(proof.term),
        mode: proof.mode,
      },
      applied: proof.index,
      readBarrier: 'READ_INDEX',
    };
  }
}

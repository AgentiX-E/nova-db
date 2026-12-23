import { createHash, createPrivateKey, X509Certificate } from 'node:crypto';
import { compareHLC, hlcToKey, keyToHlc, type IHLCTimestamp } from '@agentix-e/db-federation';
import { NovaError, canonicalJson, isPlainObject, type NovaErrorCode } from '@agentix-e/novadb-node';
import type {
  FederationBucketKeysResult,
  FederationConfig,
  FederationDigestResult,
  FederationEnvelope,
  FederationEnvelopeResult,
  FederationGroupDigest,
  FederationIngestResult,
  FederationKeyDigest,
  FederationPeerConfig,
  FederationTopology,
  FederationWatermarkResult,
} from '@agentix-e/novadb-specs';
import { isKvLogEntry, type AppliedOutcome, type RaftLogEntry } from '@agentix-e/novadb-cluster';

export const FEDERATION_PROTOCOL_VERSION = 1;
export const FEDERATION_HEADER = 'x-novadb-federation';
export const FEDERATION_QUOTA_WINDOW_MS = 60_000;
export const DEFAULT_FEDERATION_TIMEOUT_MS = 600;
export const DEFAULT_FEDERATION_QUOTA_PER_MINUTE = 1000;
export const DEFAULT_FEDERATION_MAX_ATTEMPTS = 3;
export const DEFAULT_FEDERATION_DISPATCH_INTERVAL_MS = 50;
export const DEFAULT_FEDERATION_ANTI_ENTROPY_INTERVAL_MS = 500;
export const DEFAULT_FEDERATION_BUCKETS = 16;
export const DEFAULT_FEDERATION_BATCH_SIZE = 64;
export const MAX_FEDERATION_BATCH = 256;

const FEDERATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const ENVELOPE_FIELDS: readonly string[] = [
  'protocol',
  'kind',
  'origin',
  'groupId',
  'version',
  'term',
  'stamp',
  'fencingToken',
  'op',
  'key',
  'value',
  'digest',
];
const FEDERATION_REQUEST_PREFIXES: readonly string[] = ['fed:', 'fed-ae:'];

/** Raised when a federation configuration value is rejected before any socket opens. */
export class FederationConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FederationConfigError';
  }
}

export interface ResolvedFederationPeer {
  readonly clusterId: string;
  readonly url: string;
  readonly authToken: string;
}

/** Inline PEM credentials that authenticate the federation peer transport. */
export interface FederationTlsCredentials {
  readonly cert: string;
  readonly key: string;
  readonly ca: string;
}

export interface ResolvedFederationTls {
  readonly cert: string;
  readonly key: string;
  readonly ca: string;
  readonly host: string;
  readonly port: number;
  readonly transportNodeId: number;
  readonly peerNodeIds: Readonly<Record<string, number>>;
}

export interface ResolvedFederationConfig {
  readonly clusterId: string;
  readonly topology: FederationTopology;
  readonly acceptLocalWrites: boolean;
  readonly authToken: string;
  readonly peers: readonly ResolvedFederationPeer[];
  readonly allow: readonly string[];
  readonly timeoutMs: number;
  readonly quotaPerMinute: number;
  readonly maxAttempts: number;
  readonly dispatchIntervalMs: number;
  readonly antiEntropyIntervalMs: number;
  readonly buckets: number;
  readonly batchSize: number;
  readonly tls: ResolvedFederationTls | null;
}

function federationId(value: unknown, path: string): string {
  if (typeof value !== 'string' || !FEDERATION_ID_PATTERN.test(value)) {
    throw new FederationConfigError(`${path} must match [A-Za-z0-9][A-Za-z0-9_-]{0,63}`);
  }
  return value;
}

function positiveInteger(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new FederationConfigError(`${path} must be an integer in [${min}, ${max}]`);
  }
  return value;
}

function boundedOption(
  value: number | undefined,
  fallback: number,
  path: string,
  min: number,
  max: number,
): number {
  return positiveInteger(value ?? fallback, path, min, max);
}

function parsePeerUrl(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new FederationConfigError(`${path} must be a non-empty URL string`);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new FederationConfigError(`${path} must be a valid URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new FederationConfigError(`${path} must use http or https`);
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new FederationConfigError(`${path} must not carry credentials, query or fragment`);
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

const MAX_TRANSPORT_NODE_ID = 2_147_483_647;

/**
 * Resolve the numeric wire identity of a federation node. An explicit value
 * wins; otherwise the first decimal run in the cluster id is used, since
 * mTLS certificates name peers as `raft-node-<n>`.
 */
function transportWireId(id: string, explicit: unknown, path: string): number | null {
  if (explicit !== undefined) {
    if (
      typeof explicit !== 'number' ||
      !Number.isInteger(explicit) ||
      explicit < 1 ||
      explicit > MAX_TRANSPORT_NODE_ID
    ) {
      throw new FederationConfigError(`${path} must be an integer in [1, ${MAX_TRANSPORT_NODE_ID}]`);
    }
    return explicit;
  }
  const digits = id.replace(/[^0-9]/g, '');
  if (digits.length === 0) return null;
  const parsed = Number.parseInt(digits, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_TRANSPORT_NODE_ID) return null;
  return parsed;
}

function tlsPem(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new FederationConfigError(`${path} must be a non-empty PEM string`);
  }
  return value;
}

interface FederationTlsMaterial extends FederationTlsCredentials {
  readonly host: string;
  readonly port: number;
}

const FEDERATION_TLS_FIELDS: readonly string[] = ['cert', 'key', 'ca'];

/**
 * Validate PEM credentials carried by `federation.tls` (or by a credential
 * rotation call). The accepted key set is closed so a typo is reported instead
 * of silently ignored, the certificate and CA must parse as X.509 and the
 * private key must match the certificate. Returns an exact, frozen credential
 * object usable for both initial configuration and hot rotation.
 */
export function parseFederationTlsCredentials(value: unknown): FederationTlsCredentials {
  if (!isPlainObject(value)) {
    throw new FederationConfigError('federation.tls must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!FEDERATION_TLS_FIELDS.includes(key)) {
      throw new FederationConfigError(`federation.tls.${key} is not a supported field`);
    }
  }
  const cert = tlsPem(value.cert, 'federation.tls.cert');
  const key = tlsPem(value.key, 'federation.tls.key');
  const ca = tlsPem(value.ca, 'federation.tls.ca');
  try {
    const certificate = new X509Certificate(cert);
    void new X509Certificate(ca);
    if (!certificate.checkPrivateKey(createPrivateKey(key))) {
      throw new FederationConfigError('federation.tls.cert does not match federation.tls.key');
    }
  } catch (error) {
    if (error instanceof FederationConfigError) throw error;
    throw new FederationConfigError('federation.tls must carry valid certificate, key and CA PEM blocks');
  }
  return Object.freeze({ cert, key, ca });
}

function parseFederationTls(value: unknown): FederationTlsMaterial | null {
  if (value === undefined) return null;
  if (!isPlainObject(value)) {
    throw new FederationConfigError('federation.tls must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!FEDERATION_TLS_FIELDS.includes(key) && key !== 'host' && key !== 'port') {
      throw new FederationConfigError(`federation.tls.${key} is not a supported field`);
    }
  }
  const credentials = parseFederationTlsCredentials({
    cert: value.cert,
    key: value.key,
    ca: value.ca,
  });
  const record = value as Record<string, unknown>;
  if (record.host !== undefined && (typeof record.host !== 'string' || record.host.length === 0)) {
    throw new FederationConfigError('federation.tls.host must be a non-empty string');
  }
  return {
    ...credentials,
    host: (record.host as string | undefined) ?? '127.0.0.1',
    port: positiveInteger(record.port, 'federation.tls.port', 1, 65_535),
  };
}

/** Validate and freeze the federation configuration of a cluster node. */
export function parseFederationConfig(input: FederationConfig): ResolvedFederationConfig {
  if (!isPlainObject(input)) {
    throw new FederationConfigError('federation config must be an object');
  }
  const clusterId = federationId(input.clusterId, 'federation.clusterId');
  if (typeof input.authToken !== 'string' || input.authToken.length === 0) {
    throw new FederationConfigError('federation.authToken must be a non-empty string');
  }
  const topology: FederationTopology = input.topology ?? 'primary-standby';
  if (topology !== 'active-active' && topology !== 'primary-standby') {
    throw new FederationConfigError("federation.topology must be 'active-active' or 'primary-standby'");
  }
  if (input.acceptLocalWrites !== undefined && typeof input.acceptLocalWrites !== 'boolean') {
    throw new FederationConfigError('federation.acceptLocalWrites must be a boolean');
  }
  const acceptLocalWrites = input.acceptLocalWrites ?? true;
  if (topology === 'active-active' && !acceptLocalWrites) {
    throw new FederationConfigError('an active-active federation requires acceptLocalWrites');
  }
  if (input.peers !== undefined && !Array.isArray(input.peers)) {
    throw new FederationConfigError('federation.peers must be an array');
  }
  const rawPeers = (input.peers ?? []) as readonly FederationPeerConfig[];
  const seenPeers = new Set<string>();
  const peers: ResolvedFederationPeer[] = rawPeers.map((peer, index) => {
    if (!isPlainObject(peer)) {
      throw new FederationConfigError(`federation.peers[${index}] must be an object`);
    }
    const peerId = federationId(peer.clusterId, `federation.peers[${index}].clusterId`);
    if (peerId === clusterId || seenPeers.has(peerId)) {
      throw new FederationConfigError(`federation.peers[${index}].clusterId duplicates ${peerId}`);
    }
    seenPeers.add(peerId);
    const url = parsePeerUrl(peer.url, `federation.peers[${index}].url`);
    const token = peer.authToken ?? input.authToken;
    if (typeof token !== 'string' || token.length === 0) {
      throw new FederationConfigError(`federation.peers[${index}].authToken must be a non-empty string`);
    }
    return { clusterId: peerId, url, authToken: token };
  });
  if (input.allow !== undefined && !Array.isArray(input.allow)) {
    throw new FederationConfigError('federation.allow must be an array');
  }
  const rawAllow =
    input.allow === undefined
      ? peers.map((peer) => peer.clusterId)
      : (input.allow as readonly string[]);
  const seenAllow = new Set<string>();
  const allow: string[] = rawAllow.map((entry, index) => {
    const allowed = federationId(entry, `federation.allow[${index}]`);
    if (allowed === clusterId || seenAllow.has(allowed)) {
      throw new FederationConfigError(`federation.allow[${index}] duplicates ${allowed}`);
    }
    seenAllow.add(allowed);
    return allowed;
  });
  if (acceptLocalWrites && peers.length === 0) {
    throw new FederationConfigError('a writable federation requires at least one outbound peer');
  }
  if (!acceptLocalWrites && allow.length === 0) {
    throw new FederationConfigError('a read-only federation requires a non-empty allow list');
  }
  if (topology === 'active-active' && allow.length === 0) {
    throw new FederationConfigError('an active-active federation requires a non-empty allow list');
  }
  const localNodeId = transportWireId(clusterId, input.transportNodeId, 'federation.transportNodeId');
  const peerNodeIds: Record<string, number> = {};
  const rawPeerNodeIds = rawPeers.map((peer, index) => {
    const compound = peer as unknown as Record<string, unknown>;
    const peerId = compound.clusterId;
    const peerNodeId = transportWireId(
      peerId as string,
      compound.transportNodeId,
      `federation.peers[${index}].transportNodeId`,
    );
    if (peerNodeId !== null) peerNodeIds[peerId as string] = peerNodeId;
    return peerNodeId;
  });
  const tlsMaterial = parseFederationTls(input.tls);
  let tls: ResolvedFederationTls | null = null;
  if (tlsMaterial !== null) {
    if (localNodeId === null) {
      throw new FederationConfigError(
        'federation.tls requires a numeric transportNodeId or digits in the clusterId',
      );
    }
    const usedIds = new Set<number>([localNodeId]);
    for (const [index, peer] of peers.entries()) {
      const parsedUrl = new URL(peer.url);
      if (parsedUrl.protocol !== 'https:') {
        throw new FederationConfigError(
          `federation.peers[${index}].url must use https when federation.tls is configured`,
        );
      }
      if (parsedUrl.pathname !== '/') {
        throw new FederationConfigError(
          `federation.peers[${index}].url must not carry a path when federation.tls is configured`,
        );
      }
      const peerNodeId = rawPeerNodeIds[index] ?? null;
      if (peerNodeId === null) {
        throw new FederationConfigError(
          `federation.peers[${index}] requires a numeric transportNodeId when federation.tls is configured`,
        );
      }
      if (usedIds.has(peerNodeId)) {
        throw new FederationConfigError(`federation transport id ${peerNodeId} is not unique`);
      }
      usedIds.add(peerNodeId);
    }
    tls = Object.freeze({
      ...tlsMaterial,
      transportNodeId: localNodeId,
      peerNodeIds: Object.freeze(peerNodeIds),
    });
  }
  return Object.freeze({
    clusterId,
    topology,
    acceptLocalWrites,
    authToken: input.authToken,
    peers: Object.freeze(peers),
    allow: Object.freeze(allow),
    timeoutMs: boundedOption(input.timeoutMs, DEFAULT_FEDERATION_TIMEOUT_MS, 'federation.timeoutMs', 1, 600_000),
    quotaPerMinute: boundedOption(
      input.quotaPerMinute,
      DEFAULT_FEDERATION_QUOTA_PER_MINUTE,
      'federation.quotaPerMinute',
      1,
      1_000_000,
    ),
    maxAttempts: boundedOption(
      input.maxAttempts,
      DEFAULT_FEDERATION_MAX_ATTEMPTS,
      'federation.maxAttempts',
      1,
      50,
    ),
    dispatchIntervalMs: boundedOption(
      input.dispatchIntervalMs,
      DEFAULT_FEDERATION_DISPATCH_INTERVAL_MS,
      'federation.dispatchIntervalMs',
      5,
      600_000,
    ),
    antiEntropyIntervalMs: boundedOption(
      input.antiEntropyIntervalMs,
      DEFAULT_FEDERATION_ANTI_ENTROPY_INTERVAL_MS,
      'federation.antiEntropyIntervalMs',
      5,
      600_000,
    ),
    buckets: boundedOption(input.buckets, DEFAULT_FEDERATION_BUCKETS, 'federation.buckets', 1, 256),
    batchSize: boundedOption(input.batchSize, DEFAULT_FEDERATION_BATCH_SIZE, 'federation.batchSize', 1, 256),
    tls,
  });
}

/** Whether an error code from a remote federation call is worth retrying. */
export function isRetryableFederationCode(code: NovaErrorCode): boolean {
  return code === 'E_FEDERATION_UNAVAILABLE' || code === 'E_FEDERATION_QUOTA_EXCEEDED';
}

/** Translate a non-200 peer status into the named federation error catalog. */
export function remoteStatusError(status: number, detail: string): NovaError {
  if (status === 401) return new NovaError('E_UNAUTHORIZED', detail);
  if (status === 403) return new NovaError('E_FEDERATION_FORBIDDEN', detail);
  if (status === 404) return new NovaError('E_NOT_FOUND', detail);
  if (status === 409) return new NovaError('E_FEDERATION_ENVELOPE_CONFLICT', detail);
  if (status === 422) return new NovaError('E_FEDERATION_ENVELOPE_INVALID', detail);
  if (status === 400) return new NovaError('E_FEDERATION_PROTOCOL', detail);
  if (status === 413) return new NovaError('E_PAYLOAD_TOO_LARGE', detail);
  if (status === 429) return new NovaError('E_FEDERATION_QUOTA_EXCEEDED', detail);
  if (status >= 500) return new NovaError('E_FEDERATION_UNAVAILABLE', detail);
  return new NovaError('E_FEDERATION_BAD_RESPONSE', `unexpected peer status ${status}: ${detail}`);
}

/** SHA-256 hex digest of a UTF-8 string. */
export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Content digest used for individual replicated values. */
export function valueDigest(value: string): string {
  return sha256Hex(value);
}

export interface FederationEnvelopeBody {
  readonly protocol: 1;
  readonly kind: FederationEnvelope['kind'];
  readonly origin: string;
  readonly groupId: string;
  readonly version: number;
  readonly term: number;
  readonly stamp: string;
  readonly fencingToken: string;
  readonly op: FederationEnvelope['op'];
  readonly key: string;
  readonly value?: string;
}

function envelopeDigest(body: FederationEnvelopeBody): string {
  return sha256Hex(canonicalJson(body));
}

function sealEnvelope(body: FederationEnvelopeBody): FederationEnvelope {
  return Object.freeze({ ...body, digest: envelopeDigest(body) });
}

/** Build the immutable reference envelope for one applied consensus entry. */
export function createEntryEnvelope(
  clusterId: string,
  groupId: string,
  entry: RaftLogEntry,
  outcome: AppliedOutcome,
  stamp: string,
): FederationEnvelope {
  if (!isKvLogEntry(entry)) {
    return sealEnvelope({
      protocol: 1,
      kind: 'entry',
      origin: clusterId,
      groupId,
      version: entry.index,
      term: entry.term,
      stamp,
      fencingToken: `${entry.term}:${entry.index}`,
      op: 'NOOP',
      key: '',
    });
  }
  const command = entry.command;
  let op: FederationEnvelope['op'] = 'NOOP';
  let key = '';
  let value: string | undefined;
  if (command.op === 'SET') {
    op = 'SET';
    key = command.key;
    value = command.value;
  } else if (command.op === 'DELETE') {
    op = 'DELETE';
    key = command.key;
  } else if (command.op === 'CAS' && outcome.ok) {
    op = 'SET';
    key = command.key;
    value = command.value;
  }
  return sealEnvelope({
    protocol: 1,
    kind: 'entry',
    origin: clusterId,
    groupId,
    version: entry.index,
    term: entry.term,
    stamp,
    fencingToken: `${entry.term}:${entry.index}`,
    op,
    key,
    ...(value === undefined ? {} : { value }),
  });
}

/** Build a state-repair envelope for one home key at an authority version. */
export function createRepairEnvelope(
  clusterId: string,
  groupId: string,
  op: 'SET' | 'DELETE',
  key: string,
  value: string | undefined,
  version: number,
  term: number,
  stamp: string,
): FederationEnvelope {
  return sealEnvelope({
    protocol: 1,
    kind: 'repair',
    origin: clusterId,
    groupId,
    version,
    term,
    stamp,
    fencingToken: `${term}:${version}`,
    op,
    key,
    ...(value === undefined ? {} : { value }),
  });
}

/** Parse a canonical HLC stamp, returning null for any malformed input. */
export function parseStamp(stamp: unknown): IHLCTimestamp | null {
  if (typeof stamp !== 'string' || stamp.length === 0) return null;
  let parsed: IHLCTimestamp;
  try {
    parsed = keyToHlc(stamp);
  } catch {
    return null;
  }
  if (hlcToKey(parsed) !== stamp || !isFederationId(parsed.nodeId)) return null;
  return parsed;
}

/** Compare two canonical HLC stamps in deterministic causal order. */
export function compareStamps(left: string, right: string): number {
  return compareHLC(keyToHlc(left), keyToHlc(right));
}

/** Position dedup key `(origin, lsn)` scoped by the origin group log. */
export function positionKey(origin: string, groupId: string, lsn: number): string {
  return `${origin}:${groupId}:${lsn}`;
}

/** Watermark dedup key for one materialized key in one group. */
export function keyWatermarkId(groupId: string, key: string): string {
  return JSON.stringify([groupId, key]);
}

/** Canonical object URI used by the `(dc, uri, watermark)` CDC dedup key. */
export function cdcObjectUri(groupId: string, key: string): string {
  return `novadb://${groupId}/${encodeURIComponent(key)}`;
}

/** Digest identifying one change at a `(dc, uri, watermark)` position. */
export function cdcChangeDigest(
  dc: string,
  uri: string,
  watermark: string,
  op: 'SET' | 'DELETE',
  value: string | null,
): string {
  return sha256Hex(canonicalJson({ dc, uri, watermark, op, value }));
}

/** Whether a committed command was produced by federation ingestion. */
export function isFederationRequestId(requestId: string | undefined): boolean {
  return (
    requestId !== undefined &&
    FEDERATION_REQUEST_PREFIXES.some((prefix) => requestId.startsWith(prefix))
  );
}

/** Parse and verify an immutable envelope received from a federation peer. */
export function parseEnvelope(value: unknown): FederationEnvelope {
  if (!isPlainObject(value)) {
    throw new NovaError('E_FEDERATION_ENVELOPE_INVALID', 'federation envelope must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!ENVELOPE_FIELDS.includes(key)) {
      throw new NovaError('E_FEDERATION_ENVELOPE_INVALID', `envelope field ${key} is not supported`);
    }
  }
  if (value.protocol !== FEDERATION_PROTOCOL_VERSION) {
    throw new NovaError('E_FEDERATION_ENVELOPE_INVALID', 'envelope protocol must be 1');
  }
  if (value.kind !== 'entry' && value.kind !== 'repair') {
    throw new NovaError('E_FEDERATION_ENVELOPE_INVALID', "envelope kind must be 'entry' or 'repair'");
  }
  if (typeof value.origin !== 'string' || !FEDERATION_ID_PATTERN.test(value.origin)) {
    throw new NovaError('E_FEDERATION_ENVELOPE_INVALID', 'envelope origin is malformed');
  }
  if (typeof value.groupId !== 'string' || !FEDERATION_ID_PATTERN.test(value.groupId)) {
    throw new NovaError('E_FEDERATION_ENVELOPE_INVALID', 'envelope groupId is malformed');
  }
  const version = value.version;
  const term = value.term;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 0) {
    throw new NovaError('E_FEDERATION_ENVELOPE_INVALID', 'envelope version must be a non-negative integer');
  }
  if (typeof term !== 'number' || !Number.isInteger(term) || term < 0) {
    throw new NovaError('E_FEDERATION_ENVELOPE_INVALID', 'envelope term must be a non-negative integer');
  }
  if (value.fencingToken !== `${term}:${version}`) {
    throw new NovaError('E_FEDERATION_ENVELOPE_INVALID', 'envelope fencingToken must equal <term>:<version>');
  }
  const stamp = parseStamp(value.stamp);
  if (stamp === null) {
    throw new NovaError('E_FEDERATION_ENVELOPE_INVALID', 'envelope stamp is not a canonical HLC stamp');
  }
  if (value.kind === 'entry' && stamp.nodeId !== value.origin) {
    throw new NovaError('E_FEDERATION_ENVELOPE_INVALID', 'entry envelope stamp must be issued by its origin');
  }
  if (value.op !== 'SET' && value.op !== 'DELETE' && value.op !== 'NOOP') {
    throw new NovaError('E_FEDERATION_ENVELOPE_INVALID', "envelope op must be 'SET', 'DELETE' or 'NOOP'");
  }
  if (value.kind === 'repair' && value.op === 'NOOP') {
    throw new NovaError('E_FEDERATION_ENVELOPE_INVALID', 'a repair envelope cannot be NOOP');
  }
  if (value.op === 'NOOP') {
    if (value.key !== '') {
      throw new NovaError('E_FEDERATION_ENVELOPE_INVALID', 'a NOOP envelope must carry an empty key');
    }
  } else if (typeof value.key !== 'string' || value.key.length === 0 || value.key.length > 256) {
    throw new NovaError('E_FEDERATION_ENVELOPE_INVALID', 'envelope key must be 1..256 characters');
  }
  if (value.op === 'SET') {
    if (typeof value.value !== 'string') {
      throw new NovaError('E_FEDERATION_ENVELOPE_INVALID', 'a SET envelope requires a string value');
    }
  } else if (value.value !== undefined) {
    throw new NovaError('E_FEDERATION_ENVELOPE_INVALID', 'only a SET envelope may carry a value');
  }
  if (typeof value.digest !== 'string' || !DIGEST_PATTERN.test(value.digest)) {
    throw new NovaError('E_FEDERATION_ENVELOPE_INVALID', 'envelope digest must be 64 lowercase hex characters');
  }
  const body: FederationEnvelopeBody = {
    protocol: 1,
    kind: value.kind,
    origin: value.origin,
    groupId: value.groupId,
    version,
    term,
    stamp: value.stamp as string,
    fencingToken: `${term}:${version}`,
    op: value.op,
    key: value.key as string,
    ...(value.value === undefined ? {} : { value: value.value as string }),
  };
  if (envelopeDigest(body) !== value.digest) {
    throw new NovaError('E_FEDERATION_ENVELOPE_INVALID', 'envelope digest does not match its content');
  }
  return Object.freeze({ ...body, digest: value.digest });
}

/** Stable identity of an envelope inside outbox and inbox ledgers. */
export function envelopeId(envelope: FederationEnvelope): string {
  if (envelope.kind === 'entry') {
    return `entry:${envelope.origin}:${envelope.groupId}:${envelope.version}`;
  }
  return `repair:${envelope.origin}:${envelope.groupId}:${envelope.op}:${envelope.key}:${envelope.version}:${envelope.digest}`;
}

/** Keep quota timestamps that still fall inside the sliding window. */
export function pruneQuotaWindow(
  timestamps: readonly number[],
  now: number,
  windowMs: number = FEDERATION_QUOTA_WINDOW_MS,
): number[] {
  return timestamps.filter((timestamp) => now - timestamp < windowMs);
}

/** Deterministic FNV-1a bucket index for one key. */
export function bucketForKey(key: string, buckets: number): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % buckets;
}

export interface StateBucketDigest {
  readonly digest: string;
  readonly buckets: readonly string[];
}

/** Order-independent Merkle bucket digests over one materialized KV state. */
export function bucketDigests(kv: Readonly<Record<string, string>>, buckets: number): StateBucketDigest {
  const grouped: [string, string][][] = Array.from({ length: buckets }, () => []);
  for (const key of Object.keys(kv).sort()) {
    const value = kv[key] as string;
    (grouped[bucketForKey(key, buckets)] as [string, string][]).push([key, value]);
  }
  const digests = grouped.map((pairs) => sha256Hex(canonicalJson(pairs)));
  return Object.freeze({ digest: sha256Hex(canonicalJson(digests)), buckets: Object.freeze(digests) });
}

/** Value digests for the keys of selected buckets, sorted by key. */
export function collectBucketKeys(
  kv: Readonly<Record<string, string>>,
  buckets: number,
  selected: readonly number[],
): FederationKeyDigest[] {
  const wanted = new Set(selected);
  return Object.keys(kv)
    .sort()
    .filter((key) => wanted.has(bucketForKey(key, buckets)))
    .map((key) => ({ key, digest: valueDigest(kv[key] as string) }));
}

/** Indices where two bucket digest lists disagree; lengths must match. */
export function bucketsDiffering(local: readonly string[], remote: readonly string[]): number[] {
  if (local.length !== remote.length) {
    throw new NovaError(
      'E_FEDERATION_BUCKET_MISMATCH',
      `peer bucket count ${remote.length} does not match local ${local.length}`,
    );
  }
  const differing: number[] = [];
  for (let index = 0; index < local.length; index += 1) {
    if (local[index] !== remote[index]) differing.push(index);
  }
  return differing;
}

function invalidResponse(detail: string): NovaError {
  return new NovaError('E_FEDERATION_BAD_RESPONSE', detail);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isDigest(value: unknown): value is string {
  return typeof value === 'string' && DIGEST_PATTERN.test(value);
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && FEDERATION_ID_PATTERN.test(value);
}

function rejectExtraFields(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const field of Object.keys(record)) {
    if (!allowed.includes(field)) throw invalidResponse(`${label}.${field} is not supported`);
  }
}

/** Validate the peer reply of `POST /federation/envelopes`. */
export function parseIngestResult(value: unknown): FederationIngestResult {
  if (!isPlainObject(value)) throw invalidResponse('ingest result must be an object');
  rejectExtraFields(value, ['origin', 'applied', 'duplicates', 'stale', 'results'], 'ingest');
  if (!isId(value.origin)) throw invalidResponse('ingest origin is malformed');
  if (
    !isNonNegativeInteger(value.applied) ||
    !isNonNegativeInteger(value.duplicates) ||
    !isNonNegativeInteger(value.stale)
  ) {
    throw invalidResponse('ingest counters must be non-negative integers');
  }
  if (!Array.isArray(value.results)) throw invalidResponse('ingest results must be an array');
  const results = value.results.map((entry, index): FederationEnvelopeResult => {
    if (!isPlainObject(entry)) throw invalidResponse(`ingest.results[${index}] must be an object`);
    rejectExtraFields(entry, ['id', 'outcome'], `ingest.results[${index}]`);
    if (typeof entry.id !== 'string' || entry.id.length === 0) {
      throw invalidResponse(`ingest.results[${index}].id must be a non-empty string`);
    }
    const outcome = entry.outcome;
    if (outcome !== 'applied' && outcome !== 'duplicate' && outcome !== 'stale') {
      throw invalidResponse(`ingest.results[${index}].outcome is not recognized`);
    }
    return { id: entry.id, outcome };
  });
  return Object.freeze({
    origin: value.origin,
    applied: value.applied,
    duplicates: value.duplicates,
    stale: value.stale,
    results: Object.freeze(results),
  });
}

/** Validate the peer reply of `POST /federation/digest`. */
export function parseDigestResult(value: unknown): FederationDigestResult {
  if (!isPlainObject(value)) throw invalidResponse('digest result must be an object');
  rejectExtraFields(value, ['origin', 'groups'], 'digest');
  if (!isId(value.origin)) throw invalidResponse('digest origin is malformed');
  if (!Array.isArray(value.groups)) throw invalidResponse('digest groups must be an array');
  const groups = value.groups.map((entry, index): FederationGroupDigest => {
    const label = `digest.groups[${index}]`;
    if (!isPlainObject(entry)) throw invalidResponse(`${label} must be an object`);
    rejectExtraFields(entry, ['groupId', 'commitIndex', 'appliedIndex', 'bucketCount', 'digest', 'buckets'], label);
    if (!isId(entry.groupId)) throw invalidResponse(`${label}.groupId is malformed`);
    if (!isNonNegativeInteger(entry.commitIndex) || !isNonNegativeInteger(entry.appliedIndex)) {
      throw invalidResponse(`${label} indices must be non-negative integers`);
    }
    if (!isNonNegativeInteger(entry.bucketCount) || entry.bucketCount < 1 || entry.bucketCount > 256) {
      throw invalidResponse(`${label}.bucketCount is out of range`);
    }
    if (!isDigest(entry.digest)) throw invalidResponse(`${label}.digest is malformed`);
    if (!Array.isArray(entry.buckets) || entry.buckets.length !== entry.bucketCount) {
      throw invalidResponse(`${label}.buckets must match bucketCount`);
    }
    if (entry.buckets.some((digest) => !isDigest(digest))) {
      throw invalidResponse(`${label}.buckets must contain sha-256 digests`);
    }
    return Object.freeze({
      groupId: entry.groupId,
      commitIndex: entry.commitIndex,
      appliedIndex: entry.appliedIndex,
      bucketCount: entry.bucketCount,
      digest: entry.digest,
      buckets: Object.freeze(entry.buckets as string[]),
    });
  });
  return Object.freeze({ origin: value.origin, groups: Object.freeze(groups) });
}

const WATERMARK_ROLES: readonly string[] = ['leader', 'follower', 'candidate'];

/** Validate the peer reply of `POST /federation/watermark`. */
export function parseWatermarkResult(value: unknown): FederationWatermarkResult {
  if (!isPlainObject(value)) throw invalidResponse('watermark result must be an object');
  rejectExtraFields(value, ['origin', 'clock', 'groups'], 'watermark');
  if (!isId(value.origin)) throw invalidResponse('watermark origin is malformed');
  if (typeof value.clock !== 'string' || parseStamp(value.clock) === null) {
    throw invalidResponse('watermark clock is not a canonical HLC stamp');
  }
  if (!Array.isArray(value.groups) || value.groups.length === 0 || value.groups.length > 1024) {
    throw invalidResponse('watermark groups must contain 1..1024 groups');
  }
  const seen = new Set<string>();
  const groups = value.groups.map((entry, index) => {
    const label = `watermark.groups[${index}]`;
    if (!isPlainObject(entry)) throw invalidResponse(`${label} must be an object`);
    rejectExtraFields(entry, ['groupId', 'appliedIndex', 'commitIndex', 'term', 'role', 'exportedIndex'], label);
    if (!isId(entry.groupId)) throw invalidResponse(`${label}.groupId is malformed`);
    if (seen.has(entry.groupId)) throw invalidResponse(`${label}.groupId repeats ${entry.groupId}`);
    seen.add(entry.groupId);
    if (!isNonNegativeInteger(entry.appliedIndex) || !isNonNegativeInteger(entry.commitIndex)) {
      throw invalidResponse(`${label} indices must be non-negative integers`);
    }
    if (!isNonNegativeInteger(entry.exportedIndex)) {
      throw invalidResponse(`${label}.exportedIndex must be a non-negative integer`);
    }
    if (!isNonNegativeInteger(entry.term)) throw invalidResponse(`${label}.term must be a non-negative integer`);
    if (typeof entry.role !== 'string' || !WATERMARK_ROLES.includes(entry.role)) {
      throw invalidResponse(`${label}.role is not recognized`);
    }
    return Object.freeze({
      groupId: entry.groupId,
      appliedIndex: entry.appliedIndex,
      commitIndex: entry.commitIndex,
      term: entry.term,
      role: entry.role as FederationWatermarkResult['groups'][number]['role'],
      exportedIndex: entry.exportedIndex,
    });
  });
  return Object.freeze({ origin: value.origin, clock: value.clock, groups: Object.freeze(groups) });
}

/** Validate the peer reply of `POST /federation/bucket-keys`. */
export function parseBucketKeysResult(value: unknown): FederationBucketKeysResult {
  if (!isPlainObject(value)) throw invalidResponse('bucket-keys result must be an object');
  rejectExtraFields(value, ['origin', 'groupId', 'bucketCount', 'keys'], 'bucket-keys');
  if (!isId(value.origin)) throw invalidResponse('bucket-keys origin is malformed');
  if (!isId(value.groupId)) throw invalidResponse('bucket-keys groupId is malformed');
  if (!isNonNegativeInteger(value.bucketCount) || value.bucketCount < 1 || value.bucketCount > 256) {
    throw invalidResponse('bucket-keys bucketCount is out of range');
  }
  if (!Array.isArray(value.keys)) throw invalidResponse('bucket-keys keys must be an array');
  const keys = value.keys.map((entry, index) => {
    if (!isPlainObject(entry)) throw invalidResponse(`bucket-keys.keys[${index}] must be an object`);
    rejectExtraFields(entry, ['key', 'digest'], `bucket-keys.keys[${index}]`);
    if (typeof entry.key !== 'string' || entry.key.length === 0 || entry.key.length > 256) {
      throw invalidResponse(`bucket-keys.keys[${index}].key is malformed`);
    }
    if (!isDigest(entry.digest)) throw invalidResponse(`bucket-keys.keys[${index}].digest is malformed`);
    return { key: entry.key, digest: entry.digest };
  });
  return Object.freeze({
    origin: value.origin,
    groupId: value.groupId,
    bucketCount: value.bucketCount,
    keys: Object.freeze(keys),
  });
}

/** True when a string is a valid federation identifier. */
export function isFederationId(value: unknown): value is string {
  return typeof value === 'string' && FEDERATION_ID_PATTERN.test(value);
}

/** Extract the error code used for retry classification. */
export function federationErrorCode(error: unknown): NovaErrorCode {
  return error instanceof NovaError ? error.code : 'E_INTERNAL';
}

/** Stable `<code>: <detail>` text recorded in link status and dead letters. */
export function federationErrorText(error: unknown): string {
  if (error instanceof NovaError) return `${error.code}: ${error.message}`;
  if (error instanceof Error) return `E_INTERNAL: ${error.message}`;
  return `E_INTERNAL: ${String(error)}`;
}

/** Verify that an ingest reply answers the expected origin and batch only. */
export function validateIngestReply(
  reply: FederationIngestResult,
  expectedOrigin: string,
  expectedIds: ReadonlySet<string>,
): void {
  if (reply.origin !== expectedOrigin) {
    throw new NovaError(
      'E_FEDERATION_BAD_RESPONSE',
      `ingest reply origin ${reply.origin} does not match ${expectedOrigin}`,
    );
  }
  for (const result of reply.results) {
    if (!expectedIds.has(result.id)) {
      throw new NovaError('E_FEDERATION_BAD_RESPONSE', `ingest reply references unknown envelope ${result.id}`);
    }
  }
}

/** Match a digest reply against the requested peer and group set. */
export function matchGroupDigests(
  result: FederationDigestResult,
  peerId: string,
  expectedGroupIds: readonly string[],
): ReadonlyMap<string, FederationGroupDigest> {
  if (result.origin !== peerId) {
    throw new NovaError(
      'E_FEDERATION_BAD_RESPONSE',
      `digest reply origin ${result.origin} does not match peer ${peerId}`,
    );
  }
  const expected = new Set(expectedGroupIds);
  const matched = new Map<string, FederationGroupDigest>();
  for (const group of result.groups) {
    if (!expected.has(group.groupId) || matched.has(group.groupId)) {
      throw new NovaError(
        'E_FEDERATION_BAD_RESPONSE',
        `digest group ${group.groupId} was not requested exactly once`,
      );
    }
    matched.set(group.groupId, group);
  }
  if (matched.size !== expected.size) {
    throw new NovaError('E_FEDERATION_BAD_RESPONSE', 'digest reply is missing requested groups');
  }
  return matched;
}

/** Validate the bucket-keys reply against peer, group and bucket count. */
export function validateBucketKeysReply(
  result: FederationBucketKeysResult,
  peerId: string,
  groupId: string,
  bucketCount: number,
): void {
  if (result.origin !== peerId) {
    throw new NovaError(
      'E_FEDERATION_BAD_RESPONSE',
      `bucket-keys origin ${result.origin} does not match peer ${peerId}`,
    );
  }
  if (result.groupId !== groupId) {
    throw new NovaError(
      'E_FEDERATION_BAD_RESPONSE',
      `bucket-keys reply is for group ${result.groupId}, expected ${groupId}`,
    );
  }
  if (result.bucketCount !== bucketCount) {
    throw new NovaError(
      'E_FEDERATION_BUCKET_MISMATCH',
      `peer bucket count ${result.bucketCount} does not match local ${bucketCount}`,
    );
  }
}

export interface RepairSourceState {
  readonly kv: Readonly<Record<string, string>>;
  readonly commitIndex: number;
  readonly term: number;
  /** Winning HLC stamps for tracked keys of this group. */
  readonly stamps: Readonly<Record<string, string>>;
  /** Stamp assigned to keys without a recorded winner (drift injection). */
  readonly fallbackStamp: string;
}

/** Compute the minimal repair envelopes for the differing buckets of one group. */
export function computeRepairs(
  clusterId: string,
  groupId: string,
  state: RepairSourceState,
  buckets: number,
  differing: readonly number[],
  remoteKeys: readonly FederationKeyDigest[],
): FederationEnvelope[] {
  const remote = new Map<string, string>();
  for (const entry of remoteKeys) remote.set(entry.key, entry.digest);
  const localKeys = collectBucketKeys(state.kv, buckets, differing);
  const local = new Map<string, string>(localKeys.map((entry) => [entry.key, entry.digest]));
  const repairs: FederationEnvelope[] = [];
  for (const entry of localKeys) {
    if (remote.get(entry.key) === entry.digest) continue;
    repairs.push(
      createRepairEnvelope(
        clusterId,
        groupId,
        'SET',
        entry.key,
        state.kv[entry.key] as string,
        state.commitIndex,
        state.term,
        state.stamps[entry.key] ?? state.fallbackStamp,
      ),
    );
  }
  for (const key of [...remote.keys()].sort()) {
    if (local.has(key)) continue;
    repairs.push(
      createRepairEnvelope(
        clusterId,
        groupId,
        'DELETE',
        key,
        undefined,
        state.commitIndex,
        state.term,
        state.stamps[key] ?? state.fallbackStamp,
      ),
    );
  }
  return repairs;
}

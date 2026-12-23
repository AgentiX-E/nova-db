import { createHash, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { HLC, hlcToKey, keyToHlc, makeHLC } from '@agentix-e/db-federation';
import { NovaError, isPlainObject } from '@agentix-e/novadb-node';
import type {
  ClusterCommand,
  ClusterCommandResult,
  ClusterKvDump,
  FederationBucketKeysResult,
  FederationCdcResult,
  FederationDigestResult,
  FederationEnvelope,
  FederationEnvelopeResult,
  FederationGroupDigest,
  FederationIngestResult,
  FederationPeerStatus,
  FederationPeerSyncSummary,
  FederationStatus,
  FederationSubscriptionStatus,
  FederationSyncSummary,
  FederationWatermarkResult,
} from '@agentix-e/novadb-specs';
import {
  FEDERATION_HEADER,
  MAX_FEDERATION_BATCH,
  bucketDigests,
  bucketsDiffering,
  cdcChangeDigest,
  cdcObjectUri,
  collectBucketKeys,
  compareStamps,
  computeRepairs,
  createEntryEnvelope,
  envelopeId,
  federationErrorCode,
  federationErrorText,
  isFederationId,
  isFederationRequestId,
  isRetryableFederationCode,
  keyWatermarkId,
  parseBucketKeysResult,
  parseDigestResult,
  parseEnvelope,
  parseIngestResult,
  parseStamp,
  parseWatermarkResult,
  positionKey,
  pruneQuotaWindow,
  remoteStatusError,
  matchGroupDigests,
  validateBucketKeysReply,
  validateIngestReply,
  valueDigest,
  type FederationTlsCredentials,
  type ResolvedFederationConfig,
  type ResolvedFederationPeer,
} from './federation.ts';
import {
  FederationInboxStore,
  FederationOutboxStore,
  cdcWatermarkKey,
  type CdcWatermarkEntry,
  type InboxState,
  type KeyWatermark,
  type OutboxDeadLetter,
  type OutboxLinkState,
} from './federation-store.ts';
import {
  isKvLogEntry,
  type AppliedOutcome,
  type RaftKvLogEntry,
  type RaftLogEntry,
} from '@agentix-e/novadb-cluster';
import { FederationSecureTransport } from './secure-transport.ts';

export interface FederationRuntimeOptions {
  readonly config: ResolvedFederationConfig;
  readonly groups: readonly string[];
  readonly dataDir: string;
  readonly propose: (
    groupId: string,
    command: ClusterCommand,
    options: { readonly requestId: string },
  ) => Promise<ClusterCommandResult>;
  readonly dump: (groupId: string) => ClusterKvDump;
}

export interface FederationDispatchSummary {
  readonly clusterId: string;
  readonly dispatched: number;
  readonly delivered: number;
  readonly duplicates: number;
  readonly deadLettered: number;
  readonly error: string | null;
}

export interface FederationReconcileSummary {
  readonly clusterId: string;
  readonly bucketsCompared: number;
  readonly bucketsDiffering: number;
  readonly repairsPushed: number;
  readonly converged: boolean;
  readonly error: string | null;
}

function protocolError(detail: string): NovaError {
  return new NovaError('E_FEDERATION_PROTOCOL', detail);
}

function expectBody(
  value: unknown,
  allowed: readonly string[],
  label: string,
): Record<string, unknown> {
  if (!isPlainObject(value)) throw protocolError(`${label} body must be an object`);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw protocolError(`${label}.${key} is not supported`);
  }
  return value;
}

/**
 * Multi-cluster federation runtime for one cluster node. Writable nodes keep a
 * durable outbox per peer link and broadcast immutable entry references stamped
 * with a hybrid logical clock; every node keeps a durable inbox ledger with a
 * dual dedup key: `(origin, group, lsn)` positions for log entries and a
 * per-key HLC watermark for last-writer-wins convergence, plus Merkle bucket
 * digests for anti-entropy repair and authenticated control-bridge endpoints.
 */
export class FederationRuntime {
  readonly #config: ResolvedFederationConfig;
  readonly #groups: readonly string[];
  readonly #groupIds: ReadonlySet<string>;
  readonly #propose: FederationRuntimeOptions['propose'];
  readonly #dump: FederationRuntimeOptions['dump'];
  readonly #outbox = new Map<string, OutboxLinkState>();
  readonly #outboxStores = new Map<string, FederationOutboxStore>();
  readonly #subscriptions = new Map<
    string,
    {
      readonly rounds: number;
      readonly remoteApplied: number | null;
      readonly localApplied: number;
      readonly lag: number | null;
      readonly lastError: string | null;
    }
  >();
  readonly #inboxStore: FederationInboxStore;
  readonly #inbox: InboxState;
  readonly #clock: HLC;
  readonly #quota = new Map<string, number[]>();
  readonly #tasks = new Set<Promise<void>>();
  #queue: Promise<void> = Promise.resolve();
  #timers: ReturnType<typeof setInterval>[] = [];
  #secure: FederationSecureTransport | null = null;
  #tlsReloads = 0;

  constructor(options: FederationRuntimeOptions) {
    this.#config = options.config;
    this.#groups = Object.freeze([...options.groups]);
    this.#groupIds = new Set(this.#groups);
    this.#propose = options.propose;
    this.#dump = options.dump;
    const federationDir = join(options.dataDir, 'federation');
    if (this.#config.acceptLocalWrites) {
      for (const peer of this.#config.peers) {
        const store = new FederationOutboxStore(federationDir, peer.clusterId);
        this.#outboxStores.set(peer.clusterId, store);
        this.#outbox.set(peer.clusterId, store.load());
      }
    }
    this.#inboxStore = new FederationInboxStore(federationDir);
    this.#inbox = this.#inboxStore.load();
    const persisted = this.#inbox.clock === null ? null : parseStamp(this.#inbox.clock);
    this.#clock =
      persisted === null
        ? new HLC(this.#config.clusterId)
        : new HLC(this.#config.clusterId, persisted.wallTime, persisted.logical);
  }

  /**
   * Start outbound timers: dispatch and anti-entropy on a writable cluster,
   * or watermark subscription polling on a read-only standby.
   */
  start(): void {
    if (!this.#config.acceptLocalWrites) {
      if (this.#config.peers.length === 0) return;
      const subscription = setInterval(() => {
        this.#runInBackground(() => this.refreshSubscriptions());
      }, this.#config.dispatchIntervalMs);
      subscription.unref();
      this.#timers.push(subscription);
      return;
    }
    const dispatch = setInterval(() => {
      this.#runInBackground(() => this.dispatchAll());
    }, this.#config.dispatchIntervalMs);
    const antiEntropy = setInterval(() => {
      this.#runInBackground(() => this.reconcileAll());
    }, this.#config.antiEntropyIntervalMs);
    dispatch.unref();
    antiEntropy.unref();
    this.#timers.push(dispatch, antiEntropy);
  }

  /**
   * Bind the cross-datacenter mTLS transport when `federation.tls` is
   * configured; without TLS configuration this is a no-op.
   */
  async startTransport(): Promise<void> {
    const tls = this.#config.tls;
    if (tls === null || this.#secure !== null) return;
    const secure = new FederationSecureTransport({
      clusterId: this.#config.clusterId,
      tls,
      peers: this.#config.peers,
      timeoutMs: this.#config.timeoutMs,
      handler: (path, body, authorization, header) =>
        this.handleSecureRequest(path, body, authorization, header),
    });
    await secure.start();
    this.#secure = secure;
  }

  /**
   * Rotate the cross-datacenter mTLS credentials while the runtime keeps its
   * outbox, inbox and timers. Rejects when the federation transport is not
   * active (non-TLS configuration, not started or already stopped); the
   * running transport keeps its previous credentials when the replacement
   * fails validation or cannot be built.
   */
  async reloadTransportTls(
    credentials: FederationTlsCredentials,
  ): Promise<{ readonly tlsReloads: number }> {
    const secure = this.#secure;
    if (secure === null) {
      throw new NovaError('E_FEDERATION_UNAVAILABLE', 'federation mTLS transport is not active');
    }
    await secure.reloadTls(credentials);
    this.#tlsReloads += 1;
    return { tlsReloads: this.#tlsReloads };
  }

  /** Dispatch one authenticated mTLS RPC request to the federation handlers. */
  async handleSecureRequest(
    path: string,
    body: unknown,
    authorization: string | undefined,
    header: string | undefined,
  ): Promise<unknown> {
    this.verifyAuth(authorization);
    this.verifyProtocolHeader(header);
    if (path === '/federation/envelopes') return this.ingest(body);
    if (path === '/federation/digest') return this.digest(body);
    if (path === '/federation/bucket-keys') return this.bucketKeys(body);
    if (path === '/federation/watermark') return this.watermark(body);
    throw new NovaError('E_NOT_FOUND', `unknown federation rpc path ${path}`);
  }

  /** Stop timers and wait for in-flight background cycles to settle. */
  async stop(): Promise<void> {
    for (const timer of this.#timers) clearInterval(timer);
    this.#timers = [];
    await Promise.allSettled([...this.#tasks]);
    const secure = this.#secure;
    this.#secure = null;
    if (secure !== null) await secure.stop();
  }

  #runInBackground(task: () => Promise<unknown>): void {
    const tracked = task()
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        this.#tasks.delete(tracked);
      });
    this.#tasks.add(tracked);
  }

  verifyAuth(authorization: string | undefined): void {
    if (authorization === undefined || !authorization.startsWith('Bearer ')) {
      throw new NovaError('E_UNAUTHORIZED', 'federation Bearer token is required');
    }
    const presented = createHash('sha256').update(authorization.slice('Bearer '.length)).digest();
    const expected = createHash('sha256').update(this.#config.authToken).digest();
    if (!timingSafeEqual(presented, expected)) {
      throw new NovaError('E_UNAUTHORIZED', 'federation Bearer token is not recognized');
    }
  }

  verifyProtocolHeader(value: string | undefined): void {
    if (value !== '1') throw protocolError(`${FEDERATION_HEADER} header must be 1`);
  }

  /**
   * Record one locally applied consensus entry into every outbound link.
   * Entries committed on behalf of a federation peer are suppressed so
   * ingested references never loop back to the origin link.
   */
  recordApplied(groupId: string, entry: RaftLogEntry, outcome: AppliedOutcome): void {
    if (!this.#config.acceptLocalWrites || isFederationRequestId(entry.requestId)) return;
    // Resource entries mutate the embedded single-node table data plane rather
    // than federated KV keys; they never produce KV reference envelopes.
    if (!isKvLogEntry(entry)) return;
    const stamp = this.#nextStamp();
    this.#recordLocalWatermark(groupId, entry, outcome, stamp);
    const envelope = createEntryEnvelope(this.#config.clusterId, groupId, entry, outcome, stamp);
    for (const [peerId, state] of this.#outbox) {
      const cursor = state.cursors[groupId] ?? 0;
      if (entry.index <= cursor) continue;
      state.pending.push(envelope);
      state.cursors[groupId] = entry.index;
      (this.#outboxStores.get(peerId) as FederationOutboxStore).save(state);
    }
    this.#inboxStore.save(this.#inbox);
  }

  /** Issue a strictly increasing local HLC stamp and persist the clock. */
  #nextStamp(): string {
    const stamp = hlcToKey(this.#clock.now());
    this.#inbox.clock = stamp;
    return stamp;
  }

  /** Advance the local HLC past every observed remote stamp before applying. */
  #observeRemote(envelopes: readonly FederationEnvelope[]): void {
    for (const envelope of envelopes) this.#clock.observe(keyToHlc(envelope.stamp));
    if (envelopes.length > 0) this.#inbox.clock = hlcToKey(this.#clock.now());
  }

  /** Record the local winning watermark for a key mutated by a local entry. */
  #recordLocalWatermark(
    groupId: string,
    entry: RaftKvLogEntry,
    outcome: AppliedOutcome,
    stamp: string,
  ): void {
    const command = entry.command;
    let key = '';
    let content: string | null = null;
    if (command.op === 'SET') {
      key = command.key;
      content = valueDigest(command.value);
    } else if (command.op === 'DELETE') {
      key = command.key;
    } else if (command.op === 'CAS' && outcome.ok) {
      key = command.key;
      content = valueDigest(command.value);
    } else {
      return;
    }
    this.#inbox.keyWatermarks[keyWatermarkId(groupId, key)] = {
      stamp,
      origin: this.#config.clusterId,
      version: entry.index,
      valueDigest: content,
    };
  }

  /**
   * Total order of an incoming write against the stored watermark: negative
   * when stale, zero for the same logical content, positive when winning.
   */
  #compareToWatermark(envelope: FederationEnvelope, watermark: KeyWatermark | undefined): number {
    if (watermark === undefined) return 1;
    const byStamp = compareStamps(envelope.stamp, watermark.stamp);
    if (byStamp !== 0) return byStamp;
    const incoming = envelope.op === 'DELETE' ? null : valueDigest(envelope.value as string);
    if (incoming === watermark.valueDigest) return 0;
    if (watermark.valueDigest === null) return 1;
    if (incoming === null) return -1;
    return incoming < watermark.valueDigest ? -1 : 1;
  }

  status(): FederationStatus {
    const peers: FederationPeerStatus[] = this.#config.acceptLocalWrites
      ? this.#config.peers.map((peer) => {
          const state = this.#outbox.get(peer.clusterId) as OutboxLinkState;
          return {
            clusterId: peer.clusterId,
            url: peer.url,
            pending: state.pending.length,
            deadLetters: state.deadLetters.length,
            delivered: state.delivered,
            duplicates: state.duplicates,
            repaired: state.repaired,
            rounds: state.rounds,
            lastError: state.lastError,
          };
        })
      : [];
    return {
      clusterId: this.#config.clusterId,
      topology: this.#config.topology,
      acceptLocalWrites: this.#config.acceptLocalWrites,
      transport: this.#config.tls === null ? 'http' : 'mtls',
      tlsReloads: this.#tlsReloads,
      bucketCount: this.#config.buckets,
      allow: this.#config.allow,
      timeoutMs: this.#config.timeoutMs,
      quotaPerMinute: this.#config.quotaPerMinute,
      peers,
      inbox: {
        applied: this.#inbox.applied,
        duplicates: this.#inbox.duplicates,
        stale: this.#inbox.stale,
      },
      cdc: {
        tracked: Object.keys(this.#inbox.cdcWatermarks).length,
      },
      subscriptions: this.#subscriptionStatuses(),
    };
  }

  /** Durable per-object CDC watermarks sorted by origin site and object URI. */
  cdcWatermarks(): FederationCdcResult {
    const watermarks = Object.values(this.#inbox.cdcWatermarks).sort((left, right) => {
      if (left.dc !== right.dc) return left.dc < right.dc ? -1 : 1;
      if (left.uri === right.uri) return 0;
      return left.uri < right.uri ? -1 : 1;
    });
    return { origin: this.#config.clusterId, tracked: watermarks.length, watermarks };
  }

  /**
   * Highest applied index of a locally originated entry published to outbox
   * peers. Entries applied for foreign origins are never re-broadcast, so this
   * is the exact position of the stream standby subscriptions replay.
   */
  #exportedIndex(groupId: string): number {
    let max = 0;
    for (const state of this.#outbox.values()) {
      const cursor = state.cursors[groupId] ?? 0;
      if (cursor > max) max = cursor;
    }
    return max;
  }

  /** Publish this node's commit watermark to allowed federation origins. */
  watermark(body: unknown): FederationWatermarkResult {
    const record = expectBody(body, ['origin'], 'watermark');
    const origin = record.origin;
    if (!isFederationId(origin)) throw protocolError('watermark.origin is malformed');
    this.#admitOrigin(origin);
    this.#consumeQuota(origin);
    const clock = this.#inbox.clock ?? hlcToKey(makeHLC(0n, 0, this.#config.clusterId));
    const groups = this.#groups.map((groupId) => {
      const dump = this.#dump(groupId);
      return {
        groupId,
        appliedIndex: dump.appliedIndex,
        commitIndex: dump.commitIndex,
        term: dump.term,
        role: dump.role,
        exportedIndex: this.#exportedIndex(groupId),
      };
    });
    return { origin: this.#config.clusterId, clock, groups };
  }

  /** Poll every configured watermark subscription once and report lag. */
  refreshSubscriptions(): Promise<FederationSubscriptionStatus[]> {
    return this.#serialize(() => this.#refreshSubscriptions());
  }

  /** Highest committed log position ingested from one origin into inbox positions. */
  #appliedFromOrigin(origin: string): number {
    const prefix = `${origin}:`;
    let max = 0;
    for (const key of Object.keys(this.#inbox.positions)) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      const lsn = Number(rest.slice(rest.lastIndexOf(':') + 1));
      if (Number.isInteger(lsn) && lsn > max) max = lsn;
    }
    return max;
  }

  #subscriptionStatuses(): FederationSubscriptionStatus[] {
    if (this.#config.acceptLocalWrites) return [];
    return this.#config.peers.map((peer) => {
      const state = this.#subscriptions.get(peer.clusterId);
      return {
        clusterId: peer.clusterId,
        url: peer.url,
        rounds: state?.rounds ?? 0,
        remoteApplied: state?.remoteApplied ?? null,
        localApplied: state?.localApplied ?? this.#appliedFromOrigin(peer.clusterId),
        lag: state?.lag ?? null,
        lastError: state?.lastError ?? null,
      };
    });
  }

  async #refreshSubscriptions(): Promise<FederationSubscriptionStatus[]> {
    if (this.#config.acceptLocalWrites) return [];
    for (const peer of this.#config.peers) {
      const previous = this.#subscriptions.get(peer.clusterId);
      const rounds = (previous?.rounds ?? 0) + 1;
      try {
        const raw = await this.#post(peer, '/federation/watermark', {
          origin: this.#config.clusterId,
        });
        const watermark = parseWatermarkResult(raw);
        if (watermark.origin !== peer.clusterId) {
          throw new NovaError(
            'E_FEDERATION_BAD_RESPONSE',
            `watermark reply origin ${watermark.origin} does not match peer ${peer.clusterId}`,
          );
        }
        for (const group of watermark.groups) {
          if (!this.#groupIds.has(group.groupId)) {
            throw new NovaError(
              'E_FEDERATION_BAD_RESPONSE',
              `watermark reply references unknown group ${group.groupId}`,
            );
          }
        }
        const remoteApplied = watermark.groups.reduce(
          (max, group) => Math.max(max, group.exportedIndex),
          0,
        );
        const localApplied = this.#appliedFromOrigin(peer.clusterId);
        this.#subscriptions.set(peer.clusterId, {
          rounds,
          remoteApplied,
          localApplied,
          lag: Math.max(0, remoteApplied - localApplied),
          lastError: null,
        });
      } catch (error) {
        this.#subscriptions.set(peer.clusterId, {
          rounds,
          remoteApplied: previous?.remoteApplied ?? null,
          localApplied: this.#appliedFromOrigin(peer.clusterId),
          lag: previous?.lag ?? null,
          lastError: federationErrorText(error),
        });
      }
    }
    return this.#subscriptionStatuses();
  }

  /** Requeue every dead-lettered envelope of one link for another attempt. */
  retryDeadLetters(peerId: string): number {
    const state = this.#outbox.get(peerId);
    if (state === undefined) {
      throw new NovaError('E_NOT_FOUND', `unknown federation peer ${peerId}`);
    }
    const count = state.deadLetters.length;
    if (count === 0) return 0;
    state.pending = [...state.deadLetters.map((dead) => dead.envelope), ...state.pending];
    state.deadLetters = [];
    state.attempts = 0;
    state.lastError = null;
    (this.#outboxStores.get(peerId) as FederationOutboxStore).save(state);
    return count;
  }

  /** Send pending outbox envelopes to every home peer. */
  async dispatchAll(): Promise<FederationDispatchSummary[]> {
    const summaries: FederationDispatchSummary[] = [];
    if (!this.#config.acceptLocalWrites) return summaries;
    for (const peer of this.#config.peers) {
      summaries.push(await this.#serialize(() => this.#dispatchPeer(peer)));
    }
    return summaries;
  }

  /** Run one anti-entropy comparison round against every home peer. */
  async reconcileAll(): Promise<FederationReconcileSummary[]> {
    const summaries: FederationReconcileSummary[] = [];
    if (!this.#config.acceptLocalWrites) return summaries;
    for (const peer of this.#config.peers) {
      const result = await this.#serialize(() => this.#syncPeer(peer));
      summaries.push(result.reconcile);
    }
    return summaries;
  }

  /** One deterministic sync cycle: drain the outbox, then repair state. */
  async sync(): Promise<FederationSyncSummary> {
    if (!this.#config.acceptLocalWrites) {
      return {
        clusterId: this.#config.clusterId,
        topology: this.#config.topology,
        acceptLocalWrites: false,
        peers: [],
        subscriptions: await this.refreshSubscriptions(),
      };
    }
    const peers: FederationPeerSyncSummary[] = [];
    for (const peer of this.#config.peers) {
      const { dispatch, reconcile } = await this.#serialize(() => this.#syncPeer(peer));
      const state = this.#outbox.get(peer.clusterId) as OutboxLinkState;
      peers.push({
        clusterId: peer.clusterId,
        dispatched: dispatch.dispatched,
        delivered: dispatch.delivered,
        deadLettered: dispatch.deadLettered,
        pending: state.pending.length,
        deadLetters: state.deadLetters.length,
        repairsPushed: reconcile.repairsPushed,
        bucketsCompared: reconcile.bucketsCompared,
        bucketsDiffering: reconcile.bucketsDiffering,
        converged: reconcile.converged,
        lastError: dispatch.error ?? reconcile.error,
      });
    }
    return {
      clusterId: this.#config.clusterId,
      topology: this.#config.topology,
      acceptLocalWrites: this.#config.acceptLocalWrites,
      peers,
      subscriptions: [],
    };
  }

  /** Serialize outbound work per runtime so timers and explicit sync never race. */
  #serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(work);
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #syncPeer(peer: ResolvedFederationPeer): Promise<{
    readonly dispatch: FederationDispatchSummary;
    readonly reconcile: FederationReconcileSummary;
  }> {
    const dispatch = await this.#drainOutbox(peer);
    const reconcile = await this.#reconcilePeer(peer);
    return { dispatch, reconcile };
  }

  /**
   * Drain every queued batch of one link before anti-entropy compares state so
   * repairs never overtake committed log entries that are still in flight.
   */
  async #drainOutbox(peer: ResolvedFederationPeer): Promise<FederationDispatchSummary> {
    const state = this.#outbox.get(peer.clusterId) as OutboxLinkState;
    let dispatched = 0;
    let delivered = 0;
    let duplicates = 0;
    let deadLettered = 0;
    let error: string | null = null;
    let previousPending = state.pending.length;
    for (;;) {
      const step = await this.#dispatchPeer(peer);
      dispatched += step.dispatched;
      delivered += step.delivered;
      duplicates += step.duplicates;
      deadLettered += step.deadLettered;
      if (step.error !== null) {
        error = step.error;
        break;
      }
      if (state.pending.length === 0 || state.pending.length >= previousPending) break;
      previousPending = state.pending.length;
    }
    return { clusterId: peer.clusterId, dispatched, delivered, duplicates, deadLettered, error };
  }

  /** Ingest immutable reference envelopes from an allowed peer origin. */
  async ingest(body: unknown): Promise<FederationIngestResult> {
    const record = expectBody(body, ['origin', 'envelopes'], 'ingest');
    const origin = record.origin;
    if (!isFederationId(origin)) throw protocolError('ingest.origin is malformed');
    this.#admitOrigin(origin);
    const rawEnvelopes = record.envelopes;
    if (
      !Array.isArray(rawEnvelopes) ||
      rawEnvelopes.length === 0 ||
      rawEnvelopes.length > MAX_FEDERATION_BATCH
    ) {
      throw protocolError(`ingest.envelopes must contain 1..${MAX_FEDERATION_BATCH} envelopes`);
    }
    this.#consumeQuota(origin);
    const envelopes = rawEnvelopes.map((value, index) => {
      const envelope = parseEnvelope(value);
      if (envelope.origin !== origin) {
        throw protocolError(`ingest.envelopes[${index}].origin does not match the request origin`);
      }
      return envelope;
    });
    for (const envelope of envelopes) {
      if (!this.#groupIds.has(envelope.groupId)) {
        throw new NovaError('E_NOT_FOUND', `unknown cluster group ${envelope.groupId}`);
      }
    }
    this.#observeRemote(envelopes);
    this.#precheckConflicts(envelopes);
    const results: FederationEnvelopeResult[] = [];
    let applied = 0;
    let duplicates = 0;
    let stale = 0;
    for (const envelope of envelopes) {
      const outcome = await this.#applyEnvelope(envelope);
      results.push({ id: envelopeId(envelope), outcome });
      if (outcome === 'applied') applied += 1;
      else if (outcome === 'duplicate') duplicates += 1;
      else stale += 1;
    }
    return { origin, applied, duplicates, stale, results };
  }

  /** Return Merkle bucket digests for the requested groups. */
  digest(body: unknown): FederationDigestResult {
    const record = expectBody(body, ['origin', 'groups'], 'digest');
    const origin = record.origin;
    if (!isFederationId(origin)) throw protocolError('digest.origin is malformed');
    this.#admitOrigin(origin);
    this.#consumeQuota(origin);
    const rawGroups = record.groups;
    let groups: readonly string[];
    if (rawGroups === undefined) {
      groups = this.#groups;
    } else {
      if (!Array.isArray(rawGroups) || rawGroups.length === 0) {
        throw protocolError('digest.groups must be a non-empty array');
      }
      const requested: string[] = [];
      const seen = new Set<string>();
      for (const value of rawGroups) {
        if (typeof value !== 'string' || !this.#groupIds.has(value)) {
          throw new NovaError('E_NOT_FOUND', `unknown cluster group ${String(value)}`);
        }
        if (seen.has(value)) throw protocolError(`digest.groups repeats ${value}`);
        seen.add(value);
        requested.push(value);
      }
      groups = requested;
    }
    const resultGroups: FederationGroupDigest[] = groups.map((groupId) => {
      const dump = this.#dump(groupId);
      const digest = bucketDigests(dump.kv, this.#config.buckets);
      return {
        groupId,
        commitIndex: dump.commitIndex,
        appliedIndex: dump.appliedIndex,
        bucketCount: this.#config.buckets,
        digest: digest.digest,
        buckets: digest.buckets,
      };
    });
    return { origin: this.#config.clusterId, groups: resultGroups };
  }

  /** Return value digests for the keys of selected buckets of one group. */
  bucketKeys(body: unknown): FederationBucketKeysResult {
    const record = expectBody(body, ['origin', 'groupId', 'buckets'], 'bucket-keys');
    const origin = record.origin;
    if (!isFederationId(origin)) throw protocolError('bucket-keys.origin is malformed');
    this.#admitOrigin(origin);
    this.#consumeQuota(origin);
    const groupId = record.groupId;
    if (typeof groupId !== 'string' || !this.#groupIds.has(groupId)) {
      throw new NovaError('E_NOT_FOUND', `unknown cluster group ${String(groupId)}`);
    }
    const rawBuckets = record.buckets;
    if (!Array.isArray(rawBuckets) || rawBuckets.length === 0) {
      throw protocolError('bucket-keys.buckets must be a non-empty array');
    }
    const selected = new Set<number>();
    for (const value of rawBuckets) {
      if (
        typeof value !== 'number' ||
        !Number.isInteger(value) ||
        value < 0 ||
        value >= this.#config.buckets
      ) {
        throw protocolError(
          `bucket-keys bucket must be an integer in [0, ${this.#config.buckets - 1}]`,
        );
      }
      selected.add(value);
    }
    const dump = this.#dump(groupId);
    return {
      origin: this.#config.clusterId,
      groupId,
      bucketCount: this.#config.buckets,
      keys: collectBucketKeys(dump.kv, this.#config.buckets, [...selected]),
    };
  }

  #admitOrigin(origin: string): void {
    if (!this.#config.allow.includes(origin)) {
      throw new NovaError('E_FEDERATION_FORBIDDEN', `federation origin ${origin} is not allowed`);
    }
  }

  #consumeQuota(origin: string): void {
    const now = Date.now();
    const recent = pruneQuotaWindow(this.#quota.get(origin) ?? [], now);
    if (recent.length >= this.#config.quotaPerMinute) {
      const oldest = recent[0] as number;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + 60_000 - now) / 1000));
      throw new NovaError(
        'E_FEDERATION_QUOTA_EXCEEDED',
        `federation quota for ${origin} is exhausted`,
        { retryAfterSeconds },
      );
    }
    recent.push(now);
    this.#quota.set(origin, recent);
  }

  #precheckConflicts(envelopes: readonly FederationEnvelope[]): void {
    const batch = new Map<string, string>();
    for (const envelope of envelopes) {
      const id = envelopeId(envelope);
      const ledger = this.#inbox.entries[id];
      if (ledger !== undefined && ledger.digest !== envelope.digest) {
        throw new NovaError(
          'E_FEDERATION_ENVELOPE_CONFLICT',
          `envelope ${id} conflicts with its recorded digest`,
        );
      }
      const queued = batch.get(id);
      if (queued !== undefined && queued !== envelope.digest) {
        throw new NovaError(
          'E_FEDERATION_ENVELOPE_CONFLICT',
          `envelope ${id} repeats in the batch with another digest`,
        );
      }
      batch.set(id, envelope.digest);
    }
  }

  #repairMatches(envelope: FederationEnvelope): boolean {
    const current = this.#dump(envelope.groupId).kv[envelope.key];
    return envelope.op === 'SET' ? current === envelope.value : current === undefined;
  }

  async #applyEnvelope(envelope: FederationEnvelope): Promise<FederationEnvelopeResult['outcome']> {
    const id = envelopeId(envelope);
    if (envelope.kind === 'entry') {
      const position = this.#inbox.positions[positionKey(envelope.origin, envelope.groupId, envelope.version)];
      if (position !== undefined) {
        if (position.digest !== envelope.digest) {
          throw new NovaError(
            'E_FEDERATION_ENVELOPE_CONFLICT',
            `envelope ${id} conflicts with its recorded log position`,
          );
        }
        this.#inbox.entries[id] = { digest: envelope.digest, status: 'applied' };
        this.#inbox.duplicates += 1;
        this.#inboxStore.save(this.#inbox);
        return 'duplicate';
      }
    }
    const existing = this.#inbox.entries[id];
    let reapplying = false;
    if (existing !== undefined && existing.status === 'applied' && envelope.kind === 'repair') {
      const watermark = this.#inbox.keyWatermarks[keyWatermarkId(envelope.groupId, envelope.key)];
      if (this.#compareToWatermark(envelope, watermark) < 0) {
        this.#inbox.stale += 1;
        this.#inboxStore.save(this.#inbox);
        return 'stale';
      }
      if (this.#repairMatches(envelope)) {
        this.#inbox.duplicates += 1;
        this.#inboxStore.save(this.#inbox);
        return 'duplicate';
      }
      reapplying = true;
    }
    if (existing === undefined) {
      this.#inbox.entries[id] = { digest: envelope.digest, status: 'applying' };
      this.#inboxStore.save(this.#inbox);
    }
    let outcome: FederationEnvelopeResult['outcome'] = 'applied';
    let cdcRecord: CdcWatermarkEntry | null = null;
    if (envelope.op === 'SET' || envelope.op === 'DELETE') {
      const watermarkId = keyWatermarkId(envelope.groupId, envelope.key);
      const watermark = this.#inbox.keyWatermarks[watermarkId];
      const ordering = this.#compareToWatermark(envelope, watermark);
      const uri = cdcObjectUri(envelope.groupId, envelope.key);
      const digest = cdcChangeDigest(
        envelope.origin,
        uri,
        envelope.stamp,
        envelope.op,
        envelope.op === 'SET' ? (envelope.value as string) : null,
      );
      const recorded = this.#inbox.cdcWatermarks[cdcWatermarkKey(envelope.origin, uri)];
      let blocked = false;
      if (recorded !== undefined) {
        const stampOrder = compareStamps(envelope.stamp, recorded.watermark);
        if (stampOrder < 0) {
          outcome = 'stale';
          blocked = true;
        } else if (stampOrder === 0) {
          if (recorded.digest === digest) {
            if (!reapplying) {
              if (envelope.kind === 'repair' && !this.#repairMatches(envelope)) {
                reapplying = true;
              } else {
                outcome = 'duplicate';
                blocked = true;
              }
            }
          } else if (envelope.kind === 'entry') {
            throw new NovaError(
              'E_FEDERATION_CDC_CONFLICT',
              `change ${uri}@${envelope.stamp} from ${envelope.origin} conflicts with its recorded CDC watermark`,
            );
          } else if (ordering <= 0) {
            outcome = 'stale';
            blocked = true;
          }
        }
      }
      if (!blocked) {
        if (ordering < 0) {
          outcome = 'stale';
        } else {
          const command: ClusterCommand =
            envelope.op === 'SET'
              ? { op: 'SET', key: envelope.key, value: envelope.value as string }
              : { op: 'DELETE', key: envelope.key };
          const baseRequestId =
            envelope.kind === 'entry'
              ? `fed:${envelope.origin}:${envelope.groupId}:${envelope.version}`
              : `fed-ae:${envelope.origin}:${envelope.groupId}:${envelope.key}:${envelope.version}:${envelope.digest}`;
          const requestId = reapplying
            ? `${baseRequestId}:r${this.#dump(envelope.groupId).commitIndex}`
            : baseRequestId;
          const result = await this.#propose(envelope.groupId, command, { requestId });
          if (result.duplicate) outcome = 'duplicate';
          if (ordering > 0) {
            this.#inbox.keyWatermarks[watermarkId] = {
              stamp: envelope.stamp,
              origin: envelope.origin,
              version: envelope.version,
              valueDigest: envelope.op === 'DELETE' ? null : valueDigest(envelope.value as string),
            };
          }
          cdcRecord = {
            dc: envelope.origin,
            uri,
            watermark: envelope.stamp,
            digest,
          };
        }
      }
    }
    this.#inbox.entries[id] = { digest: envelope.digest, status: 'applied' };
    if (envelope.kind === 'entry') {
      this.#inbox.positions[positionKey(envelope.origin, envelope.groupId, envelope.version)] = {
        groupId: envelope.groupId,
        digest: envelope.digest,
      };
    }
    if (cdcRecord !== null) {
      this.#inbox.cdcWatermarks[cdcWatermarkKey(cdcRecord.dc, cdcRecord.uri)] = cdcRecord;
    }
    if (outcome === 'applied') this.#inbox.applied += 1;
    else if (outcome === 'duplicate') this.#inbox.duplicates += 1;
    else this.#inbox.stale += 1;
    this.#inboxStore.save(this.#inbox);
    return outcome;
  }

  async #dispatchPeer(peer: ResolvedFederationPeer): Promise<FederationDispatchSummary> {
    const state = this.#outbox.get(peer.clusterId) as OutboxLinkState;
    const store = this.#outboxStores.get(peer.clusterId) as FederationOutboxStore;
    const empty = {
      clusterId: peer.clusterId,
      dispatched: 0,
      delivered: 0,
      duplicates: 0,
      deadLettered: 0,
    };
    if (state.pending.length === 0) {
      if (state.lastError !== null) {
        state.lastError = null;
        store.save(state);
      }
      return { ...empty, error: null };
    }
    const batch = state.pending.slice(0, this.#config.batchSize);
    try {
      const reply = await this.#postIngest(peer, batch);
      const outcomes = new Map(reply.results.map((entry) => [entry.id, entry.outcome]));
      const remaining: FederationEnvelope[] = [];
      let delivered = 0;
      let duplicates = 0;
      for (const envelope of state.pending) {
        const outcome = outcomes.get(envelopeId(envelope));
        if (outcome === undefined) {
          remaining.push(envelope);
          continue;
        }
        delivered += 1;
        if (outcome === 'duplicate') duplicates += 1;
      }
      state.pending = remaining;
      state.delivered += delivered;
      state.duplicates += duplicates;
      state.attempts = 0;
      state.lastError = null;
      store.save(state);
      return {
        clusterId: peer.clusterId,
        dispatched: batch.length,
        delivered,
        duplicates,
        deadLettered: 0,
        error: null,
      };
    } catch (error) {
      const code = federationErrorCode(error);
      const text = federationErrorText(error);
      const attempts = state.attempts + 1;
      if (isRetryableFederationCode(code) && attempts < this.#config.maxAttempts) {
        state.attempts = attempts;
        state.lastError = text;
        store.save(state);
        return { ...empty, dispatched: batch.length, error: text };
      }
      const dead: OutboxDeadLetter[] = batch.map((envelope) => ({
        envelope,
        reason: text,
        attempts,
      }));
      state.deadLetters = [...state.deadLetters, ...dead];
      state.pending = state.pending.slice(batch.length);
      state.deadLettered += batch.length;
      state.attempts = 0;
      state.lastError = text;
      store.save(state);
      return {
        ...empty,
        dispatched: batch.length,
        deadLettered: batch.length,
        error: text,
      };
    }
  }

  /** Winning HLC stamps for every tracked key of one local group. */
  #groupStamps(groupId: string): Record<string, string> {
    const stamps: Record<string, string> = {};
    for (const [id, watermark] of Object.entries(this.#inbox.keyWatermarks)) {
      const parsed = JSON.parse(id) as [string, string];
      if (parsed[0] === groupId) stamps[parsed[1]] = watermark.stamp;
    }
    return stamps;
  }

  async #reconcilePeer(peer: ResolvedFederationPeer): Promise<FederationReconcileSummary> {
    const state = this.#outbox.get(peer.clusterId) as OutboxLinkState;
    const store = this.#outboxStores.get(peer.clusterId) as FederationOutboxStore;
    state.rounds += 1;
    try {
      const locals = this.#groups.map((groupId) => {
        const dump = this.#dump(groupId);
        return {
          groupId,
          dump,
          local: bucketDigests(dump.kv, this.#config.buckets),
          stamps: this.#groupStamps(groupId),
        };
      });
      const rawDigest = await this.#post(peer, '/federation/digest', {
        origin: this.#config.clusterId,
        groups: this.#groups,
      });
      const digest = parseDigestResult(rawDigest);
      const remote = matchGroupDigests(digest, peer.clusterId, this.#groups);
      let bucketsCompared = 0;
      let bucketsDifferingCount = 0;
      let repairsPushed = 0;
      for (const { groupId, dump, local, stamps } of locals) {
        const remoteGroup = remote.get(groupId) as FederationGroupDigest;
        if (remoteGroup.bucketCount !== this.#config.buckets) {
          throw new NovaError(
            'E_FEDERATION_BUCKET_MISMATCH',
            `peer bucket count ${remoteGroup.bucketCount} does not match local ${this.#config.buckets}`,
          );
        }
        const differing = bucketsDiffering(local.buckets, remoteGroup.buckets);
        bucketsCompared += local.buckets.length;
        bucketsDifferingCount += differing.length;
        if (differing.length === 0) continue;
        const rawKeys = await this.#post(peer, '/federation/bucket-keys', {
          origin: this.#config.clusterId,
          groupId,
          buckets: differing,
        });
        const remoteKeys = parseBucketKeysResult(rawKeys);
        validateBucketKeysReply(remoteKeys, peer.clusterId, groupId, this.#config.buckets);
        const repairs = computeRepairs(
          this.#config.clusterId,
          groupId,
          {
            kv: dump.kv,
            commitIndex: dump.commitIndex,
            term: dump.term,
            stamps,
            fallbackStamp: hlcToKey(makeHLC(0n, 0, this.#config.clusterId)),
          },
          this.#config.buckets,
          differing,
          remoteKeys.keys,
        );
        if (repairs.length === 0) continue;
        const reply = await this.#postIngest(peer, repairs);
        const pushed = reply.results.length;
        repairsPushed += pushed;
        state.repaired += pushed;
      }
      state.lastError = null;
      store.save(state);
      return {
        clusterId: peer.clusterId,
        bucketsCompared,
        bucketsDiffering: bucketsDifferingCount,
        repairsPushed,
        converged: bucketsDifferingCount === 0,
        error: null,
      };
    } catch (error) {
      const text = federationErrorText(error);
      state.lastError = text;
      store.save(state);
      return {
        clusterId: peer.clusterId,
        bucketsCompared: 0,
        bucketsDiffering: 0,
        repairsPushed: 0,
        converged: false,
        error: text,
      };
    }
  }

  async #postIngest(
    peer: ResolvedFederationPeer,
    envelopes: readonly FederationEnvelope[],
  ): Promise<FederationIngestResult> {
    const raw = await this.#post(peer, '/federation/envelopes', {
      origin: this.#config.clusterId,
      envelopes,
    });
    const reply = parseIngestResult(raw);
    validateIngestReply(reply, this.#config.clusterId, new Set(envelopes.map(envelopeId)));
    return reply;
  }

  async #post(peer: ResolvedFederationPeer, path: string, body: unknown): Promise<unknown> {
    if (this.#config.tls !== null) {
      const secure = this.#secure;
      if (secure === null) {
        throw new NovaError(
          'E_FEDERATION_UNAVAILABLE',
          `federation mTLS transport for peer ${peer.clusterId} is not started`,
          { peerId: peer.clusterId },
        );
      }
      return secure.post(peer, path, body);
    }
    let response: Response;
    let text: string;
    try {
      response = await fetch(`${peer.url}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${peer.authToken}`,
          [FEDERATION_HEADER]: '1',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.#config.timeoutMs),
      });
      text = await response.text();
    } catch (error) {
      throw new NovaError(
        'E_FEDERATION_UNAVAILABLE',
        `federation peer ${peer.clusterId} is unreachable: ${String(error)}`,
        { peerId: peer.clusterId },
      );
    }
    if (response.status !== 200) {
      throw remoteStatusError(
        response.status,
        `federation peer ${peer.clusterId} answered ${response.status}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw new NovaError(
        'E_FEDERATION_BAD_RESPONSE',
        `federation peer ${peer.clusterId} returned invalid JSON`,
      );
    }
    if (!isPlainObject(parsed) || !isPlainObject(parsed['results'])) {
      throw new NovaError(
        'E_FEDERATION_BAD_RESPONSE',
        `federation peer ${peer.clusterId} returned a malformed envelope`,
      );
    }
    return parsed['results'];
  }
}


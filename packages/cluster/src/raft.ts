import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  ClusterError,
  ClusterErrorCode,
  FencingTokenGuard,
  RaftGroup as BaseRaftGroup,
  SqliteStorage,
  mintFencingToken,
  type ApplyEntry,
  type IOutboxWriter,
  type IShardReplica,
  type ProposedEntry,
  type RaftConfig as BaseRaftConfig,
} from '@agentix-e/db-cluster';
import {
  Engine,
  NovaError,
  type EngineCommittedOutcome,
  type EngineLimits,
  type OperationResult,
  type TenantMutationResult,
  type WalRecord,
} from '@agentix-e/novadb-node';
import type {
  ClusterCommand,
  ClusterCommandResult,
  ClusterGroupStatus,
  ClusterReadProof,
  ClusterRole,
} from '@agentix-e/novadb-specs';
import {
  ClusterStateError,
  applyToState,
  cloneKvState,
  decodeSnapshotPayload,
  emptyKvState,
  encodeSnapshotPayload,
  parseReplicatedPayload,
  replicaDigest,
  serializeKvState,
  type AppliedOutcome,
  type KvState,
  type ReplicatedPayload,
  type StoredOutcome,
} from './state.ts';
import type { ClusterRaftTransport, RaftNodeIdentity } from './raft-transport.ts';
import { assignNodeNumbers } from './raft-transport.ts';

/** Raised when a cluster runtime configuration value is rejected. */
export class ClusterConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClusterConfigError';
  }
}

export interface RaftConfig {
  readonly electionTimeoutMs: number;
  readonly heartbeatIntervalMs: number;
  readonly rpcTimeoutMs: number;
  readonly leaseDurationMs: number;
  readonly snapshotThresholdEntries: number;
  readonly tickIntervalMs: number;
}

export const DEFAULT_RAFT_CONFIG: RaftConfig = {
  electionTimeoutMs: 600,
  heartbeatIntervalMs: 120,
  rpcTimeoutMs: 400,
  leaseDurationMs: 250,
  snapshotThresholdEntries: 200,
  tickIntervalMs: 30,
};

function integerIn(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ClusterConfigError(`${path} must be an integer in [${min}, ${max}]`);
  }
  return value;
}

/** Validate and freeze a partial cluster timing configuration. */
export function parseRaftConfig(input: Partial<RaftConfig> | undefined): RaftConfig {
  const raw = input ?? {};
  const config: RaftConfig = {
    electionTimeoutMs: integerIn(raw.electionTimeoutMs ?? 600, 'electionTimeoutMs', 20, 60_000),
    heartbeatIntervalMs: integerIn(raw.heartbeatIntervalMs ?? 120, 'heartbeatIntervalMs', 5, 10_000),
    rpcTimeoutMs: integerIn(raw.rpcTimeoutMs ?? 400, 'rpcTimeoutMs', 5, 60_000),
    leaseDurationMs: integerIn(raw.leaseDurationMs ?? 250, 'leaseDurationMs', 1, 60_000),
    snapshotThresholdEntries: integerIn(
      raw.snapshotThresholdEntries ?? 200,
      'snapshotThresholdEntries',
      1,
      1_000_000,
    ),
    tickIntervalMs: integerIn(raw.tickIntervalMs ?? 30, 'tickIntervalMs', 1, 10_000),
  };
  if (config.heartbeatIntervalMs * 2 > config.electionTimeoutMs) {
    throw new ClusterConfigError('heartbeatIntervalMs must be at most half of electionTimeoutMs');
  }
  if (config.leaseDurationMs >= config.electionTimeoutMs) {
    throw new ClusterConfigError('leaseDurationMs must be shorter than electionTimeoutMs');
  }
  return Object.freeze(config);
}

/** Parse a fencing token of the form `<term>:<index>`. */
export function parseFencingToken(token: string): { readonly term: number; readonly index: number } | null {
  const match = /^(\d+):(\d+)$/.exec(token);
  if (match === null) return null;
  const term = Number(match[1]);
  const index = Number(match[2]);
  if (!Number.isSafeInteger(term) || !Number.isSafeInteger(index) || term < 1) return null;
  return { term, index };
}

/** One applied KV command entry observed by federation and test hooks. */
export interface RaftKvLogEntry {
  readonly index: number;
  readonly term: number;
  readonly command: ClusterCommand;
  readonly requestId?: string;
}

/** One applied single-node engine record (table/item/view/tenancy) entry. */
export interface RaftResourceLogEntry {
  readonly index: number;
  readonly term: number;
  readonly resource: WalRecord;
  readonly requestId?: string;
}

export type RaftLogEntry = RaftKvLogEntry | RaftResourceLogEntry;

/** Narrow an applied group entry to a KV command entry. */
export function isKvLogEntry(entry: RaftLogEntry): entry is RaftKvLogEntry {
  return 'command' in entry;
}

const MAX_OUTCOME_HISTORY = 8192;

/** Limits of the single-node data plane replica embedded in each group. */
export const CLUSTER_ENGINE_LIMITS: EngineLimits = Object.freeze({
  maxItemBytes: 262_144,
  maxBatchItems: 1000,
  defaultPageSize: 100,
  maxPageSize: 1000,
});

/**
 * SQLite-backed group storage with a full commit sync per write.
 *
 * The base `SqliteStorage.fsync()` runs `wal_checkpoint(TRUNCATE)` and fsyncs
 * the main database file after every single write; with `synchronous = FULL`
 * SQLite already fsyncs the WAL at commit, so that checkpoint adds tens of
 * milliseconds of synchronous I/O per entry. A leader blocked in that path
 * misses heartbeats and followers time out their elections. This subclass
 * keeps the explicit WAL barrier (a no-op right after SQLite's own FULL commit
 * sync) and leaves WAL compaction to SQLite's autocheckpoint and `close()`.
 */
class RaftGroupStorage extends SqliteStorage {
  override fsync(): void {
    this.fsyncWAL();
  }
}

const NOOP_OUTBOX: IOutboxWriter = {
  append: () => undefined,
};

/**
 * Deterministic group state machine applied by the base Raft runtime. It
 * carries both the KV command state and the embedded single-node engine data
 * plane, so table, item, view and tenancy records travel through the same
 * consensus log, snapshot and digest as KV commands.
 */
export class KvReplica implements IShardReplica {
  readonly #shardId: number;
  readonly #onApplied: RaftGroupOptions['onApplied'];
  readonly #engine: Engine;
  readonly #outcomes = new Map<number, AppliedOutcome>();
  readonly #resourceOutcomes = new Map<number, EngineCommittedOutcome>();
  #state: KvState = emptyKvState();
  #applied = 0;
  #engineRevision = 0;

  constructor(shardId: number, onApplied: RaftGroupOptions['onApplied']) {
    this.#shardId = shardId;
    this.#onApplied = onApplied;
    this.#engine = Engine.openReplica({ limits: CLUSTER_ENGINE_LIMITS });
  }

  async apply(entry: ApplyEntry): Promise<void> {
    const text = typeof entry.data === 'string' ? entry.data : entry.data.toString('utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw new ClusterStateError('replicated command payload is not valid JSON');
    }
    const payload = parseReplicatedPayload(parsed);
    let outcome: AppliedOutcome;
    let logEntry: RaftLogEntry;
    if (payload.kind === 'kv') {
      outcome = applyToState(this.#state, payload.command, entry.index, entry.term, payload.requestId);
      logEntry = {
        index: entry.index,
        term: entry.term,
        command: payload.command,
        ...(payload.requestId === undefined ? {} : { requestId: payload.requestId }),
      };
    } else {
      const committed = this.#engine.applyCommitted(payload.record);
      this.#engineRevision += 1;
      outcome = {
        ok: true,
        value: null,
        previous: null,
        applied: entry.index,
        term: entry.term,
        duplicate: committed.duplicate,
      };
      this.#resourceOutcomes.set(entry.index, committed);
      logEntry = {
        index: entry.index,
        term: entry.term,
        resource: payload.record,
      };
    }
    this.#applied = Math.max(this.#applied, entry.index);
    this.#outcomes.set(entry.index, outcome);
    if (this.#outcomes.size > MAX_OUTCOME_HISTORY) {
      // Each apply records one outcome, so the map exceeds its bound by exactly
      // one entry and dropping the oldest restores the invariant.
      const oldest = this.#outcomes.keys().next().value as number;
      this.#outcomes.delete(oldest);
      this.#resourceOutcomes.delete(oldest);
    }
    this.#onApplied?.(logEntry, outcome);
  }

  async getAppliedIndex(): Promise<number> {
    return this.#applied;
  }

  lastAppliedIndex(): number {
    return this.#applied;
  }

  shardId(): number {
    return this.#shardId;
  }

  async snapshot(boundaryIndex?: number): Promise<Buffer> {
    return encodeSnapshotPayload(
      this.#state,
      this.#engine.exportReplicaSnapshot(),
      boundaryIndex ?? this.#applied,
    );
  }

  async restore(data: Buffer): Promise<void> {
    const payload = decodeSnapshotPayload(data);
    this.#state = cloneKvState(payload.state);
    this.#engine.restoreReplicaSnapshot(payload.engine);
    this.#engineRevision += 1;
    this.#applied = payload.boundaryIndex;
    this.#outcomes.clear();
    this.#resourceOutcomes.clear();
  }

  async dataSize(): Promise<number> {
    return (
      Buffer.byteLength(serializeKvState(this.#state), 'utf8') +
      Buffer.byteLength(JSON.stringify(this.#engine.exportReplicaSnapshot()), 'utf8')
    );
  }

  state(): KvState {
    return this.#state;
  }

  /** The embedded single-node engine replica holding the resource data plane. */
  engine(): Engine {
    return this.#engine;
  }

  /** Monotonic counter incremented on every applied or restored engine record. */
  engineRevision(): number {
    return this.#engineRevision;
  }

  value(key: string): string | null {
    return this.#state.kv[key] ?? null;
  }

  digest(): string {
    return replicaDigest(this.#state, this.#engine.exportReplicaSnapshot());
  }

  cachedOutcome(requestId: string): StoredOutcome | undefined {
    return this.#state.requests[requestId];
  }

  outcomeAt(index: number): AppliedOutcome | undefined {
    return this.#outcomes.get(index);
  }

  resourceOutcomeAt(index: number): EngineCommittedOutcome | undefined {
    return this.#resourceOutcomes.get(index);
  }

  /** Return the resource outcome recorded at `index`, or fail loudly. */
  requireResourceOutcome(index: number): EngineCommittedOutcome {
    const outcome = this.#resourceOutcomes.get(index);
    if (outcome === undefined) {
      throw new NovaError('E_INTERNAL', `entry ${index} has no resource outcome`, {
        groupId: String(this.#shardId),
      });
    }
    return outcome;
  }

  /** Return the outcome recorded at `index`, or fail loudly when it is absent. */
  requireOutcome(index: number): AppliedOutcome {
    const outcome = this.#outcomes.get(index);
    if (outcome === undefined) {
      throw new NovaError('E_INTERNAL', `entry ${index} has no applied outcome`, {
        groupId: String(this.#shardId),
      });
    }
    return outcome;
  }
}

interface SyncRaftNode {
  getState(): string;
  getLeaderId(): string | number | null;
  getCurrentTerm(): number;
  getCommittedIndex(): number;
  getLastApplied(): number;
  getLastLogIndex(): number;
}

interface ElectionGuardStateMachine {
  currentState: string;
  preVoteInProgress: boolean;
  persistentState: { getCurrentTerm(): number };
  becomeFollowerUnlocked(term: number, leaderId: number | null): Promise<void>;
  startPreVoteUnlocked(): Promise<void>;
  handleElectionTimeoutUnlocked(): Promise<void>;
}

/**
 * Keep a timed-out candidate from bumping terms without a pre-vote round.
 *
 * The base Raft core routes a candidate timeout straight into another election,
 * so a candidate with a stale log can keep raising the term, force up-to-date
 * peers back to follower, and block a cluster from electing a leader. Running
 * the pre-vote phase after stepping down preserves Raft liveness without
 * changing any protocol message or persisted state; the base runtime can drop
 * this guard once it performs the same transition itself.
 */
export function installCandidatePreVoteGuard(stateMachine: ElectionGuardStateMachine): void {
  const original = stateMachine.handleElectionTimeoutUnlocked.bind(stateMachine);
  stateMachine.handleElectionTimeoutUnlocked = async () => {
    if (stateMachine.currentState === 'Candidate' && !stateMachine.preVoteInProgress) {
      await stateMachine.becomeFollowerUnlocked(stateMachine.persistentState.getCurrentTerm(), null);
      await stateMachine.startPreVoteUnlocked();
      return;
    }
    await original();
  };
}

const ROLE_BY_STATE: Readonly<Record<string, ClusterRole>> = {
  leader: 'leader',
  candidate: 'candidate',
  precandidate: 'candidate',
};

/** Map a raft-core node state name onto a cluster role. */
export function mapRole(state: string): ClusterRole {
  return ROLE_BY_STATE[state.toLowerCase()] ?? 'follower';
}

/** Normalize an unknown thrown value into an operator-facing message. */
export function errorMessageOf(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

/** Normalize a base-runtime failure onto the NovaDB cluster error model. */
export function mapRaftFailure(error: unknown, groupId: string): NovaError {
  if (error instanceof NovaError) return error;
  const message = errorMessageOf(error, 'raft operation failed');
  if (error instanceof ClusterError && error.code === ClusterErrorCode.NOT_LEADER) {
    return new NovaError('E_NOT_LEADER', message, { groupId });
  }
  return new NovaError('E_NO_QUORUM', message, { groupId });
}

/** Resolve a base-runtime leader identifier to a cluster node id, if known. */
export function mapLeaderId(identity: RaftNodeIdentity, value: string | number | null): string | null {
  if (value === null) return null;
  const numeric = Number(value);
  if (!Number.isSafeInteger(numeric)) return null;
  return identity.nodeIdByNumeric.get(numeric) ?? null;
}

export interface RaftGroupOptions {
  readonly groupId: string;
  readonly nodeId: string;
  readonly members: readonly string[];
  readonly dataDir: string;
  readonly config: RaftConfig;
  readonly transport: ClusterRaftTransport;
  readonly onApplied?: ((entry: RaftLogEntry, outcome: AppliedOutcome) => void) | undefined;
}

/**
 * NovaDB consensus group hosted by `@agentix-e/db-cluster`: durable Raft log
 * and snapshots in the base SQLite storage, elections and replication in the
 * base Raft runtime over the shared SCDB transport, fencing admission through
 * the base fencing token guard, and NovaDB's deterministic KV state machine.
 */
export class RaftGroup {
  readonly groupId: string;
  readonly nodeId: string;
  readonly members: readonly string[];
  readonly #config: RaftConfig;
  readonly #dataDir: string;
  readonly #transport: ClusterRaftTransport;
  readonly #identity: RaftNodeIdentity;
  readonly #replica: KvReplica;
  readonly #staging = Engine.openStaging({ limits: CLUSTER_ENGINE_LIMITS });
  readonly #guard = new FencingTokenGuard();
  #stagingRevision = -1;
  #resourceTail: Promise<void> = Promise.resolve();
  #base: BaseRaftGroup | null = null;
  #storage: SqliteStorage | null = null;
  #leaseUntil = 0;
  #noopTerm = 0;
  #noopInFlight: { readonly term: number; readonly promise: Promise<boolean> } | null = null;

  constructor(options: RaftGroupOptions) {
    if (!options.members.includes(options.nodeId)) {
      throw new ClusterStateError('cluster group members must include the local node');
    }
    if (!/^[1-9][0-9]*$/.test(options.groupId)) {
      throw new ClusterConfigError(`cluster group id ${options.groupId} must be a positive integer`);
    }
    this.groupId = options.groupId;
    this.nodeId = options.nodeId;
    this.members = Object.freeze([...options.members]);
    this.#config = options.config;
    this.#dataDir = options.dataDir;
    this.#transport = options.transport;
    this.#identity = assignNodeNumbers(options.members);
    this.#replica = new KvReplica(Number(options.groupId), options.onApplied);
  }

  /** Open durable storage and start the base Raft runtime for this group. */
  async start(): Promise<void> {
    if (this.#base !== null) throw new ClusterStateError('cluster raft group is already started');
    const raftDir = join(this.#dataDir, 'cluster-raft');
    mkdirSync(raftDir, { recursive: true });
    const storage = new RaftGroupStorage({ file: join(raftDir, `group-${this.groupId}.sqlite`), synchronous: 'FULL' });
    storage.open();
    const numericId = this.#identity.numericByNodeId.get(this.nodeId) as number;
    const peers = [...this.#identity.numericByNodeId.entries()]
      .filter(([nodeId]) => nodeId !== this.nodeId)
      .map(([, numeric]) => numeric);
    const tick = this.#config.tickIntervalMs;
    const baseConfig: BaseRaftConfig = {
      id: numericId,
      peers,
      electionTick: Math.max(1, Math.ceil(this.#config.electionTimeoutMs / tick)),
      heartbeatTick: Math.max(1, Math.round(this.#config.heartbeatIntervalMs / tick)),
      tickIntervalMs: tick,
      storage,
      checkQuorum: true,
      readLeaseMs: this.#config.leaseDurationMs,
      snapshotInterval: this.#config.snapshotThresholdEntries,
    };
    const base = new BaseRaftGroup(
      Number(this.groupId),
      baseConfig,
      this.#replica,
      NOOP_OUTBOX,
      join(this.#dataDir, 'cluster-snapshots'),
    );
    try {
      await base.init(this.#transport);
    } catch (error) {
      try {
        await base.getRaftAdapter().stop();
      } finally {
        storage.close();
      }
      throw mapRaftFailure(error, this.groupId);
    }
    const electionNode = (
      base.getRaftAdapter() as unknown as {
        node?: { stateMachine?: ElectionGuardStateMachine };
      }
    ).node;
    if (electionNode?.stateMachine !== undefined) {
      installCandidatePreVoteGuard(electionNode.stateMachine);
    }
    this.#storage = storage;
    this.#base = base;
    this.#noopTerm = 0;
    this.#noopInFlight = null;
  }

  /** Stop the base Raft runtime and close the group's durable storage. */
  async stop(): Promise<void> {
    const base = this.#base;
    if (base === null) return;
    this.#base = null;
    this.#noopTerm = 0;
    this.#noopInFlight = null;
    await base.getRaftAdapter().stop();
    const storage = this.#storage;
    this.#storage = null;
    if (storage !== null) storage.close();
  }

  #syncNode(): SyncRaftNode | null {
    const base = this.#base;
    if (base === null) return null;
    // `start()` publishes `#base` only after the base runtime initializes its
    // node, and `stop()` clears `#base` before tearing that node down, so a
    // published base always carries a live synchronous node view.
    return (base.getRaftAdapter() as unknown as { node: SyncRaftNode }).node;
  }

  get role(): ClusterRole {
    const node = this.#syncNode();
    return node === null ? 'follower' : mapRole(node.getState());
  }

  get term(): number {
    return this.#syncNode()?.getCurrentTerm() ?? 0;
  }

  get leaderId(): string | null {
    const node = this.#syncNode();
    return node === null ? null : mapLeaderId(this.#identity, node.getLeaderId());
  }

  get commitIndex(): number {
    return this.#syncNode()?.getCommittedIndex() ?? 0;
  }

  get appliedIndex(): number {
    return this.#replica.lastAppliedIndex();
  }

  get snapshotIndex(): number {
    const base = this.#base;
    if (base === null) return 0;
    return base.getRaftAdapter().getSnapshotMeta()?.lastIncludedIndex ?? 0;
  }

  get lastLogIndex(): number {
    return this.#syncNode()?.getLastLogIndex() ?? 0;
  }

  get leaseUntilMs(): number {
    return this.#leaseUntil;
  }

  /** True when the base runtime confirms leadership with a live majority. */
  async isLeader(): Promise<boolean> {
    const base = this.#base;
    if (base === null) return false;
    const leader = await base.isLeader();
    if (leader) {
      await this.ensureElectionNoop(Math.max(this.#config.rpcTimeoutMs, 100));
    }
    return leader;
  }

  /**
   * Commit a NOOP entry at the start of each leader term so every committed
   * log position, including leader elevation, is applied by the deterministic
   * KV state machine and observed by federation consumers.
   */
  async ensureElectionNoop(timeoutMs: number): Promise<void> {
    const base = this.#base;
    if (base === null) return;
    if (this.role !== 'leader') return;
    const term = this.term;
    if (term <= this.#noopTerm) return;
    if (!(await base.isLeader())) return;
    let flight = this.#noopInFlight;
    if (flight === null || flight.term !== term) {
      let promise!: Promise<boolean>;
      promise = this.#runElectionNoop(base, term)
        .then(() => true)
        .catch(() => false)
        .finally(() => {
          if (this.#noopInFlight?.promise === promise) this.#noopInFlight = null;
        });
      flight = { term, promise };
      this.#noopInFlight = flight;
    }
    await this.#withTimeout(flight.promise, timeoutMs, `election noop of group ${this.groupId}`).catch(
      () => undefined,
    );
  }

  async #runElectionNoop(base: BaseRaftGroup, term: number): Promise<void> {
    const entry: ProposedEntry = {
      msgId: `election-noop-${term}`,
      command: 'exec',
      type: 'exec',
      data: JSON.stringify({ command: { op: 'NOOP' } }),
    };
    const position = await base.proposeAt(entry);
    await base.waitForApplied(position.index, Math.max(this.#config.rpcTimeoutMs, 1000));
    if (this.#base === base && position.term >= term) {
      this.#noopTerm = Math.max(this.#noopTerm, position.term);
    }
  }

  /** Cluster node id of the group leader as reported by the base runtime. */
  async leaderNodeId(): Promise<string | null> {
    const base = this.#base;
    if (base === null) return null;
    return mapLeaderId(this.#identity, await base.getLeader());
  }

  status(): ClusterGroupStatus {
    return {
      groupId: this.groupId,
      nodeId: this.nodeId,
      role: this.role,
      leaderId: this.leaderId,
      term: this.term,
      commitIndex: this.commitIndex,
      appliedIndex: this.appliedIndex,
      lastLogIndex: this.lastLogIndex,
      snapshotIndex: this.snapshotIndex,
      leaseUntilMs: this.#leaseUntil,
      replicas: [...this.members],
    };
  }

  /** Leader-side replication cursors derived from the base runtime progress. */
  async replicationState(): Promise<{
    readonly nextIndex: Record<string, number>;
    readonly matchIndex: Record<string, number>;
  }> {
    const base = this.#base;
    if (base === null) return { nextIndex: {}, matchIndex: {} };
    const progress = await base.getRaftAdapter().getPeerProgress();
    const nextIndex: Record<string, number> = {};
    const matchIndex: Record<string, number> = {};
    for (const [nodeId, numeric] of this.#identity.numericByNodeId) {
      const entry = progress[numeric];
      if (entry === undefined) continue;
      nextIndex[nodeId] = entry.next;
      matchIndex[nodeId] = entry.match;
    }
    return { nextIndex, matchIndex };
  }

  /** Digest of the local deterministic KV state. */
  stateDigest(): string {
    return this.#replica.digest();
  }

  /** Clone of the local KV state for diagnostics and convergence checks. */
  kvState(): KvState {
    return cloneKvState(this.#replica.state());
  }

  /** Read a key from the locally applied state. */
  localValue(key: string): string | null {
    return this.#replica.value(key);
  }

  /** Authoritative replica engine holding the table/item/view/tenancy plane. */
  resourceEngine(): Engine {
    return this.#replica.engine();
  }

  /**
   * Run one single-node engine operation on the leader-side staging planner
   * and propose every captured record to the shared group commit chain. The
   * planner is resynchronised from the authoritative replica whenever its
   * applied state diverges, including when another leader committed records.
   * Calls are serialised so concurrent operations never reuse a record lsn.
   */
  async executeResource<T>(
    operation: (planner: Engine) => OperationResult<T>,
    timeoutMs: number,
  ): Promise<{
    readonly result: T;
    readonly duplicate: boolean;
    readonly lsn: number;
    readonly index: number;
  }>;
  async executeResource(
    operation: (planner: Engine) => TenantMutationResult,
    timeoutMs: number,
  ): Promise<{
    readonly result: TenantMutationResult;
    readonly duplicate: boolean;
    readonly lsn: number;
    readonly index: number;
  }>;
  async executeResource<T>(
    operation: (planner: Engine) => OperationResult<T> | TenantMutationResult,
    timeoutMs: number,
  ): Promise<{
    readonly result: T | TenantMutationResult;
    readonly duplicate: boolean;
    readonly lsn: number;
    readonly index: number;
  }>;
  async executeResource<T>(
    operation: (planner: Engine) => OperationResult<T> | TenantMutationResult,
    timeoutMs: number,
  ): Promise<{
    readonly result: T | TenantMutationResult;
    readonly duplicate: boolean;
    readonly lsn: number;
    readonly index: number;
  }> {
    const run = this.#resourceTail.then(() => this.#executeResourceOnce(operation, timeoutMs));
    this.#resourceTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #executeResourceOnce<T>(
    operation: (planner: Engine) => OperationResult<T> | TenantMutationResult,
    timeoutMs: number,
  ): Promise<{
    readonly result: T | TenantMutationResult;
    readonly duplicate: boolean;
    readonly lsn: number;
    readonly index: number;
  }> {
    const base = this.#base;
    if (base === null) {
      throw new NovaError('E_NOT_LEADER', `cluster group ${this.groupId} is not started`, {
        groupId: this.groupId,
      });
    }
    await this.#awaitLeadership(base, timeoutMs);
    this.#syncStaging();
    const outcome = operation(this.#staging);
    const records = this.#staging.takeStagedRecords();
    let result: T | TenantMutationResult = 'result' in outcome ? outcome.result : outcome;
    let duplicate = outcome.duplicate;
    let lsn = 'applied' in outcome ? outcome.applied : this.#staging.lsn;
    let index = this.appliedIndex;
    for (const record of records) {
      const position = await this.#proposeResourceRecord(base, record, timeoutMs);
      const committed = this.#replica.requireResourceOutcome(position.index);
      this.#guard.observe(mintFencingToken(position.term, position.index));
      index = position.index;
      lsn = committed.applied;
      duplicate = committed.duplicate;
    }
    if (this.#staging.lsn === this.#replica.engine().lsn) {
      this.#stagingRevision = this.#replica.engineRevision();
    }
    return { result, duplicate, lsn, index };
  }

  #syncStaging(): void {
    const replica = this.#replica.engine();
    const revision = this.#replica.engineRevision();
    if (this.#staging.lsn !== replica.lsn || this.#stagingRevision !== revision) {
      this.#staging.restoreReplicaSnapshot(replica.exportReplicaSnapshot());
      this.#stagingRevision = revision;
    }
  }

  async #proposeResourceRecord(
    base: BaseRaftGroup,
    record: WalRecord,
    timeoutMs: number,
  ): Promise<{ readonly index: number; readonly term: number }> {
    const entry: ProposedEntry = {
      msgId: `resource-${record.lsn}`,
      command: 'exec',
      type: 'exec',
      data: JSON.stringify({ record }),
    };
    try {
      const position = await this.#withTimeout(
        base.proposeAt(entry),
        timeoutMs,
        `resource proposal for group ${this.groupId}`,
      );
      await this.#withTimeout(
        base.waitForApplied(position.index, timeoutMs),
        timeoutMs,
        `apply of resource entry ${position.index}`,
      );
      return { index: position.index, term: position.term };
    } catch (error) {
      throw mapRaftFailure(error, this.groupId);
    }
  }

  async #awaitLeadership(base: BaseRaftGroup, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await base.isLeader()) {
        const remaining = deadline - Date.now();
        if (remaining > 0) await this.ensureElectionNoop(remaining);
        if (this.#noopTerm >= this.term) return;
      } else if (this.role !== 'leader') {
        throw new NovaError('E_NOT_LEADER', `node ${this.nodeId} is not the leader of group ${this.groupId}`, {
          groupId: this.groupId,
          leaderId: this.leaderId,
        });
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new NovaError('E_NO_QUORUM', `leader of group ${this.groupId} lost quorum confirmation`, {
          groupId: this.groupId,
        });
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, Math.min(10, remaining));
      });
    }
  }

  async #withTimeout<T>(work: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new NovaError('E_NO_QUORUM', `${label} was not completed in ${timeoutMs}ms`, {
            groupId: this.groupId,
          }),
        );
      }, timeoutMs);
      timer.unref();
    });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  /**
   * Propose a validated command through the base Raft runtime. Resolves once
   * the entry is committed and applied locally, with the deterministic outcome.
   */
  async propose(
    command: ClusterCommand,
    options: { readonly requestId?: string; readonly fencingToken?: string; readonly timeoutMs: number },
  ): Promise<ClusterCommandResult> {
    const base = this.#base;
    if (base === null) {
      throw new NovaError('E_NOT_LEADER', `cluster group ${this.groupId} is not started`, {
        groupId: this.groupId,
      });
    }
    await this.#awaitLeadership(base, options.timeoutMs);
    if (options.fencingToken !== undefined) {
      const parsed = parseFencingToken(options.fencingToken);
      if (parsed === null) {
        throw new NovaError('E_VALIDATION_FAILED', 'fencingToken must be <term>:<index>');
      }
      if (parsed.term !== this.term) {
        throw new NovaError(
          'E_STORAGE_EPOCH_FENCED',
          `fencing token term ${parsed.term} does not match leader term ${this.term}`,
          { groupId: this.groupId, fencingToken: options.fencingToken, term: this.term },
        );
      }
      const admission = this.#guard.admit(mintFencingToken(parsed.term, parsed.index), this.groupId);
      if (!admission.admitted) {
        throw new NovaError('E_STORAGE_EPOCH_FENCED', `fencing token was refused: ${admission.reason}`, {
          groupId: this.groupId,
          fencingToken: options.fencingToken,
        });
      }
    }
    const key = command.op === 'NOOP' ? '' : command.key;
    if (options.requestId !== undefined) {
      const cached = this.#replica.cachedOutcome(options.requestId);
      if (cached !== undefined) {
        return {
          ok: cached.ok,
          key,
          value: cached.value,
          previous: cached.previous,
          applied: cached.applied,
          term: cached.term,
          fencingToken: `${cached.term}:${cached.applied}`,
          duplicate: true,
        };
      }
    }
    const entry: ProposedEntry = {
      msgId: options.requestId ?? 'cluster-command',
      command: 'exec',
      type: 'exec',
      data: JSON.stringify({
        command,
        ...(options.requestId === undefined ? {} : { requestId: options.requestId }),
      }),
    };
    try {
      const position = await this.#withTimeout(
        base.proposeAt(entry),
        options.timeoutMs,
        `proposal for group ${this.groupId}`,
      );
      await this.#withTimeout(
        base.waitForApplied(position.index, options.timeoutMs),
        options.timeoutMs,
        `apply of entry ${position.index}`,
      );
      const outcome = this.#replica.requireOutcome(position.index);
      this.#guard.observe(mintFencingToken(position.term, position.index));
      return {
        ok: outcome.ok,
        key,
        value: outcome.value,
        previous: outcome.previous,
        applied: outcome.applied,
        term: outcome.term,
        fencingToken: `${outcome.term}:${outcome.applied}`,
        duplicate: outcome.duplicate,
      };
    } catch (error) {
      throw mapRaftFailure(error, this.groupId);
    }
  }

  /** Wait until the local state machine applied the given log index. */
  async waitForApplied(index: number, timeoutMs: number): Promise<void> {
    if (index <= this.#replica.lastAppliedIndex()) return;
    const base = this.#base;
    if (base === null) {
      throw new NovaError('E_QUORUM_UNCONFIRMED', `group ${this.groupId} is not started`, {
        groupId: this.groupId,
      });
    }
    try {
      await base.waitForApplied(index, timeoutMs);
    } catch (error) {
      throw new NovaError(
        'E_QUORUM_UNCONFIRMED',
        errorMessageOf(error, `entry ${index} was not applied`),
        { groupId: this.groupId },
      );
    }
  }

  async #provenRead(timeoutMs: number): Promise<ClusterReadProof> {
    const base = this.#base;
    if (base === null) {
      throw new NovaError('E_NOT_LEADER', `cluster group ${this.groupId} is not started`, {
        groupId: this.groupId,
      });
    }
    await this.ensureElectionNoop(timeoutMs);
    let proof = await base.getRaftAdapter().readBarrier();
    if (!proof.proven && proof.reason === 'no-members' && this.members.length === 1 && this.role === 'leader') {
      proof = { proven: true, index: this.commitIndex };
    }
    if (!proof.proven) {
      if (proof.reason === 'not-leader') {
        throw new NovaError('E_NOT_LEADER', `node ${this.nodeId} is not the leader of group ${this.groupId}`, {
          groupId: this.groupId,
          leaderId: this.leaderId,
        });
      }
      throw new NovaError(
        'E_QUORUM_UNCONFIRMED',
        `read barrier of group ${this.groupId} is not confirmed (${proof.reason})`,
        { groupId: this.groupId, reason: proof.reason },
      );
    }
    await this.waitForApplied(proof.index, timeoutMs);
    this.#leaseUntil = Date.now() + this.#config.leaseDurationMs;
    return {
      groupId: this.groupId,
      index: proof.index,
      term: this.term,
      leaderId: this.nodeId,
      mode: 'LEASE_READ',
    };
  }

  /** Leader read proof confirmed by recent majority contact (base read barrier). */
  leaseRead(timeoutMs: number): Promise<ClusterReadProof> {
    return this.#provenRead(timeoutMs);
  }

  /**
   * Linearizable read proof ordered through consensus. Advances a NOOP barrier
   * entry so leadership and commit order are established by a real quorum even
   * when no lease is available.
   */
  async readIndex(timeoutMs: number): Promise<ClusterReadProof> {
    if (this.#base === null) {
      throw new NovaError('E_NOT_LEADER', `cluster group ${this.groupId} is not started`, {
        groupId: this.groupId,
      });
    }
    try {
      const result = await this.propose({ op: 'NOOP' }, { timeoutMs });
      return {
        groupId: this.groupId,
        index: result.applied,
        term: result.term,
        leaderId: this.nodeId,
        mode: 'READ_INDEX',
      };
    } catch (error) {
      if (error instanceof NovaError && error.code === 'E_NO_QUORUM') {
        throw new NovaError(
          'E_QUORUM_UNCONFIRMED',
          `read index of group ${this.groupId} is not confirmed: ${error.message}`,
          { groupId: this.groupId },
        );
      }
      throw error;
    }
  }

  /** Ask the base runtime to capture and compact a snapshot at the applied index. */
  async createSnapshot(): Promise<{ readonly bytes: number; readonly appliedIndex: number; readonly digest: string }> {
    const base = this.#base;
    if (base === null) {
      throw new NovaError('E_NOT_LEADER', `cluster group ${this.groupId} is not started`, {
        groupId: this.groupId,
      });
    }
    const meta = await base.getRaftAdapter().requestSnapshot();
    return {
      bytes:
        Buffer.byteLength(serializeKvState(this.#replica.state()), 'utf8') +
        Buffer.byteLength(JSON.stringify(this.#replica.engine().exportReplicaSnapshot()), 'utf8'),
      appliedIndex: meta?.lastIncludedIndex ?? this.#replica.lastAppliedIndex(),
      digest: this.#replica.digest(),
    };
  }
}

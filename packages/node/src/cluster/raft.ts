import { randomInt } from 'node:crypto';
import { chainDigest } from '@agentix-e/db-node/audit';
import { createMonotonicClock } from '@agentix-e/db-node/core';
import type {
  ClusterCommand,
  ClusterCommandResult,
  ClusterGroupStatus,
  ClusterReadProof,
  ClusterRole,
} from '@agentix-e/novadb-specs';
import { NovaError } from '../errors.ts';
import type {
  AppendEntriesMessage,
  AppendEntriesReply,
  ClusterMessage,
  InstallSnapshotMessage,
  InstallSnapshotReply,
  RaftLogEntry,
  RequestVoteMessage,
  RequestVoteReply,
} from './protocol.ts';
import {
  ClusterStateError,
  parseKvState,
  serializeKvState,
  stateDigest,
  applyToState,
  cloneKvState,
  emptyKvState,
  type AppliedOutcome,
  type KvState,
  type PersistedGroupState,
  type SnapshotData,
  type StateStore,
} from './state.ts';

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
  readonly snapshotChunkBytes: number;
  readonly maxAppendEntries: number;
  readonly tickIntervalMs: number;
}

export const CLUSTER_SNAPSHOT_CHUNK_BYTES = 8 * 1024 * 1024;

export const DEFAULT_RAFT_CONFIG: RaftConfig = {
  electionTimeoutMs: 600,
  heartbeatIntervalMs: 120,
  rpcTimeoutMs: 400,
  leaseDurationMs: 250,
  snapshotThresholdEntries: 200,
  snapshotChunkBytes: CLUSTER_SNAPSHOT_CHUNK_BYTES,
  maxAppendEntries: 64,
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
    snapshotChunkBytes: integerIn(
      raw.snapshotChunkBytes ?? CLUSTER_SNAPSHOT_CHUNK_BYTES,
      'snapshotChunkBytes',
      1024,
      CLUSTER_SNAPSHOT_CHUNK_BYTES,
    ),
    maxAppendEntries: integerIn(raw.maxAppendEntries ?? 64, 'maxAppendEntries', 1, 1024),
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

export interface RaftGroupOptions {
  readonly groupId: string;
  readonly nodeId: string;
  readonly members: readonly string[];
  readonly store: StateStore;
  readonly send: (peerId: string, message: ClusterMessage) => Promise<ClusterMessage>;
  readonly config: RaftConfig;
  readonly now?: () => number;
  readonly random?: (minInclusive: number, maxInclusive: number) => number;
  readonly onApplied?: (entry: RaftLogEntry, outcome: AppliedOutcome) => void;
}

interface PendingProposal {
  readonly resolve: (result: ClusterCommandResult) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface ReadRound {
  readonly index: number;
  readonly term: number;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface RoundState {
  readonly sentAt: number;
  readonly acks: Set<string>;
  readonly read?: ReadRound;
}

interface IncomingSnapshot {
  readonly index: number;
  readonly term: number;
  readonly digest: string;
  readonly total: number;
  chunks: Buffer[];
  received: number;
}

/**
 * One consensus group of a single Multi-Raft cluster. The group owns its
 * durable Raft metadata, replicated log and deterministic KV state machine.
 * Election, replication, commit and snapshots use real timers and injected
 * transport calls; every refusal is a named NovaError.
 */
export class RaftGroup {
  readonly groupId: string;
  readonly nodeId: string;
  readonly members: readonly string[];
  #peers: readonly string[] = [];
  #quorum = 1;
  readonly #store: StateStore;
  readonly #send: (peerId: string, message: ClusterMessage) => Promise<ClusterMessage>;
  readonly #config: RaftConfig;
  readonly #clock: { now(): number };
  readonly #random: (minInclusive: number, maxInclusive: number) => number;
  readonly #onApplied: RaftGroupOptions['onApplied'];

  #currentTerm = 0;
  #votedFor: string | null = null;
  #role: ClusterRole = 'follower';
  #leaderId: string | null = null;
  #log: RaftLogEntry[] = [];
  #snapshot: SnapshotData | null = null;
  #state: KvState = emptyKvState();
  #commitIndex = 0;
  #lastApplied = 0;
  #matchIndex = new Map<string, number>();
  #nextIndex = new Map<string, number>();
  #electionDeadline = 0;
  #heartbeatDeadline = 0;
  #leaseUntil = 0;
  #votes = new Set<string>();
  #pending = new Map<number, PendingProposal>();
  #rounds = new Map<number, RoundState>();
  #heartbeatRoundId: number | null = null;
  #roundSeq = 0;
  #incomingSnapshot: IncomingSnapshot | null = null;
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: RaftGroupOptions) {
    if (options.members.includes(options.nodeId) === false) {
      throw new ClusterStateError('cluster group members must include the local node');
    }
    this.groupId = options.groupId;
    this.nodeId = options.nodeId;
    this.members = Object.freeze([...options.members]);
    this.#peers = this.members.filter((member) => member !== this.nodeId);
    this.#quorum = Math.floor(this.members.length / 2) + 1;
    this.#store = options.store;
    this.#send = options.send;
    this.#config = options.config;
    this.#clock = createMonotonicClock(options.now ?? Date.now);
    this.#random = options.random ?? ((min, max) => randomInt(min, max + 1));
    this.#onApplied = options.onApplied;

    const persisted = this.#store.load(this.groupId);
    this.#currentTerm = persisted.currentTerm;
    this.#votedFor = persisted.votedFor;
    this.#snapshot = persisted.snapshot;
    this.#log = persisted.log.map((entry) => ({ ...entry }));
    this.#commitIndex = persisted.commitIndex;
    this.#state = persisted.snapshot === null ? emptyKvState() : cloneKvState(persisted.snapshot.state);
    this.#lastApplied = persisted.snapshot === null ? 0 : persisted.snapshot.index;
    for (const peer of this.#peers) {
      this.#matchIndex.set(peer, 0);
      this.#nextIndex.set(peer, this.lastLogIndex + 1);
    }
    while (this.#lastApplied < this.#commitIndex) {
      const next = this.#lastApplied + 1;
      const entry = this.#entryAt(next);
      const outcome = applyToState(this.#state, entry.command, entry.index, entry.term, entry.requestId);
      this.#lastApplied = next;
      this.#onApplied?.(entry, outcome);
    }
    this.#electionDeadline = this.#clock.now() + this.#electionTimeout();
  }

  get role(): ClusterRole {
    return this.#role;
  }

  get term(): number {
    return this.#currentTerm;
  }

  get leaderId(): string | null {
    return this.#leaderId;
  }

  get commitIndex(): number {
    return this.#commitIndex;
  }

  get appliedIndex(): number {
    return this.#lastApplied;
  }

  get snapshotIndex(): number {
    return this.#snapshotBase();
  }

  get lastLogIndex(): number {
    return this.#snapshotBase() + this.#log.length;
  }

  get leaseUntilMs(): number {
    return this.#leaseUntil;
  }

  #snapshotBase(): number {
    return this.#snapshot === null ? 0 : this.#snapshot.index;
  }

  #electionTimeout(): number {
    return this.#random(this.#config.electionTimeoutMs, this.#config.electionTimeoutMs * 2);
  }

  #termAt(index: number): number | null {
    if (index === 0) return 0;
    if (this.#snapshot !== null) {
      if (index === this.#snapshot.index) return this.#snapshot.term;
      if (index < this.#snapshot.index) return null;
    }
    const entry = this.#log[index - this.#snapshotBase() - 1];
    return entry === undefined ? null : entry.term;
  }

  #entryAt(index: number): RaftLogEntry {
    return this.#log[index - this.#snapshotBase() - 1] as RaftLogEntry;
  }

  #persist(): void {
    const persisted: PersistedGroupState = {
      formatVersion: 1,
      groupId: this.groupId,
      currentTerm: this.#currentTerm,
      votedFor: this.#votedFor,
      commitIndex: this.#commitIndex,
      log: this.#log.map((entry) => ({ ...entry })),
      snapshot: this.#snapshot,
    };
    this.#store.save(this.groupId, persisted);
  }

  /** Start the election/heartbeat timer loop. */
  start(): void {
    if (this.#timer !== null) return;
    this.#electionDeadline = this.#clock.now() + this.#electionTimeout();
    this.#timer = setInterval(() => {
      this.tick();
    }, this.#config.tickIntervalMs);
    this.#timer.unref();
  }

  /** Stop timers and reject leadership work still waiting on a quorum. */
  stop(): void {
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    this.#rejectLeadershipWork();
  }

  /** Advance election and heartbeat deadlines to the supplied timestamp. */
  tick(now: number = this.#clock.now()): void {
    if (this.#role === 'leader') {
      if (now >= this.#heartbeatDeadline) {
        this.#heartbeatDeadline = now + this.#config.heartbeatIntervalMs;
        this.#broadcastHeartbeat();
      }
      return;
    }
    if (now >= this.#electionDeadline) {
      this.#startElection(now);
    }
  }

  #startElection(now: number): void {
    this.#currentTerm += 1;
    this.#role = 'candidate';
    this.#votedFor = this.nodeId;
    this.#leaderId = null;
    this.#votes = new Set([this.nodeId]);
    this.#leaseUntil = 0;
    this.#persist();
    this.#electionDeadline = now + this.#electionTimeout();
    if (this.#quorum === 1) {
      this.#becomeLeader(now);
      return;
    }
    const term = this.#currentTerm;
    const lastLogIndex = this.lastLogIndex;
    const lastLogTerm = this.#termAt(lastLogIndex) as number;
    const request: RequestVoteMessage = {
      type: 'requestVote',
      groupId: this.groupId,
      term,
      candidateId: this.nodeId,
      lastLogIndex,
      lastLogTerm,
    };
    for (const peer of this.#peers) {
      void this.#send(peer, request).then(
        (reply) => {
          if (reply.type !== 'requestVoteReply') return;
          if (this.#handleHigherTerm(reply.term)) return;
          if (this.#role !== 'candidate' || this.#currentTerm !== term || !reply.granted) return;
          this.#votes.add(peer);
          if (this.#votes.size >= this.#quorum) this.#becomeLeader(this.#clock.now());
        },
        () => {
          // An unreachable peer simply contributes no vote.
        },
      );
    }
  }

  #becomeLeader(now: number): void {
    this.#role = 'leader';
    this.#leaderId = this.nodeId;
    this.#leaseUntil = 0;
    const next = this.lastLogIndex + 1;
    for (const peer of this.#peers) {
      this.#nextIndex.set(peer, next);
      this.#matchIndex.set(peer, 0);
    }
    const index = this.lastLogIndex + 1;
    this.#log.push({ index, term: this.#currentTerm, command: { op: 'NOOP' } });
    this.#persist();
    this.#heartbeatDeadline = now + this.#config.heartbeatIntervalMs;
    this.#broadcastHeartbeat();
  }

  #handleHigherTerm(term: number): boolean {
    if (term > this.#currentTerm) {
      this.#stepDown(term, null);
      return true;
    }
    return false;
  }

  #stepDown(newTerm: number, leaderId: string | null): void {
    const termChanged = newTerm > this.#currentTerm;
    if (termChanged) {
      this.#currentTerm = newTerm;
      this.#votedFor = null;
    }
    const wasLeader = this.#role === 'leader';
    this.#role = 'follower';
    this.#leaderId = leaderId;
    this.#leaseUntil = 0;
    this.#heartbeatRoundId = null;
    this.#electionDeadline = this.#clock.now() + this.#electionTimeout();
    if (termChanged) this.#persist();
    if (wasLeader) this.#rejectLeadershipWork();
  }

  #rejectLeadershipWork(): void {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(
        new NovaError('E_NOT_LEADER', `leadership of group ${this.groupId} was lost`, {
          groupId: this.groupId,
          leaderId: this.#leaderId,
        }),
      );
    }
    this.#pending.clear();
    for (const round of this.#rounds.values()) {
      if (round.read !== undefined) {
        clearTimeout(round.read.timer);
        round.read.reject(
          new NovaError('E_NOT_LEADER', `leadership of group ${this.groupId} was lost`, {
            groupId: this.groupId,
            leaderId: this.#leaderId,
          }),
        );
      }
    }
    this.#rounds.clear();
    this.#heartbeatRoundId = null;
  }

  #broadcastHeartbeat(): void {
    const now = this.#clock.now();
    if (this.#quorum === 1) {
      const leaseUntil = now + this.#config.leaseDurationMs;
      if (leaseUntil > this.#leaseUntil) this.#leaseUntil = leaseUntil;
      this.#replicateAll();
      return;
    }
    if (this.#heartbeatRoundId !== null) this.#rounds.delete(this.#heartbeatRoundId);
    const roundId = this.#roundSeq + 1;
    this.#roundSeq = roundId;
    this.#rounds.set(roundId, { sentAt: now, acks: new Set([this.nodeId]) });
    this.#heartbeatRoundId = roundId;
    for (const peer of this.#peers) {
      void this.#replicateTo(peer, roundId);
    }
  }

  #replicateAll(): void {
    if (this.#quorum === 1) {
      this.#advanceCommit();
      return;
    }
    for (const peer of this.#peers) {
      void this.#replicateTo(peer);
    }
  }

  async #replicateTo(peer: string, roundId?: number): Promise<void> {
    const term = this.#currentTerm;
    const next = this.#nextIndex.get(peer) as number;
    if (next <= this.#snapshotBase()) {
      await this.#sendSnapshot(peer, term);
      return;
    }
    const prevIndex = next - 1;
    const prevTerm = this.#termAt(prevIndex) as number;
    const from = next - this.#snapshotBase() - 1;
    const entries = this.#log.slice(from, from + this.#config.maxAppendEntries);
    const message: AppendEntriesMessage = {
      type: 'appendEntries',
      groupId: this.groupId,
      term,
      leaderId: this.nodeId,
      prevLogIndex: prevIndex,
      prevLogTerm: prevTerm,
      entries,
      leaderCommit: this.#commitIndex,
      ...(roundId === undefined ? {} : { roundId }),
    };
    let reply: ClusterMessage;
    try {
      reply = await this.#send(peer, message);
    } catch {
      return;
    }
    if (reply.type !== 'appendEntriesReply') return;
    if (this.#handleHigherTerm(reply.term)) return;
    if (this.#role !== 'leader' || this.#currentTerm !== term) return;
    if (reply.term !== term) return;
    if (roundId !== undefined && reply.roundId === roundId) {
      this.#ackRound(roundId, peer);
    }
    if (reply.success) {
      const match = Math.min(
        this.lastLogIndex,
        Math.max(this.#matchIndex.get(peer) as number, reply.matchIndex),
      );
      this.#matchIndex.set(peer, match);
      this.#nextIndex.set(peer, match + 1);
      this.#advanceCommit();
    } else {
      const conflict = reply.conflictIndex ?? next - 1;
      this.#nextIndex.set(peer, Math.max(1, Math.min(next - 1, conflict)));
    }
  }

  #ackRound(roundId: number, peer: string): void {
    const round = this.#rounds.get(roundId);
    if (round === undefined) return;
    round.acks.add(peer);
    if (round.acks.size < this.#quorum) return;
    this.#rounds.delete(roundId);
    if (this.#heartbeatRoundId === roundId) this.#heartbeatRoundId = null;
    const leaseUntil = round.sentAt + this.#config.leaseDurationMs;
    if (leaseUntil > this.#leaseUntil) this.#leaseUntil = leaseUntil;
    if (round.read !== undefined) {
      clearTimeout(round.read.timer);
      round.read.resolve();
    }
  }

  #advanceCommit(): void {
    let changed = false;
    for (let index = this.lastLogIndex; index > this.#commitIndex; index -= 1) {
      if (this.#termAt(index) !== this.#currentTerm) continue;
      let count = 1;
      for (const peer of this.#peers) {
        if ((this.#matchIndex.get(peer) as number) >= index) count += 1;
      }
      if (count >= this.#quorum) {
        this.#commitIndex = index;
        changed = true;
        break;
      }
    }
    if (!changed) return;
    this.#applyCommitted();
    this.#persist();
    this.#replicateAll();
  }

  #applyCommitted(): void {
    while (this.#lastApplied < this.#commitIndex) {
      const next = this.#lastApplied + 1;
      const entry = this.#entryAt(next);
      const outcome = applyToState(this.#state, entry.command, entry.index, entry.term, entry.requestId);
      this.#lastApplied = next;
      this.#onApplied?.(entry, outcome);
      const pending = this.#pending.get(next);
      if (pending !== undefined) {
        this.#pending.delete(next);
        clearTimeout(pending.timer);
        const key = entry.command.op === 'NOOP' ? '' : entry.command.key;
        pending.resolve({
          ok: outcome.ok,
          key,
          value: outcome.value,
          previous: outcome.previous,
          applied: outcome.applied,
          term: outcome.term,
          fencingToken: `${outcome.term}:${outcome.applied}`,
          duplicate: outcome.duplicate,
        });
      }
    }
    if (this.#log.length >= this.#config.snapshotThresholdEntries) {
      this.createSnapshot();
    }
  }

  /**
   * Append a command as leader. Resolves once the entry is committed and
   * applied; rejects on lost leadership, fencing failure or commit timeout.
   */
  propose(
    command: ClusterCommand,
    options: { readonly requestId?: string; readonly fencingToken?: string; readonly timeoutMs: number },
  ): Promise<ClusterCommandResult> {
    if (this.#role !== 'leader') {
      return Promise.reject(
        new NovaError('E_NOT_LEADER', `node ${this.nodeId} is not the leader of group ${this.groupId}`, {
          groupId: this.groupId,
          leaderId: this.#leaderId,
        }),
      );
    }
    if (options.fencingToken !== undefined) {
      const parsed = parseFencingToken(options.fencingToken);
      if (parsed === null) {
        return Promise.reject(new NovaError('E_VALIDATION_FAILED', 'fencingToken must be <term>:<index>'));
      }
      if (parsed.term !== this.#currentTerm) {
        return Promise.reject(
          new NovaError(
            'E_STORAGE_EPOCH_FENCED',
            `fencing token term ${parsed.term} does not match leader term ${this.#currentTerm}`,
            { groupId: this.groupId, fencingToken: options.fencingToken, term: this.#currentTerm },
          ),
        );
      }
    }
    if (options.requestId !== undefined) {
      const cached = this.#state.requests[options.requestId];
      if (cached !== undefined) {
        const key = command.op === 'NOOP' ? '' : command.key;
        return Promise.resolve({
          ok: cached.ok,
          key,
          value: cached.value,
          previous: cached.previous,
          applied: cached.applied,
          term: cached.term,
          fencingToken: `${cached.term}:${cached.applied}`,
          duplicate: true,
        });
      }
    }
    const index = this.lastLogIndex + 1;
    const entry: RaftLogEntry = {
      index,
      term: this.#currentTerm,
      command,
      ...(options.requestId === undefined ? {} : { requestId: options.requestId }),
    };
    this.#log.push(entry);
    this.#persist();
    return new Promise<ClusterCommandResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.#pending.get(index);
        if (pending !== undefined) {
          this.#pending.delete(index);
          pending.reject(
            new NovaError('E_NO_QUORUM', `proposal ${index} was not committed in ${options.timeoutMs}ms`, {
              groupId: this.groupId,
              index,
            }),
          );
        }
      }, options.timeoutMs);
      this.#pending.set(index, { resolve, reject, timer });
      this.#replicateAll();
    });
  }

  /** Confirm leadership with a quorum round-trip and return a read index proof. */
  readIndex(timeoutMs: number): Promise<ClusterReadProof> {
    if (this.#role !== 'leader') {
      return Promise.reject(
        new NovaError('E_NOT_LEADER', `node ${this.nodeId} is not the leader of group ${this.groupId}`, {
          groupId: this.groupId,
          leaderId: this.#leaderId,
        }),
      );
    }
    if (this.#quorum === 1) {
      const leaseUntil = this.#clock.now() + this.#config.leaseDurationMs;
      if (leaseUntil > this.#leaseUntil) this.#leaseUntil = leaseUntil;
      return Promise.resolve({
        groupId: this.groupId,
        index: this.#commitIndex,
        term: this.#currentTerm,
        leaderId: this.nodeId,
        mode: 'READ_INDEX',
      });
    }
    const index = this.#commitIndex;
    const term = this.#currentTerm;
    return new Promise<ClusterReadProof>((resolve, reject) => {
      const roundId = this.#roundSeq + 1;
      this.#roundSeq = roundId;
      const timer = setTimeout(() => {
        if (this.#rounds.delete(roundId)) {
          reject(
            new NovaError('E_QUORUM_UNCONFIRMED', `read index ${index} was not confirmed in ${timeoutMs}ms`, {
              groupId: this.groupId,
              index,
            }),
          );
        }
      }, timeoutMs);
      this.#rounds.set(roundId, {
        sentAt: this.#clock.now(),
        acks: new Set([this.nodeId]),
        read: {
          index,
          term,
          resolve: () =>
            resolve({
              groupId: this.groupId,
              index,
              term,
              leaderId: this.nodeId,
              mode: 'READ_INDEX',
            }),
          reject,
          timer,
        },
      });
      for (const peer of this.#peers) {
        void this.#replicateTo(peer, roundId);
      }
    });
  }

  /** Return a lease read proof when a quorum confirmed the leader recently. */
  leaseRead(): ClusterReadProof {
    if (this.#role !== 'leader') {
      throw new NovaError('E_NOT_LEADER', `node ${this.nodeId} is not the leader of group ${this.groupId}`, {
        groupId: this.groupId,
        leaderId: this.#leaderId,
      });
    }
    const now = this.#clock.now();
    if (now >= this.#leaseUntil) {
      throw new NovaError('E_QUORUM_UNCONFIRMED', `leader lease of group ${this.groupId} expired`, {
        groupId: this.groupId,
        mode: 'LEASE_READ',
      });
    }
    return {
      groupId: this.groupId,
      index: this.#commitIndex,
      term: this.#currentTerm,
      leaderId: this.nodeId,
      mode: 'LEASE_READ',
    };
  }

  /** Compact the applied log prefix into an immutable snapshot. */
  createSnapshot(): { readonly bytes: number; readonly appliedIndex: number; readonly digest: string } {
    const index = this.#lastApplied;
    const term = this.#termAt(index) as number;
    const serialized = serializeKvState(this.#state);
    const digest = chainDigest(serialized);
    this.#snapshot = { index, term, state: cloneKvState(this.#state), digest };
    this.#log = this.#log.filter((entry) => entry.index > index);
    this.#persist();
    return { bytes: Buffer.byteLength(serialized, 'utf8'), appliedIndex: index, digest };
  }

  async #sendSnapshot(peer: string, term: number): Promise<void> {
    const snapshot = this.#snapshot as SnapshotData;
    const bytes = Buffer.from(serializeKvState(snapshot.state), 'utf8');
    const total = bytes.length;
    let offset = 0;
    while (offset < total) {
      const end = Math.min(offset + this.#config.snapshotChunkBytes, total);
      const message: InstallSnapshotMessage = {
        type: 'installSnapshot',
        groupId: this.groupId,
        term,
        leaderId: this.nodeId,
        snapshotIndex: snapshot.index,
        snapshotTerm: snapshot.term,
        offset,
        total,
        digest: snapshot.digest,
        data: bytes.subarray(offset, end).toString('base64'),
        done: end === total,
      };
      let reply: ClusterMessage;
      try {
        reply = await this.#send(peer, message);
      } catch {
        return;
      }
      if (reply.type !== 'installSnapshotReply') return;
      if (this.#handleHigherTerm(reply.term)) return;
      if (this.#role !== 'leader' || this.#currentTerm !== term) return;
      if (reply.term !== term) return;
      if (!reply.ok) {
        if (reply.nextOffset === offset) return;
        offset = reply.nextOffset;
        continue;
      }
      if (reply.nextOffset <= offset) return;
      offset = reply.nextOffset;
    }
    this.#matchIndex.set(peer, snapshot.index);
    this.#nextIndex.set(peer, snapshot.index + 1);
    this.#advanceCommit();
    if (this.#role === 'leader' && this.#currentTerm === term && this.lastLogIndex > snapshot.index) {
      await this.#replicateTo(peer);
    }
  }

  /** Handle an inbound Raft request and return its reply. */
  receive(message: RequestVoteMessage | AppendEntriesMessage | InstallSnapshotMessage): ClusterMessage {
    switch (message.type) {
      case 'requestVote':
        return this.#onRequestVote(message);
      case 'appendEntries':
        return this.#onAppendEntries(message);
      case 'installSnapshot':
        return this.#onInstallSnapshot(message);
    }
  }

  #onRequestVote(message: RequestVoteMessage): RequestVoteReply {
    if (message.term < this.#currentTerm) {
      return { type: 'requestVoteReply', term: this.#currentTerm, granted: false };
    }
    if (message.term > this.#currentTerm) this.#stepDown(message.term, null);
    const lastLogIndex = this.lastLogIndex;
    const lastLogTerm = this.#termAt(lastLogIndex) as number;
    const upToDate =
      message.lastLogTerm > lastLogTerm ||
      (message.lastLogTerm === lastLogTerm && message.lastLogIndex >= lastLogIndex);
    const canVote =
      (this.#votedFor === null || this.#votedFor === message.candidateId) && upToDate;
    if (canVote) {
      this.#votedFor = message.candidateId;
      this.#electionDeadline = this.#clock.now() + this.#electionTimeout();
      this.#persist();
    }
    return { type: 'requestVoteReply', term: this.#currentTerm, granted: canVote };
  }

  #firstIndexOfTerm(fromIndex: number, term: number): number {
    let index = fromIndex;
    const floor = this.#snapshotBase() + 1;
    while (index > floor && this.#termAt(index - 1) === term) {
      index -= 1;
    }
    return index;
  }

  #onAppendEntries(message: AppendEntriesMessage): AppendEntriesReply {
    const roundField = message.roundId === undefined ? {} : { roundId: message.roundId };
    if (message.term < this.#currentTerm) {
      return {
        type: 'appendEntriesReply',
        term: this.#currentTerm,
        success: false,
        matchIndex: this.lastLogIndex,
        ...roundField,
      };
    }
    if (message.term > this.#currentTerm) this.#stepDown(message.term, null);
    this.#role = 'follower';
    this.#leaderId = message.leaderId;
    this.#leaseUntil = 0;
    this.#electionDeadline = this.#clock.now() + this.#electionTimeout();

    let conflictIndex: number | undefined;
    if (message.prevLogIndex > this.lastLogIndex) {
      conflictIndex = this.lastLogIndex + 1;
    } else {
      const prevTerm = this.#termAt(message.prevLogIndex);
      if (prevTerm === null) {
        conflictIndex = this.#snapshotBase() + 1;
      } else if (prevTerm !== message.prevLogTerm) {
        conflictIndex = this.#firstIndexOfTerm(message.prevLogIndex, prevTerm);
      }
    }
    if (conflictIndex !== undefined) {
      return {
        type: 'appendEntriesReply',
        term: this.#currentTerm,
        success: false,
        matchIndex: this.lastLogIndex,
        conflictIndex,
        ...roundField,
      };
    }

    let changed = false;
    for (const entry of message.entries) {
      if (entry.index <= this.#snapshotBase()) continue;
      const existingTerm = this.#termAt(entry.index);
      if (existingTerm === entry.term) continue;
      if (existingTerm !== null) {
        this.#log.splice(entry.index - this.#snapshotBase() - 1);
        changed = true;
      }
      if (entry.index !== this.lastLogIndex + 1) break;
      this.#log.push({
        index: entry.index,
        term: entry.term,
        command: entry.command,
        ...(entry.requestId === undefined ? {} : { requestId: entry.requestId }),
      });
      changed = true;
    }
    if (changed) this.#persist();

    if (message.leaderCommit > this.#commitIndex) {
      const nextCommit = Math.min(message.leaderCommit, this.lastLogIndex);
      if (nextCommit > this.#commitIndex) {
        this.#commitIndex = nextCommit;
        this.#applyCommitted();
        this.#persist();
      }
    }
    return {
      type: 'appendEntriesReply',
      term: this.#currentTerm,
      success: true,
      matchIndex: this.lastLogIndex,
      ...roundField,
    };
  }

  #onInstallSnapshot(message: InstallSnapshotMessage): InstallSnapshotReply {
    if (message.term < this.#currentTerm) {
      return { type: 'installSnapshotReply', term: this.#currentTerm, ok: false, nextOffset: 0 };
    }
    if (message.term > this.#currentTerm) this.#stepDown(message.term, null);
    this.#role = 'follower';
    this.#leaderId = message.leaderId;
    this.#leaseUntil = 0;
    this.#electionDeadline = this.#clock.now() + this.#electionTimeout();
    if (message.snapshotIndex <= this.#snapshotBase()) {
      return { type: 'installSnapshotReply', term: this.#currentTerm, ok: true, nextOffset: message.total };
    }
    let incoming = this.#incomingSnapshot;
    if (
      incoming === null ||
      incoming.index !== message.snapshotIndex ||
      incoming.term !== message.snapshotTerm ||
      incoming.digest !== message.digest
    ) {
      incoming = {
        index: message.snapshotIndex,
        term: message.snapshotTerm,
        digest: message.digest,
        total: message.total,
        chunks: [],
        received: 0,
      };
      this.#incomingSnapshot = incoming;
    }
    if (message.offset !== incoming.received) {
      return {
        type: 'installSnapshotReply',
        term: this.#currentTerm,
        ok: false,
        nextOffset: incoming.received,
      };
    }
    const chunk = Buffer.from(message.data, 'base64');
    incoming.chunks.push(chunk);
    incoming.received += chunk.length;
    if (!message.done) {
      return {
        type: 'installSnapshotReply',
        term: this.#currentTerm,
        ok: true,
        nextOffset: incoming.received,
      };
    }
    this.#incomingSnapshot = null;
    if (incoming.received !== message.total) {
      return {
        type: 'installSnapshotReply',
        term: this.#currentTerm,
        ok: false,
        nextOffset: incoming.received,
      };
    }
    const text = Buffer.concat(incoming.chunks).toString('utf8');
    if (chainDigest(text) !== message.digest) {
      return { type: 'installSnapshotReply', term: this.#currentTerm, ok: false, nextOffset: 0 };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      return { type: 'installSnapshotReply', term: this.#currentTerm, ok: false, nextOffset: 0 };
    }
    let state: KvState;
    try {
      state = parseKvState(parsed);
    } catch {
      return { type: 'installSnapshotReply', term: this.#currentTerm, ok: false, nextOffset: 0 };
    }
    const matching = this.#termAt(message.snapshotIndex) === message.snapshotTerm;
    this.#snapshot = {
      index: message.snapshotIndex,
      term: message.snapshotTerm,
      state,
      digest: message.digest,
    };
    this.#log = matching ? this.#log.filter((entry) => entry.index > message.snapshotIndex) : [];
    this.#state = cloneKvState(state);
    this.#commitIndex = Math.max(this.#commitIndex, message.snapshotIndex);
    this.#lastApplied = message.snapshotIndex;
    this.#persist();
    return { type: 'installSnapshotReply', term: this.#currentTerm, ok: true, nextOffset: message.total };
  }

  /** Current local state summary. */
  status(): ClusterGroupStatus {
    return {
      groupId: this.groupId,
      nodeId: this.nodeId,
      role: this.#role,
      leaderId: this.#leaderId,
      term: this.#currentTerm,
      commitIndex: this.#commitIndex,
      appliedIndex: this.#lastApplied,
      lastLogIndex: this.lastLogIndex,
      snapshotIndex: this.#snapshotBase(),
      leaseUntilMs: this.#leaseUntil,
      replicas: [...this.members],
    };
  }

  /** Leader-side replication cursors for diagnostics. */
  replicationState(): { readonly nextIndex: Record<string, number>; readonly matchIndex: Record<string, number> } {
    return {
      nextIndex: Object.fromEntries(this.#nextIndex),
      matchIndex: Object.fromEntries(this.#matchIndex),
    };
  }

  /** Digest of the local deterministic KV state. */
  stateDigest(): string {
    return stateDigest(this.#state);
  }

  /** Clone of the local KV snapshot for diagnostics and convergence checks. */
  kvState(): KvState {
    return cloneKvState(this.#state);
  }

  /** Read a key from the locally applied state. */
  localValue(key: string): string | null {
    return this.#state.kv[key] ?? null;
  }

}

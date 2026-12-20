import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJson } from '../envelope.ts';
import { chainDigest, nodeDurableFileSystem } from '@agentix-e/db-node/audit';
import type { ClusterCommand } from '@agentix-e/novadb-specs';
import type { RaftLogEntry } from './protocol.ts';

const GROUP_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const COMMAND_OPS: readonly string[] = ['SET', 'DELETE', 'CAS', 'NOOP'];

/** Raised when persisted cluster state or a snapshot payload is malformed. */
export class ClusterStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClusterStateError';
  }
}

export interface StoredOutcome {
  readonly ok: boolean;
  readonly value: string | null;
  readonly previous: string | null;
  readonly applied: number;
  readonly term: number;
}

export interface KvState {
  readonly kv: Record<string, string>;
  readonly requests: Record<string, StoredOutcome>;
}

export interface SnapshotData {
  readonly index: number;
  readonly term: number;
  readonly state: KvState;
  readonly digest: string;
}

export interface PersistedGroupState {
  readonly formatVersion: 1;
  readonly groupId: string;
  readonly currentTerm: number;
  readonly votedFor: string | null;
  readonly commitIndex: number;
  readonly log: readonly RaftLogEntry[];
  readonly snapshot: SnapshotData | null;
}

export function emptyKvState(): KvState {
  return { kv: {}, requests: {} };
}

export function cloneKvState(state: KvState): KvState {
  return {
    kv: { ...state.kv },
    requests: { ...state.requests },
  };
}

export function serializeKvState(state: KvState): string {
  return canonicalJson(state);
}

export function stateDigest(state: KvState): string {
  return chainDigest(serializeKvState(state));
}

export function parseKvState(value: unknown): KvState {
  if (!isRecord(value)) throw new ClusterStateError('cluster state must be an object');
  if (!isRecord(value.kv)) throw new ClusterStateError('cluster state kv must be an object');
  if (!isRecord(value.requests)) throw new ClusterStateError('cluster state requests must be an object');
  const kv: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value.kv)) {
    if (typeof entry !== 'string') throw new ClusterStateError(`cluster state kv.${key} must be a string`);
    kv[key] = entry;
  }
  const requests: Record<string, StoredOutcome> = {};
  for (const [key, entry] of Object.entries(value.requests)) {
    if (!isRecord(entry)) throw new ClusterStateError(`cluster state requests.${key} must be an object`);
    const { ok, value: resultValue, previous, applied, term } = entry;
    if (
      typeof ok !== 'boolean' ||
      (resultValue !== null && typeof resultValue !== 'string') ||
      (previous !== null && typeof previous !== 'string') ||
      typeof applied !== 'number' ||
      typeof term !== 'number'
    ) {
      throw new ClusterStateError(`cluster state requests.${key} has an invalid outcome`);
    }
    requests[key] = { ok, value: resultValue, previous, applied, term };
  }
  return { kv, requests };
}

export interface AppliedOutcome extends StoredOutcome {
  readonly duplicate: boolean;
}

/**
 * Apply one replicated command deterministically. The result is a pure
 * function of the current state, the command, the log position and the term,
 * so every replica that applies the same prefix holds the same kv and the
 * same idempotent request ledger.
 */
export function applyToState(
  state: KvState,
  command: ClusterCommand,
  index: number,
  term: number,
  requestId?: string,
): AppliedOutcome {
  if (requestId !== undefined) {
    const cached = state.requests[requestId];
    if (cached !== undefined) return { ...cached, duplicate: true };
  }
  let outcome: Omit<StoredOutcome, 'applied' | 'term'>;
  switch (command.op) {
    case 'SET': {
      const previous = state.kv[command.key] ?? null;
      state.kv[command.key] = command.value;
      outcome = { ok: true, value: command.value, previous };
      break;
    }
    case 'DELETE': {
      const previous = state.kv[command.key] ?? null;
      delete state.kv[command.key];
      outcome = { ok: true, value: null, previous };
      break;
    }
    case 'CAS': {
      const previous = state.kv[command.key] ?? null;
      if (previous === command.expected) {
        state.kv[command.key] = command.value;
        outcome = { ok: true, value: command.value, previous };
      } else {
        outcome = { ok: false, value: previous, previous };
      }
      break;
    }
    case 'NOOP': {
      outcome = { ok: true, value: null, previous: null };
      break;
    }
    default: {
      throw new ClusterStateError('unsupported cluster command');
    }
  }
  const stored: StoredOutcome = { ...outcome, applied: index, term };
  if (requestId !== undefined) {
    (state.requests as Record<string, StoredOutcome>)[requestId] = stored;
  }
  return { ...stored, duplicate: false };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function parseLogEntry(value: unknown, expectedIndex: number): RaftLogEntry {
  if (!isRecord(value)) throw new ClusterStateError('cluster log entry must be an object');
  if (value.index !== expectedIndex) {
    throw new ClusterStateError(`cluster log index ${String(value.index)} is not contiguous`);
  }
  if (typeof value.term !== 'number' || !Number.isInteger(value.term) || value.term < 1) {
    throw new ClusterStateError('cluster log term must be a positive integer');
  }
  const command = value.command;
  if (!isRecord(command) || typeof command.op !== 'string' || !COMMAND_OPS.includes(command.op)) {
    throw new ClusterStateError('cluster log command is malformed');
  }
  if (value.requestId !== undefined && typeof value.requestId !== 'string') {
    throw new ClusterStateError('cluster log requestId must be a string');
  }
  return {
    index: expectedIndex,
    term: value.term,
    command: command as unknown as ClusterCommand,
    ...(value.requestId === undefined ? {} : { requestId: value.requestId }),
  };
}

function parseSnapshot(value: unknown): SnapshotData {
  if (!isRecord(value)) throw new ClusterStateError('cluster snapshot must be an object');
  if (!isNonNegativeInteger(value.index) || !isNonNegativeInteger(value.term)) {
    throw new ClusterStateError('cluster snapshot position is malformed');
  }
  if (typeof value.digest !== 'string') throw new ClusterStateError('cluster snapshot digest is malformed');
  const state = parseKvState(value.state);
  if (stateDigest(state) !== value.digest) {
    throw new ClusterStateError('cluster snapshot digest does not match its state');
  }
  return { index: value.index, term: value.term, state, digest: value.digest };
}

/** Validate one persisted group state document and rebuild its entries. */
export function parsePersistedGroupState(value: unknown, expectedGroupId: string): PersistedGroupState {
  if (!isRecord(value)) throw new ClusterStateError('cluster state file must be an object');
  if (value.formatVersion !== 1) throw new ClusterStateError('unsupported cluster state format');
  if (value.groupId !== expectedGroupId) {
    throw new ClusterStateError(`cluster state file is for group ${String(value.groupId)}`);
  }
  if (!isNonNegativeInteger(value.currentTerm)) {
    throw new ClusterStateError('cluster state currentTerm must be a non-negative integer');
  }
  if (value.votedFor !== null && typeof value.votedFor !== 'string') {
    throw new ClusterStateError('cluster state votedFor must be a string or null');
  }
  if (!isNonNegativeInteger(value.commitIndex)) {
    throw new ClusterStateError('cluster state commitIndex must be a non-negative integer');
  }
  if (!Array.isArray(value.log)) throw new ClusterStateError('cluster state log must be an array');
  const snapshot = value.snapshot === null ? null : parseSnapshot(value.snapshot);
  const base = snapshot === null ? 0 : snapshot.index;
  if (snapshot !== null && snapshot.index > value.commitIndex) {
    throw new ClusterStateError('cluster snapshot is ahead of commitIndex');
  }
  const log = value.log.map((entry, offset) => parseLogEntry(entry, base + 1 + offset));
  if (value.commitIndex > base + log.length) {
    throw new ClusterStateError('cluster commitIndex is ahead of the log');
  }
  return {
    formatVersion: 1,
    groupId: expectedGroupId,
    currentTerm: value.currentTerm,
    votedFor: value.votedFor,
    commitIndex: value.commitIndex,
    log,
    snapshot,
  };
}

/** Durable per-group Raft metadata store with atomic rename plus directory sync. */
export class StateStore {
  readonly #dir: string;

  constructor(dir: string) {
    this.#dir = dir;
    mkdirSync(dir, { recursive: true });
  }

  get directory(): string {
    return this.#dir;
  }

  #path(groupId: string): string {
    if (!GROUP_ID_PATTERN.test(groupId)) {
      throw new ClusterStateError(`invalid cluster group id ${groupId}`);
    }
    return join(this.#dir, `${groupId}.json`);
  }

  load(groupId: string): PersistedGroupState {
    const path = this.#path(groupId);
    if (!existsSync(path)) {
      return {
        formatVersion: 1,
        groupId,
        currentTerm: 0,
        votedFor: null,
        commitIndex: 0,
        log: [],
        snapshot: null,
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    } catch {
      throw new ClusterStateError(`cluster state file for group ${groupId} is not valid JSON`);
    }
    return parsePersistedGroupState(parsed, groupId);
  }

  save(groupId: string, state: PersistedGroupState): void {
    const path = this.#path(groupId);
    const temp = `${path}.tmp`;
    writeFileSync(temp, `${JSON.stringify(state)}\n`, 'utf8');
    nodeDurableFileSystem.syncFile(temp);
    renameSync(temp, path);
    nodeDurableFileSystem.syncDirectory(this.#dir);
  }
}

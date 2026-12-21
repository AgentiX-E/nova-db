import type { ClusterCommand } from '@agentix-e/novadb-specs';
import {
  chainDigest,
  canonicalJson,
  decodeReplicaSnapshot,
  type EngineReplicaSnapshot,
  type WalRecord,
} from '@agentix-e/novadb-node';

const COMMAND_OPS: readonly string[] = ['SET', 'DELETE', 'CAS', 'NOOP'];

const MUTATION_TYPES: readonly string[] = [
  'CREATE_TABLE',
  'PUT_ITEM',
  'DELETE_ITEM',
  'UPDATE_TABLE',
  'PUT_VIEW',
  'DELETE_VIEW',
  'PUT_JOB',
  'PUT_TENANT',
  'PUT_ROLE',
  'DELETE_ROLE',
  'PUT_BINDING',
  'DELETE_BINDING',
  'PUT_QUOTA',
  'APPEND_AUDIT',
  'PUT_GRANT',
  'PUT_MANIFEST',
  'PUT_ONTOLOGY',
];

/** Raised when replicated cluster state or a snapshot payload is malformed. */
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

export interface AppliedOutcome extends StoredOutcome {
  readonly duplicate: boolean;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/** Validate a materialized key-value state document. */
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
      !isNonNegativeInteger(applied) ||
      !isNonNegativeInteger(term)
    ) {
      throw new ClusterStateError(`cluster state requests.${key} has an invalid outcome`);
    }
    requests[key] = { ok, value: resultValue, previous, applied, term };
  }
  return { kv, requests };
}

export interface AppliedCommandPayload {
  readonly command: ClusterCommand;
  readonly requestId?: string;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** Validate the JSON payload carried by one replicated consensus entry. */
export function parseAppliedCommand(value: unknown): AppliedCommandPayload {
  if (!isRecord(value)) throw new ClusterStateError('replicated command payload must be an object');
  const command = value.command;
  if (!isRecord(command) || typeof command.op !== 'string' || !COMMAND_OPS.includes(command.op)) {
    throw new ClusterStateError('replicated command is malformed');
  }
  const requestId = value.requestId;
  if (requestId !== undefined && !nonEmptyString(requestId)) {
    throw new ClusterStateError('replicated command requestId must be a non-empty string');
  }
  let parsed: ClusterCommand;
  if (command.op === 'NOOP') {
    parsed = { op: 'NOOP' };
  } else if (command.op === 'DELETE') {
    if (!nonEmptyString(command.key)) throw new ClusterStateError('replicated DELETE requires a key');
    parsed = { op: 'DELETE', key: command.key };
  } else if (command.op === 'SET') {
    if (!nonEmptyString(command.key) || typeof command.value !== 'string') {
      throw new ClusterStateError('replicated SET requires a key and string value');
    }
    parsed = { op: 'SET', key: command.key, value: command.value };
  } else {
    const expected = command.expected;
    if (
      !nonEmptyString(command.key) ||
      typeof command.value !== 'string' ||
      (expected !== null && typeof expected !== 'string')
    ) {
      throw new ClusterStateError('replicated CAS requires a key, expected and value');
    }
    parsed = { op: 'CAS', key: command.key, expected, value: command.value };
  }
  return {
    command: parsed,
    ...(requestId === undefined ? {} : { requestId }),
  };
}

/** Validate one replicated payload that carries a single-node engine record. */
function parseResourcePayload(value: Record<string, unknown>): WalRecord {
  const record = value.record;
  if (!isRecord(record)) {
    throw new ClusterStateError('replicated resource payload must carry a record object');
  }
  if (typeof record.lsn !== 'number' || !Number.isInteger(record.lsn) || record.lsn < 1) {
    throw new ClusterStateError('replicated resource record requires a positive lsn');
  }
  if (!nonEmptyString(record.epoch)) {
    throw new ClusterStateError('replicated resource record requires an epoch');
  }
  if (!Array.isArray(record.mutations)) {
    throw new ClusterStateError('replicated resource record requires a mutations array');
  }
  for (const mutation of record.mutations) {
    if (
      !isRecord(mutation) ||
      typeof mutation.type !== 'string' ||
      !MUTATION_TYPES.includes(mutation.type)
    ) {
      throw new ClusterStateError('replicated resource record contains an unsupported mutation');
    }
  }
  if (record.idempotency !== undefined) {
    const idem = record.idempotency;
    if (
      !isRecord(idem) ||
      !nonEmptyString(idem.scope) ||
      !nonEmptyString(idem.key) ||
      !nonEmptyString(idem.digest) ||
      !isNonNegativeInteger(idem.applied) ||
      !('result' in idem)
    ) {
      throw new ClusterStateError('replicated resource record idempotency is malformed');
    }
  }
  return record as unknown as WalRecord;
}

/**
 * Discriminated replicated payload: either a deterministic KV command or a
 * single-node engine record (table, item, view and tenancy mutations) that
 * travels through the same group log.
 */
export type ReplicatedPayload =
  | { readonly kind: 'kv'; readonly command: ClusterCommand; readonly requestId?: string }
  | { readonly kind: 'resource'; readonly record: WalRecord };

/** Validate either replicated payload shape accepted by the group log. */
export function parseReplicatedPayload(value: unknown): ReplicatedPayload {
  if (!isRecord(value)) {
    throw new ClusterStateError('replicated payload must be an object');
  }
  if ('record' in value) {
    return { kind: 'resource', record: parseResourcePayload(value) };
  }
  return { kind: 'kv', ...parseAppliedCommand(value) };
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

export interface SnapshotPayload {
  readonly formatVersion: 2;
  readonly boundaryIndex: number;
  readonly state: KvState;
  readonly engine: EngineReplicaSnapshot;
  readonly digest: string;
}

/** Digest of the combined KV and resource data plane of a group replica. */
export function replicaDigest(state: KvState, engine: EngineReplicaSnapshot): string {
  return chainDigest(canonicalJson({ engine, state }));
}

/** Serialize the deterministic state machine into a self-describing snapshot. */
export function encodeSnapshotPayload(
  state: KvState,
  engine: EngineReplicaSnapshot,
  boundaryIndex: number,
): Buffer {
  if (!isNonNegativeInteger(boundaryIndex)) {
    throw new ClusterStateError('snapshot boundaryIndex must be a non-negative integer');
  }
  const normalizedEngine = JSON.parse(JSON.stringify(engine)) as EngineReplicaSnapshot;
  const payload: SnapshotPayload = {
    formatVersion: 2,
    boundaryIndex,
    state: cloneKvState(state),
    engine: normalizedEngine,
    digest: replicaDigest(state, normalizedEngine),
  };
  return Buffer.from(JSON.stringify(payload), 'utf8');
}

/** Validate and decode a snapshot produced by {@link encodeSnapshotPayload}. */
export function decodeSnapshotPayload(data: Buffer): SnapshotPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data.toString('utf8')) as unknown;
  } catch {
    throw new ClusterStateError('cluster snapshot is not valid JSON');
  }
  if (!isRecord(parsed)) throw new ClusterStateError('cluster snapshot must be an object');
  if (parsed.formatVersion !== 2) throw new ClusterStateError('unsupported cluster snapshot format');
  if (!isNonNegativeInteger(parsed.boundaryIndex)) {
    throw new ClusterStateError('cluster snapshot boundaryIndex is malformed');
  }
  if (typeof parsed.digest !== 'string') throw new ClusterStateError('cluster snapshot digest is malformed');
  const state = parseKvState(parsed.state);
  let engine: EngineReplicaSnapshot;
  try {
    engine = decodeReplicaSnapshot(parsed.engine);
  } catch {
    throw new ClusterStateError('cluster snapshot engine state is malformed');
  }
  if (replicaDigest(state, engine) !== parsed.digest) {
    throw new ClusterStateError('cluster snapshot digest does not match its state');
  }
  return { formatVersion: 2, boundaryIndex: parsed.boundaryIndex, state, engine, digest: parsed.digest };
}

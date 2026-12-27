/**
 * Declarative release manifest approval gate.
 *
 * A manifest change that matches a configured policy must not apply silently.
 * The release surface records one pending approval per target slot version and
 * entry, reports the slot as failed with `E_EXTENSION_RELEASE_APPROVAL_REQUIRED`
 * while the record stays pending, and applies the target only once an operator
 * approves it. Approvals live in an atomically replaced JSON checkpoint scoped
 * to the manifest path and bounded to the newest records.
 *
 * Reads are tolerant: a missing, malformed or foreign checkpoint answers an
 * empty approval list and malformed entries are skipped. Writes are best
 * effort: a checkpoint that cannot be written is reported as `false` and never
 * fails the manifest refresh it describes.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { ConfigError, NovaError } from '../errors.ts';
import { isPlainObject } from '../envelope.ts';

/** File inside `dataDir` holding release manifest approval records. */
export const EXTENSION_RELEASE_GATE_FILE = 'extension-release-gate.json';

/** Checkpoint schema version written to disk. */
export const EXTENSION_RELEASE_GATE_SCHEMA = 1;

/** Newest approval records kept in memory and on disk. */
export const MAX_EXTENSION_RELEASE_GATE_RECORDS = 200;

/** Closed set of manifest change kinds an approval policy may gate. */
export const EXTENSION_RELEASE_GATE_ACTIONS = Object.freeze([
  'added',
  'removed',
  'updated',
] as const);

export type ExtensionReleaseGateAction = (typeof EXTENSION_RELEASE_GATE_ACTIONS)[number];

/** Closed set of persisted approval states. */
export const EXTENSION_RELEASE_GATE_STATES = Object.freeze([
  'pending',
  'approved',
  'rejected',
  'applied',
  'failed',
] as const);

export type ExtensionReleaseGateState = (typeof EXTENSION_RELEASE_GATE_STATES)[number];

const MAX_DECIDED_BY_LENGTH = 64;
const MAX_REASON_LENGTH = 512;
const MAX_ERROR_LENGTH = 1024;
const MAX_SLOT_ID_LENGTH = 64;
const MAX_VERSION_LENGTH = 64;
const MAX_ENTRY_LENGTH = 4096;
const MAX_ID_LENGTH = 128;

const POLICY_KEYS = new Set(['actions', 'slots']);
const DECISION_BODY_KEYS = new Set(['decidedBy', 'reason']);

/** Configured shape of the release approval gate. */
export interface ExtensionReleaseGatePolicy {
  /** Manifest change kinds that need approval; omitted gates all three. */
  readonly actions?: readonly ExtensionReleaseGateAction[];
  /** Slot ids whose changes need approval; omitted or empty gates every slot. */
  readonly slots?: readonly string[];
}

/** Normalized policy with frozen closed lists. */
export interface ResolvedExtensionReleaseGatePolicy {
  readonly actions: readonly ExtensionReleaseGateAction[];
  readonly slots: readonly string[];
}

/** Manifest change of one slot relative to the previously accepted declaration. */
export interface ExtensionReleaseGateChange {
  readonly action: ExtensionReleaseGateAction;
  readonly fromVersion: string | null;
  readonly fromEntry: string | null;
}

/** One durable approval record for a manifest-driven upgrade target. */
export interface ExtensionReleaseGateRecord {
  readonly id: string;
  readonly slotId: string;
  readonly action: ExtensionReleaseGateAction;
  readonly fromVersion: string | null;
  readonly fromEntry: string | null;
  readonly toVersion: string;
  readonly toEntry: string;
  /** Epoch ms when the change was first held for approval. */
  readonly requestedAt: number;
  readonly state: ExtensionReleaseGateState;
  readonly decidedAt?: number;
  readonly decidedBy?: string;
  readonly reason?: string;
  /** Failure detail when an approved target could not be applied. */
  readonly error?: string;
}

/** On-disk document persisting approval records of one manifest. */
export interface ExtensionReleaseGateDocument {
  readonly schema: number;
  /** Manifest path the records were requested from. */
  readonly manifest: string;
  /** Approval records, oldest first. */
  readonly records: readonly ExtensionReleaseGateRecord[];
}

export interface ExtensionReleaseGateStoreOptions {
  /** Path of the JSON checkpoint file. */
  readonly file: string;
}

/** Validated optional decision body of an approve or reject call. */
export interface ExtensionReleaseGateDecisionBody {
  readonly decidedBy?: string;
  readonly reason?: string;
}

/** Input of the pure release gate decision. */
export interface ExtensionReleaseGateDecisionInput {
  readonly slotId: string;
  readonly version: string;
  /** Manifest entry of the target; `undefined` matches the empty string. */
  readonly entry?: string | undefined;
  readonly change: ExtensionReleaseGateChange | null;
  /** Clock value recorded on a newly opened pending record. */
  readonly now: number;
  /** Identifier assigned to a newly opened pending record. */
  readonly id: string;
}

/** Outcome of evaluating the release gate for one upgrade target. */
export type ExtensionReleaseGateDecision =
  | { readonly kind: 'skip' }
  | { readonly kind: 'allow'; readonly record: ExtensionReleaseGateRecord }
  | { readonly kind: 'required'; readonly record: ExtensionReleaseGateRecord }
  | { readonly kind: 'rejected'; readonly record: ExtensionReleaseGateRecord };

/** Approval view paired with the time its gate refused the target, when refused. */
export interface ExtensionReleaseGateSummary {
  readonly actions: readonly ExtensionReleaseGateAction[];
  readonly slots: readonly string[];
  readonly approvals: readonly ExtensionReleaseGateRecord[];
}

function invalid(message: string): never {
  throw new NovaError('E_VALIDATION_FAILED', message);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isGateAction(value: unknown): value is ExtensionReleaseGateAction {
  return typeof value === 'string' && (EXTENSION_RELEASE_GATE_ACTIONS as readonly string[]).includes(value);
}

function isGateState(value: unknown): value is ExtensionReleaseGateState {
  return typeof value === 'string' && (EXTENSION_RELEASE_GATE_STATES as readonly string[]).includes(value);
}

/**
 * Validate and normalize one release gate policy. Unknown keys, empty lists,
 * repeated entries and foreign action names are refused with `ConfigError` at
 * the supplied field path instead of being silently dropped.
 */
export function parseExtensionReleaseGatePolicy(
  value: unknown,
  field = 'extensionReleases.gate',
): ResolvedExtensionReleaseGatePolicy {
  if (!isPlainObject(value)) {
    throw new ConfigError(field, 'must be an object with optional "actions" and "slots" arrays');
  }
  for (const key of Object.keys(value)) {
    if (!POLICY_KEYS.has(key)) {
      throw new ConfigError(`${field}.${key}`, 'is not a supported release gate field');
    }
  }
  let actions: readonly ExtensionReleaseGateAction[] = EXTENSION_RELEASE_GATE_ACTIONS;
  if (value['actions'] !== undefined) {
    const raw = value['actions'];
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new ConfigError(`${field}.actions`, 'must be a non-empty array of added, removed or updated');
    }
    const seen = new Set<string>();
    for (const item of raw) {
      if (!isGateAction(item)) {
        throw new ConfigError(`${field}.actions`, 'must contain only added, removed or updated');
      }
      if (seen.has(item)) {
        throw new ConfigError(`${field}.actions`, `must not repeat ${item}`);
      }
      seen.add(item);
    }
    actions = Object.freeze([...(raw as readonly ExtensionReleaseGateAction[])]);
  }
  let slots: readonly string[] = Object.freeze([]);
  if (value['slots'] !== undefined) {
    const raw = value['slots'];
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new ConfigError(`${field}.slots`, 'must be a non-empty array of slot ids');
    }
    const seen = new Set<string>();
    for (const item of raw) {
      if (!isNonEmptyString(item) || item.length > MAX_SLOT_ID_LENGTH) {
        throw new ConfigError(
          `${field}.slots`,
          `must contain non-empty slot ids of at most ${MAX_SLOT_ID_LENGTH} characters`,
        );
      }
      if (seen.has(item)) {
        throw new ConfigError(`${field}.slots`, `must not repeat ${item}`);
      }
      seen.add(item);
    }
    slots = Object.freeze([...(raw as readonly string[])]);
  }
  return Object.freeze({ actions, slots });
}

/** Validate the optional `{ decidedBy, reason }` body of an approval decision. */
export function parseExtensionReleaseGateDecisionBody(
  body: unknown,
): ExtensionReleaseGateDecisionBody {
  if (body === undefined) return {};
  if (!isPlainObject(body)) invalid('body must be a JSON object');
  for (const key of Object.keys(body)) {
    if (!DECISION_BODY_KEYS.has(key)) invalid(`body.${key} is not a supported field`);
  }
  const decidedByValue = body['decidedBy'];
  let decidedBy: string | undefined;
  if (decidedByValue !== undefined) {
    if (
      !isNonEmptyString(decidedByValue) ||
      decidedByValue.length > MAX_DECIDED_BY_LENGTH
    ) {
      invalid(
        `body.decidedBy must be a non-empty string of at most ${MAX_DECIDED_BY_LENGTH} characters`,
      );
    }
    decidedBy = decidedByValue;
  }
  const reasonValue = body['reason'];
  let reason: string | undefined;
  if (reasonValue !== undefined) {
    if (!isNonEmptyString(reasonValue) || reasonValue.length > MAX_REASON_LENGTH) {
      invalid(
        `body.reason must be a non-empty string of at most ${MAX_REASON_LENGTH} characters`,
      );
    }
    reason = reasonValue;
  }
  return {
    ...(decidedBy === undefined ? {} : { decidedBy }),
    ...(reason === undefined ? {} : { reason }),
  };
}

function cloneGateRecord(record: ExtensionReleaseGateRecord): ExtensionReleaseGateRecord {
  return {
    id: record.id,
    slotId: record.slotId,
    action: record.action,
    fromVersion: record.fromVersion,
    fromEntry: record.fromEntry,
    toVersion: record.toVersion,
    toEntry: record.toEntry,
    requestedAt: record.requestedAt,
    state: record.state,
    ...(record.decidedAt === undefined ? {} : { decidedAt: record.decidedAt }),
    ...(record.decidedBy === undefined ? {} : { decidedBy: record.decidedBy }),
    ...(record.reason === undefined ? {} : { reason: record.reason }),
    ...(record.error === undefined ? {} : { error: record.error }),
  };
}

function parseGateRecord(value: unknown): ExtensionReleaseGateRecord | null {
  if (!isPlainObject(value)) return null;
  const id = value['id'];
  const slotId = value['slotId'];
  const action = value['action'];
  const fromVersion = value['fromVersion'];
  const fromEntry = value['fromEntry'];
  const toVersion = value['toVersion'];
  const toEntry = value['toEntry'];
  const requestedAt = value['requestedAt'];
  const state = value['state'];
  const decidedAt = value['decidedAt'];
  const decidedBy = value['decidedBy'];
  const reason = value['reason'];
  const error = value['error'];
  const validNullable = (item: unknown, max: number): item is string | null =>
    item === null || (isNonEmptyString(item) && item.length <= max);
  if (
    !isNonEmptyString(id) ||
    id.length > MAX_ID_LENGTH ||
    !isNonEmptyString(slotId) ||
    slotId.length > MAX_SLOT_ID_LENGTH ||
    !isGateAction(action) ||
    !validNullable(fromVersion, MAX_VERSION_LENGTH) ||
    !validNullable(fromEntry, MAX_ENTRY_LENGTH) ||
    !isNonEmptyString(toVersion) ||
    toVersion.length > MAX_VERSION_LENGTH ||
    !isNonEmptyString(toEntry) ||
    toEntry.length > MAX_ENTRY_LENGTH ||
    !isSafeNonNegativeInteger(requestedAt) ||
    !isGateState(state)
  ) {
    return null;
  }
  if (
    (decidedAt !== undefined && !isSafeNonNegativeInteger(decidedAt)) ||
    (decidedBy !== undefined &&
      (!isNonEmptyString(decidedBy) || decidedBy.length > MAX_DECIDED_BY_LENGTH)) ||
    (reason !== undefined && (!isNonEmptyString(reason) || reason.length > MAX_REASON_LENGTH)) ||
    (error !== undefined && (!isNonEmptyString(error) || error.length > MAX_ERROR_LENGTH))
  ) {
    return null;
  }
  return {
    id,
    slotId,
    action,
    fromVersion: fromVersion as string | null,
    fromEntry: fromEntry as string | null,
    toVersion,
    toEntry,
    requestedAt,
    state,
    ...(decidedAt === undefined ? {} : { decidedAt }),
    ...(decidedBy === undefined ? {} : { decidedBy }),
    ...(reason === undefined ? {} : { reason }),
    ...(error === undefined ? {} : { error }),
  };
}

/**
 * Evaluate the gate for one manifest-declared upgrade target. Pure: the caller
 * persists a newly opened record and translates the returned decision. `skip`
 * means no gate applies (no policy match, or a target without an approved
 * record); `required` rejects an unapproved pending target, reusing an existing
 * pending record for the same target instead of opening a duplicate;
 * `rejected` refuses a target an operator already declined; `allow` lets an
 * approved, applied or previously failed record proceed, including an approved
 * target whose manifest change is no longer visible in the current diff.
 */
export function decideExtensionReleaseGate(
  policy: ResolvedExtensionReleaseGatePolicy,
  records: readonly ExtensionReleaseGateRecord[],
  input: ExtensionReleaseGateDecisionInput,
): ExtensionReleaseGateDecision {
  const change = input.change;
  const entry = input.entry ?? '';
  let latest: ExtensionReleaseGateRecord | undefined;
  for (const record of records) {
    if (
      record.slotId === input.slotId &&
      record.toVersion === input.version &&
      record.toEntry === entry
    ) {
      latest = record;
    }
  }
  const gated =
    change !== null &&
    policy.actions.includes(change.action) &&
    (policy.slots.length === 0 || policy.slots.includes(input.slotId));
  if (!gated) {
    return latest !== undefined && latest.state === 'approved'
      ? { kind: 'allow', record: latest }
      : { kind: 'skip' };
  }
  if (latest === undefined) {
    const opened: ExtensionReleaseGateRecord = {
      id: input.id,
      slotId: input.slotId,
      action: change!.action,
      fromVersion: change!.fromVersion,
      fromEntry: change!.fromEntry,
      toVersion: input.version,
      toEntry: entry,
      requestedAt: input.now,
      state: 'pending',
    };
    return { kind: 'required', record: opened };
  }
  if (latest.state === 'pending') return { kind: 'required', record: latest };
  if (latest.state === 'rejected') return { kind: 'rejected', record: latest };
  return { kind: 'allow', record: latest };
}

/** Append one record, keeping the newest `MAX_EXTENSION_RELEASE_GATE_RECORDS`. */
export function appendExtensionReleaseGateRecord(
  records: readonly ExtensionReleaseGateRecord[],
  record: ExtensionReleaseGateRecord,
): ExtensionReleaseGateRecord[] {
  return [...records, record].slice(-MAX_EXTENSION_RELEASE_GATE_RECORDS);
}

/** Replace one record by id, leaving the list untouched when the id is unknown. */
export function replaceExtensionReleaseGateRecord(
  records: readonly ExtensionReleaseGateRecord[],
  next: ExtensionReleaseGateRecord,
): ExtensionReleaseGateRecord[] {
  if (!records.some((record) => record.id === next.id)) return [...records];
  return records.map((record) => (record.id === next.id ? next : record));
}

/** Find one record by id, or `undefined` when the id is unknown. */
export function findExtensionReleaseGateRecord(
  records: readonly ExtensionReleaseGateRecord[],
  approvalId: string,
): ExtensionReleaseGateRecord | undefined {
  return records.find((record) => record.id === approvalId);
}

/**
 * Persist the release approval records of one manifest path.
 *
 * The checkpoint lives in a single atomically replaced JSON file. The store
 * validates every record while reading so a partially written or hand-edited
 * file degrades to the valid subset instead of failing startup.
 */
export class ExtensionReleaseGateStore {
  readonly #file: string;

  constructor(options: ExtensionReleaseGateStoreOptions) {
    if (!isPlainObject(options) || !isNonEmptyString(options.file)) {
      throw new ConfigError('extensionReleases.gateFile', 'must be a non-empty string');
    }
    this.#file = options.file;
  }

  /**
   * Read approval records for one manifest path, oldest first. Returns an
   * empty list for a missing, malformed or foreign checkpoint.
   */
  read(manifest: string): readonly ExtensionReleaseGateRecord[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.#file, 'utf8'));
    } catch {
      return [];
    }
    if (!isPlainObject(parsed)) return [];
    if (parsed['schema'] !== EXTENSION_RELEASE_GATE_SCHEMA) return [];
    if (parsed['manifest'] !== manifest) return [];
    const records = parsed['records'];
    if (!Array.isArray(records)) return [];
    const kept: ExtensionReleaseGateRecord[] = [];
    const seen = new Set<string>();
    for (const rawRecord of records) {
      const record = parseGateRecord(rawRecord);
      if (record === null || seen.has(record.id)) continue;
      seen.add(record.id);
      kept.push(record);
    }
    return kept.slice(-MAX_EXTENSION_RELEASE_GATE_RECORDS).map(cloneGateRecord);
  }

  /**
   * Atomically replace the checkpoint with the given records, oldest first.
   * Returns `false` instead of throwing when the destination cannot be written.
   */
  write(manifest: string, records: readonly ExtensionReleaseGateRecord[]): boolean {
    const document: ExtensionReleaseGateDocument = {
      schema: EXTENSION_RELEASE_GATE_SCHEMA,
      manifest,
      records: records.slice(-MAX_EXTENSION_RELEASE_GATE_RECORDS).map(cloneGateRecord),
    };
    const directory = dirname(this.#file);
    const temporary = `${this.#file}.tmp`;
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(temporary, `${JSON.stringify(document)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      renameSync(temporary, this.#file);
      return true;
    } catch {
      try {
        unlinkSync(temporary);
      } catch {
        // The temporary file was never created or already moved.
      }
      return false;
    }
  }
}

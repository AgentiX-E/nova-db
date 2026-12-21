import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isPlainObject, nodeDurableFileSystem } from '@agentix-e/novadb-node';
import type { FederationEnvelope } from '@agentix-e/novadb-specs';
import { isFederationId, parseEnvelope, parseStamp } from './federation.ts';

/** Raised when a durable federation state file is malformed or unreadable. */
export class FederationStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FederationStoreError';
  }
}

export interface OutboxDeadLetter {
  readonly envelope: FederationEnvelope;
  readonly reason: string;
  readonly attempts: number;
}

export interface OutboxLinkState {
  formatVersion: 1;
  peerId: string;
  cursors: Record<string, number>;
  pending: FederationEnvelope[];
  deadLetters: OutboxDeadLetter[];
  attempts: number;
  delivered: number;
  duplicates: number;
  repaired: number;
  deadLettered: number;
  rounds: number;
  lastError: string | null;
}

export interface InboxLedgerEntry {
  readonly digest: string;
  readonly status: 'applying' | 'applied';
}

/** Immutable log position `(origin, group, lsn)` already admitted by the inbox. */
export interface InboxPosition {
  readonly groupId: string;
  readonly digest: string;
}

/** Winning causal watermark for one materialized key inside a group. The
 * value digest makes same-stamp tie-breaking deterministic across sites: a
 * tombstone is `null` and sorts before every value digest.
 */
export interface KeyWatermark {
  readonly stamp: string;
  readonly origin: string;
  readonly version: number;
  readonly valueDigest: string | null;
}

/**
 * Highest applied change of one object URI observed from one origin site.
 * Together with the origin and the change version it forms the
 * `(dc, uri, watermark)` dedup key that complements `(origin, group, lsn)`.
 */
export interface CdcWatermarkEntry {
  readonly dc: string;
  readonly uri: string;
  readonly watermark: string;
  readonly digest: string;
}

/** Persisted map key for one `(dc, uri)` CDC watermark pair. */
export function cdcWatermarkKey(dc: string, uri: string): string {
  return JSON.stringify([dc, uri]);
}

export interface InboxState {
  formatVersion: 2;
  entries: Record<string, InboxLedgerEntry>;
  positions: Record<string, InboxPosition>;
  keyWatermarks: Record<string, KeyWatermark>;
  cdcWatermarks: Record<string, CdcWatermarkEntry>;
  clock: string | null;
  applied: number;
  duplicates: number;
  stale: number;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function parseStoredEnvelope(value: unknown, label: string): FederationEnvelope {
  try {
    return parseEnvelope(value);
  } catch {
    throw new FederationStoreError(`${label} is not a valid federation envelope`);
  }
}

export function emptyOutboxLinkState(peerId: string): OutboxLinkState {
  return {
    formatVersion: 1,
    peerId,
    cursors: {},
    pending: [],
    deadLetters: [],
    attempts: 0,
    delivered: 0,
    duplicates: 0,
    repaired: 0,
    deadLettered: 0,
    rounds: 0,
    lastError: null,
  };
}

/** Validate one persisted outbox document for a named peer link. */
export function parseOutboxLinkState(value: unknown, expectedPeerId: string): OutboxLinkState {
  if (!isPlainObject(value)) throw new FederationStoreError('outbox state must be an object');
  if (value.formatVersion !== 1) throw new FederationStoreError('unsupported outbox state format');
  if (value.peerId !== expectedPeerId) {
    throw new FederationStoreError(`outbox state belongs to peer ${String(value.peerId)}`);
  }
  if (!isPlainObject(value.cursors)) throw new FederationStoreError('outbox cursors must be an object');
  const cursors: Record<string, number> = {};
  for (const [groupId, cursor] of Object.entries(value.cursors)) {
    if (!isFederationId(groupId) || !isNonNegativeInteger(cursor)) {
      throw new FederationStoreError(`outbox cursor for group ${groupId} is malformed`);
    }
    cursors[groupId] = cursor;
  }
  if (!Array.isArray(value.pending)) throw new FederationStoreError('outbox pending must be an array');
  const pending = value.pending.map((entry, index) =>
    parseStoredEnvelope(entry, `outbox.pending[${index}]`),
  );
  if (!Array.isArray(value.deadLetters)) throw new FederationStoreError('outbox deadLetters must be an array');
  const deadLetters = value.deadLetters.map((entry, index): OutboxDeadLetter => {
    const label = `outbox.deadLetters[${index}]`;
    if (!isPlainObject(entry)) throw new FederationStoreError(`${label} must be an object`);
    const envelope = parseStoredEnvelope(entry.envelope, `${label}.envelope`);
    if (typeof entry.reason !== 'string' || entry.reason.length === 0) {
      throw new FederationStoreError(`${label}.reason must be a non-empty string`);
    }
    if (!isNonNegativeInteger(entry.attempts)) {
      throw new FederationStoreError(`${label}.attempts must be a non-negative integer`);
    }
    return { envelope, reason: entry.reason, attempts: entry.attempts };
  });
  const counters = [
    'attempts',
    'delivered',
    'duplicates',
    'repaired',
    'deadLettered',
    'rounds',
  ] as const;
  for (const counter of counters) {
    if (!isNonNegativeInteger(value[counter])) {
      throw new FederationStoreError(`outbox ${counter} must be a non-negative integer`);
    }
  }
  if (value.lastError !== null && typeof value.lastError !== 'string') {
    throw new FederationStoreError('outbox lastError must be a string or null');
  }
  return {
    formatVersion: 1,
    peerId: expectedPeerId,
    cursors,
    pending,
    deadLetters,
    attempts: value.attempts as number,
    delivered: value.delivered as number,
    duplicates: value.duplicates as number,
    repaired: value.repaired as number,
    deadLettered: value.deadLettered as number,
    rounds: value.rounds as number,
    lastError: value.lastError as string | null,
  };
}

export function emptyInboxState(): InboxState {
  return {
    formatVersion: 2,
    entries: {},
    positions: {},
    keyWatermarks: {},
    cdcWatermarks: {},
    clock: null,
    applied: 0,
    duplicates: 0,
    stale: 0,
  };
}

/** Validate one persisted inbox ledger document. */
export function parseInboxState(value: unknown): InboxState {
  if (!isPlainObject(value)) throw new FederationStoreError('inbox state must be an object');
  if (value.formatVersion !== 2) throw new FederationStoreError('unsupported inbox state format');
  if (!isPlainObject(value.entries)) throw new FederationStoreError('inbox entries must be an object');
  const entries: Record<string, InboxLedgerEntry> = {};
  for (const [id, entry] of Object.entries(value.entries)) {
    if (!isPlainObject(entry) || typeof entry.digest !== 'string') {
      throw new FederationStoreError(`inbox entry ${id} is malformed`);
    }
    if (entry.status !== 'applying' && entry.status !== 'applied') {
      throw new FederationStoreError(`inbox entry ${id} has an invalid status`);
    }
    entries[id] = { digest: entry.digest, status: entry.status };
  }
  if (!isPlainObject(value.positions)) {
    throw new FederationStoreError('inbox positions must be an object');
  }
  const positions: Record<string, InboxPosition> = {};
  for (const [position, entry] of Object.entries(value.positions)) {
    if (
      !isPlainObject(entry) ||
      typeof entry.groupId !== 'string' ||
      !isFederationId(entry.groupId) ||
      typeof entry.digest !== 'string'
    ) {
      throw new FederationStoreError(`inbox position ${position} is malformed`);
    }
    positions[position] = { groupId: entry.groupId, digest: entry.digest };
  }
  if (!isPlainObject(value.keyWatermarks)) {
    throw new FederationStoreError('inbox keyWatermarks must be an object');
  }
  const rawCdc = value.cdcWatermarks === undefined ? {} : value.cdcWatermarks;
  if (!isPlainObject(rawCdc)) {
    throw new FederationStoreError('inbox cdcWatermarks must be an object');
  }
  const cdcWatermarks: Record<string, CdcWatermarkEntry> = {};
  for (const [id, watermark] of Object.entries(rawCdc)) {
    if (
      !isPlainObject(watermark) ||
      typeof watermark.dc !== 'string' ||
      !isFederationId(watermark.dc) ||
      typeof watermark.uri !== 'string' ||
      !watermark.uri.startsWith('novadb://') ||
      typeof watermark.watermark !== 'string' ||
      parseStamp(watermark.watermark) === null ||
      typeof watermark.digest !== 'string' ||
      !/^[0-9a-f]{64}$/.test(watermark.digest)
    ) {
      throw new FederationStoreError(`inbox cdc watermark ${id} is malformed`);
    }
    if (id !== cdcWatermarkKey(watermark.dc, watermark.uri)) {
      throw new FederationStoreError(`inbox cdc watermark ${id} has an invalid key`);
    }
    cdcWatermarks[id] = {
      dc: watermark.dc,
      uri: watermark.uri,
      watermark: watermark.watermark,
      digest: watermark.digest,
    };
  }
  const keyWatermarks: Record<string, KeyWatermark> = {};
  for (const [id, watermark] of Object.entries(value.keyWatermarks)) {
    if (
      !isPlainObject(watermark) ||
      parseStamp(watermark.stamp) === null ||
      typeof watermark.origin !== 'string' ||
      !isFederationId(watermark.origin) ||
      !isNonNegativeInteger(watermark.version) ||
      (watermark.valueDigest !== null &&
        (typeof watermark.valueDigest !== 'string' || !/^[0-9a-f]{64}$/.test(watermark.valueDigest)))
    ) {
      throw new FederationStoreError(`inbox key watermark ${id} is malformed`);
    }
    let parsedId: unknown;
    try {
      parsedId = JSON.parse(id) as unknown;
    } catch {
      throw new FederationStoreError(`inbox key watermark ${id} has an invalid key`);
    }
    if (
      !Array.isArray(parsedId) ||
      parsedId.length !== 2 ||
      typeof parsedId[0] !== 'string' ||
      typeof parsedId[1] !== 'string'
    ) {
      throw new FederationStoreError(`inbox key watermark ${id} has an invalid key`);
    }
    keyWatermarks[id] = {
      stamp: watermark.stamp as string,
      origin: watermark.origin,
      version: watermark.version,
      valueDigest: watermark.valueDigest as string | null,
    };
  }
  if (value.clock !== null && parseStamp(value.clock) === null) {
    throw new FederationStoreError('inbox clock must be a canonical HLC stamp or null');
  }
  for (const counter of ['applied', 'duplicates', 'stale'] as const) {
    if (!isNonNegativeInteger(value[counter])) {
      throw new FederationStoreError(`inbox ${counter} must be a non-negative integer`);
    }
  }
  return {
    formatVersion: 2,
    entries,
    positions,
    keyWatermarks,
    cdcWatermarks,
    clock: value.clock as string | null,
    applied: value.applied as number,
    duplicates: value.duplicates as number,
    stale: value.stale as number,
  };
}

function writeStateFile(dir: string, path: string, state: unknown): void {
  const temp = `${path}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state)}\n`, 'utf8');
  nodeDurableFileSystem.syncFile(temp);
  renameSync(temp, path);
  nodeDurableFileSystem.syncDirectory(dir);
}

function readStateFile(path: string, label: string): unknown | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    throw new FederationStoreError(`${label} is not valid JSON`);
  }
}

/** Durable atomic outbox state for one outbound peer link. */
export class FederationOutboxStore {
  readonly #dir: string;
  readonly #peerId: string;
  readonly #path: string;

  constructor(dir: string, peerId: string) {
    if (!isFederationId(peerId)) throw new FederationStoreError(`invalid outbox peer id ${peerId}`);
    mkdirSync(dir, { recursive: true });
    this.#dir = dir;
    this.#peerId = peerId;
    this.#path = join(dir, `${peerId}.outbox.json`);
  }

  load(): OutboxLinkState {
    const parsed = readStateFile(this.#path, 'outbox state file');
    if (parsed === null) return emptyOutboxLinkState(this.#peerId);
    return parseOutboxLinkState(parsed, this.#peerId);
  }

  save(state: OutboxLinkState): void {
    writeStateFile(this.#dir, this.#path, state);
  }
}

/** Durable inbox ledger and per-key authority versions. */
export class FederationInboxStore {
  readonly #dir: string;
  readonly #path: string;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true });
    this.#dir = dir;
    this.#path = join(dir, 'inbox.json');
  }

  load(): InboxState {
    const parsed = readStateFile(this.#path, 'inbox state file');
    if (parsed === null) return emptyInboxState();
    return parseInboxState(parsed);
  }

  save(state: InboxState): void {
    writeStateFile(this.#dir, this.#path, state);
  }
}

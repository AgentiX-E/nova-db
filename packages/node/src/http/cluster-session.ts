/**
 * Causally consistent session tokens over the cluster clock.
 *
 * A session captures a causal floor: the hybrid logical clock stamp issued by
 * one node when the session is created. A reader on another node presents the
 * token and waits until the local unified watermark covers the token's stamp,
 * which proves that the reader has observed the issuer's clock at or past the
 * issuing event, so everything causally visible to the issuer at that point is
 * also visible to the reader. Advancing a session raises its floor to a newer
 * stamp (for example the stamp reported by the node that served a write), so a
 * client can chain read-your-writes guarantees across nodes.
 *
 * Sessions live in one small JSON document (`cluster-sessions.json`), expire
 * after a bounded TTL, are bounded by a capacity that evicts the oldest session
 * number first and answer as unknown once expired or closed. Persistence is
 * atomic (temporary file plus rename): the document is written before the
 * in-memory table changes, so a failed write leaves the table untouched and
 * reports `E_CLUSTER_SESSION_STATE_FAILED`. The ledger is single-writer within
 * one node process; peer nodes exchange tokens, not session documents.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isPlainObject } from '../envelope.ts';
import { ConfigError, NovaError } from '../errors.ts';
import {
  DEFAULT_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS,
  MAX_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS,
  MIN_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS,
  compareClusterClockStamps,
  formatClusterClockStamp,
  parseClusterClockStamp,
  type CausalWatermark,
  type CausalWatermarkWaitResult,
  type ClusterClock,
  type ClusterClockStamp,
} from './cluster-clock.ts';

/** Default session state file name under `dataDir`. */
export const CLUSTER_SESSIONS_FILE = 'cluster-sessions.json';

/** Schema version written into the cluster session document. */
export const CLUSTER_SESSIONS_SCHEMA = 1;

/** Closed set of supported `clusterSessions` option names. */
export const CLUSTER_SESSION_OPTION_KEYS: ReadonlySet<string> = new Set([
  'stateFile',
  'capacity',
  'ttlMs',
  'now',
]);

/** Pattern of a session identifier issued by this ledger. */
export const CLUSTER_SESSION_ID_PATTERN = /^s[1-9][0-9]{0,15}$/;

/** Literal prefix of every session token. */
export const CLUSTER_SESSION_TOKEN_PREFIX = 'cs1:';

/** Largest accepted token text length in characters. */
export const CLUSTER_SESSION_MAX_TOKEN_LENGTH = 256;

/** Default retained active sessions. */
export const DEFAULT_CLUSTER_SESSION_CAPACITY = 64;

/** Smallest retained active sessions. */
export const MIN_CLUSTER_SESSION_CAPACITY = 1;

/** Largest retained active sessions. */
export const MAX_CLUSTER_SESSION_CAPACITY = 1_024;

/** Default lifetime of one session in milliseconds. */
export const DEFAULT_CLUSTER_SESSION_TTL_MS = 300_000;

/** Smallest accepted session lifetime. */
export const MIN_CLUSTER_SESSION_TTL_MS = 1_000;

/** Largest accepted session lifetime. */
export const MAX_CLUSTER_SESSION_TTL_MS = 86_400_000;

/** Closed set of fields accepted by `POST /cluster/sessions`. */
export const CLUSTER_SESSION_CREATE_BODY_KEYS: ReadonlySet<string> = new Set(['ttlMs']);

/** Closed set of fields accepted by `POST /cluster/sessions/:id/advance`. */
export const CLUSTER_SESSION_ADVANCE_BODY_KEYS: ReadonlySet<string> = new Set(['stamp']);

/** Closed set of fields accepted by `POST /cluster/sessions/:id/await`. */
export const CLUSTER_SESSION_AWAIT_BODY_KEYS: ReadonlySet<string> = new Set(['timeoutMs']);

/** Closed set of fields accepted by `POST /cluster/sessions/token/await`. */
export const CLUSTER_SESSION_TOKEN_AWAIT_BODY_KEYS: ReadonlySet<string> = new Set([
  'token',
  'timeoutMs',
]);

/** Configuration accepted under the `clusterSessions` server option. */
export interface ClusterSessionOptions {
  /** JSON file persisting sessions; `null` keeps them in memory only. */
  readonly stateFile?: string | null;
  /** Retained active sessions; defaults to 64 and at most 1024. */
  readonly capacity?: number;
  /** Default session lifetime in milliseconds; defaults to 300000. */
  readonly ttlMs?: number;
  /** Physical clock used for expiry; defaults to `Date.now`. */
  readonly now?: (() => number) | null;
}

/** Validated `clusterSessions` settings with every default resolved. */
export interface ResolvedClusterSessionOptions {
  readonly stateFile: string | null;
  readonly capacity: number;
  readonly ttlMs: number;
  readonly now: (() => number) | null;
}

/** Options building one `ClusterSessionLedger`. */
export interface ClusterSessionLedgerOptions {
  /** Cluster clock stamping new sessions and resolving ledger node identity. */
  readonly clock: ClusterClock;
  /** Causal watermark awaited by session barriers and token awaits. */
  readonly watermark: CausalWatermark;
  /** JSON file persisting sessions; omitted or `null` keeps memory only. */
  readonly stateFile?: string | null;
  /** Retained active sessions; defaults to `DEFAULT_CLUSTER_SESSION_CAPACITY`. */
  readonly capacity?: number;
  /** Default session lifetime; defaults to `DEFAULT_CLUSTER_SESSION_TTL_MS`. */
  readonly ttlMs?: number;
  /** Physical clock used for expiry; defaults to `Date.now`. */
  readonly now?: (() => number) | null;
}

/** Public view of one active session. */
export interface ClusterSessionView {
  readonly id: string;
  readonly nodeId: string;
  readonly token: string;
  readonly floor: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly expiresAt: string;
}

/** Request resolved by `parseClusterSessionCreateBody`. */
export interface ClusterSessionCreateRequest {
  /** Requested lifetime, or `null` to use the ledger default. */
  readonly ttlMs: number | null;
}

/** Request resolved by `parseClusterSessionAwaitBody`. */
export interface ClusterSessionAwaitRequest {
  readonly timeoutMs: number;
}

/** Request resolved by `parseClusterSessionTokenAwaitBody`. */
export interface ClusterSessionTokenAwaitRequest {
  readonly token: string;
  readonly id: string;
  readonly stamp: ClusterClockStamp;
  readonly timeoutMs: number;
}

/** Result of waiting for a local session's floor to be covered. */
export interface ClusterSessionAwaitView {
  readonly session: ClusterSessionView;
  readonly wait: CausalWatermarkWaitResult;
}

/** Result of waiting for a presented token's stamp to be covered. */
export interface ClusterSessionTokenAwaitView {
  readonly token: string;
  readonly id: string;
  readonly nodeId: string;
  readonly stamp: string;
  readonly wait: CausalWatermarkWaitResult;
}

/** Parsed token components. */
export interface ParsedClusterSessionToken {
  readonly id: string;
  readonly stamp: ClusterClockStamp;
}

interface StoredClusterSession {
  readonly id: string;
  readonly floor: ClusterClockStamp;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly expiresAt: number;
}

function isTimestampMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function requireSessionStamp(stamp: ClusterClockStamp, where: string): ClusterClockStamp {
  const parsed = parseClusterClockStamp(formatClusterClockStamp(stamp));
  if (parsed === null) {
    throw new NovaError('E_VALIDATION_FAILED', `${where} must be a valid cluster clock stamp`);
  }
  return parsed;
}

function assertBodyObject(body: unknown, keys: ReadonlySet<string>): Record<string, unknown> {
  if (!isPlainObject(body)) {
    throw new NovaError('E_VALIDATION_FAILED', 'body must be a JSON object');
  }
  for (const key of Object.keys(body)) {
    if (!keys.has(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `body.${key} is not a supported field`);
    }
  }
  return body;
}

function parseBodyTtlMs(value: unknown): number | null {
  if (value === undefined) return null;
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < MIN_CLUSTER_SESSION_TTL_MS ||
    value > MAX_CLUSTER_SESSION_TTL_MS
  ) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `body.ttlMs must be an integer in [${MIN_CLUSTER_SESSION_TTL_MS}, ${MAX_CLUSTER_SESSION_TTL_MS}]`,
    );
  }
  return value;
}

function requireAwaitTimeoutMs(value: unknown, where: string): number {
  if (value === undefined) return DEFAULT_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < MIN_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS ||
    value > MAX_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS
  ) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `${where} must be an integer in [${MIN_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS}, ${MAX_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS}]`,
    );
  }
  return value;
}

/** Validate and normalise one `clusterSessions` option object. */
export function parseClusterSessionOptions(value: unknown): ResolvedClusterSessionOptions | null {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) {
    throw new ConfigError('clusterSessions', 'must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!CLUSTER_SESSION_OPTION_KEYS.has(key)) {
      throw new ConfigError(`clusterSessions.${key}`, 'is not a supported option');
    }
  }
  const rawStateFile = value['stateFile'];
  let stateFile: string | null = null;
  if (rawStateFile !== undefined && rawStateFile !== null) {
    if (typeof rawStateFile !== 'string' || rawStateFile.length === 0) {
      throw new ConfigError('clusterSessions.stateFile', 'must be a non-empty string or null');
    }
    stateFile = rawStateFile;
  }
  let capacity = DEFAULT_CLUSTER_SESSION_CAPACITY;
  const rawCapacity = value['capacity'];
  if (rawCapacity !== undefined) {
    if (
      typeof rawCapacity !== 'number' ||
      !Number.isInteger(rawCapacity) ||
      rawCapacity < MIN_CLUSTER_SESSION_CAPACITY ||
      rawCapacity > MAX_CLUSTER_SESSION_CAPACITY
    ) {
      throw new ConfigError(
        'clusterSessions.capacity',
        `must be an integer in [${MIN_CLUSTER_SESSION_CAPACITY}, ${MAX_CLUSTER_SESSION_CAPACITY}]`,
      );
    }
    capacity = rawCapacity;
  }
  let ttlMs = DEFAULT_CLUSTER_SESSION_TTL_MS;
  const rawTtlMs = value['ttlMs'];
  if (rawTtlMs !== undefined) {
    if (
      typeof rawTtlMs !== 'number' ||
      !Number.isInteger(rawTtlMs) ||
      rawTtlMs < MIN_CLUSTER_SESSION_TTL_MS ||
      rawTtlMs > MAX_CLUSTER_SESSION_TTL_MS
    ) {
      throw new ConfigError(
        'clusterSessions.ttlMs',
        `must be an integer in [${MIN_CLUSTER_SESSION_TTL_MS}, ${MAX_CLUSTER_SESSION_TTL_MS}]`,
      );
    }
    ttlMs = rawTtlMs;
  }
  let now: (() => number) | null = null;
  const rawNow = value['now'];
  if (rawNow !== undefined && rawNow !== null) {
    if (typeof rawNow !== 'function') {
      throw new ConfigError('clusterSessions.now', 'must be a function or null');
    }
    now = rawNow as () => number;
  }
  return Object.freeze({ stateFile, capacity, ttlMs, now });
}

/** Validate the identifier pattern of one session path parameter. */
export function parseClusterSessionId(value: string): string {
  if (!CLUSTER_SESSION_ID_PATTERN.test(value)) {
    throw new NovaError('E_VALIDATION_FAILED', 'session id must match s[1-9][0-9]{0,15}');
  }
  return value;
}

/** Format the canonical token of one session identifier and floor stamp. */
export function formatClusterSessionToken(id: string, stamp: ClusterClockStamp): string {
  return `${CLUSTER_SESSION_TOKEN_PREFIX}${id}:${formatClusterClockStamp(stamp)}`;
}

/** Parse a session token, or `null` when the text is not a well-formed token. */
export function parseClusterSessionToken(value: string): ParsedClusterSessionToken | null {
  if (typeof value !== 'string' || value.length > CLUSTER_SESSION_MAX_TOKEN_LENGTH) return null;
  if (!value.startsWith(CLUSTER_SESSION_TOKEN_PREFIX)) return null;
  const rest = value.slice(CLUSTER_SESSION_TOKEN_PREFIX.length);
  const separator = rest.indexOf(':');
  if (separator <= 0) return null;
  const id = rest.slice(0, separator);
  if (!CLUSTER_SESSION_ID_PATTERN.test(id)) return null;
  const stamp = parseClusterClockStamp(rest.slice(separator + 1));
  if (stamp === null) return null;
  return Object.freeze({ id, stamp });
}

/** Parse and validate the body of `POST /cluster/sessions`. */
export function parseClusterSessionCreateBody(body: unknown): ClusterSessionCreateRequest {
  const record = assertBodyObject(body, CLUSTER_SESSION_CREATE_BODY_KEYS);
  return Object.freeze({ ttlMs: parseBodyTtlMs(record['ttlMs']) });
}

/** Parse and validate the body of `POST /cluster/sessions/:id/advance`. */
export function parseClusterSessionAdvanceBody(body: unknown): ClusterClockStamp {
  const record = assertBodyObject(body, CLUSTER_SESSION_ADVANCE_BODY_KEYS);
  const raw = record['stamp'];
  if (typeof raw !== 'string') {
    throw new NovaError('E_VALIDATION_FAILED', 'body.stamp must be a cluster clock stamp');
  }
  const stamp = parseClusterClockStamp(raw);
  if (stamp === null) {
    throw new NovaError('E_VALIDATION_FAILED', 'body.stamp must be a cluster clock stamp');
  }
  return stamp;
}

/** Parse and validate the body of `POST /cluster/sessions/:id/await`. */
export function parseClusterSessionAwaitBody(body: unknown): ClusterSessionAwaitRequest {
  const record = assertBodyObject(body, CLUSTER_SESSION_AWAIT_BODY_KEYS);
  return Object.freeze({
    timeoutMs: requireAwaitTimeoutMs(record['timeoutMs'], 'body.timeoutMs'),
  });
}

/** Parse and validate the body of `POST /cluster/sessions/token/await`. */
export function parseClusterSessionTokenAwaitBody(
  body: unknown,
): ClusterSessionTokenAwaitRequest {
  const record = assertBodyObject(body, CLUSTER_SESSION_TOKEN_AWAIT_BODY_KEYS);
  const token = record['token'];
  if (typeof token !== 'string') {
    throw new NovaError('E_VALIDATION_FAILED', 'body.token must be a session token');
  }
  const parsed = parseClusterSessionToken(token);
  if (parsed === null) {
    throw new NovaError('E_VALIDATION_FAILED', 'body.token must be a session token');
  }
  return Object.freeze({
    token,
    id: parsed.id,
    stamp: parsed.stamp,
    timeoutMs: requireAwaitTimeoutMs(record['timeoutMs'], 'body.timeoutMs'),
  });
}

/**
 * Durable table of causally consistent sessions for one cluster node.
 *
 * Identifiers are allocated monotonically (`s1`, `s2`, ...) and survive
 * restarts through the persisted `nextId`. Every mutation writes the document
 * before changing the in-memory table, prunes expired entries and, when the
 * capacity would be exceeded, evicts the lowest session number first.
 */
export class ClusterSessionLedger {
  readonly #clock: ClusterClock;
  readonly #watermark: CausalWatermark;
  readonly #nodeId: string;
  readonly #stateFile: string | null;
  readonly #capacity: number;
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #sessions = new Map<string, StoredClusterSession>();
  #nextId = 1;
  #writeSequence = 0;

  constructor(options: ClusterSessionLedgerOptions) {
    this.#clock = options.clock;
    this.#watermark = options.watermark;
    this.#nodeId = options.clock.read().nodeId;
    this.#stateFile = options.stateFile ?? null;
    this.#capacity = options.capacity ?? DEFAULT_CLUSTER_SESSION_CAPACITY;
    this.#ttlMs = options.ttlMs ?? DEFAULT_CLUSTER_SESSION_TTL_MS;
    this.#now = options.now ?? Date.now;
    this.#load();
  }

  /**
   * Create one session whose causal floor is a fresh local clock stamp.
   * Expired sessions are pruned and the oldest session number is evicted
   * first when the table is full.
   */
  create(ttlMs?: number): ClusterSessionView {
    const lifetime = ttlMs === undefined ? this.#ttlMs : ttlMs;
    if (
      typeof lifetime !== 'number' ||
      !Number.isSafeInteger(lifetime) ||
      lifetime < MIN_CLUSTER_SESSION_TTL_MS ||
      lifetime > MAX_CLUSTER_SESSION_TTL_MS
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `ttlMs must be an integer in [${MIN_CLUSTER_SESSION_TTL_MS}, ${MAX_CLUSTER_SESSION_TTL_MS}]`,
      );
    }
    const nowMs = this.#requireNowMs();
    const stamp = this.#clock.now();
    const id = `s${this.#nextId}`;
    const session: StoredClusterSession = Object.freeze({
      id,
      floor: stamp,
      createdAt: nowMs,
      updatedAt: nowMs,
      expiresAt: nowMs + lifetime,
    });
    const next = this.#prune(nowMs);
    while (next.size >= this.#capacity) {
      const numbers = [...next.keys()].map((key) => Number(key.slice(1)));
      next.delete(`s${Math.min(...numbers)}`);
    }
    next.set(id, session);
    this.#commit(next, this.#nextId + 1);
    return this.#view(session);
  }

  /** Return the active session view, or `null` when unknown or expired. */
  get(id: string): ClusterSessionView | null {
    const sessionId = parseClusterSessionId(id);
    const session = this.#active(sessionId, this.#requireNowMs());
    return session === null ? null : this.#view(session);
  }

  /** List active sessions newest first, breaking `createdAt` ties by id. */
  list(): readonly ClusterSessionView[] {
    const nowMs = this.#requireNowMs();
    const active: StoredClusterSession[] = [];
    for (const session of this.#sessions.values()) {
      if (nowMs < session.expiresAt) active.push(session);
    }
    active.sort((left, right) => {
      if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1;
      return Number(left.id.slice(1)) - Number(right.id.slice(1));
    });
    return Object.freeze(active.reverse().map((session) => this.#view(session)));
  }

  /**
   * Raise the causal floor of one active session. A stamp at or below the
   * current floor leaves the session unchanged without rewriting the document.
   */
  advance(id: string, stamp: ClusterClockStamp): ClusterSessionView {
    const sessionId = parseClusterSessionId(id);
    const target = requireSessionStamp(stamp, 'stamp');
    const nowMs = this.#requireNowMs();
    const existing = this.#active(sessionId, nowMs);
    if (existing === null) {
      throw new NovaError('E_NOT_FOUND', `cluster session ${sessionId} not found`);
    }
    if (compareClusterClockStamps(target, existing.floor) <= 0) return this.#view(existing);
    const updated: StoredClusterSession = Object.freeze({
      id: existing.id,
      floor: target,
      createdAt: existing.createdAt,
      updatedAt: nowMs,
      expiresAt: existing.expiresAt,
    });
    const next = this.#prune(nowMs);
    next.set(sessionId, updated);
    this.#commit(next, this.#nextId);
    return this.#view(updated);
  }

  /** Close one active session, removing it and returning its final view. */
  close(id: string): ClusterSessionView {
    const sessionId = parseClusterSessionId(id);
    const nowMs = this.#requireNowMs();
    const existing = this.#active(sessionId, nowMs);
    if (existing === null) {
      throw new NovaError('E_NOT_FOUND', `cluster session ${sessionId} not found`);
    }
    const next = this.#prune(nowMs);
    next.delete(sessionId);
    this.#commit(next, this.#nextId);
    return this.#view(existing);
  }

  /**
   * Wait until the unified watermark covers the floor observed at call time,
   * or the bounded timeout expires with `reached: false`.
   */
  async await(
    id: string,
    timeoutMs: number = DEFAULT_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS,
  ): Promise<ClusterSessionAwaitView> {
    const sessionId = parseClusterSessionId(id);
    const timeout = requireAwaitTimeoutMs(timeoutMs, 'timeoutMs');
    const session = this.#active(sessionId, this.#requireNowMs());
    if (session === null) {
      throw new NovaError('E_NOT_FOUND', `cluster session ${sessionId} not found`);
    }
    const wait = await this.#watermark.waitFor(session.floor, timeout);
    return Object.freeze({ session: this.#view(session), wait });
  }

  /**
   * Wait until the unified watermark of this node covers the stamp carried by
   * a token issued by any node. The token is a causal hint, not an attested
   * credential, and does not need a local session record.
   */
  async awaitToken(
    token: string,
    timeoutMs: number = DEFAULT_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS,
  ): Promise<ClusterSessionTokenAwaitView> {
    const parsed = parseClusterSessionToken(token);
    if (parsed === null) {
      throw new NovaError('E_VALIDATION_FAILED', 'token must be cs1:<sessionId>:<stamp>');
    }
    const timeout = requireAwaitTimeoutMs(timeoutMs, 'timeoutMs');
    const wait = await this.#watermark.waitFor(parsed.stamp, timeout);
    return Object.freeze({
      token,
      id: parsed.id,
      nodeId: parsed.stamp.nodeId,
      stamp: formatClusterClockStamp(parsed.stamp),
      wait,
    });
  }

  #requireNowMs(): number {
    const value = this.#now();
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'session clock must return a non-negative safe integer millisecond reading',
      );
    }
    return value;
  }

  #active(sessionId: string, nowMs: number): StoredClusterSession | null {
    const session = this.#sessions.get(sessionId);
    if (session === undefined || nowMs >= session.expiresAt) return null;
    return session;
  }

  #prune(nowMs: number): Map<string, StoredClusterSession> {
    const next = new Map<string, StoredClusterSession>();
    for (const [id, session] of this.#sessions) {
      if (nowMs < session.expiresAt) next.set(id, session);
    }
    return next;
  }

  #view(session: StoredClusterSession): ClusterSessionView {
    return Object.freeze({
      id: session.id,
      nodeId: this.#nodeId,
      token: formatClusterSessionToken(session.id, session.floor),
      floor: formatClusterClockStamp(session.floor),
      createdAt: new Date(session.createdAt).toISOString(),
      updatedAt: new Date(session.updatedAt).toISOString(),
      expiresAt: new Date(session.expiresAt).toISOString(),
    });
  }

  #commit(next: Map<string, StoredClusterSession>, nextId: number): void {
    this.#persist(next, nextId);
    this.#sessions.clear();
    for (const [id, session] of next) this.#sessions.set(id, session);
    this.#nextId = nextId;
  }

  #load(): void {
    const file = this.#stateFile;
    if (file === null || !existsSync(file)) return;
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      if (!isPlainObject(raw)) return;
      if (raw['schema'] !== CLUSTER_SESSIONS_SCHEMA) return;
      if (raw['nodeId'] !== this.#nodeId) return;
      const rawNextId = raw['nextId'];
      if (!isTimestampMs(rawNextId) || rawNextId < 1) return;
      const rawSessions = raw['sessions'];
      if (!Array.isArray(rawSessions) || rawSessions.length > this.#capacity) return;
      const loaded = new Map<string, StoredClusterSession>();
      for (const item of rawSessions) {
        const session = parseStoredSession(item, rawNextId);
        if (session === null || loaded.has(session.id)) return;
        loaded.set(session.id, session);
      }
      this.#sessions.clear();
      for (const [id, session] of loaded) this.#sessions.set(id, session);
      this.#nextId = rawNextId;
    } catch {
      // A damaged or unreadable document starts an empty session table.
    }
  }

  #persist(sessions: Map<string, StoredClusterSession>, nextId: number): void {
    const file = this.#stateFile;
    if (file === null) return;
    this.#writeSequence += 1;
    const temporary = `${file}.${process.pid}.${this.#writeSequence}.tmp`;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const records = [...sessions.values()]
        .map((session) => ({
          id: session.id,
          floor: formatClusterClockStamp(session.floor),
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          expiresAt: session.expiresAt,
        }))
        .sort((left, right) => Number(left.id.slice(1)) - Number(right.id.slice(1)));
      const document = {
        schema: CLUSTER_SESSIONS_SCHEMA,
        nodeId: this.#nodeId,
        nextId,
        sessions: records,
      };
      writeFileSync(temporary, `${JSON.stringify(document)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      renameSync(temporary, file);
    } catch {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // The temporary path was never created or is already gone.
      }
      throw new NovaError(
        'E_CLUSTER_SESSION_STATE_FAILED',
        'cluster session state could not be persisted',
      );
    }
  }
}

function parseStoredSession(item: unknown, nextId: number): StoredClusterSession | null {
  if (!isPlainObject(item)) return null;
  const id = item['id'];
  if (typeof id !== 'string' || !CLUSTER_SESSION_ID_PATTERN.test(id)) return null;
  if (Number(id.slice(1)) >= nextId) return null;
  const rawFloor = item['floor'];
  const floor = typeof rawFloor === 'string' ? parseClusterClockStamp(rawFloor) : null;
  if (floor === null) return null;
  const createdAt = item['createdAt'];
  const updatedAt = item['updatedAt'];
  const expiresAt = item['expiresAt'];
  if (!isTimestampMs(createdAt) || !isTimestampMs(updatedAt) || !isTimestampMs(expiresAt)) {
    return null;
  }
  if (updatedAt < createdAt || expiresAt < createdAt) return null;
  if (expiresAt - createdAt > MAX_CLUSTER_SESSION_TTL_MS) return null;
  return Object.freeze({ id, floor, createdAt, updatedAt, expiresAt });
}

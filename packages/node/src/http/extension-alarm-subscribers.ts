/**
 * Durable named alarm subscribers, cursor tracking and tenant quotas.
 *
 * A named subscriber is a durable cursor over the approval alarm stream for
 * one tenant: it remembers the last sequence it acknowledged, an optional
 * closed set of event types, and monotonic timestamps. Consumers read a
 * filtered cursor page without mutating the cursor, process the events, then
 * advance the cursor explicitly, which gives at-least-once delivery across
 * restarts and processes. Server-Sent Events connections that name a
 * subscriber resume from its stored cursor and advance it after every frame.
 *
 * Consumers compete for a subscriber through a time-bounded lease: claiming
 * hands the winner a fencing epoch, every takeover or release advances it, and
 * an acknowledgment that presents a stale epoch (or none while another owner
 * holds a live lease) refuses with `E_EXTENSION_ALARM_SUBSCRIBER_LEASE_HELD`,
 * so a stalled consumer can never overwrite a newer owner's progress.
 *
 * A tenant quota bounds how many named subscribers one tenant may declare and
 * how many events that tenant may read per rolling sixty-second window. Each
 * charged read records a timestamped batch; batches older than the window
 * expire individually, so bursty consumers regain capacity as soon as their
 * oldest batch ages out instead of waiting for a fixed boundary. A refused
 * page charges nothing and reports how long until enough capacity returns.
 * A tenant may instead carry a token bucket (`burstEvents`): the bucket holds
 * up to that many tokens, refills at `eventsPerMinute` per minute with exact
 * millisecond remainders, allows bursts up to its capacity and reports the
 * tokens needed for the refused page. Quota overrides are persisted beside
 * the cursors, so every process enforces the same limits.
 *
 * When `ackWaitMs` is configured, a read page marks its events as in flight
 * for that many milliseconds. Live in-flight events are hidden from later
 * pages, become visible again when their ack wait lapses (incrementing their
 * delivery count), and are abandoned immediately when a lease is taken over
 * or released; acknowledging a cursor clears every in-flight entry up to it.
 * Without `ackWaitMs`, reads stay stateless peeks over the cursor.
 *
 * Registry mutations hold the shared ledger lock around a
 * fresh reload and atomic write-back (a `0600` temporary file renamed into
 * place), mirroring the outbox, sequence and archive ledgers; a missing file
 * starts empty, a schema 1 or 2 document migrates in memory (cursors, filters,
 * quota overrides and legacy fixed-window usage batches), while unreadable,
 * malformed or foreign documents refuse with
 * `E_EXTENSION_ALARM_SUBSCRIBER_CORRUPT` and I/O or lock failures with the
 * retryable `E_EXTENSION_ALARM_SUBSCRIBER_FAILED` instead of forgetting
 * acknowledged cursors or quota overrides.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isPlainObject } from '../envelope.ts';
import { ConfigError, NovaError } from '../errors.ts';
import { TENANT_ID_PATTERN } from '../store/tenancy.ts';
import {
  DEFAULT_EXTENSION_APPROVAL_ALARM_REPLAY_LIMIT,
  EXTENSION_APPROVAL_ALARM_EVENT_TYPES,
  MAX_EXTENSION_APPROVAL_ALARM_REPLAY_LIMIT,
  type ExtensionApprovalAlarmEvent,
  type ExtensionApprovalAlarmEventType,
  type ExtensionApprovalAlarmStream,
} from './extension-alarm-stream.ts';
import {
  DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS,
  DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
  MAX_EXTENSION_LEDGER_LOCK_STALE_MS,
  MAX_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
  parseExtensionLedgerLockBudget,
  withExtensionLedgerLock,
} from './extension-ledger-lock.ts';

/** Schema version written into every alarm subscriber registry document. */
export const EXTENSION_APPROVAL_ALARM_SUBSCRIBERS_SCHEMA = 3;

/** File inside `dataDir` holding durable alarm subscriber cursors and quotas. */
export const EXTENSION_ALARM_SUBSCRIBERS_FILE = 'extension-alarm-subscribers.json';

/** Shape a subscriber name must match so it survives JSON, logs and URLs. */
export const EXTENSION_APPROVAL_ALARM_SUBSCRIBER_NAME_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;

/** Default number of named subscribers one tenant may declare. */
export const DEFAULT_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT = 32;

/** Smallest named subscriber limit a tenant may configure. */
export const MIN_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT = 1;

/** Largest named subscriber limit a tenant may configure. */
export const MAX_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT = 1024;

/** Default number of subscriber events one tenant may read per minute. */
export const DEFAULT_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE = 600;

/** Smallest event quota a tenant may configure per minute. */
export const MIN_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE = 1;

/** Largest event quota a tenant may configure per minute. */
export const MAX_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE = 1_000_000;

/** Length of the rolling window for subscriber event quotas, in milliseconds. */
export const EXTENSION_ALARM_SUBSCRIBER_QUOTA_WINDOW_MS = 60_000;

/** Shape a lease owner must match so it survives JSON, logs and URLs. */
export const EXTENSION_APPROVAL_ALARM_SUBSCRIBER_LEASE_OWNER_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;

/** Default lifetime of a claimed subscriber consumption lease, in milliseconds. */
export const DEFAULT_EXTENSION_ALARM_SUBSCRIBER_LEASE_TTL_MS = 30_000;

/** Shortest lifetime of a claimed subscriber consumption lease, in milliseconds. */
export const MIN_EXTENSION_ALARM_SUBSCRIBER_LEASE_TTL_MS = 1_000;

/** Longest lifetime of a claimed subscriber consumption lease, in milliseconds. */
export const MAX_EXTENSION_ALARM_SUBSCRIBER_LEASE_TTL_MS = 600_000;

/** Largest number of rolling usage batches a stored tenant may hold. */
export const MAX_EXTENSION_ALARM_SUBSCRIBER_USAGE_BATCHES = 65_536;

/** Shortest ack wait (in milliseconds) a registry may configure. */
export const MIN_EXTENSION_ALARM_SUBSCRIBER_ACK_WAIT_MS = 1_000;

/** Longest ack wait (in milliseconds) a registry may configure. */
export const MAX_EXTENSION_ALARM_SUBSCRIBER_ACK_WAIT_MS = 600_000;

/** Smallest token-bucket burst capacity a tenant quota may configure. */
export const MIN_EXTENSION_ALARM_SUBSCRIBER_BURST_EVENTS = 1;

/** Largest token-bucket burst capacity a tenant quota may configure. */
export const MAX_EXTENSION_ALARM_SUBSCRIBER_BURST_EVENTS = 1_000_000;

/** Largest number of in-flight delivery entries a subscriber may hold. */
export const MAX_EXTENSION_ALARM_SUBSCRIBER_INFLIGHT = 4_096;

/** Query keys accepted by the subscriber list control route. */
export const EXTENSION_ALARM_SUBSCRIBER_LIST_QUERY_KEYS: ReadonlySet<string> = new Set(['tenant']);

/** Query keys accepted by the subscriber event-page control route. */
export const EXTENSION_ALARM_SUBSCRIBER_EVENTS_QUERY_KEYS: ReadonlySet<string> = new Set([
  'limit',
]);

/** Query keys accepted by the subscriber lease release control route. */
export const EXTENSION_ALARM_SUBSCRIBER_LEASE_QUERY_KEYS: ReadonlySet<string> = new Set([
  'owner',
]);

/** Resolved per-tenant subscriber limits. */
export interface ExtensionApprovalAlarmSubscriberQuota {
  /** Maximum number of named subscribers the tenant may declare. */
  readonly subscribers: number;
  /** Refill rate for event reads per minute. */
  readonly eventsPerMinute: number;
  /**
   * Token-bucket capacity allowing bursts above the per-minute rate; omitted
   * keeps the rolling sixty-second window as the only event limiter.
   */
  readonly burstEvents?: number;
}

/** Partial per-tenant subscriber limits used for defaults and overrides. */
export interface ExtensionApprovalAlarmSubscriberQuotaInput {
  /** Maximum number of named subscribers the tenant may declare. */
  readonly subscribers?: number;
  /** Refill rate for event reads per minute. */
  readonly eventsPerMinute?: number;
  /** Token-bucket capacity; `null` clears it back to the rolling window. */
  readonly burstEvents?: number | null;
}

/** Live consumption lease held by one consumer of a named subscriber. */
export interface ExtensionApprovalAlarmSubscriberLease {
  /** Name of the consumer currently holding the lease. */
  readonly owner: string;
  /** Epoch ms when the lease lapses unless renewed or released first. */
  readonly expiresAt: number;
  /** Fencing epoch advanced on every takeover or release. */
  readonly epoch: number;
}

/** Outcome of claiming or renewing a subscriber consumption lease. */
export interface ExtensionApprovalAlarmSubscriberLeaseResult {
  /** Subscriber record after the claim, including its new lease fields. */
  readonly subscriber: ExtensionApprovalAlarmSubscriberRecord;
  /** Lease now held by the caller. */
  readonly lease: ExtensionApprovalAlarmSubscriberLease;
}

/** Durable state of one named alarm subscriber. */
export interface ExtensionApprovalAlarmSubscriberRecord {
  /** Tenant that owns the subscription and its quota. */
  readonly tenant: string;
  /** Name unique within the tenant. */
  readonly name: string;
  /** Last sequence the subscriber acknowledged; zero before the first ack. */
  readonly cursor: number;
  /** Closed set of accepted event types, or `null` when all types are accepted. */
  readonly types: readonly ExtensionApprovalAlarmEventType[] | null;
  /** Epoch ms when the subscription was created. */
  readonly createdAt: number;
  /** Epoch ms of the latest cursor or filter change. */
  readonly updatedAt: number;
  /** Lease currently stored for this subscriber, or `null` when unclaimed. */
  readonly lease: {
    /** Name of the consumer the lease was granted to. */
    readonly owner: string;
    /** Epoch ms when the stored lease lapses. */
    readonly expiresAt: number;
  } | null;
  /** Fencing epoch, advanced on every takeover or release and never reused. */
  readonly leaseEpoch: number;
}

/** Body of one subscriber declaration or filter update. */
export interface ExtensionApprovalAlarmSubscriberDeclareInput {
  /** Closed set of accepted event types; `null` clears the filter. */
  readonly types?: readonly ExtensionApprovalAlarmEventType[] | null;
  /** Initial cursor of a new subscriber; defaults to the stream head. */
  readonly cursor?: number;
}

/** One filtered, cursor-bounded page of alarm events for a named subscriber. */
export interface ExtensionApprovalAlarmSubscriberPage {
  /** Subscriber record the page was read with. */
  readonly subscriber: ExtensionApprovalAlarmSubscriberRecord;
  /** Retained events accepted by the subscriber above its cursor, oldest first. */
  readonly events: readonly ExtensionApprovalAlarmEvent[];
  /** Number of events in this page. */
  readonly count: number;
  /** Stored cursor the page was read from. */
  readonly cursor: number;
  /** Cursor to pass to an acknowledgment after processing; unchanged when empty. */
  readonly nextAfter: number;
  /** Oldest sequence still retained, or `null` when the window is empty. */
  readonly earliestSeq: number | null;
  /** Most recent sequence published so far, or zero before the first event. */
  readonly latestSeq: number;
  /** Accepted retained events above the cursor, including events left by `limit`. */
  readonly pending: number;
  /** Whether accepted retained events above `nextAfter` were left out by `limit`. */
  readonly more: boolean;
  /** Events in this page that had been delivered before and redelivered. */
  readonly redelivered: number;
  /** Accepted retained events hidden from this page by live in-flight deliveries. */
  readonly inflight: number;
}

/** Effective quota and current usage of one tenant. */
export interface ExtensionApprovalAlarmSubscriberQuotaStatus {
  /** Tenant the quota applies to. */
  readonly tenant: string;
  /** Effective limits after default and override resolution. */
  readonly quota: ExtensionApprovalAlarmSubscriberQuota;
  /** Current usage inside the rolling window. */
  readonly usage: {
    /** Number of named subscribers the tenant currently holds. */
    readonly subscribers: number;
    /** Events charged inside the rolling minute window. */
    readonly eventsUsed: number;
    /** Epoch ms when the oldest active batch lapses, or `null` when idle. */
    readonly windowResetAt: number | null;
  };
  /** Effective token-bucket tokens at status time; present only when enabled. */
  readonly bucket?: {
    /** Tokens available for the next read page. */
    readonly tokens: number;
    /** Configured bucket capacity. */
    readonly capacity: number;
  };
}

/** Result of removing one named subscriber. */
export interface ExtensionApprovalAlarmSubscriberRemoveResult {
  /** Whether a subscriber existed and was removed. */
  readonly removed: boolean;
}

/** Options for one alarm subscriber registry. */
export interface ExtensionApprovalAlarmSubscriberRegistryOptions {
  /** JSON document holding cursors, quota overrides and window usage; omitted keeps memory only. */
  readonly file?: string;
  /** Clock used for timestamps and quota windows; defaults to `Date.now`. */
  readonly now?: () => number;
  /** Default per-tenant limits before overrides; omitted uses the built-in defaults. */
  readonly quota?: ExtensionApprovalAlarmSubscriberQuotaInput;
  /**
   * Visibility timeout for read pages, in milliseconds. When set, delivered
   * events stay hidden until acknowledged, redeliver after this wait lapses
   * and are abandoned when a lease is taken over or released; omitted keeps
   * reads as stateless peeks over the cursor.
   */
  readonly ackWaitMs?: number;
  /** Longest wait for the shared ledger lock, in milliseconds. */
  readonly lockTimeoutMs?: number;
  /** Age after which a leftover ledger lock is reclaimed, in milliseconds. */
  readonly lockStaleMs?: number;
}

/** One charged read batch inside a tenant's rolling quota window. */
interface SubscriberUsageBatch {
  /** Epoch ms when the batch was charged. */
  readonly at: number;
  /** Number of events the batch charged. */
  readonly count: number;
}

interface SubscriberUsage {
  readonly entries: readonly SubscriberUsageBatch[];
}

/** One in-flight delivery record tracked while an ack wait is active. */
interface SubscriberInflightEntry {
  /** Sequence number of the delivered event. */
  readonly seq: number;
  /** Epoch ms when the delivery lapses and becomes redeliverable. */
  readonly expiresAt: number;
  /** Number of times the event has been delivered. */
  readonly deliveries: number;
}

interface SubscriberInflight {
  readonly entries: readonly SubscriberInflightEntry[];
}

/** Persisted token-bucket state for one tenant. */
interface SubscriberBucket {
  /** Whole tokens currently available. */
  readonly tokens: number;
  /** Epoch ms of the last refill. */
  readonly updatedAt: number;
  /** Fractional progress in millisecond-times-rate units, below one token. */
  readonly remainder: number;
}

interface SubscriberDocument {
  readonly subscribers: Map<string, ExtensionApprovalAlarmSubscriberRecord>;
  readonly quotas: Map<string, ExtensionApprovalAlarmSubscriberQuota>;
  readonly usage: Map<string, SubscriberUsage>;
  readonly inflight: Map<string, SubscriberInflight>;
  readonly buckets: Map<string, SubscriberBucket>;
}

const REGISTRY_OPTION_KEYS: ReadonlySet<string> = new Set([
  'file',
  'now',
  'quota',
  'ackWaitMs',
  'lockTimeoutMs',
  'lockStaleMs',
]);

const QUOTA_KEYS: ReadonlySet<string> = new Set([
  'subscribers',
  'eventsPerMinute',
  'burstEvents',
]);

const DEFAULT_QUOTA: ExtensionApprovalAlarmSubscriberQuota = Object.freeze({
  subscribers: DEFAULT_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT,
  eventsPerMinute: DEFAULT_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE,
});

const INVALID_TYPES = Symbol('invalid-subscriber-types');

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isBoundedInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function emptyDocument(): SubscriberDocument {
  return {
    subscribers: new Map(),
    quotas: new Map(),
    usage: new Map(),
    inflight: new Map(),
    buckets: new Map(),
  };
}

function freezeQuota(
  subscribers: number,
  eventsPerMinute: number,
  burstEvents: number | undefined,
): ExtensionApprovalAlarmSubscriberQuota {
  return Object.freeze({
    subscribers,
    eventsPerMinute,
    ...(burstEvents === undefined ? {} : { burstEvents }),
  });
}

function subscriberKey(tenant: string, name: string): string {
  return `${tenant}/${name}`;
}

function requireTenant(value: unknown): string {
  if (typeof value !== 'string' || !TENANT_ID_PATTERN.test(value)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      'tenant must match [a-z0-9][a-z0-9-]{0,31}',
      { tenant: value },
    );
  }
  return value;
}

function requireSubscriberName(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !EXTENSION_APPROVAL_ALARM_SUBSCRIBER_NAME_PATTERN.test(value)
  ) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      'subscriber name must match [A-Za-z0-9][A-Za-z0-9._:@-]{0,127}',
      { name: value },
    );
  }
  return value;
}

function requireLimit(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_EXTENSION_APPROVAL_ALARM_REPLAY_LIMIT
  ) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `limit must be an integer in [1, ${MAX_EXTENSION_APPROVAL_ALARM_REPLAY_LIMIT}]`,
      { limit: value },
    );
  }
  return value;
}

function parseTypesFilter(value: unknown): readonly ExtensionApprovalAlarmEventType[] | null {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length === 0) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      'types must be null or a non-empty array of alarm event types',
      { types: value },
    );
  }
  const seen = new Set<string>();
  const types: ExtensionApprovalAlarmEventType[] = [];
  for (const item of value) {
    if (
      typeof item !== 'string' ||
      !(EXTENSION_APPROVAL_ALARM_EVENT_TYPES as readonly string[]).includes(item) ||
      seen.has(item)
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `types must list unique supported alarm event types, received ${JSON.stringify(item)}`,
        { type: item },
      );
    }
    seen.add(item);
    types.push(item as ExtensionApprovalAlarmEventType);
  }
  return Object.freeze(types);
}

function parseStoredTypes(
  value: unknown,
): readonly ExtensionApprovalAlarmEventType[] | null | typeof INVALID_TYPES {
  try {
    return parseTypesFilter(value);
  } catch {
    return INVALID_TYPES;
  }
}

function sameTypes(
  left: readonly ExtensionApprovalAlarmEventType[] | null,
  right: readonly ExtensionApprovalAlarmEventType[] | null,
): boolean {
  if (left === right) return true;
  if (left === null || right === null || left.length !== right.length) return false;
  return left.every((type, index) => type === right[index]);
}

/**
 * Parse the body of a subscriber declaration or update. An empty body or an
 * omitted body declares with defaults; unknown keys and malformed values
 * refuse with `E_VALIDATION_FAILED`.
 */
export function parseExtensionAlarmSubscriberDeclareBody(
  body: unknown,
): ExtensionApprovalAlarmSubscriberDeclareInput {
  const input = body === undefined ? {} : body;
  if (!isPlainObject(input)) {
    throw new NovaError('E_VALIDATION_FAILED', 'subscriber body must be an object');
  }
  for (const key of Object.keys(input)) {
    if (key !== 'types' && key !== 'cursor') {
      throw new NovaError('E_VALIDATION_FAILED', `body.${key} is not a supported field`, {
        [key]: input[key],
      });
    }
  }
  const result: {
    types?: readonly ExtensionApprovalAlarmEventType[] | null;
    cursor?: number;
  } = {};
  if (Object.hasOwn(input, 'types')) {
    result.types = parseTypesFilter(input['types']);
  }
  if (Object.hasOwn(input, 'cursor')) {
    const cursor = input['cursor'];
    if (!isNonNegativeSafeInteger(cursor)) {
      throw new NovaError('E_VALIDATION_FAILED', 'cursor must be a non-negative safe integer', {
        cursor,
      });
    }
    result.cursor = cursor;
  }
  return Object.freeze(result);
}

/**
 * Parse the body of a subscriber acknowledgment: `{ cursor, epoch? }`.
 * `epoch` binds the acknowledgment to one consumption lease; when present it
 * must be a non-negative safe integer.
 */
export function parseExtensionAlarmSubscriberAckBody(body: unknown): {
  readonly cursor: number;
  readonly epoch?: number;
} {
  if (!isPlainObject(body)) {
    throw new NovaError('E_VALIDATION_FAILED', 'acknowledgment body must be an object');
  }
  for (const key of Object.keys(body)) {
    if (key !== 'cursor' && key !== 'epoch') {
      throw new NovaError('E_VALIDATION_FAILED', `body.${key} is not a supported field`, {
        [key]: body[key],
      });
    }
  }
  const cursor = body['cursor'];
  if (!isNonNegativeSafeInteger(cursor)) {
    throw new NovaError('E_VALIDATION_FAILED', 'cursor must be a non-negative safe integer', {
      cursor,
    });
  }
  const result: { cursor: number; epoch?: number } = { cursor };
  if (Object.hasOwn(body, 'epoch')) {
    result.epoch = requireEpoch(body['epoch']);
  }
  return Object.freeze(result);
}

function requireEpoch(value: unknown): number {
  if (!isNonNegativeSafeInteger(value)) {
    throw new NovaError('E_VALIDATION_FAILED', 'epoch must be a non-negative safe integer', {
      epoch: value,
    });
  }
  return value;
}

function requireLeaseOwner(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !EXTENSION_APPROVAL_ALARM_SUBSCRIBER_LEASE_OWNER_PATTERN.test(value)
  ) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      'lease owner must match [A-Za-z0-9][A-Za-z0-9._:@-]{0,127}',
      { owner: value },
    );
  }
  return value;
}

/**
 * Parse the body of a lease claim: `{ owner, ttlMs? }`. `ttlMs` defaults to
 * `DEFAULT_EXTENSION_ALARM_SUBSCRIBER_LEASE_TTL_MS` and must fall inside
 * `[MIN_EXTENSION_ALARM_SUBSCRIBER_LEASE_TTL_MS, MAX_EXTENSION_ALARM_SUBSCRIBER_LEASE_TTL_MS]`.
 */
export function parseExtensionAlarmSubscriberLeaseBody(body: unknown): {
  readonly owner: string;
  readonly ttlMs?: number;
} {
  if (!isPlainObject(body)) {
    throw new NovaError('E_VALIDATION_FAILED', 'lease body must be an object');
  }
  for (const key of Object.keys(body)) {
    if (key !== 'owner' && key !== 'ttlMs') {
      throw new NovaError('E_VALIDATION_FAILED', `body.${key} is not a supported field`, {
        [key]: body[key],
      });
    }
  }
  const owner = requireLeaseOwner(body['owner']);
  const result: { owner: string; ttlMs?: number } = { owner };
  if (Object.hasOwn(body, 'ttlMs')) {
    const ttlMs = body['ttlMs'];
    if (
      !isBoundedInteger(
        ttlMs,
        MIN_EXTENSION_ALARM_SUBSCRIBER_LEASE_TTL_MS,
        MAX_EXTENSION_ALARM_SUBSCRIBER_LEASE_TTL_MS,
      )
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `ttlMs must be an integer in [${MIN_EXTENSION_ALARM_SUBSCRIBER_LEASE_TTL_MS}, ${MAX_EXTENSION_ALARM_SUBSCRIBER_LEASE_TTL_MS}]`,
        { ttlMs },
      );
    }
    result.ttlMs = ttlMs;
  }
  return Object.freeze(result);
}

/** Parse the `owner` query of a lease release control route. */
export function parseExtensionAlarmSubscriberLeaseOwner(url: URL): string {
  return requireLeaseOwner(url.searchParams.get('owner') ?? undefined);
}

/**
 * Parse the optional `epoch` query of a named SSE connection. When present it
 * binds automatic acknowledgments to the caller's consumption lease.
 */
export function parseExtensionAlarmSubscriberEpoch(url: URL): number | undefined {
  if (!url.searchParams.has('epoch')) return undefined;
  const raw = url.searchParams.get('epoch');
  if (raw === null || !/^\d+$/.test(raw)) {
    throw new NovaError('E_VALIDATION_FAILED', 'epoch must be a non-negative safe integer', {
      epoch: raw,
    });
  }
  return requireEpoch(Number(raw));
}

/**
 * Parse the body of a tenant quota override:
 * `{ subscribers?, eventsPerMinute?, burstEvents? }`. `burstEvents` accepts a
 * bucket capacity inside `[MIN_EXTENSION_ALARM_SUBSCRIBER_BURST_EVENTS,
 * MAX_EXTENSION_ALARM_SUBSCRIBER_BURST_EVENTS]` or `null` to return to the
 * rolling window.
 */
export function parseExtensionAlarmSubscriberQuotaBody(
  body: unknown,
): ExtensionApprovalAlarmSubscriberQuotaInput {
  if (!isPlainObject(body)) {
    throw new NovaError('E_VALIDATION_FAILED', 'quota body must be an object');
  }
  for (const key of Object.keys(body)) {
    if (!QUOTA_KEYS.has(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `body.${key} is not a supported field`, {
        [key]: body[key],
      });
    }
  }
  if (
    !Object.hasOwn(body, 'subscribers') &&
    !Object.hasOwn(body, 'eventsPerMinute') &&
    !Object.hasOwn(body, 'burstEvents')
  ) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      'quota body must name subscribers, eventsPerMinute or burstEvents',
    );
  }
  const result: {
    subscribers?: number;
    eventsPerMinute?: number;
    burstEvents?: number | null;
  } = {};
  if (Object.hasOwn(body, 'subscribers')) {
    const subscribers = body['subscribers'];
    if (
      !isBoundedInteger(
        subscribers,
        MIN_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT,
        MAX_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT,
      )
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `subscribers must be an integer in [${MIN_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT}, ${MAX_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT}]`,
        { subscribers },
      );
    }
    result.subscribers = subscribers;
  }
  if (Object.hasOwn(body, 'eventsPerMinute')) {
    const eventsPerMinute = body['eventsPerMinute'];
    if (
      !isBoundedInteger(
        eventsPerMinute,
        MIN_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE,
        MAX_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE,
      )
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `eventsPerMinute must be an integer in [${MIN_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE}, ${MAX_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE}]`,
        { eventsPerMinute },
      );
    }
    result.eventsPerMinute = eventsPerMinute;
  }
  if (Object.hasOwn(body, 'burstEvents')) {
    const burstEvents = body['burstEvents'];
    if (burstEvents !== null) {
      if (
        !isBoundedInteger(
          burstEvents,
          MIN_EXTENSION_ALARM_SUBSCRIBER_BURST_EVENTS,
          MAX_EXTENSION_ALARM_SUBSCRIBER_BURST_EVENTS,
        )
      ) {
        throw new NovaError(
          'E_VALIDATION_FAILED',
          `burstEvents must be null or an integer in [${MIN_EXTENSION_ALARM_SUBSCRIBER_BURST_EVENTS}, ${MAX_EXTENSION_ALARM_SUBSCRIBER_BURST_EVENTS}]`,
          { burstEvents },
        );
      }
    }
    result.burstEvents = burstEvents;
  }
  return Object.freeze(result);
}

/**
 * Parse the optional `limit` query of a subscriber event page. An absent value
 * uses `DEFAULT_EXTENSION_APPROVAL_ALARM_REPLAY_LIMIT`; anything outside
 * `[1, MAX_EXTENSION_APPROVAL_ALARM_REPLAY_LIMIT]` refuses with
 * `E_VALIDATION_FAILED`.
 */
export function parseExtensionAlarmSubscriberLimit(url: URL): number {
  const raw = url.searchParams.get('limit');
  if (raw === null) return DEFAULT_EXTENSION_APPROVAL_ALARM_REPLAY_LIMIT;
  if (!/^\d+$/.test(raw)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `limit must be an integer in [1, ${MAX_EXTENSION_APPROVAL_ALARM_REPLAY_LIMIT}]`,
      { limit: raw },
    );
  }
  return requireLimit(Number(raw));
}

function parseConfigQuota(value: unknown): ExtensionApprovalAlarmSubscriberQuota {
  if (!isPlainObject(value)) {
    throw new ConfigError('extensionApprovalAlarmSubscriberRegistry.quota', 'must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!QUOTA_KEYS.has(key)) {
      throw new ConfigError(
        `extensionApprovalAlarmSubscriberRegistry.quota.${key}`,
        'is not a supported field',
      );
    }
  }
  const subscribers = value['subscribers'];
  const eventsPerMinute = value['eventsPerMinute'];
  const burstEvents = value['burstEvents'];
  return freezeQuota(
    subscribers === undefined
      ? DEFAULT_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT
      : requireConfigBound(
          subscribers,
          'extensionApprovalAlarmSubscriberRegistry.quota.subscribers',
          MIN_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT,
          MAX_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT,
        ),
    eventsPerMinute === undefined
      ? DEFAULT_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE
      : requireConfigBound(
          eventsPerMinute,
          'extensionApprovalAlarmSubscriberRegistry.quota.eventsPerMinute',
          MIN_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE,
          MAX_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE,
        ),
    burstEvents === undefined
      ? undefined
      : requireConfigBound(
          burstEvents,
          'extensionApprovalAlarmSubscriberRegistry.quota.burstEvents',
          MIN_EXTENSION_ALARM_SUBSCRIBER_BURST_EVENTS,
          MAX_EXTENSION_ALARM_SUBSCRIBER_BURST_EVENTS,
        ),
  );
}

function requireConfigBound(value: unknown, path: string, min: number, max: number): number {
  if (!isBoundedInteger(value, min, max)) {
    throw new ConfigError(path, `must be an integer in [${min}, ${max}]`);
  }
  return value;
}

function parseStoredSubscriber(
  value: unknown,
  leaseLess: boolean,
): ExtensionApprovalAlarmSubscriberRecord | null {
  if (!isPlainObject(value)) return null;
  const tenant = value['tenant'];
  const name = value['name'];
  const cursor = value['cursor'];
  const createdAt = value['createdAt'];
  const updatedAt = value['updatedAt'];
  const types = parseStoredTypes(value['types']);
  if (
    types === INVALID_TYPES ||
    typeof tenant !== 'string' ||
    !TENANT_ID_PATTERN.test(tenant) ||
    typeof name !== 'string' ||
    !EXTENSION_APPROVAL_ALARM_SUBSCRIBER_NAME_PATTERN.test(name) ||
    !isNonNegativeSafeInteger(cursor) ||
    !isNonNegativeSafeInteger(createdAt) ||
    !isNonNegativeSafeInteger(updatedAt)
  ) {
    return null;
  }
  let lease: ExtensionApprovalAlarmSubscriberRecord['lease'] = null;
  let leaseEpoch = 0;
  if (!leaseLess) {
    const rawLease = value['lease'];
    const rawEpoch = value['leaseEpoch'];
    if (!isNonNegativeSafeInteger(rawEpoch)) return null;
    leaseEpoch = rawEpoch;
    if (rawLease !== null) {
      if (!isPlainObject(rawLease)) return null;
      const owner = rawLease['owner'];
      const expiresAt = rawLease['expiresAt'];
      if (
        typeof owner !== 'string' ||
        !EXTENSION_APPROVAL_ALARM_SUBSCRIBER_LEASE_OWNER_PATTERN.test(owner) ||
        !isNonNegativeSafeInteger(expiresAt)
      ) {
        return null;
      }
      lease = Object.freeze({ owner, expiresAt });
    }
  }
  return Object.freeze({
    tenant,
    name,
    cursor,
    types,
    createdAt,
    updatedAt,
    lease,
    leaseEpoch,
  });
}

function parseStoredQuota(value: unknown): ExtensionApprovalAlarmSubscriberQuota | null {
  if (!isPlainObject(value)) return null;
  const subscribers = value['subscribers'];
  const eventsPerMinute = value['eventsPerMinute'];
  if (
    !isBoundedInteger(
      subscribers,
      MIN_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT,
      MAX_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT,
    ) ||
    !isBoundedInteger(
      eventsPerMinute,
      MIN_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE,
      MAX_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE,
    )
  ) {
    return null;
  }
  const burstEvents = value['burstEvents'];
  if (
    burstEvents !== undefined &&
    !isBoundedInteger(
      burstEvents,
      MIN_EXTENSION_ALARM_SUBSCRIBER_BURST_EVENTS,
      MAX_EXTENSION_ALARM_SUBSCRIBER_BURST_EVENTS,
    )
  ) {
    return null;
  }
  return freezeQuota(subscribers, eventsPerMinute, burstEvents);
}

function parseStoredUsage(value: unknown, fixedWindow: boolean): SubscriberUsage | null {
  if (!isPlainObject(value)) return null;
  if (fixedWindow) {
    const windowStart = value['windowStart'];
    const events = value['events'];
    if (!isNonNegativeSafeInteger(windowStart) || !isNonNegativeSafeInteger(events)) {
      return null;
    }
    return Object.freeze({
      entries:
        events === 0
          ? Object.freeze([])
          : Object.freeze([Object.freeze({ at: windowStart, count: events })]),
    });
  }
  const entries = value['entries'];
  if (
    !Array.isArray(entries) ||
    entries.length > MAX_EXTENSION_ALARM_SUBSCRIBER_USAGE_BATCHES
  ) {
    return null;
  }
  const batches: SubscriberUsageBatch[] = [];
  for (const entry of entries) {
    if (!isPlainObject(entry)) return null;
    const at = entry['at'];
    const count = entry['count'];
    if (!isNonNegativeSafeInteger(at) || !isNonNegativeSafeInteger(count) || count === 0) {
      return null;
    }
    batches.push(Object.freeze({ at, count }));
  }
  return Object.freeze({ entries: Object.freeze(batches) });
}

function parseStoredInflight(
  value: unknown,
  subscribers: Map<string, ExtensionApprovalAlarmSubscriberRecord>,
): Map<string, SubscriberInflight> | null {
  if (!isPlainObject(value)) return null;
  const map = new Map<string, SubscriberInflight>();
  for (const [key, raw] of Object.entries(value)) {
    const subscriber = subscribers.get(key);
    if (subscriber === undefined || !isPlainObject(raw)) return null;
    const rawEntries = raw['entries'];
    if (
      !Array.isArray(rawEntries) ||
      rawEntries.length > MAX_EXTENSION_ALARM_SUBSCRIBER_INFLIGHT
    ) {
      return null;
    }
    const entries: SubscriberInflightEntry[] = [];
    let previousSeq = subscriber.cursor;
    for (const item of rawEntries) {
      if (!isPlainObject(item)) return null;
      const seq = item['seq'];
      const expiresAt = item['expiresAt'];
      const deliveries = item['deliveries'];
      if (
        !isNonNegativeSafeInteger(seq) ||
        seq <= previousSeq ||
        !isNonNegativeSafeInteger(expiresAt) ||
        !isBoundedInteger(deliveries, 1, Number.MAX_SAFE_INTEGER)
      ) {
        return null;
      }
      entries.push(Object.freeze({ seq, expiresAt, deliveries }));
      previousSeq = seq;
    }
    if (entries.length > 0) {
      map.set(key, Object.freeze({ entries: Object.freeze(entries) }));
    }
  }
  return map;
}

function parseStoredBucket(value: unknown): SubscriberBucket | null {
  if (!isPlainObject(value)) return null;
  const tokens = value['tokens'];
  const updatedAt = value['updatedAt'];
  const remainder = value['remainder'];
  if (
    !isBoundedInteger(tokens, 0, MAX_EXTENSION_ALARM_SUBSCRIBER_BURST_EVENTS) ||
    !isNonNegativeSafeInteger(updatedAt) ||
    !isBoundedInteger(remainder, 0, EXTENSION_ALARM_SUBSCRIBER_QUOTA_WINDOW_MS - 1)
  ) {
    return null;
  }
  return Object.freeze({ tokens, updatedAt, remainder });
}

function refillSubscriberBucket(
  bucket: SubscriberBucket,
  now: number,
  capacity: number,
  rate: number,
): SubscriberBucket {
  const elapsed = Math.max(0, now - bucket.updatedAt);
  const fullMs = Math.ceil((capacity * EXTENSION_ALARM_SUBSCRIBER_QUOTA_WINDOW_MS) / rate);
  if (elapsed >= fullMs) {
    return Object.freeze({
      tokens: capacity,
      updatedAt: now,
      remainder: 0,
    });
  }
  const numerator = elapsed * rate + bucket.remainder;
  const gained = Math.floor(numerator / EXTENSION_ALARM_SUBSCRIBER_QUOTA_WINDOW_MS);
  const tokens = Math.min(capacity, bucket.tokens + gained);
  return Object.freeze({
    tokens,
    updatedAt: now,
    remainder: tokens === capacity ? 0 : numerator % EXTENSION_ALARM_SUBSCRIBER_QUOTA_WINDOW_MS,
  });
}

function parseStoredBuckets(value: unknown): Map<string, SubscriberBucket> | null {
  if (!isPlainObject(value)) return null;
  const map = new Map<string, SubscriberBucket>();
  for (const [tenant, raw] of Object.entries(value)) {
    const bucket = parseStoredBucket(raw);
    if (!TENANT_ID_PATTERN.test(tenant) || bucket === null) return null;
    map.set(tenant, bucket);
  }
  return map;
}

function readSubscriberFile(file: string): SubscriberDocument {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyDocument();
    throw new NovaError(
      'E_EXTENSION_ALARM_SUBSCRIBER_FAILED',
      `extension alarm subscriber registry ${file} could not be read`,
      { file },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new NovaError(
      'E_EXTENSION_ALARM_SUBSCRIBER_CORRUPT',
      `extension alarm subscriber registry ${file} is not valid JSON`,
      { file },
    );
  }
  if (
    !isPlainObject(parsed) ||
    !Array.isArray(parsed['subscribers']) ||
    !isPlainObject(parsed['quotas']) ||
    !isPlainObject(parsed['usage'])
  ) {
    throw new NovaError(
      'E_EXTENSION_ALARM_SUBSCRIBER_CORRUPT',
      `extension alarm subscriber registry ${file} is not a registry document`,
      { file },
    );
  }
  const schema = parsed['schema'];
  if (schema !== 1 && schema !== 2 && schema !== EXTENSION_APPROVAL_ALARM_SUBSCRIBERS_SCHEMA) {
    throw new NovaError(
      'E_EXTENSION_ALARM_SUBSCRIBER_CORRUPT',
      `extension alarm subscriber registry ${file} does not match a supported schema`,
      { file },
    );
  }
  const leaseLess = schema === 1;
  const fixedWindow = schema === 1;
  const document = emptyDocument();
  for (const entry of parsed['subscribers']) {
    const record = parseStoredSubscriber(entry, leaseLess);
    if (record === null) {
      throw new NovaError(
        'E_EXTENSION_ALARM_SUBSCRIBER_CORRUPT',
        `extension alarm subscriber registry ${file} holds an invalid subscriber`,
        { file },
      );
    }
    const key = subscriberKey(record.tenant, record.name);
    if (document.subscribers.has(key)) {
      throw new NovaError(
        'E_EXTENSION_ALARM_SUBSCRIBER_CORRUPT',
        `extension alarm subscriber registry ${file} repeats subscriber ${key}`,
        { file, subscriber: key },
      );
    }
    document.subscribers.set(key, record);
  }
  for (const [tenant, value] of Object.entries(parsed['quotas'])) {
    const quota = parseStoredQuota(value);
    if (!TENANT_ID_PATTERN.test(tenant) || quota === null) {
      throw new NovaError(
        'E_EXTENSION_ALARM_SUBSCRIBER_CORRUPT',
        `extension alarm subscriber registry ${file} holds an invalid quota override`,
        { file, tenant },
      );
    }
    document.quotas.set(tenant, quota);
  }
  for (const [tenant, value] of Object.entries(parsed['usage'])) {
    const usage = parseStoredUsage(value, fixedWindow);
    if (!TENANT_ID_PATTERN.test(tenant) || usage === null) {
      throw new NovaError(
        'E_EXTENSION_ALARM_SUBSCRIBER_CORRUPT',
        `extension alarm subscriber registry ${file} holds an invalid quota window`,
        { file, tenant },
      );
    }
    if (fixedWindow && usage.entries.length === 0) continue;
    document.usage.set(tenant, usage);
  }
  if (schema === EXTENSION_APPROVAL_ALARM_SUBSCRIBERS_SCHEMA) {
    const inflight = parseStoredInflight(parsed['inflight'], document.subscribers);
    if (inflight === null) {
      throw new NovaError(
        'E_EXTENSION_ALARM_SUBSCRIBER_CORRUPT',
        `extension alarm subscriber registry ${file} holds invalid in-flight deliveries`,
        { file },
      );
    }
    const buckets = parseStoredBuckets(parsed['buckets']);
    if (buckets === null) {
      throw new NovaError(
        'E_EXTENSION_ALARM_SUBSCRIBER_CORRUPT',
        `extension alarm subscriber registry ${file} holds invalid token buckets`,
        { file },
      );
    }
    for (const [key, entries] of inflight) document.inflight.set(key, entries);
    for (const [tenant, bucket] of buckets) document.buckets.set(tenant, bucket);
  }
  return document;
}

function serializeSubscriber(record: ExtensionApprovalAlarmSubscriberRecord): object {
  return {
    tenant: record.tenant,
    name: record.name,
    cursor: record.cursor,
    types: record.types === null ? null : [...record.types],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    lease:
      record.lease === null
        ? null
        : { owner: record.lease.owner, expiresAt: record.lease.expiresAt },
    leaseEpoch: record.leaseEpoch,
  };
}

function writeSubscriberFile(file: string, document: SubscriberDocument): void {
  const temporary = `${file}.tmp-${process.pid}`;
  const subscribers = [...document.subscribers.keys()]
    .sort()
    .map((key) => serializeSubscriber(document.subscribers.get(key)!));
  const quotas: Record<string, ExtensionApprovalAlarmSubscriberQuota> = {};
  for (const tenant of [...document.quotas.keys()].sort()) {
    quotas[tenant] = document.quotas.get(tenant)!;
  }
  const usage: Record<string, SubscriberUsage> = {};
  for (const tenant of [...document.usage.keys()].sort()) {
    usage[tenant] = document.usage.get(tenant)!;
  }
  const inflight: Record<string, SubscriberInflight> = {};
  for (const key of [...document.inflight.keys()].sort()) {
    inflight[key] = document.inflight.get(key)!;
  }
  const buckets: Record<string, SubscriberBucket> = {};
  for (const tenant of [...document.buckets.keys()].sort()) {
    buckets[tenant] = document.buckets.get(tenant)!;
  }
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(
      temporary,
      `${JSON.stringify({
        schema: EXTENSION_APPROVAL_ALARM_SUBSCRIBERS_SCHEMA,
        subscribers,
        quotas,
        usage,
        inflight,
        buckets,
      })}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );
    renameSync(temporary, file);
  } catch {
    try {
      unlinkSync(temporary);
    } catch {
      // The temporary file was never created, was already moved or is not removable.
    }
    throw new NovaError(
      'E_EXTENSION_ALARM_SUBSCRIBER_FAILED',
      `extension alarm subscriber registry ${file} could not be written`,
      { file },
    );
  }
}

/**
 * Named alarm subscribers with durable cursors and per-tenant quotas.
 *
 * In-memory when constructed without `file`; otherwise every public operation
 * reloads the document and every mutation holds the shared ledger lock from
 * reload through atomic write-back so concurrent processes never lose an
 * acknowledgment or quota override.
 */
export class ExtensionApprovalAlarmSubscriberRegistry {
  readonly #file: string | null;
  readonly #now: () => number;
  readonly #defaultQuota: ExtensionApprovalAlarmSubscriberQuota;
  readonly #ackWaitMs: number | null;
  readonly #lockTimeoutMs: number;
  readonly #lockStaleMs: number;
  #document: SubscriberDocument = emptyDocument();

  constructor(options: ExtensionApprovalAlarmSubscriberRegistryOptions = {}) {
    if (!isPlainObject(options)) {
      throw new ConfigError('extensionApprovalAlarmSubscriberRegistry', 'must be an object');
    }
    for (const key of Object.keys(options)) {
      if (!REGISTRY_OPTION_KEYS.has(key)) {
        throw new ConfigError(
          `extensionApprovalAlarmSubscriberRegistry.${key}`,
          'is not a supported field',
        );
      }
    }
    const file = options.file;
    if (file !== undefined && (typeof file !== 'string' || file.length === 0)) {
      throw new ConfigError(
        'extensionApprovalAlarmSubscriberRegistry.file',
        'must be a non-empty string',
      );
    }
    this.#file = file ?? null;
    const now = options.now;
    if (now !== undefined && typeof now !== 'function') {
      throw new ConfigError('extensionApprovalAlarmSubscriberRegistry.now', 'must be a function');
    }
    this.#now = (now as (() => number) | undefined) ?? Date.now;
    this.#defaultQuota =
      options.quota === undefined ? DEFAULT_QUOTA : parseConfigQuota(options.quota);
    const ackWaitMs = options.ackWaitMs;
    this.#ackWaitMs =
      ackWaitMs === undefined
        ? null
        : requireConfigBound(
            ackWaitMs,
            'extensionApprovalAlarmSubscriberRegistry.ackWaitMs',
            MIN_EXTENSION_ALARM_SUBSCRIBER_ACK_WAIT_MS,
            MAX_EXTENSION_ALARM_SUBSCRIBER_ACK_WAIT_MS,
          );
    this.#lockTimeoutMs = parseExtensionLedgerLockBudget(
      options.lockTimeoutMs,
      'extensionApprovalAlarmSubscriberRegistry.lockTimeoutMs',
      DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
      MAX_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
    );
    this.#lockStaleMs = parseExtensionLedgerLockBudget(
      options.lockStaleMs,
      'extensionApprovalAlarmSubscriberRegistry.lockStaleMs',
      DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS,
      MAX_EXTENSION_LEDGER_LOCK_STALE_MS,
    );
    if (this.#file !== null) this.#document = readSubscriberFile(this.#file);
  }

  /** Path of the durable registry document, or `null` when memory-only. */
  get file(): string | null {
    return this.#file;
  }

  /** Default per-tenant limits applied before any per-tenant override. */
  get defaultQuota(): ExtensionApprovalAlarmSubscriberQuota {
    return this.#defaultQuota;
  }

  /** Configured ack wait in milliseconds, or `null` when reads stay stateless peeks. */
  get ackWaitMs(): number | null {
    return this.#ackWaitMs;
  }

  /** Named subscribers ordered by tenant then name, optionally narrowed to one tenant. */
  list(tenant?: string): readonly ExtensionApprovalAlarmSubscriberRecord[] {
    const tenantId = tenant === undefined ? undefined : requireTenant(tenant);
    this.#reload();
    const all = [...this.#document.subscribers.entries()]
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(([, record]) => record);
    return Object.freeze(
      tenantId === undefined ? all : all.filter((record) => record.tenant === tenantId),
    );
  }

  /** One subscriber by tenant and name, or `null` when it is unknown. */
  get(tenant: string, name: string): ExtensionApprovalAlarmSubscriberRecord | null {
    const tenantId = requireTenant(tenant);
    const nameId = requireSubscriberName(name);
    this.#reload();
    return this.#document.subscribers.get(subscriberKey(tenantId, nameId)) ?? null;
  }

  /**
   * Declare a new subscriber or update an existing one's type filter. A new
   * subscriber starts at the supplied cursor or at `latestSeq`; it refuses
   * with `E_QUOTA_EXCEEDED` when the tenant already holds its subscriber
   * limit. An existing subscriber keeps its cursor unless the supplied cursor
   * equals it; moving it in either direction requires `ack`. Declaring the
   * same filter is idempotent and leaves `updatedAt` untouched.
   */
  declare(
    tenant: string,
    name: string,
    body: unknown,
    latestSeq: number,
  ): ExtensionApprovalAlarmSubscriberRecord {
    const tenantId = requireTenant(tenant);
    const nameId = requireSubscriberName(name);
    const input = parseExtensionAlarmSubscriberDeclareBody(body);
    if (input.cursor !== undefined && input.cursor > latestSeq) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'subscriber cursor must not be ahead of the alarm stream',
        { cursor: input.cursor, latestSeq },
      );
    }
    return this.#mutate(() => {
      const key = subscriberKey(tenantId, nameId);
      const existing = this.#document.subscribers.get(key);
      if (existing === undefined) {
        const current = this.#countForTenant(tenantId);
        const quota = this.#quotaFor(tenantId);
        if (current >= quota.subscribers) {
          throw new NovaError(
            'E_QUOTA_EXCEEDED',
            `tenant ${tenantId} alarm subscriber quota exceeded`,
            {
              tenant: tenantId,
              scope: 'extensionAlarmSubscribers',
              limit: quota.subscribers,
              current,
            },
          );
        }
        const at = this.#now();
        const record: ExtensionApprovalAlarmSubscriberRecord = Object.freeze({
          tenant: tenantId,
          name: nameId,
          cursor: input.cursor ?? latestSeq,
          types: input.types === undefined ? null : input.types,
          createdAt: at,
          updatedAt: at,
          lease: null,
          leaseEpoch: 0,
        });
        this.#document.subscribers.set(key, record);
        this.#write();
        return record;
      }
      if (input.cursor !== undefined && input.cursor !== existing.cursor) {
        throw new NovaError(
          'E_VALIDATION_FAILED',
          'subscriber cursor can only advance through ack',
          { tenant: tenantId, name: nameId, cursor: input.cursor, current: existing.cursor },
        );
      }
      const types = input.types === undefined ? existing.types : input.types;
      if (sameTypes(existing.types, types)) return existing;
      const updated: ExtensionApprovalAlarmSubscriberRecord = Object.freeze({
        ...existing,
        types,
        updatedAt: this.#now(),
      });
      this.#document.subscribers.set(key, updated);
      this.#document.inflight.delete(key);
      this.#write();
      return updated;
    });
  }

  /**
   * Read one filtered, cursor-bounded page for a subscriber without moving
   * its cursor. Every returned event charges the tenant's event quota; a page
   * that would exhaust the quota refuses with `E_QUOTA_EXCEEDED` and charges
   * nothing. With `ackWaitMs` configured, returned events stay hidden from
   * later pages until acknowledged or until their ack wait lapses; lapsed
   * events are redelivered and counted in `redelivered`.
   */
  read(
    tenant: string,
    name: string,
    limit: number,
    stream: ExtensionApprovalAlarmStream,
  ): ExtensionApprovalAlarmSubscriberPage {
    const tenantId = requireTenant(tenant);
    const nameId = requireSubscriberName(name);
    const pageLimit = requireLimit(limit);
    return this.#mutate(() => {
      const key = subscriberKey(tenantId, nameId);
      const record = this.#document.subscribers.get(key);
      if (record === undefined) {
        throw new NovaError(
          'E_NOT_FOUND',
          `extension alarm subscriber ${tenantId}/${nameId} is not known`,
          { tenant: tenantId, name: nameId },
        );
      }
      const retained = stream.replay(record.cursor);
      const accepted =
        record.types === null
          ? retained
          : retained.filter((event) => record.types!.includes(event.type));
      const now = this.#now();
      const ackWaitMs = this.#ackWaitMs;
      let events: readonly ExtensionApprovalAlarmEvent[];
      let redelivered = 0;
      let hidden = 0;
      let nextInflight: readonly SubscriberInflightEntry[] | null = null;
      if (ackWaitMs === null) {
        events = Object.freeze(accepted.slice(0, pageLimit));
      } else {
        const acceptedSeqs = new Set(accepted.map((event) => event.seq));
        const tracked = new Map<number, SubscriberInflightEntry>();
        for (const entry of this.#document.inflight.get(key)?.entries ?? []) {
          if (entry.seq > record.cursor && acceptedSeqs.has(entry.seq)) {
            tracked.set(entry.seq, entry);
          }
        }
        const liveSeqs = new Set<number>();
        for (const entry of tracked.values()) {
          if (entry.expiresAt > now) {
            liveSeqs.add(entry.seq);
            hidden += 1;
          }
        }
        const visible = accepted.filter((event) => !liveSeqs.has(event.seq));
        events = Object.freeze(visible.slice(0, pageLimit));
        for (const event of events) {
          const previous = tracked.get(event.seq);
          if (previous !== undefined) redelivered += 1;
          tracked.set(
            event.seq,
            Object.freeze({
              seq: event.seq,
              expiresAt: now + ackWaitMs,
              deliveries: previous === undefined ? 1 : previous.deliveries + 1,
            }),
          );
        }
        nextInflight = Object.freeze(
          [...tracked.values()].sort((left, right) => left.seq - right.seq),
        );
      }
      if (events.length > 0) {
        const quota = this.#quotaFor(tenantId);
        const capacity = quota.burstEvents;
        if (capacity === undefined) {
          this.#chargeWindow(tenantId, quota, events.length, now);
        } else {
          const bucket = this.#reserveBucket(
            tenantId,
            capacity,
            quota.eventsPerMinute,
            events.length,
            now,
          );
          this.#document.buckets.set(tenantId, bucket);
          this.#document.usage.delete(tenantId);
        }
        if (nextInflight !== null) {
          this.#document.inflight.set(key, Object.freeze({ entries: nextInflight }));
        }
        this.#write();
      }
      const last = events.length === 0 ? record.cursor : events[events.length - 1]!.seq;
      const pending = accepted.length - hidden;
      return Object.freeze({
        subscriber: record,
        events,
        count: events.length,
        cursor: record.cursor,
        nextAfter: last,
        earliestSeq: stream.oldestSeq,
        latestSeq: stream.latestSeq,
        pending,
        more: pending > events.length,
        redelivered,
        inflight: hidden,
      });
    });
  }

  /**
   * Advance a subscriber cursor from an acknowledgment body `{ cursor, epoch? }`.
   * Cursors are non-negative, never move backwards and never pass
   * `latestSeq`; acknowledging the current cursor is idempotent. While another
   * consumer holds a live lease the acknowledgment must present its epoch, and
   * an epoch that no longer matches the record is fenced.
   */
  ack(
    tenant: string,
    name: string,
    body: unknown,
    latestSeq: number,
  ): ExtensionApprovalAlarmSubscriberRecord {
    const tenantId = requireTenant(tenant);
    const nameId = requireSubscriberName(name);
    const { cursor, epoch } = parseExtensionAlarmSubscriberAckBody(body);
    if (cursor > latestSeq) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'subscriber cursor must not be ahead of the alarm stream',
        { cursor, latestSeq },
      );
    }
    return this.#mutate(() => {
      const key = subscriberKey(tenantId, nameId);
      const record = this.#document.subscribers.get(key);
      if (record === undefined) {
        throw new NovaError(
          'E_NOT_FOUND',
          `extension alarm subscriber ${tenantId}/${nameId} is not known`,
          { tenant: tenantId, name: nameId },
        );
      }
      const lease = record.lease;
      if (epoch === undefined) {
        if (lease !== null && this.#now() < lease.expiresAt) {
          throw new NovaError(
            'E_EXTENSION_ALARM_SUBSCRIBER_LEASE_HELD',
            `extension alarm subscriber ${tenantId}/${nameId} is leased by ${lease.owner}`,
            {
              tenant: tenantId,
              name: nameId,
              owner: lease.owner,
              expiresAt: lease.expiresAt,
              epoch: record.leaseEpoch,
            },
          );
        }
      } else if (epoch !== record.leaseEpoch) {
        throw new NovaError(
          'E_EXTENSION_ALARM_SUBSCRIBER_LEASE_HELD',
          `extension alarm subscriber ${tenantId}/${nameId} lease epoch is ${record.leaseEpoch}`,
          { tenant: tenantId, name: nameId, epoch, current: record.leaseEpoch },
        );
      }
      if (cursor < record.cursor) {
        throw new NovaError(
          'E_VALIDATION_FAILED',
          'subscriber cursor must not move backwards',
          { tenant: tenantId, name: nameId, cursor, current: record.cursor },
        );
      }
      if (cursor === record.cursor) return record;
      const updated: ExtensionApprovalAlarmSubscriberRecord = Object.freeze({
        ...record,
        cursor,
        updatedAt: this.#now(),
      });
      this.#document.subscribers.set(key, updated);
      const inflight = this.#document.inflight.get(key);
      if (inflight !== undefined) {
        const remaining = inflight.entries.filter((entry) => entry.seq > cursor);
        if (remaining.length === 0) this.#document.inflight.delete(key);
        else this.#document.inflight.set(key, Object.freeze({ entries: Object.freeze(remaining) }));
      }
      this.#write();
      return updated;
    });
  }

  /**
   * Claim or renew the consumption lease of one named subscriber from a body
   * `{ owner, ttlMs? }`. An unclaimed subscriber, or one whose stored lease
   * lapsed, grants a fresh lease and advances the fencing epoch; the current
   * holder renews without changing the epoch; any other owner refuses with
   * `E_EXTENSION_ALARM_SUBSCRIBER_LEASE_HELD` until the lease lapses or is
   * released. Renewal never shortens a longer remaining lease.
   */
  claim(
    tenant: string,
    name: string,
    body: unknown,
  ): ExtensionApprovalAlarmSubscriberLeaseResult {
    const tenantId = requireTenant(tenant);
    const nameId = requireSubscriberName(name);
    const input = parseExtensionAlarmSubscriberLeaseBody(body);
    const ttlMs = input.ttlMs ?? DEFAULT_EXTENSION_ALARM_SUBSCRIBER_LEASE_TTL_MS;
    return this.#mutate(() => {
      const key = subscriberKey(tenantId, nameId);
      const record = this.#document.subscribers.get(key);
      if (record === undefined) {
        throw new NovaError(
          'E_NOT_FOUND',
          `extension alarm subscriber ${tenantId}/${nameId} is not known`,
          { tenant: tenantId, name: nameId },
        );
      }
      const now = this.#now();
      const lease = record.lease;
      if (lease !== null && now < lease.expiresAt) {
        if (lease.owner !== input.owner) {
          throw new NovaError(
            'E_EXTENSION_ALARM_SUBSCRIBER_LEASE_HELD',
            `extension alarm subscriber ${tenantId}/${nameId} is leased by ${lease.owner}`,
            {
              tenant: tenantId,
              name: nameId,
              owner: lease.owner,
              expiresAt: lease.expiresAt,
              epoch: record.leaseEpoch,
            },
          );
        }
        const expiresAt = Math.max(lease.expiresAt, now + ttlMs);
        if (expiresAt === lease.expiresAt) {
          return Object.freeze({
            subscriber: record,
            lease: Object.freeze({
              owner: lease.owner,
              expiresAt: lease.expiresAt,
              epoch: record.leaseEpoch,
            }),
          });
        }
        const renewed: ExtensionApprovalAlarmSubscriberRecord = Object.freeze({
          ...record,
          lease: Object.freeze({ owner: lease.owner, expiresAt }),
        });
        this.#document.subscribers.set(key, renewed);
        this.#write();
        return Object.freeze({
          subscriber: renewed,
          lease: Object.freeze({ owner: lease.owner, expiresAt, epoch: record.leaseEpoch }),
        });
      }
      const leaseEpoch = record.leaseEpoch + 1;
      const expiresAt = now + ttlMs;
      const claimed: ExtensionApprovalAlarmSubscriberRecord = Object.freeze({
        ...record,
        lease: Object.freeze({ owner: input.owner, expiresAt }),
        leaseEpoch,
      });
      this.#document.subscribers.set(key, claimed);
      this.#document.inflight.delete(key);
      this.#write();
      return Object.freeze({
        subscriber: claimed,
        lease: Object.freeze({ owner: input.owner, expiresAt, epoch: leaseEpoch }),
      });
    });
  }

  /**
   * Release the consumption lease of one named subscriber when `owner` holds
   * it. Releasing a live lease clears it and advances the fencing epoch so
   * acknowledgments carrying the old epoch are refused. Releasing an expired
   * lease held by `owner` clears it too; an unclaimed subscriber or a lapsed
   * lease held by someone else is left untouched and answered as-is.
   */
  release(tenant: string, name: string, owner: string): ExtensionApprovalAlarmSubscriberRecord {
    const tenantId = requireTenant(tenant);
    const nameId = requireSubscriberName(name);
    const ownerId = requireLeaseOwner(owner);
    return this.#mutate(() => {
      const key = subscriberKey(tenantId, nameId);
      const record = this.#document.subscribers.get(key);
      if (record === undefined) {
        throw new NovaError(
          'E_NOT_FOUND',
          `extension alarm subscriber ${tenantId}/${nameId} is not known`,
          { tenant: tenantId, name: nameId },
        );
      }
      const lease = record.lease;
      if (lease === null) return record;
      const live = this.#now() < lease.expiresAt;
      if (live && lease.owner !== ownerId) {
        throw new NovaError(
          'E_EXTENSION_ALARM_SUBSCRIBER_LEASE_HELD',
          `extension alarm subscriber ${tenantId}/${nameId} is leased by ${lease.owner}`,
          {
            tenant: tenantId,
            name: nameId,
            owner: lease.owner,
            expiresAt: lease.expiresAt,
            epoch: record.leaseEpoch,
          },
        );
      }
      if (lease.owner !== ownerId) return record;
      const released: ExtensionApprovalAlarmSubscriberRecord = Object.freeze({
        ...record,
        lease: null,
        leaseEpoch: record.leaseEpoch + 1,
      });
      this.#document.subscribers.set(key, released);
      this.#document.inflight.delete(key);
      this.#write();
      return released;
    });
  }

  /** Remove one named subscriber; removing an unknown name is a no-op. */
  remove(tenant: string, name: string): ExtensionApprovalAlarmSubscriberRemoveResult {
    const tenantId = requireTenant(tenant);
    const nameId = requireSubscriberName(name);
    return this.#mutate(() => {
      const key = subscriberKey(tenantId, nameId);
      const removed = this.#document.subscribers.delete(key);
      if (removed) {
        this.#document.inflight.delete(key);
        this.#write();
      }
      return Object.freeze({ removed });
    });
  }

  /** Effective quota, subscriber count and active window usage for one tenant. */
  quotaStatus(tenant: string): ExtensionApprovalAlarmSubscriberQuotaStatus {
    const tenantId = requireTenant(tenant);
    this.#reload();
    return this.#quotaStatusOf(tenantId);
  }

  /**
   * Effective quota and active window usage for every tenant holding
   * subscribers, a quota override or usage batches, ordered by tenant.
   */
  quotaStatuses(): readonly ExtensionApprovalAlarmSubscriberQuotaStatus[] {
    this.#reload();
    const tenants = new Set<string>();
    for (const record of this.#document.subscribers.values()) tenants.add(record.tenant);
    for (const tenant of this.#document.quotas.keys()) tenants.add(tenant);
    for (const tenant of this.#document.usage.keys()) tenants.add(tenant);
    for (const tenant of this.#document.buckets.keys()) tenants.add(tenant);
    return Object.freeze(
      [...tenants]
        .sort((left, right) => (left < right ? -1 : 1))
        .map((tenant) => this.#quotaStatusOf(tenant)),
    );
  }

  /**
   * Override one or both limits for a tenant, merging omitted fields with the
   * current effective limits, and answer the updated status. Lowering the
   * subscriber limit keeps existing subscribers and only refuses new ones.
   */
  setQuota(tenant: string, body: unknown): ExtensionApprovalAlarmSubscriberQuotaStatus {
    const tenantId = requireTenant(tenant);
    const input = parseExtensionAlarmSubscriberQuotaBody(body);
    return this.#mutate(() => {
      const current = this.#quotaFor(tenantId);
      const next = freezeQuota(
        input.subscribers ?? current.subscribers,
        input.eventsPerMinute ?? current.eventsPerMinute,
        input.burstEvents === undefined
          ? current.burstEvents
          : input.burstEvents === null
            ? undefined
            : input.burstEvents,
      );
      this.#document.quotas.set(tenantId, next);
      const now = this.#now();
      if (next.burstEvents === undefined) {
        this.#document.buckets.delete(tenantId);
        this.#pruneUsage(tenantId, now);
      } else {
        this.#document.usage.delete(tenantId);
        const bucket = this.#document.buckets.get(tenantId);
        const previousCapacity = current.burstEvents;
        if (
          bucket !== undefined &&
          (previousCapacity === undefined ||
            next.burstEvents !== previousCapacity ||
            next.eventsPerMinute !== current.eventsPerMinute)
        ) {
          const refilled =
            previousCapacity === undefined
              ? bucket
              : refillSubscriberBucket(
                  bucket,
                  now,
                  previousCapacity,
                  current.eventsPerMinute,
                );
          this.#document.buckets.set(
            tenantId,
            Object.freeze({
              tokens: Math.min(refilled.tokens, next.burstEvents),
              updatedAt: now,
              remainder: 0,
            }),
          );
        }
      }
      this.#write();
      return this.#quotaStatusOf(tenantId);
    });
  }

  /** Drop a tenant's quota override and answer the default-derived status. */
  clearQuota(tenant: string): ExtensionApprovalAlarmSubscriberQuotaStatus {
    const tenantId = requireTenant(tenant);
    return this.#mutate(() => {
      const dropped = this.#document.quotas.delete(tenantId);
      const quota = this.#quotaFor(tenantId);
      const now = this.#now();
      let changed = dropped;
      if (quota.burstEvents === undefined) {
        if (this.#document.buckets.delete(tenantId)) changed = true;
        if (this.#pruneUsage(tenantId, now)) changed = true;
      } else {
        if (this.#document.usage.delete(tenantId)) changed = true;
        const bucket = this.#document.buckets.get(tenantId);
        if (bucket !== undefined && bucket.tokens > quota.burstEvents) {
          this.#document.buckets.set(
            tenantId,
            Object.freeze({
              tokens: quota.burstEvents,
              updatedAt: now,
              remainder: 0,
            }),
          );
          changed = true;
        }
      }
      if (changed) this.#write();
      return this.#quotaStatusOf(tenantId);
    });
  }

  /** Charge a rolling-window read or throw when it exceeds the tenant quota. */
  #chargeWindow(
    tenantId: string,
    quota: ExtensionApprovalAlarmSubscriberQuota,
    events: number,
    now: number,
  ): void {
    const active = this.#activeUsage(tenantId, now);
    const used = active.reduce((sum, entry) => sum + entry.count, 0);
    if (used + events > quota.eventsPerMinute) {
      const excess = used + events - quota.eventsPerMinute;
      let accumulated = 0;
      let retryAt = now + EXTENSION_ALARM_SUBSCRIBER_QUOTA_WINDOW_MS;
      for (const entry of active) {
        accumulated += entry.count;
        if (accumulated >= excess) {
          retryAt = entry.at + EXTENSION_ALARM_SUBSCRIBER_QUOTA_WINDOW_MS;
          break;
        }
      }
      const retryAfterSeconds = Math.max(1, Math.ceil((retryAt - now) / 1000));
      throw new NovaError(
        'E_QUOTA_EXCEEDED',
        `tenant ${tenantId} alarm subscriber event quota exceeded`,
        {
          tenant: tenantId,
          scope: 'extensionAlarmSubscriberEvents',
          limit: quota.eventsPerMinute,
          used,
          retryAfterSeconds,
        },
      );
    }
    const entries = [...active];
    const last = entries[entries.length - 1];
    if (last !== undefined && last.at === now) {
      entries[entries.length - 1] = Object.freeze({
        at: now,
        count: last.count + events,
      });
    } else {
      entries.push(Object.freeze({ at: now, count: events }));
    }
    this.#document.usage.set(tenantId, Object.freeze({ entries: Object.freeze(entries) }));
  }

  /** Refilled token bucket for one tenant without mutating the document. */
  #refilledBucket(
    tenantId: string,
    capacity: number,
    rate: number,
    now: number,
  ): SubscriberBucket {
    const stored = this.#document.buckets.get(tenantId);
    return stored === undefined
      ? Object.freeze({ tokens: capacity, updatedAt: now, remainder: 0 })
      : refillSubscriberBucket(stored, now, capacity, rate);
  }

  /** Reserve tokens for one read page, or refuse with `E_QUOTA_EXCEEDED`. */
  #reserveBucket(
    tenantId: string,
    capacity: number,
    rate: number,
    events: number,
    now: number,
  ): SubscriberBucket {
    const current = this.#refilledBucket(tenantId, capacity, rate, now);
    if (current.tokens < events) {
      const deficit = events - current.tokens;
      const waitMs = Math.ceil(
        (deficit * EXTENSION_ALARM_SUBSCRIBER_QUOTA_WINDOW_MS - current.remainder) / rate,
      );
      throw new NovaError(
        'E_QUOTA_EXCEEDED',
        `tenant ${tenantId} alarm subscriber event quota exceeded`,
        {
          tenant: tenantId,
          scope: 'extensionAlarmSubscriberEvents',
          limit: rate,
          used: capacity - current.tokens,
          capacity,
          tokens: current.tokens,
          retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)),
        },
      );
    }
    return Object.freeze({
      tokens: current.tokens - events,
      updatedAt: now,
      remainder: current.remainder,
    });
  }

  /** Usage batches still inside the rolling window, oldest first. */
  #activeUsage(tenant: string, now: number): readonly SubscriberUsageBatch[] {
    const usage = this.#document.usage.get(tenant);
    if (usage === undefined) return [];
    return usage.entries
      .filter((entry) => now - entry.at < EXTENSION_ALARM_SUBSCRIBER_QUOTA_WINDOW_MS)
      .sort((left, right) => left.at - right.at);
  }

  /** Drop batches that left the rolling window; answer whether anything changed. */
  #pruneUsage(tenant: string, now: number): boolean {
    const usage = this.#document.usage.get(tenant);
    if (usage === undefined) return false;
    const entries = usage.entries.filter(
      (entry) => now - entry.at < EXTENSION_ALARM_SUBSCRIBER_QUOTA_WINDOW_MS,
    );
    if (entries.length === usage.entries.length) return false;
    if (entries.length === 0) {
      this.#document.usage.delete(tenant);
    } else {
      this.#document.usage.set(tenant, Object.freeze({ entries: Object.freeze(entries) }));
    }
    return true;
  }

  #countForTenant(tenant: string): number {
    let count = 0;
    for (const record of this.#document.subscribers.values()) {
      if (record.tenant === tenant) count += 1;
    }
    return count;
  }

  #quotaFor(tenant: string): ExtensionApprovalAlarmSubscriberQuota {
    return this.#document.quotas.get(tenant) ?? this.#defaultQuota;
  }

  #quotaStatusOf(tenant: string): ExtensionApprovalAlarmSubscriberQuotaStatus {
    const now = this.#now();
    const quota = this.#quotaFor(tenant);
    const subscribers = this.#countForTenant(tenant);
    const capacity = quota.burstEvents;
    if (capacity !== undefined) {
      const bucket = this.#refilledBucket(tenant, capacity, quota.eventsPerMinute, now);
      const eventsUsed = capacity - bucket.tokens;
      let windowResetAt: number | null = null;
      if (eventsUsed > 0) {
        const waitMs = Math.ceil(
          (eventsUsed * EXTENSION_ALARM_SUBSCRIBER_QUOTA_WINDOW_MS - bucket.remainder) /
            quota.eventsPerMinute,
        );
        windowResetAt = now + waitMs;
      }
      return Object.freeze({
        tenant,
        quota,
        usage: Object.freeze({ subscribers, eventsUsed, windowResetAt }),
        bucket: Object.freeze({ tokens: bucket.tokens, capacity }),
      });
    }
    const active = this.#activeUsage(tenant, now);
    let eventsUsed = 0;
    let windowResetAt: number | null = null;
    for (const entry of active) {
      eventsUsed += entry.count;
      if (windowResetAt === null) {
        windowResetAt = entry.at + EXTENSION_ALARM_SUBSCRIBER_QUOTA_WINDOW_MS;
      }
    }
    return Object.freeze({
      tenant,
      quota,
      usage: Object.freeze({
        subscribers,
        eventsUsed,
        windowResetAt,
      }),
    });
  }

  #reload(): void {
    if (this.#file !== null) this.#document = readSubscriberFile(this.#file);
  }

  #mutate<T>(action: () => T): T {
    const file = this.#file;
    if (file === null) return action();
    return withExtensionLedgerLock(
      {
        file,
        lockTimeoutMs: this.#lockTimeoutMs,
        lockStaleMs: this.#lockStaleMs,
        errorCode: 'E_EXTENSION_ALARM_SUBSCRIBER_FAILED',
        label: 'extension alarm subscriber registry',
      },
      () => {
        this.#document = readSubscriberFile(file);
        return action();
      },
    );
  }

  #write(): void {
    const file = this.#file;
    if (file !== null) writeSubscriberFile(file, this.#document);
  }
}

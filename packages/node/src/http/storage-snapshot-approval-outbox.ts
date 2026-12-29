/**
 * Durable webhook outbox for snapshot approval notifications.
 *
 * When a deployment configures `snapshotApprovals.notify` together with
 * `snapshotApprovals.outbox`, every approval lifecycle event is first written
 * to `dataDir/snapshot-approval-outbox.json` as a pending delivery holding the
 * exact canonical webhook body and its SHA-256 delivery digest. The first
 * attempt runs immediately; a failed attempt leaves the entry pending with an
 * exponentially growing `nextAttemptAt` until the configured attempt budget is
 * spent, at which point the entry becomes a dead letter. Because the body and
 * digest are stored once and replayed verbatim, retries and manual replays
 * keep the same `x-nova-delivery` identity, so a receiver can deduplicate.
 *
 * The outbox keeps insertion order by delivery sequence (`d<number>`). When it
 * reaches its entry cap the oldest entry is evicted so approval decisions are
 * never blocked by delivery bookkeeping. Every mutation is written through an
 * atomically replaced JSON document (mode `0600`) before memory changes, so a
 * failed write rolls the in-memory change back and a restart keeps pending
 * retries, dead letters and their attempt history. A malformed or unreadable
 * file fails construction instead of silently forgetting undelivered events.
 *
 * Every delivery attempt first claims its delivery (`claim`) so overlapping
 * flushes, replays and immediate notifications never send the same pending
 * delivery twice, and a stale flush snapshot cannot re-send an entry whose
 * retry moved into the future. Claims are process-local, expire after
 * `claimLeaseMs` so an abandoned attempt cannot block a delivery forever, and
 * are limited per endpoint by the configured `maxConcurrent` budget. Claims
 * are released when the attempt settles. `metrics(tenant)` summarizes delivery
 * counts, due backlog, in-flight attempts, delivery latency and the oldest
 * pending age for one tenant at the current clock instant, and
 * `inFlightForEndpoint(endpointId)` reports the active claim count of one
 * endpoint.
 *
 * Every entry carries the delivery `priority` of its approval event and an
 * optional `expiresAt` derived from the outbox `deliveryTtlMs`. Due deliveries
 * are ordered by priority (high before normal before low) and then by
 * delivery identifier, so urgent approval outcomes are attempted first. A
 * pending entry whose `expiresAt` has passed moves to the terminal `expired`
 * state on the next read or claim instead of being sent late; an expired
 * delivery can still be re-armed explicitly with `replay`, which grants a
 * fresh attempt budget and a new expiry window.
 */
import { createHmac } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { canonicalJson, isPlainObject } from '../envelope.ts';
import { NovaError } from '../errors.ts';
import {
  DEFAULT_SNAPSHOT_APPROVAL_NOTIFY_ENDPOINT_ID,
  DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS,
  DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_PRIORITY,
  MAX_SNAPSHOT_APPROVAL_NOTIFY_MAX_CONCURRENT,
  MAX_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS,
  MAX_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS,
  MIN_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS,
  MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS,
  SNAPSHOT_APPROVAL_ID_PATTERN,
  SNAPSHOT_APPROVAL_NOTIFY_DELIVERY_HEADER,
  SNAPSHOT_APPROVAL_NOTIFY_ENDPOINT_ID_PATTERN,
  SNAPSHOT_APPROVAL_NOTIFY_EVENT_HEADER,
  SNAPSHOT_APPROVAL_NOTIFY_EVENTS,
  SNAPSHOT_APPROVAL_NOTIFY_SIGNATURE_HEADER,
  SNAPSHOT_APPROVAL_OUTBOX_PRIORITIES,
  buildSnapshotApprovalWebhookPayload,
  snapshotApprovalFailure,
  type ResolvedSnapshotApprovalNotifyEndpoint,
  type ResolvedSnapshotApprovalNotifyOptions,
  type ResolvedSnapshotApprovalOutboxOptions,
  type SnapshotApprovalNotification,
  type SnapshotApprovalNotifyEvent,
  type SnapshotApprovalOutboxPriority,
  type SnapshotApprovalRecord,
} from './storage-snapshot-approvals.ts';

export type { SnapshotApprovalOutboxPriority } from './storage-snapshot-approvals.ts';

/** Metadata file written under the data directory. */
export const SNAPSHOT_APPROVAL_OUTBOX_FILE = 'snapshot-approval-outbox.json';

/** Schema version written to the outbox document. */
export const SNAPSHOT_APPROVAL_OUTBOX_SCHEMA = 3;

/** Schema versions accepted when loading an existing outbox document. */
export const SNAPSHOT_APPROVAL_OUTBOX_READABLE_SCHEMAS = Object.freeze([1, 2, 3] as const);

/** Upper bound on outbox entries kept in one ledger. */
export const MAX_SNAPSHOT_APPROVAL_OUTBOX_ENTRIES = 256;

/** Outbox delivery states. */
export const SNAPSHOT_APPROVAL_OUTBOX_STATES = Object.freeze([
  'pending',
  'delivered',
  'dead',
  'expired',
] as const);

/** State filters accepted by outbox listings. */
export const SNAPSHOT_APPROVAL_OUTBOX_LIST_STATES = Object.freeze([
  'all',
  'pending',
  'delivered',
  'dead',
  'expired',
] as const);

/** Delivery identifiers are sequential `d<number>` values. */
export const SNAPSHOT_APPROVAL_OUTBOX_ID_PATTERN = /^d[1-9][0-9]{0,11}$/;

/** Largest accepted stored webhook body length in characters. */
export const SNAPSHOT_APPROVAL_OUTBOX_BODY_MAX_LENGTH = 65_536;

/** Largest accepted stored delivery error length in characters. */
export const SNAPSHOT_APPROVAL_OUTBOX_ERROR_MAX_LENGTH = 1024;

/** State of one outbox delivery. */
export type SnapshotApprovalOutboxState = (typeof SNAPSHOT_APPROVAL_OUTBOX_STATES)[number];

/** State filter accepted by an outbox listing. */
export type SnapshotApprovalOutboxListState =
  (typeof SNAPSHOT_APPROVAL_OUTBOX_LIST_STATES)[number];

/** Persisted outbox delivery entry. */
export interface SnapshotApprovalOutboxEntry {
  readonly deliveryId: string;
  readonly tenant: string;
  readonly approvalId: string;
  readonly endpointId: string;
  readonly event: SnapshotApprovalNotifyEvent;
  readonly digest: string;
  readonly body: string;
  readonly state: SnapshotApprovalOutboxState;
  readonly attempts: number;
  readonly createdAt: string;
  readonly nextAttemptAt: string | null;
  readonly lastAttemptAt: string | null;
  readonly lastStatus: number | null;
  readonly lastError: string | null;
  readonly deliveredAt: string | null;
  readonly priority: SnapshotApprovalOutboxPriority;
  readonly expiresAt: string | null;
  readonly expiredAt: string | null;
}

/** Filter and cursor accepted by the outbox listing. */
export interface SnapshotApprovalOutboxQuery {
  readonly state?: SnapshotApprovalOutboxListState;
  readonly priority?: SnapshotApprovalOutboxPriority;
  readonly limit?: number;
  readonly before?: string;
}

/** One page of outbox deliveries in identifier order plus the older cursor. */
export interface SnapshotApprovalOutboxPage {
  readonly deliveries: readonly SnapshotApprovalOutboxEntry[];
  readonly nextBefore: string | null;
}

/** Options accepted by `SnapshotApprovalOutbox`. */
export interface SnapshotApprovalOutboxCatalogOptions {
  /** Path of the outbox file; omitted keeps the outbox in memory. */
  readonly file?: string | null;
  /** Clock used for creation and retry scheduling. */
  readonly nowMs?: () => number;
  /** Random source in `[0, 1)` used for retry jitter; defaults to `Math.random`. */
  readonly random?: () => number;
  /** Lease duration of an in-flight claim in milliseconds; defaults to one minute. */
  readonly claimLeaseMs?: number;
}

/** Input for queueing one approval event. */
export interface SnapshotApprovalOutboxEnqueueInput {
  readonly tenant: string;
  readonly approvalId: string;
  readonly event: SnapshotApprovalNotifyEvent;
  readonly digest: string;
  readonly body: string;
  /** Webhook endpoint receiving the delivery; omitted targets `default`. */
  readonly endpointId?: string;
  /** Delivery priority; omitted defaults to `normal`. */
  readonly priority?: SnapshotApprovalOutboxPriority;
  /** Delivery lifetime in milliseconds before expiry, or `null` for no expiry. */
  readonly ttlMs?: number | null;
}

/** Input for settling one delivery attempt. */
export interface SnapshotApprovalOutboxAttemptInput {
  readonly tenant: string;
  readonly deliveryId: string;
  readonly ok: boolean;
  readonly status: number | null;
  readonly error: string | null;
  readonly policy: ResolvedSnapshotApprovalOutboxOptions;
}

/** Outcome of one HTTP POST to the configured webhook. */
export interface SnapshotApprovalWebhookAttempt {
  readonly ok: boolean;
  readonly status: number | null;
  readonly error: string | null;
}

/** Outcome of queueing and attempting one approval event. */
export interface SnapshotApprovalOutboxDeliveryResult {
  readonly entry: SnapshotApprovalOutboxEntry;
  readonly notification: SnapshotApprovalNotification;
}

/** Counts reported by one tenant-scoped flush. */
export interface SnapshotApprovalOutboxFlushResult {
  readonly attempted: number;
  readonly delivered: number;
  readonly retried: number;
  readonly dead: number;
}

/** Outcome of replaying one settled delivery. */
export interface SnapshotApprovalOutboxReplayResult {
  readonly delivery: SnapshotApprovalOutboxEntry;
  readonly notification: SnapshotApprovalNotification;
}

/** Persisted approval event queued for one endpoint before its first attempt. */
export interface SnapshotApprovalOutboxQueuedDelivery {
  readonly entry: SnapshotApprovalOutboxEntry;
  readonly endpointId: string;
}

/** Concurrency view of one webhook endpoint at one instant. */
export interface SnapshotApprovalOutboxEndpointConcurrency {
  readonly endpointId: string;
  readonly maxConcurrent: number;
  readonly inFlight: number;
}

/** Persisted circuit-breaker state of one webhook endpoint. */
export interface SnapshotApprovalOutboxBreaker {
  readonly endpointId: string;
  readonly consecutiveFailures: number;
  readonly openUntil: string | null;
}

/** Circuit-breaker view of one webhook endpoint at one instant. */
export interface SnapshotApprovalOutboxEndpointState {
  readonly endpointId: string;
  readonly consecutiveFailures: number;
  readonly openUntil: string | null;
  readonly blocked: boolean;
}

/** Delivery latency summary over the delivered entries of one tenant. */
export interface SnapshotApprovalOutboxLatencySummary {
  readonly minMs: number;
  readonly maxMs: number;
  readonly averageMs: number;
}

/** Delivery counts, backlog and latency of one tenant at the current clock instant. */
export interface SnapshotApprovalOutboxMetrics {
  readonly total: number;
  readonly pending: number;
  readonly delivered: number;
  readonly dead: number;
  readonly expired: number;
  readonly due: number;
  readonly inFlight: number;
  readonly latency: SnapshotApprovalOutboxLatencySummary | null;
  readonly oldestPendingAgeMs: number | null;
}

/** Metrics reported for a tenant without pending or settled deliveries. */
export const EMPTY_SNAPSHOT_APPROVAL_OUTBOX_METRICS: SnapshotApprovalOutboxMetrics = Object.freeze({
  total: 0,
  pending: 0,
  delivered: 0,
  dead: 0,
  expired: 0,
  due: 0,
  inFlight: 0,
  latency: null,
  oldestPendingAgeMs: null,
});

interface ParsedOutboxDocument {
  readonly nextSequence: number;
  readonly entries: readonly SnapshotApprovalOutboxEntry[];
  readonly breakers: readonly SnapshotApprovalOutboxBreaker[];
}

const DOCUMENT_KEYS: readonly string[] = Object.freeze([
  'schema',
  'nextSequence',
  'entries',
  'breakers',
]);
const BREAKER_KEYS: readonly string[] = Object.freeze([
  'endpointId',
  'consecutiveFailures',
  'openUntil',
]);
const ENTRY_KEYS: readonly string[] = Object.freeze([
  'deliveryId',
  'tenant',
  'approvalId',
  'endpointId',
  'event',
  'digest',
  'body',
  'state',
  'attempts',
  'createdAt',
  'nextAttemptAt',
  'lastAttemptAt',
  'lastStatus',
  'lastError',
  'deliveredAt',
  'priority',
  'expiresAt',
  'expiredAt',
]);
const PRIORITY_RANK: Readonly<Record<SnapshotApprovalOutboxPriority, number>> = Object.freeze({
  low: 0,
  normal: 1,
  high: 2,
});
const MAX_TENANT_LENGTH = 64;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const MIN_HTTP_STATUS = 100;
const MAX_HTTP_STATUS = 599;
const MAX_BREAKER_FAILURES = 1_000_000;

function invalid(detail: string): never {
  throw new NovaError('E_VALIDATION_FAILED', detail);
}

function outboxCorrupt(detail: string): never {
  throw new NovaError('E_SNAPSHOT_APPROVAL_OUTBOX_STORE_CORRUPT', detail);
}

function isIntegerInRange(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
}

function isBoundedString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function isDeliveryId(value: unknown): value is string {
  return typeof value === 'string' && SNAPSHOT_APPROVAL_OUTBOX_ID_PATTERN.test(value);
}

function isApprovalId(value: unknown): value is string {
  return typeof value === 'string' && SNAPSHOT_APPROVAL_ID_PATTERN.test(value);
}

function isDigest(value: unknown): value is string {
  return typeof value === 'string' && DIGEST_PATTERN.test(value);
}

function isNotifyEvent(value: unknown): value is SnapshotApprovalNotifyEvent {
  return (
    typeof value === 'string' &&
    (SNAPSHOT_APPROVAL_NOTIFY_EVENTS as readonly string[]).includes(value)
  );
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function isNullableIsoTimestamp(value: unknown): value is string | null {
  return value === null || isIsoTimestamp(value);
}

function isNullableBoundedString(value: unknown, maxLength: number): value is string | null {
  return value === null || isBoundedString(value, maxLength);
}

function isNullableStatus(value: unknown): value is number | null {
  return value === null || isIntegerInRange(value, MIN_HTTP_STATUS, MAX_HTTP_STATUS);
}

function isOutboxState(value: unknown): value is SnapshotApprovalOutboxState {
  return (
    typeof value === 'string' &&
    (SNAPSHOT_APPROVAL_OUTBOX_STATES as readonly string[]).includes(value)
  );
}

function isOutboxPriority(value: unknown): value is SnapshotApprovalOutboxPriority {
  return (
    typeof value === 'string' &&
    (SNAPSHOT_APPROVAL_OUTBOX_PRIORITIES as readonly string[]).includes(value)
  );
}

function isOutboxListState(value: unknown): value is SnapshotApprovalOutboxListState {
  return (
    typeof value === 'string' &&
    (SNAPSHOT_APPROVAL_OUTBOX_LIST_STATES as readonly string[]).includes(value)
  );
}

function parseStoredEntry(raw: unknown, schema: number): SnapshotApprovalOutboxEntry {
  if (!isPlainObject(raw)) outboxCorrupt('outbox entry must be an object');
  for (const key of Object.keys(raw)) {
    if (!ENTRY_KEYS.includes(key)) {
      outboxCorrupt(`outbox entry.${key} is not a supported field`);
    }
  }
  for (const key of ENTRY_KEYS) {
    if (key === 'endpointId' && schema === 1) continue;
    if (
      (key === 'priority' || key === 'expiresAt' || key === 'expiredAt') &&
      schema < 3
    ) {
      continue;
    }
    if (!(key in raw)) outboxCorrupt(`outbox entry.${key} is required`);
  }
  let endpointId: string;
  const rawEndpointId = raw['endpointId'];
  if (rawEndpointId === undefined) {
    endpointId = DEFAULT_SNAPSHOT_APPROVAL_NOTIFY_ENDPOINT_ID;
  } else if (
    typeof rawEndpointId === 'string' &&
    SNAPSHOT_APPROVAL_NOTIFY_ENDPOINT_ID_PATTERN.test(rawEndpointId)
  ) {
    endpointId = rawEndpointId;
  } else {
    outboxCorrupt('outbox entry.endpointId must be an endpoint identifier');
  }
  const deliveryId = raw['deliveryId'];
  if (!isDeliveryId(deliveryId)) {
    outboxCorrupt('outbox entry.deliveryId must be a delivery identifier');
  }
  const tenant = raw['tenant'];
  if (!isBoundedString(tenant, MAX_TENANT_LENGTH)) {
    outboxCorrupt('outbox entry.tenant must be a non-empty bounded string');
  }
  const approvalId = raw['approvalId'];
  if (!isApprovalId(approvalId)) {
    outboxCorrupt('outbox entry.approvalId must be an approval identifier');
  }
  const event = raw['event'];
  if (!isNotifyEvent(event)) {
    outboxCorrupt('outbox entry.event is not a supported approval event');
  }
  const digest = raw['digest'];
  if (!isDigest(digest)) {
    outboxCorrupt('outbox entry.digest must be a sha256 hex digest');
  }
  const body = raw['body'];
  if (!isBoundedString(body, SNAPSHOT_APPROVAL_OUTBOX_BODY_MAX_LENGTH)) {
    outboxCorrupt('outbox entry.body must be a non-empty bounded string');
  }
  const state = raw['state'];
  if (!isOutboxState(state)) {
    outboxCorrupt('outbox entry.state is not a supported delivery state');
  }
  const attempts = raw['attempts'];
  if (!isIntegerInRange(attempts, 0, 10)) {
    outboxCorrupt('outbox entry.attempts must be an integer in [0, 10]');
  }
  const createdAt = raw['createdAt'];
  if (!isIsoTimestamp(createdAt)) {
    outboxCorrupt('outbox entry.createdAt must be an ISO timestamp');
  }
  const nextAttemptAt = raw['nextAttemptAt'];
  if (!isNullableIsoTimestamp(nextAttemptAt)) {
    outboxCorrupt('outbox entry.nextAttemptAt must be null or an ISO timestamp');
  }
  const lastAttemptAt = raw['lastAttemptAt'];
  if (!isNullableIsoTimestamp(lastAttemptAt)) {
    outboxCorrupt('outbox entry.lastAttemptAt must be null or an ISO timestamp');
  }
  const lastStatus = raw['lastStatus'];
  if (!isNullableStatus(lastStatus)) {
    outboxCorrupt('outbox entry.lastStatus must be null or an HTTP status code');
  }
  const lastError = raw['lastError'];
  if (!isNullableBoundedString(lastError, SNAPSHOT_APPROVAL_OUTBOX_ERROR_MAX_LENGTH)) {
    outboxCorrupt('outbox entry.lastError must be null or a non-empty bounded string');
  }
  const deliveredAt = raw['deliveredAt'];
  if (!isNullableIsoTimestamp(deliveredAt)) {
    outboxCorrupt('outbox entry.deliveredAt must be null or an ISO timestamp');
  }
  const rawPriority = raw['priority'];
  let priority: SnapshotApprovalOutboxPriority;
  if (rawPriority === undefined) {
    priority = DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_PRIORITY;
  } else if (isOutboxPriority(rawPriority)) {
    priority = rawPriority;
  } else {
    outboxCorrupt('outbox entry.priority is not a supported delivery priority');
  }
  const rawExpiresAt = raw['expiresAt'];
  let expiresAt: string | null;
  if (rawExpiresAt === undefined) {
    expiresAt = null;
  } else if (isNullableIsoTimestamp(rawExpiresAt)) {
    expiresAt = rawExpiresAt;
  } else {
    outboxCorrupt('outbox entry.expiresAt must be null or an ISO timestamp');
  }
  const rawExpiredAt = raw['expiredAt'];
  let expiredAt: string | null;
  if (rawExpiredAt === undefined) {
    expiredAt = null;
  } else if (isNullableIsoTimestamp(rawExpiredAt)) {
    expiredAt = rawExpiredAt;
  } else {
    outboxCorrupt('outbox entry.expiredAt must be null or an ISO timestamp');
  }
  const createdMs = Date.parse(createdAt);
  if (expiresAt !== null && Date.parse(expiresAt) < createdMs) {
    outboxCorrupt('outbox entry expiresAt precedes createdAt');
  }
  if (state === 'pending') {
    if (nextAttemptAt === null) {
      outboxCorrupt('pending outbox entry requires nextAttemptAt');
    }
    if (Date.parse(nextAttemptAt) < createdMs) {
      outboxCorrupt('pending outbox entry nextAttemptAt precedes createdAt');
    }
    if (deliveredAt !== null) {
      outboxCorrupt('pending outbox entry must not have deliveredAt');
    }
    if (expiredAt !== null) {
      outboxCorrupt('pending outbox entry must not have expiredAt');
    }
  } else if (state === 'delivered') {
    if (deliveredAt === null) {
      outboxCorrupt('delivered outbox entry requires deliveredAt');
    }
    if (nextAttemptAt !== null) {
      outboxCorrupt('delivered outbox entry must not have nextAttemptAt');
    }
    if (attempts === 0) {
      outboxCorrupt('delivered outbox entry requires at least one attempt');
    }
    if (Date.parse(deliveredAt) < createdMs) {
      outboxCorrupt('delivered outbox entry deliveredAt precedes createdAt');
    }
    if (expiredAt !== null) {
      outboxCorrupt('delivered outbox entry must not have expiredAt');
    }
  } else if (state === 'expired') {
    if (expiredAt === null) {
      outboxCorrupt('expired outbox entry requires expiredAt');
    }
    if (nextAttemptAt !== null) {
      outboxCorrupt('expired outbox entry must not have nextAttemptAt');
    }
    if (deliveredAt !== null) {
      outboxCorrupt('expired outbox entry must not have deliveredAt');
    }
    if (Date.parse(expiredAt) < createdMs) {
      outboxCorrupt('expired outbox entry expiredAt precedes createdAt');
    }
    if (expiresAt !== null && Date.parse(expiredAt) < Date.parse(expiresAt)) {
      outboxCorrupt('expired outbox entry expiredAt precedes expiresAt');
    }
  } else {
    if (deliveredAt !== null) {
      outboxCorrupt('dead outbox entry must not have deliveredAt');
    }
    if (nextAttemptAt !== null) {
      outboxCorrupt('dead outbox entry must not have nextAttemptAt');
    }
    if (attempts === 0) {
      outboxCorrupt('dead outbox entry requires at least one attempt');
    }
    if (expiredAt !== null) {
      outboxCorrupt('dead outbox entry must not have expiredAt');
    }
  }
  return Object.freeze({
    deliveryId,
    tenant,
    approvalId,
    endpointId,
    event: event as SnapshotApprovalNotifyEvent,
    digest,
    body,
    state,
    attempts,
    createdAt,
    nextAttemptAt,
    lastAttemptAt,
    lastStatus,
    lastError,
    deliveredAt,
    priority,
    expiresAt,
    expiredAt,
  });
}

function parseStoredBreaker(raw: unknown): SnapshotApprovalOutboxBreaker {
  if (!isPlainObject(raw)) outboxCorrupt('outbox breaker must be an object');
  for (const key of Object.keys(raw)) {
    if (!BREAKER_KEYS.includes(key)) {
      outboxCorrupt(`outbox breaker.${key} is not a supported field`);
    }
  }
  for (const key of BREAKER_KEYS) {
    if (!(key in raw)) outboxCorrupt(`outbox breaker.${key} is required`);
  }
  const endpointId = raw['endpointId'];
  if (
    typeof endpointId !== 'string' ||
    !SNAPSHOT_APPROVAL_NOTIFY_ENDPOINT_ID_PATTERN.test(endpointId)
  ) {
    outboxCorrupt('outbox breaker.endpointId must be an endpoint identifier');
  }
  const consecutiveFailures = raw['consecutiveFailures'];
  if (!isIntegerInRange(consecutiveFailures, 1, MAX_BREAKER_FAILURES)) {
    outboxCorrupt('outbox breaker.consecutiveFailures must be a positive bounded integer');
  }
  const openUntil = raw['openUntil'];
  if (!isNullableIsoTimestamp(openUntil)) {
    outboxCorrupt('outbox breaker.openUntil must be null or an ISO timestamp');
  }
  return Object.freeze({ endpointId, consecutiveFailures, openUntil });
}

function parseOutboxDocument(raw: unknown): ParsedOutboxDocument {
  if (!isPlainObject(raw)) outboxCorrupt('outbox document must be an object');
  for (const key of Object.keys(raw)) {
    if (!DOCUMENT_KEYS.includes(key)) {
      outboxCorrupt(`outbox.${key} is not a supported field`);
    }
  }
  const schema = raw['schema'];
  if (
    typeof schema !== 'number' ||
    !(SNAPSHOT_APPROVAL_OUTBOX_READABLE_SCHEMAS as readonly number[]).includes(schema)
  ) {
    outboxCorrupt('outbox schema is not supported');
  }
  for (const key of DOCUMENT_KEYS) {
    if (key === 'breakers' && schema === 1) continue;
    if (!(key in raw)) outboxCorrupt(`outbox.${key} is required`);
  }
  const nextSequence = raw['nextSequence'];
  if (!isIntegerInRange(nextSequence, 1, Number.MAX_SAFE_INTEGER)) {
    outboxCorrupt('outbox nextSequence must be a positive integer');
  }
  const rawEntries = raw['entries'];
  if (!Array.isArray(rawEntries)) outboxCorrupt('outbox entries must be an array');
  if (rawEntries.length > MAX_SNAPSHOT_APPROVAL_OUTBOX_ENTRIES) {
    outboxCorrupt('outbox holds more entries than the supported limit');
  }
  const seen = new Set<string>();
  const entries: SnapshotApprovalOutboxEntry[] = [];
  for (const rawEntry of rawEntries) {
    const entry = parseStoredEntry(rawEntry, schema);
    if (seen.has(entry.deliveryId)) {
      outboxCorrupt(`outbox entry ${entry.deliveryId} is duplicated`);
    }
    if (Number(entry.deliveryId.slice(1)) >= nextSequence) {
      outboxCorrupt('outbox entry sequence must be below nextSequence');
    }
    seen.add(entry.deliveryId);
    entries.push(entry);
  }
  const rawBreakers = schema === 1 ? [] : raw['breakers'];
  if (!Array.isArray(rawBreakers)) outboxCorrupt('outbox breakers must be an array');
  const breakers: SnapshotApprovalOutboxBreaker[] = [];
  const breakerIds = new Set<string>();
  for (const rawBreaker of rawBreakers) {
    const breaker = parseStoredBreaker(rawBreaker);
    if (breakerIds.has(breaker.endpointId)) {
      outboxCorrupt(`outbox breaker ${breaker.endpointId} is duplicated`);
    }
    breakerIds.add(breaker.endpointId);
    breakers.push(breaker);
  }
  return { nextSequence, entries, breakers };
}

function normalizeAttemptError(error: string | null, status: number | null): string {
  const raw =
    error !== null && error.length > 0
      ? error
      : status === null
        ? 'delivery failed'
        : `HTTP ${status}`;
  return raw.length > SNAPSHOT_APPROVAL_OUTBOX_ERROR_MAX_LENGTH
    ? raw.slice(0, SNAPSHOT_APPROVAL_OUTBOX_ERROR_MAX_LENGTH)
    : raw;
}

function notificationFor(
  event: SnapshotApprovalNotifyEvent,
  attempt: SnapshotApprovalWebhookAttempt,
): SnapshotApprovalNotification {
  return Object.freeze({
    event,
    delivered: attempt.ok,
    attempts: 1,
    status: attempt.status,
    error: attempt.error,
  });
}

/** Durable approval webhook outbox backed by an optional JSON document. */
export class SnapshotApprovalOutbox {
  readonly #entries: Map<string, SnapshotApprovalOutboxEntry> = new Map();
  readonly #breakers: Map<string, SnapshotApprovalOutboxBreaker> = new Map();
  readonly #inFlight: Map<string, number> = new Map();
  readonly #file: string | null;
  readonly #clock: () => number;
  readonly #random: () => number;
  readonly #claimLeaseMs: number;
  #nextSequence: number = 1;

  constructor(options: SnapshotApprovalOutboxCatalogOptions = {}) {
    this.#file = options.file ?? null;
    this.#clock = options.nowMs ?? (() => Date.now());
    this.#random = options.random ?? Math.random;
    const claimLeaseMs = options.claimLeaseMs ?? DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS;
    if (
      !isIntegerInRange(
        claimLeaseMs,
        MIN_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS,
        MAX_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS,
      )
    ) {
      invalid(
        `outbox claimLeaseMs must be an integer in [${MIN_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS}, ${MAX_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS}]`,
      );
    }
    this.#claimLeaseMs = claimLeaseMs;
    if (this.#file !== null && existsSync(this.#file)) this.#load(this.#file);
  }

  /** Queue one approval event and persist it before any delivery attempt. */
  enqueue(input: SnapshotApprovalOutboxEnqueueInput): SnapshotApprovalOutboxEntry {
    if (!isBoundedString(input.tenant, MAX_TENANT_LENGTH)) {
      invalid('outbox tenant must be a non-empty string');
    }
    if (!isApprovalId(input.approvalId)) {
      invalid('outbox approvalId must be an approval identifier');
    }
    if (!isNotifyEvent(input.event)) {
      invalid(`outbox event ${String(input.event)} is not supported`);
    }
    if (!isDigest(input.digest)) {
      invalid('outbox digest must be a sha256 hex digest');
    }
    if (!isBoundedString(input.body, SNAPSHOT_APPROVAL_OUTBOX_BODY_MAX_LENGTH)) {
      invalid(
        `outbox body must be a non-empty string of at most ${SNAPSHOT_APPROVAL_OUTBOX_BODY_MAX_LENGTH} characters`,
      );
    }
    const endpointId = input.endpointId ?? DEFAULT_SNAPSHOT_APPROVAL_NOTIFY_ENDPOINT_ID;
    if (
      typeof endpointId !== 'string' ||
      !SNAPSHOT_APPROVAL_NOTIFY_ENDPOINT_ID_PATTERN.test(endpointId)
    ) {
      invalid('outbox endpointId must be an endpoint identifier');
    }
    const priority = input.priority ?? DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_PRIORITY;
    if (!isOutboxPriority(priority)) {
      invalid(
        `outbox priority must be one of ${SNAPSHOT_APPROVAL_OUTBOX_PRIORITIES.join(', ')}`,
      );
    }
    const ttlMs = input.ttlMs ?? null;
    if (
      ttlMs !== null &&
      !isIntegerInRange(
        ttlMs,
        MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS,
        MAX_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS,
      )
    ) {
      invalid(
        `outbox ttlMs must be null or an integer in [${MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS}, ${MAX_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS}]`,
      );
    }
    const createdMs = this.#nowMs();
    const createdAt = new Date(createdMs).toISOString();
    const expiresAt = ttlMs === null ? null : new Date(createdMs + ttlMs).toISOString();
    let evicted: SnapshotApprovalOutboxEntry | null = null;
    if (this.#entries.size >= MAX_SNAPSHOT_APPROVAL_OUTBOX_ENTRIES) {
      const oldest = [...this.#entries.values()].sort(
        (left, right) =>
          Number(left.deliveryId.slice(1)) - Number(right.deliveryId.slice(1)),
      )[0]!;
      this.#entries.delete(oldest.deliveryId);
      evicted = oldest;
    }
    const sequence = this.#nextSequence;
    this.#nextSequence = sequence + 1;
    const entry: SnapshotApprovalOutboxEntry = Object.freeze({
      deliveryId: `d${sequence}`,
      tenant: input.tenant,
      approvalId: input.approvalId,
      endpointId,
      event: input.event,
      digest: input.digest,
      body: input.body,
      state: 'pending',
      attempts: 0,
      createdAt,
      nextAttemptAt: createdAt,
      lastAttemptAt: null,
      lastStatus: null,
      lastError: null,
      deliveredAt: null,
      priority,
      expiresAt,
      expiredAt: null,
    });
    this.#entries.set(entry.deliveryId, entry);
    try {
      this.#persist();
    } catch (thrown) {
      this.#entries.delete(entry.deliveryId);
      this.#nextSequence = sequence;
      if (evicted !== null) this.#entries.set(evicted.deliveryId, evicted);
      throw thrown;
    }
    return entry;
  }

  /** One delivery visible to `tenant`, or `null`. */
  get(tenant: string, deliveryId: string): SnapshotApprovalOutboxEntry | null {
    if (!isDeliveryId(deliveryId)) return null;
    this.#expireOverdue(this.#nowMs());
    const entry = this.#entries.get(deliveryId);
    if (entry === undefined) return null;
    if (entry.tenant !== tenant) return null;
    return entry;
  }

  /**
   * One page of deliveries of one tenant in ascending identifier order,
   * filtered by state. `limit` keeps the most recent N matched deliveries,
   * `before` only considers older deliveries, and `nextBefore` is the cursor
   * for the next older page or `null` when the page reaches the oldest match.
   */
  page(tenant: string, query: SnapshotApprovalOutboxQuery = {}): SnapshotApprovalOutboxPage {
    if (!isBoundedString(tenant, MAX_TENANT_LENGTH)) {
      invalid('outbox tenant must be a non-empty string');
    }
    const state = query.state ?? 'all';
    if (!isOutboxListState(state)) {
      invalid(`outbox state filter ${String(state)} is not supported`);
    }
    const priority = query.priority;
    if (priority !== undefined && !isOutboxPriority(priority)) {
      invalid(`outbox priority filter ${String(priority)} is not supported`);
    }
    this.#expireOverdue(this.#nowMs());
    const limit = query.limit;
    if (
      limit !== undefined &&
      !isIntegerInRange(limit, 1, MAX_SNAPSHOT_APPROVAL_OUTBOX_ENTRIES)
    ) {
      invalid(`outbox list limit must be an integer in [1, ${MAX_SNAPSHOT_APPROVAL_OUTBOX_ENTRIES}]`);
    }
    const before = query.before;
    let beforeSequence: number | null = null;
    if (before !== undefined) {
      if (!isDeliveryId(before)) {
        invalid('outbox before cursor must be a delivery identifier');
      }
      beforeSequence = Number(before.slice(1));
    }
    const records: SnapshotApprovalOutboxEntry[] = [];
    for (const entry of this.#entries.values()) {
      if (entry.tenant !== tenant) continue;
      if (beforeSequence !== null && Number(entry.deliveryId.slice(1)) >= beforeSequence) {
        continue;
      }
      if (state !== 'all' && entry.state !== state) continue;
      if (priority !== undefined && entry.priority !== priority) continue;
      records.push(entry);
    }
    records.sort(
      (left, right) => Number(left.deliveryId.slice(1)) - Number(right.deliveryId.slice(1)),
    );
    const sliced =
      limit === undefined ? records : records.slice(Math.max(0, records.length - limit));
    const nextBefore =
      sliced.length > 0 && sliced.length < records.length ? sliced[0]!.deliveryId : null;
    return Object.freeze({ deliveries: Object.freeze(sliced), nextBefore });
  }

  /** Pending deliveries of `tenant` whose `nextAttemptAt` is due now. */
  due(tenant: string): readonly SnapshotApprovalOutboxEntry[] {
    if (!isBoundedString(tenant, MAX_TENANT_LENGTH)) {
      invalid('outbox tenant must be a non-empty string');
    }
    return this.#dueWhere((entry) => entry.tenant === tenant);
  }

  /** Pending deliveries of every tenant whose `nextAttemptAt` is due now. */
  dueAll(): readonly SnapshotApprovalOutboxEntry[] {
    return this.#dueWhere(() => true);
  }

  #dueWhere(predicate: (entry: SnapshotApprovalOutboxEntry) => boolean): readonly SnapshotApprovalOutboxEntry[] {
    const nowMs = this.#nowMs();
    this.#expireOverdue(nowMs);
    const entries = [...this.#entries.values()]
      .filter(
        (entry) =>
          predicate(entry) &&
          entry.state === 'pending' &&
          entry.nextAttemptAt !== null &&
          Date.parse(entry.nextAttemptAt) <= nowMs,
      )
      .sort((left, right) => {
        const byPriority =
          PRIORITY_RANK[right.priority] - PRIORITY_RANK[left.priority];
        if (byPriority !== 0) return byPriority;
        return Number(left.deliveryId.slice(1)) - Number(right.deliveryId.slice(1));
      });
    return Object.freeze(entries);
  }

  /**
   * Record one delivery attempt for a pending entry. A successful attempt
   * settles the entry as `delivered`; a failed attempt schedules the next
   * attempt with exponential backoff capped by `retryMaxDelayMs`, or settles
   * the entry as a `dead` letter once the attempt budget is spent.
   */
  recordAttempt(input: SnapshotApprovalOutboxAttemptInput): SnapshotApprovalOutboxEntry {
    if (!isBoundedString(input.tenant, MAX_TENANT_LENGTH)) {
      invalid('outbox tenant must be a non-empty string');
    }
    this.#expireOverdue(this.#nowMs());
    const entry = this.#requireEntry(input.tenant, input.deliveryId);
    if (entry.state !== 'pending') {
      throw new NovaError(
        'E_SNAPSHOT_APPROVAL_OUTBOX_STATE',
        `snapshot approval delivery ${input.deliveryId} is ${entry.state}`,
        { deliveryId: input.deliveryId, state: entry.state },
      );
    }
    if (
      input.status !== null &&
      !isIntegerInRange(input.status, MIN_HTTP_STATUS, MAX_HTTP_STATUS)
    ) {
      invalid('outbox delivery status must be null or an HTTP status code');
    }
    const nowMs = this.#nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const attempts = entry.attempts + 1;
    const previousBreaker = this.#breakers.get(entry.endpointId);
    if (input.ok) {
      this.#breakers.delete(entry.endpointId);
    } else {
      const consecutiveFailures = (previousBreaker?.consecutiveFailures ?? 0) + 1;
      this.#breakers.set(
        entry.endpointId,
        Object.freeze({
          endpointId: entry.endpointId,
          consecutiveFailures,
          openUntil:
            consecutiveFailures >= input.policy.breakerFailureThreshold
              ? new Date(nowMs + input.policy.breakerCooldownMs).toISOString()
              : (previousBreaker === undefined ? null : previousBreaker.openUntil),
        }),
      );
    }
    let next: SnapshotApprovalOutboxEntry;
    if (input.ok) {
      next = Object.freeze({
        ...entry,
        state: 'delivered' as const,
        attempts,
        nextAttemptAt: null,
        lastAttemptAt: nowIso,
        lastStatus: input.status,
        lastError: null,
        deliveredAt: nowIso,
      });
    } else if (attempts >= input.policy.maxAttempts) {
      next = Object.freeze({
        ...entry,
        state: 'dead' as const,
        attempts,
        nextAttemptAt: null,
        lastAttemptAt: nowIso,
        lastStatus: input.status,
        lastError: normalizeAttemptError(input.error, input.status),
        deliveredAt: null,
      });
    } else {
      const baseDelay = Math.min(
        input.policy.retryMaxDelayMs,
        input.policy.retryBaseMs * 2 ** (attempts - 1),
      );
      const jitter =
        input.policy.retryJitterPercent === 0
          ? 0
          : Math.floor(
              (baseDelay * input.policy.retryJitterPercent * this.#sampleRandom()) / 100,
            );
      const delay = Math.min(input.policy.retryMaxDelayMs, baseDelay + jitter);
      next = Object.freeze({
        ...entry,
        state: 'pending' as const,
        attempts,
        nextAttemptAt: new Date(nowMs + delay).toISOString(),
        lastAttemptAt: nowIso,
        lastStatus: input.status,
        lastError: normalizeAttemptError(input.error, input.status),
        deliveredAt: null,
      });
    }
    this.#entries.set(entry.deliveryId, next);
    try {
      this.#persist();
    } catch (thrown) {
      this.#entries.set(entry.deliveryId, entry);
      if (previousBreaker === undefined) this.#breakers.delete(entry.endpointId);
      else this.#breakers.set(entry.endpointId, previousBreaker);
      throw thrown;
    }
    return next;
  }

  /**
   * Re-arm a settled delivery (`dead` or `delivered`) as a pending entry with
   * a fresh attempt budget. A delivery that is still pending answers
   * `E_SNAPSHOT_APPROVAL_OUTBOX_STATE`. When `endpointIds` is given, a
   * delivery whose endpoint is not listed answers `E_VALIDATION_FAILED`.
   */
  replay(
    tenant: string,
    deliveryId: string,
    endpointIds?: readonly string[],
    ttlMs: number | null = null,
  ): SnapshotApprovalOutboxEntry {
    if (!isBoundedString(tenant, MAX_TENANT_LENGTH)) {
      invalid('outbox tenant must be a non-empty string');
    }
    if (
      ttlMs !== null &&
      !isIntegerInRange(
        ttlMs,
        MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS,
        MAX_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS,
      )
    ) {
      invalid(
        `outbox ttlMs must be null or an integer in [${MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS}, ${MAX_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS}]`,
      );
    }
    const nowMs = this.#nowMs();
    this.#expireOverdue(nowMs);
    const entry = this.#requireEntry(tenant, deliveryId);
    if (endpointIds !== undefined && !endpointIds.includes(entry.endpointId)) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `snapshot approval delivery ${deliveryId} targets an unknown endpoint`,
        { deliveryId, endpointId: entry.endpointId },
      );
    }
    if (entry.state === 'pending') {
      throw new NovaError(
        'E_SNAPSHOT_APPROVAL_OUTBOX_STATE',
        `snapshot approval delivery ${deliveryId} is pending`,
        { deliveryId, state: entry.state },
      );
    }
    const nowIso = new Date(nowMs).toISOString();
    const next: SnapshotApprovalOutboxEntry = Object.freeze({
      ...entry,
      state: 'pending' as const,
      attempts: 0,
      nextAttemptAt: nowIso,
      lastAttemptAt: null,
      lastStatus: null,
      lastError: null,
      deliveredAt: null,
      expiresAt: ttlMs === null ? null : new Date(nowMs + ttlMs).toISOString(),
      expiredAt: null,
    });
    this.#entries.set(deliveryId, next);
    try {
      this.#persist();
    } catch (thrown) {
      this.#entries.set(deliveryId, entry);
      throw thrown;
    }
    return next;
  }

  /** Whether the circuit breaker of `endpointId` currently blocks deliveries. */
  isBlocked(endpointId: string): boolean {
    return this.endpointState(endpointId).blocked;
  }

  /**
   * Reserve a due pending delivery for one in-flight attempt and return its
   * current entry. Answers `null` when the delivery does not exist for the
   * tenant, is not pending, is already in flight, its `nextAttemptAt` lies in
   * the future, or the endpoint already holds `maxConcurrent` active claims,
   * so overlapping flushes and stale due snapshots skip it instead of sending
   * the same delivery twice. The claim expires after `claimLeaseMs`.
   */
  claim(
    tenant: string,
    deliveryId: string,
    maxConcurrent?: number,
  ): SnapshotApprovalOutboxEntry | null {
    if (!isBoundedString(tenant, MAX_TENANT_LENGTH)) {
      invalid('outbox tenant must be a non-empty string');
    }
    if (!isDeliveryId(deliveryId)) {
      invalid('outbox deliveryId must be a delivery identifier');
    }
    if (
      maxConcurrent !== undefined &&
      !isIntegerInRange(maxConcurrent, 1, MAX_SNAPSHOT_APPROVAL_NOTIFY_MAX_CONCURRENT)
    ) {
      invalid(
        `outbox maxConcurrent must be an integer in [1, ${MAX_SNAPSHOT_APPROVAL_NOTIFY_MAX_CONCURRENT}]`,
      );
    }
    const nowMs = this.#nowMs();
    this.#expireOverdue(nowMs);
    this.#pruneInFlight(nowMs);
    const entry = this.#entries.get(deliveryId);
    if (entry === undefined || entry.tenant !== tenant) return null;
    if (entry.state !== 'pending' || this.#inFlight.has(deliveryId)) return null;
    if (Date.parse(entry.nextAttemptAt as string) > nowMs) return null;
    if (
      maxConcurrent !== undefined &&
      this.#activeClaimsForEndpoint(entry.endpointId) >= maxConcurrent
    ) {
      return null;
    }
    this.#inFlight.set(deliveryId, nowMs + this.#claimLeaseMs);
    return entry;
  }

  /** Release the in-flight claim of a delivery; unclaimed identifiers are ignored. */
  release(deliveryId: string): void {
    if (!isDeliveryId(deliveryId)) {
      invalid('outbox deliveryId must be a delivery identifier');
    }
    this.#inFlight.delete(deliveryId);
  }

  /** Identifiers of deliveries currently claimed for an in-flight attempt, in identifier order. */
  inFlight(): readonly string[] {
    this.#pruneInFlight(this.#nowMs());
    return Object.freeze(
      [...this.#inFlight.keys()].sort(
        (left, right) => Number(left.slice(1)) - Number(right.slice(1)),
      ),
    );
  }

  /** Active in-flight claims of one endpoint at the current clock instant. */
  inFlightForEndpoint(endpointId: string): number {
    if (
      typeof endpointId !== 'string' ||
      !SNAPSHOT_APPROVAL_NOTIFY_ENDPOINT_ID_PATTERN.test(endpointId)
    ) {
      invalid('outbox endpointId must be an endpoint identifier');
    }
    this.#pruneInFlight(this.#nowMs());
    return this.#activeClaimsForEndpoint(endpointId);
  }

  /**
   * Delivery counts, due backlog, in-flight attempts, delivery latency and the
   * oldest pending age of one tenant at the current clock instant.
   */
  metrics(tenant: string): SnapshotApprovalOutboxMetrics {
    if (!isBoundedString(tenant, MAX_TENANT_LENGTH)) {
      invalid('outbox tenant must be a non-empty string');
    }
    const nowMs = this.#nowMs();
    this.#expireOverdue(nowMs);
    this.#pruneInFlight(nowMs);
    let pending = 0;
    let delivered = 0;
    let dead = 0;
    let expired = 0;
    let due = 0;
    let inFlight = 0;
    let oldestPendingAgeMs: number | null = null;
    let minMs = Number.POSITIVE_INFINITY;
    let maxMs = 0;
    let sumMs = 0;
    for (const entry of this.#entries.values()) {
      if (entry.tenant !== tenant) continue;
      if (entry.state === 'pending') {
        pending += 1;
        if (this.#inFlight.has(entry.deliveryId)) inFlight += 1;
        if (Date.parse(entry.nextAttemptAt as string) <= nowMs) due += 1;
        const age = Math.max(0, nowMs - Date.parse(entry.createdAt));
        if (oldestPendingAgeMs === null || age > oldestPendingAgeMs) oldestPendingAgeMs = age;
      } else if (entry.state === 'delivered') {
        delivered += 1;
        const latency = Date.parse(entry.deliveredAt as string) - Date.parse(entry.createdAt);
        if (latency < minMs) minMs = latency;
        if (latency > maxMs) maxMs = latency;
        sumMs += latency;
      } else if (entry.state === 'expired') {
        expired += 1;
      } else {
        dead += 1;
      }
    }
    return Object.freeze({
      total: pending + delivered + dead + expired,
      pending,
      delivered,
      dead,
      expired,
      due,
      inFlight,
      latency:
        delivered === 0
          ? null
          : Object.freeze({
              minMs,
              maxMs,
              averageMs: Math.round(sumMs / delivered),
            }),
      oldestPendingAgeMs,
    });
  }

  /** Circuit-breaker view of one endpoint at the current clock instant. */
  endpointState(endpointId: string): SnapshotApprovalOutboxEndpointState {
    const breaker = this.#breakers.get(endpointId);
    const nowMs = this.#nowMs();
    const openUntil = breaker === undefined ? null : breaker.openUntil;
    return Object.freeze({
      endpointId,
      consecutiveFailures: breaker === undefined ? 0 : breaker.consecutiveFailures,
      openUntil,
      blocked: openUntil !== null && Date.parse(openUntil) > nowMs,
    });
  }

  /** Circuit-breaker records of every endpoint with recorded failures, by id. */
  breakers(): readonly SnapshotApprovalOutboxBreaker[] {
    return Object.freeze(
      [...this.#breakers.values()].sort((left, right) =>
        left.endpointId.localeCompare(right.endpointId),
      ),
    );
  }

  #nowMs(): number {
    const nowMs = this.#clock();
    if (!Number.isFinite(nowMs)) invalid('outbox clock must be a finite millisecond value');
    return nowMs;
  }

  #sampleRandom(): number {
    const sample = this.#random();
    if (!Number.isFinite(sample) || sample < 0 || sample >= 1) {
      invalid('outbox random source must return a number in [0, 1)');
    }
    return sample;
  }

  #pruneInFlight(nowMs: number): void {
    for (const [deliveryId, expiresAtMs] of this.#inFlight) {
      if (expiresAtMs <= nowMs) this.#inFlight.delete(deliveryId);
    }
  }

  /**
   * Move pending deliveries whose `expiresAt` has passed into the `expired`
   * terminal state and persist the transition once. A failed write rolls every
   * transitioned entry back so memory matches the durable document.
   */
  #expireOverdue(nowMs: number): void {
    const nowIso = new Date(nowMs).toISOString();
    const transitions: Array<{
      readonly previous: SnapshotApprovalOutboxEntry;
      readonly next: SnapshotApprovalOutboxEntry;
    }> = [];
    for (const entry of this.#entries.values()) {
      if (entry.state !== 'pending') continue;
      if (entry.expiresAt === null) continue;
      if (Date.parse(entry.expiresAt) > nowMs) continue;
      transitions.push({
        previous: entry,
        next: Object.freeze({
          ...entry,
          state: 'expired' as const,
          nextAttemptAt: null,
          expiredAt: nowIso,
        }),
      });
    }
    if (transitions.length === 0) return;
    for (const transition of transitions) {
      this.#entries.set(transition.next.deliveryId, transition.next);
    }
    try {
      this.#persist();
    } catch (thrown) {
      for (const transition of transitions) {
        this.#entries.set(transition.previous.deliveryId, transition.previous);
      }
      throw thrown;
    }
  }

  #activeClaimsForEndpoint(endpointId: string): number {
    let active = 0;
    for (const deliveryId of this.#inFlight.keys()) {
      const entry = this.#entries.get(deliveryId);
      if (entry !== undefined && entry.endpointId === endpointId) active += 1;
    }
    return active;
  }

  #requireEntry(tenant: string, deliveryId: string): SnapshotApprovalOutboxEntry {
    if (!isDeliveryId(deliveryId)) {
      invalid('outbox deliveryId must be a delivery identifier');
    }
    const entry = this.#entries.get(deliveryId);
    if (entry === undefined || entry.tenant !== tenant) {
      throw new NovaError('E_NOT_FOUND', `snapshot approval delivery ${deliveryId} not found`, {
        deliveryId,
      });
    }
    return entry;
  }

  #load(file: string): void {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      throw new NovaError(
        'E_SNAPSHOT_APPROVAL_OUTBOX_STORE_FAILED',
        `snapshot approval outbox state could not be read: ${snapshotApprovalFailure(error).message}`,
      );
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text) as unknown;
    } catch {
      return outboxCorrupt('snapshot approval outbox state is not valid JSON');
    }
    const parsed = parseOutboxDocument(raw);
    this.#nextSequence = parsed.nextSequence;
    for (const entry of parsed.entries) this.#entries.set(entry.deliveryId, entry);
    for (const breaker of parsed.breakers) this.#breakers.set(breaker.endpointId, breaker);
  }

  #persist(): void {
    if (this.#file === null) return;
    const entries = [...this.#entries.values()].sort(
      (left, right) => Number(left.deliveryId.slice(1)) - Number(right.deliveryId.slice(1)),
    );
    const breakers = [...this.#breakers.values()].sort((left, right) =>
      left.endpointId.localeCompare(right.endpointId),
    );
    const text = canonicalJson({
      schema: SNAPSHOT_APPROVAL_OUTBOX_SCHEMA,
      nextSequence: this.#nextSequence,
      entries,
      breakers,
    });
    const temporary = `${this.#file}.tmp`;
    try {
      writeFileSync(temporary, text, { mode: 0o600 });
      chmodSync(temporary, 0o600);
      renameSync(temporary, this.#file);
    } catch (error) {
      throw new NovaError(
        'E_SNAPSHOT_APPROVAL_OUTBOX_STORE_FAILED',
        `snapshot approval outbox state could not be persisted: ${snapshotApprovalFailure(error).message}`,
      );
    }
  }
}

/** Network target of one webhook attempt. */
export interface SnapshotApprovalWebhookTarget {
  readonly url: string;
  readonly secret: string | null;
  readonly timeoutMs: number;
}

/**
 * Send one single webhook attempt for a stored delivery using its persisted
 * body and digest, with the optional HMAC-SHA256 signature over the body.
 */
export async function sendSnapshotApprovalWebhook(
  target: SnapshotApprovalWebhookTarget,
  event: SnapshotApprovalNotifyEvent,
  digest: string,
  body: string,
): Promise<SnapshotApprovalWebhookAttempt> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    [SNAPSHOT_APPROVAL_NOTIFY_EVENT_HEADER]: event,
    [SNAPSHOT_APPROVAL_NOTIFY_DELIVERY_HEADER]: digest,
  };
  if (target.secret !== null) {
    headers[SNAPSHOT_APPROVAL_NOTIFY_SIGNATURE_HEADER] = `sha256=${createHmac(
      'sha256',
      target.secret,
    )
      .update(body, 'utf8')
      .digest('hex')}`;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), target.timeoutMs);
  let outcome: SnapshotApprovalWebhookAttempt;
  try {
    const response = await fetch(target.url, {
      method: 'POST',
      headers,
      body,
      signal: controller.signal,
    });
    const status = response.status;
    await response.text();
    outcome = response.ok
      ? Object.freeze({ ok: true, status, error: null })
      : Object.freeze({ ok: false, status, error: `HTTP ${status}` });
  } catch (thrown) {
    outcome = Object.freeze({
      ok: false,
      status: null,
      error: snapshotApprovalFailure(thrown).message,
    });
  } finally {
    clearTimeout(timer);
  }
  return outcome;
}

/**
 * Persist one delivery for every endpoint subscribed to `event` without
 * sending anything. Deliveries follow endpoint declaration order; an event
 * that no endpoint subscribes to queues nothing.
 */
export function enqueueSnapshotApprovalEventToEndpoints(
  outbox: SnapshotApprovalOutbox,
  notify: ResolvedSnapshotApprovalNotifyOptions,
  policy: ResolvedSnapshotApprovalOutboxOptions,
  event: SnapshotApprovalNotifyEvent,
  record: SnapshotApprovalRecord,
): readonly SnapshotApprovalOutboxQueuedDelivery[] {
  const subscribed = notify.endpoints.filter((endpoint) => endpoint.events.includes(event));
  if (subscribed.length === 0) return Object.freeze([]);
  const payload = buildSnapshotApprovalWebhookPayload(event, record);
  const priority = policy.eventPriorities[event];
  const queued: SnapshotApprovalOutboxQueuedDelivery[] = [];
  for (const endpoint of subscribed) {
    const entry = outbox.enqueue({
      tenant: record.tenant,
      approvalId: record.approvalId,
      event,
      digest: payload.digest,
      body: payload.body,
      endpointId: endpoint.id,
      priority,
      ttlMs: policy.deliveryTtlMs,
    });
    queued.push(Object.freeze({ entry, endpointId: endpoint.id }));
  }
  return Object.freeze(queued);
}

function unclaimedNotification(
  event: SnapshotApprovalNotifyEvent,
  deliveryId: string,
  endpoint: ResolvedSnapshotApprovalNotifyEndpoint,
  busy: boolean,
): SnapshotApprovalNotification {
  return Object.freeze({
    event,
    delivered: false,
    attempts: 0,
    status: null,
    error: busy
      ? `delivery ${deliveryId} is already in flight`
      : `endpoint ${endpoint.id} concurrency limit reached`,
  });
}

/**
 * Run one delivery attempt for a queued or pending delivery against the
 * endpoint it was queued for. An open circuit breaker, an endpoint at its
 * concurrency limit or a delivery already in flight keeps the entry pending
 * without spending an attempt. The claim is always released after the
 * attempt settles.
 */
export async function attemptSnapshotApprovalDelivery(
  outbox: SnapshotApprovalOutbox,
  notify: ResolvedSnapshotApprovalNotifyOptions,
  policy: ResolvedSnapshotApprovalOutboxOptions,
  tenant: string,
  deliveryId: string,
): Promise<SnapshotApprovalOutboxDeliveryResult> {
  if (!isBoundedString(tenant, MAX_TENANT_LENGTH)) {
    invalid('outbox tenant must be a non-empty string');
  }
  if (!isDeliveryId(deliveryId)) {
    invalid('outbox deliveryId must be a delivery identifier');
  }
  const entry = outbox.get(tenant, deliveryId);
  if (entry === null) {
    throw new NovaError('E_NOT_FOUND', `snapshot approval delivery ${deliveryId} not found`, {
      deliveryId,
    });
  }
  const endpoint = notify.endpoints.find((candidate) => candidate.id === entry.endpointId);
  if (endpoint === undefined) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `snapshot approval endpoint ${entry.endpointId} is not configured`,
      { endpointId: entry.endpointId },
    );
  }
  if (outbox.isBlocked(endpoint.id)) {
    return Object.freeze({
      entry,
      notification: Object.freeze({
        event: entry.event,
        delivered: false,
        attempts: 0,
        status: null,
        error: `endpoint ${endpoint.id} circuit is open`,
      }),
    });
  }
  if (entry.state === 'expired') {
    return Object.freeze({
      entry,
      notification: Object.freeze({
        event: entry.event,
        delivered: false,
        attempts: 0,
        status: null,
        error: `delivery ${deliveryId} expired`,
      }),
    });
  }
  const claimed = outbox.claim(tenant, deliveryId, endpoint.maxConcurrent);
  if (claimed === null) {
    return Object.freeze({
      entry,
      notification: unclaimedNotification(
        entry.event,
        deliveryId,
        endpoint,
        outbox.inFlight().includes(deliveryId),
      ),
    });
  }
  try {
    const attempt = await sendSnapshotApprovalWebhook(
      endpoint,
      entry.event,
      entry.digest,
      entry.body,
    );
    const settled = outbox.recordAttempt({
      tenant,
      deliveryId,
      ok: attempt.ok,
      status: attempt.status,
      error: attempt.error,
      policy,
    });
    return Object.freeze({ entry: settled, notification: notificationFor(entry.event, attempt) });
  } finally {
    outbox.release(deliveryId);
  }
}

async function deliverSnapshotApprovalEventToEndpoint(
  outbox: SnapshotApprovalOutbox,
  notify: ResolvedSnapshotApprovalNotifyOptions,
  policy: ResolvedSnapshotApprovalOutboxOptions,
  endpoint: ResolvedSnapshotApprovalNotifyEndpoint,
  event: SnapshotApprovalNotifyEvent,
  record: SnapshotApprovalRecord,
): Promise<SnapshotApprovalOutboxDeliveryResult> {
  const payload = buildSnapshotApprovalWebhookPayload(event, record);
  const entry = outbox.enqueue({
    tenant: record.tenant,
    approvalId: record.approvalId,
    event,
    digest: payload.digest,
    body: payload.body,
    endpointId: endpoint.id,
    priority: policy.eventPriorities[event],
    ttlMs: policy.deliveryTtlMs,
  });
  return attemptSnapshotApprovalDelivery(outbox, notify, policy, record.tenant, entry.deliveryId);
}

/**
 * Queue one approval event for the primary endpoint, persist it, and run its
 * first delivery attempt. The returned notification mirrors the immediate
 * attempt; the entry records the durable state (`delivered`, `pending` with
 * `nextAttemptAt`, or `dead`).
 */
export async function deliverSnapshotApprovalEvent(
  outbox: SnapshotApprovalOutbox,
  notify: ResolvedSnapshotApprovalNotifyOptions,
  policy: ResolvedSnapshotApprovalOutboxOptions,
  event: SnapshotApprovalNotifyEvent,
  record: SnapshotApprovalRecord,
): Promise<SnapshotApprovalOutboxDeliveryResult> {
  return deliverSnapshotApprovalEventToEndpoint(
    outbox,
    notify,
    policy,
    notify.endpoints[0]!,
    event,
    record,
  );
}

/**
 * Queue one approval event for every endpoint subscribed to it, persist each
 * delivery and run its first attempt. Endpoints with an open circuit breaker
 * keep their delivery pending without spending an attempt, and endpoints at
 * their concurrency limit keep it pending for a later flush. Results follow
 * the endpoint declaration order; an event that no endpoint subscribes to
 * queues nothing and returns an empty list.
 */
export async function deliverSnapshotApprovalEventToEndpoints(
  outbox: SnapshotApprovalOutbox,
  notify: ResolvedSnapshotApprovalNotifyOptions,
  policy: ResolvedSnapshotApprovalOutboxOptions,
  event: SnapshotApprovalNotifyEvent,
  record: SnapshotApprovalRecord,
): Promise<readonly SnapshotApprovalOutboxDeliveryResult[]> {
  const queued = enqueueSnapshotApprovalEventToEndpoints(outbox, notify, policy, event, record);
  const results: SnapshotApprovalOutboxDeliveryResult[] = [];
  for (const delivery of queued) {
    results.push(
      await attemptSnapshotApprovalDelivery(
        outbox,
        notify,
        policy,
        delivery.entry.tenant,
        delivery.entry.deliveryId,
      ),
    );
  }
  return Object.freeze(results);
}

async function flushSnapshotApprovalEntries(
  outbox: SnapshotApprovalOutbox,
  notify: ResolvedSnapshotApprovalNotifyOptions,
  policy: ResolvedSnapshotApprovalOutboxOptions,
  due: readonly SnapshotApprovalOutboxEntry[],
): Promise<SnapshotApprovalOutboxFlushResult> {
  let attempted = 0;
  let delivered = 0;
  let dead = 0;
  for (const candidate of due) {
    const endpoint = notify.endpoints.find(
      (candidateEndpoint) => candidateEndpoint.id === candidate.endpointId,
    );
    if (endpoint === undefined || outbox.isBlocked(candidate.endpointId)) continue;
    const entry = outbox.claim(candidate.tenant, candidate.deliveryId, endpoint.maxConcurrent);
    if (entry === null) continue;
    try {
      const attempt = await sendSnapshotApprovalWebhook(
        endpoint,
        entry.event,
        entry.digest,
        entry.body,
      );
      attempted += 1;
      const settled = outbox.recordAttempt({
        tenant: entry.tenant,
        deliveryId: entry.deliveryId,
        ok: attempt.ok,
        status: attempt.status,
        error: attempt.error,
        policy,
      });
      if (settled.state === 'delivered') delivered += 1;
      else if (settled.state === 'dead') dead += 1;
    } finally {
      outbox.release(entry.deliveryId);
    }
  }
  return Object.freeze({
    attempted,
    delivered,
    retried: attempted - delivered - dead,
    dead,
  });
}

/**
 * Attempt every due pending delivery of one tenant once and report the counts.
 * Entries whose `nextAttemptAt` is still in the future, whose endpoint was
 * removed from the configuration, whose endpoint circuit breaker is open or
 * whose endpoint already holds its concurrency limit of active claims are left
 * untouched and not counted as attempted.
 */
export async function flushSnapshotApprovalOutbox(
  outbox: SnapshotApprovalOutbox,
  notify: ResolvedSnapshotApprovalNotifyOptions,
  policy: ResolvedSnapshotApprovalOutboxOptions,
  tenant: string,
): Promise<SnapshotApprovalOutboxFlushResult> {
  return flushSnapshotApprovalEntries(outbox, notify, policy, outbox.due(tenant));
}

/**
 * Attempt every due pending delivery of every tenant once in delivery
 * identifier order and report the aggregated counts.
 */
export async function flushDueSnapshotApprovalOutbox(
  outbox: SnapshotApprovalOutbox,
  notify: ResolvedSnapshotApprovalNotifyOptions,
  policy: ResolvedSnapshotApprovalOutboxOptions,
): Promise<SnapshotApprovalOutboxFlushResult> {
  return flushSnapshotApprovalEntries(outbox, notify, policy, outbox.dueAll());
}

/**
 * Re-arm a settled delivery and run its next delivery attempt immediately with
 * the persisted body and digest against the endpoint it was queued for. The
 * immediate attempt follows the same circuit-breaker and concurrency rules as
 * any other delivery, so a busy endpoint leaves the re-armed delivery pending.
 */
export async function replaySnapshotApprovalOutboxDelivery(
  outbox: SnapshotApprovalOutbox,
  notify: ResolvedSnapshotApprovalNotifyOptions,
  policy: ResolvedSnapshotApprovalOutboxOptions,
  tenant: string,
  deliveryId: string,
): Promise<SnapshotApprovalOutboxReplayResult> {
  const replayed = outbox.replay(
    tenant,
    deliveryId,
    notify.endpoints.map((endpoint) => endpoint.id),
    policy.deliveryTtlMs,
  );
  const attempted = await attemptSnapshotApprovalDelivery(
    outbox,
    notify,
    policy,
    tenant,
    replayed.deliveryId,
  );
  return Object.freeze({
    delivery: attempted.entry,
    notification: attempted.notification,
  });
}

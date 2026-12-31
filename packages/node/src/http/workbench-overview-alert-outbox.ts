/**
 * Durable webhook outbox for Workbench overview alert notifications.
 *
 * When the composition root configures `overviewAlertNotify`, every alert
 * transition into `firing` or back to `inactive` becomes a delivery entry:
 * silenced events are recorded as `suppressed` without an attempt, while
 * other events start `pending` and are attempted immediately. Failed attempts
 * stay pending with an exponentially growing `nextAttemptAt` until the
 * configured attempt budget is spent and the entry becomes a dead letter.
 * Dead entries can be replayed explicitly; successful deliveries become
 * `delivered`.
 *
 * The outbox is one atomically replaced schema document (`0600`) under
 * `dataDir`, guarded by an insertion sequence and bounded entry cap. A
 * malformed or unreadable document loads as an empty outbox instead of
 * failing startup. Bodies are rendered once and replayed verbatim so a
 * receiver can deduplicate on the `x-nova-alert-delivery` header, and an
 * optional shared secret signs the exact body with HMAC-SHA256. Tokens and
 * secrets never appear in entries, errors or logs.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  WORKBENCH_OVERVIEW_ALERT_NOTIFICATION_EVENTS,
  isWorkbenchOverviewAlertId,
  type WorkbenchOverviewAlertNotification,
  type WorkbenchOverviewAlertNotificationEvent,
} from '@agentix-e/novadb-extension-workbench';
import { isPlainObject } from '../envelope.ts';
import { ConfigError, NovaError } from '../errors.ts';

/** Metadata file written under the data directory. */
export const WORKBENCH_OVERVIEW_ALERT_OUTBOX_FILE = 'workbench-overview-alert-outbox.json';

/** Schema version written to the outbox document. */
export const WORKBENCH_OVERVIEW_ALERT_OUTBOX_SCHEMA = 1;

/** Upper bound on delivery entries kept in one outbox. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ENTRIES = 128;

/** Delivery states stored in the outbox. */
export const WORKBENCH_OVERVIEW_ALERT_DELIVERY_STATES = Object.freeze([
  'pending',
  'delivered',
  'dead',
  'suppressed',
] as const);

/** State filters accepted by outbox listings. */
export const WORKBENCH_OVERVIEW_ALERT_OUTBOX_LIST_STATES = Object.freeze([
  'all',
  'pending',
  'delivered',
  'dead',
  'suppressed',
] as const);

/** Default timeout of one webhook attempt in ms. */
export const DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_TIMEOUT_MS = 5_000;

/** Smallest accepted webhook timeout in ms. */
export const MIN_WORKBENCH_OVERVIEW_ALERT_NOTIFY_TIMEOUT_MS = 100;

/** Largest accepted webhook timeout in ms. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_TIMEOUT_MS = 30_000;

/** Default attempts before a delivery becomes a dead letter. */
export const DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_MAX_ATTEMPTS = 5;

/** Largest accepted attempt budget. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_MAX_ATTEMPTS = 10;

/** Default first retry delay in ms. */
export const DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_BASE_DELAY_MS = 1_000;

/** Smallest accepted first retry delay in ms. */
export const MIN_WORKBENCH_OVERVIEW_ALERT_NOTIFY_BASE_DELAY_MS = 10;

/** Largest accepted first retry delay in ms. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_BASE_DELAY_MS = 60_000;

/** Upper cap of the exponential retry delay in ms. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_RETRY_DELAY_MS = 3_600_000;

/** Header carrying the stable delivery identifier. */
export const WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER = 'x-nova-alert-delivery';

/** Header carrying the notification event name. */
export const WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER = 'x-nova-alert-event';

/** Header carrying the optional HMAC-SHA256 body signature. */
export const WORKBENCH_OVERVIEW_ALERT_SIGNATURE_HEADER = 'x-nova-alert-signature';

/** Largest stored body accepted when loading a document. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_BODY_LENGTH = 4_096;

/** Largest stored error message accepted when loading a document. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ERROR_LENGTH = 512;

const DELIVERY_ID_PATTERN = /^d[1-9][0-9]{0,9}$/;
const ENTRY_KEYS: ReadonlySet<string> = new Set([
  'deliveryId',
  'ruleId',
  'event',
  'state',
  'attempts',
  'maxAttempts',
  'body',
  'createdAt',
  'nextAttemptAt',
  'lastAttemptAt',
  'lastStatus',
  'lastError',
  'deliveredAt',
]);
const DOCUMENT_KEYS: ReadonlySet<string> = new Set(['schema', 'sequence', 'entries']);
const NOTIFY_KEYS: ReadonlySet<string> = new Set([
  'url',
  'token',
  'secret',
  'timeoutMs',
  'maxAttempts',
  'baseDelayMs',
]);
const MAX_NOTIFY_URL_LENGTH = 2_048;
const MAX_NOTIFY_CREDENTIAL_LENGTH = 512;

/** State of one delivery entry. */
export type WorkbenchOverviewAlertDeliveryState =
  (typeof WORKBENCH_OVERVIEW_ALERT_DELIVERY_STATES)[number];

/** Listing filter accepted by the outbox. */
export type WorkbenchOverviewAlertOutboxListState =
  (typeof WORKBENCH_OVERVIEW_ALERT_OUTBOX_LIST_STATES)[number];

/** Outbound webhook configuration accepted by the server options. */
export interface WorkbenchOverviewAlertNotifyOptions {
  readonly url: string;
  readonly token?: string;
  readonly secret?: string;
  readonly timeoutMs?: number;
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
}

/** Validated, frozen webhook configuration. */
export interface ResolvedWorkbenchOverviewAlertNotifyOptions {
  readonly url: string;
  readonly token: string | null;
  readonly secret: string | null;
  readonly timeoutMs: number;
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
}

/** Persisted outbox delivery entry. */
export interface WorkbenchOverviewAlertDeliveryEntry {
  readonly deliveryId: string;
  readonly ruleId: string;
  readonly event: WorkbenchOverviewAlertNotificationEvent;
  readonly state: WorkbenchOverviewAlertDeliveryState;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly body: string;
  readonly createdAt: number;
  readonly nextAttemptAt: number | null;
  readonly lastAttemptAt: number | null;
  readonly lastStatus: number | null;
  readonly lastError: string | null;
  readonly deliveredAt: number | null;
}

/** Delivery counts per state. */
export interface WorkbenchOverviewAlertOutboxCounts {
  readonly pending: number;
  readonly delivered: number;
  readonly dead: number;
  readonly suppressed: number;
}

/** Options accepted by {@link WorkbenchOverviewAlertOutbox}. */
export interface WorkbenchOverviewAlertOutboxOptions {
  readonly endpoint: ResolvedWorkbenchOverviewAlertNotifyOptions;
  readonly filePath?: string;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseBoundedInteger(
  value: unknown,
  path: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new ConfigError(path, `must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseCredential(value: unknown, path: string): string | null {
  if (value === undefined) return null;
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_NOTIFY_CREDENTIAL_LENGTH ||
    /\s/.test(value)
  ) {
    throw new ConfigError(
      path,
      `must be a non-empty string without whitespace of at most ${MAX_NOTIFY_CREDENTIAL_LENGTH} characters`,
    );
  }
  return value;
}

/**
 * Validate the `overviewAlertNotify` server option. Rejects unknown fields,
 * non-HTTP(S) URLs, embedded credentials, empty or whitespace credentials and
 * out-of-range budgets with `ConfigError` at startup instead of on the first
 * alert.
 */
export function parseWorkbenchOverviewAlertNotifyOptions(
  value: unknown,
): ResolvedWorkbenchOverviewAlertNotifyOptions {
  if (!isPlainObject(value)) {
    throw new ConfigError('overviewAlertNotify', 'must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!NOTIFY_KEYS.has(key)) {
      throw new ConfigError('overviewAlertNotify', `option ${key} is not supported`);
    }
  }
  const rawUrl = value['url'];
  let parsedUrl: URL | null = null;
  if (
    typeof rawUrl === 'string' &&
    rawUrl.length > 0 &&
    rawUrl.length <= MAX_NOTIFY_URL_LENGTH
  ) {
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      parsedUrl = null;
    }
  }
  if (
    parsedUrl === null ||
    (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') ||
    parsedUrl.hostname.length === 0
  ) {
    throw new ConfigError('overviewAlertNotify.url', 'must be an http or https URL');
  }
  if (parsedUrl.username !== '' || parsedUrl.password !== '') {
    throw new ConfigError('overviewAlertNotify.url', 'must not embed credentials');
  }
  const timeoutMs = parseBoundedInteger(
    value['timeoutMs'],
    'overviewAlertNotify.timeoutMs',
    DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_TIMEOUT_MS,
    MIN_WORKBENCH_OVERVIEW_ALERT_NOTIFY_TIMEOUT_MS,
    MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_TIMEOUT_MS,
  );
  const maxAttempts = parseBoundedInteger(
    value['maxAttempts'],
    'overviewAlertNotify.maxAttempts',
    DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_MAX_ATTEMPTS,
    1,
    MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_MAX_ATTEMPTS,
  );
  const baseDelayMs = parseBoundedInteger(
    value['baseDelayMs'],
    'overviewAlertNotify.baseDelayMs',
    DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_BASE_DELAY_MS,
    MIN_WORKBENCH_OVERVIEW_ALERT_NOTIFY_BASE_DELAY_MS,
    MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_BASE_DELAY_MS,
  );
  return Object.freeze({
    url: rawUrl as string,
    token: parseCredential(value['token'], 'overviewAlertNotify.token'),
    secret: parseCredential(value['secret'], 'overviewAlertNotify.secret'),
    timeoutMs,
    maxAttempts,
    baseDelayMs,
  });
}

function nullableBoundedInteger(value: unknown, min: number, max: number): value is number | null {
  if (value === null) return true;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function decodeEntry(value: unknown): WorkbenchOverviewAlertDeliveryEntry | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!ENTRY_KEYS.has(key)) return null;
  }
  const deliveryId = value['deliveryId'];
  if (typeof deliveryId !== 'string' || !DELIVERY_ID_PATTERN.test(deliveryId)) return null;
  const ruleId = value['ruleId'];
  if (!isWorkbenchOverviewAlertId(ruleId)) return null;
  const event = value['event'];
  if (!(WORKBENCH_OVERVIEW_ALERT_NOTIFICATION_EVENTS as readonly unknown[]).includes(event)) {
    return null;
  }
  const state = value['state'];
  if (!(WORKBENCH_OVERVIEW_ALERT_DELIVERY_STATES as readonly unknown[]).includes(state)) {
    return null;
  }
  const maxAttempts = value['maxAttempts'];
  if (
    typeof maxAttempts !== 'number' ||
    !Number.isSafeInteger(maxAttempts) ||
    maxAttempts < 1 ||
    maxAttempts > MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_MAX_ATTEMPTS
  ) {
    return null;
  }
  const attempts = value['attempts'];
  if (typeof attempts !== 'number' || !Number.isSafeInteger(attempts) || attempts < 0 || attempts > maxAttempts) {
    return null;
  }
  const body = value['body'];
  if (
    typeof body !== 'string' ||
    body.length === 0 ||
    body.length > MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_BODY_LENGTH
  ) {
    return null;
  }
  const createdAt = value['createdAt'];
  if (!isNonNegativeInteger(createdAt)) return null;
  const nextAttemptAt = value['nextAttemptAt'];
  if (!nullableBoundedInteger(nextAttemptAt, 0, Number.MAX_SAFE_INTEGER)) return null;
  const lastAttemptAt = value['lastAttemptAt'];
  if (!nullableBoundedInteger(lastAttemptAt, 0, Number.MAX_SAFE_INTEGER)) return null;
  const lastStatus = value['lastStatus'];
  if (!nullableBoundedInteger(lastStatus, 100, 599)) return null;
  const lastError = value['lastError'];
  if (
    lastError !== null &&
    (typeof lastError !== 'string' || lastError.length > MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ERROR_LENGTH)
  ) {
    return null;
  }
  const deliveredAt = value['deliveredAt'];
  if (!nullableBoundedInteger(deliveredAt, 0, Number.MAX_SAFE_INTEGER)) return null;
  if (state === 'pending') {
    if (attempts >= maxAttempts || nextAttemptAt === null || deliveredAt !== null) return null;
  } else if (state === 'delivered') {
    if (attempts < 1 || nextAttemptAt !== null || deliveredAt === null) return null;
  } else if (state === 'dead') {
    if (attempts !== maxAttempts || nextAttemptAt !== null || deliveredAt !== null) return null;
  } else if (attempts !== 0 || nextAttemptAt !== null || deliveredAt !== null) {
    return null;
  }
  return Object.freeze({
    deliveryId,
    ruleId,
    event: event as WorkbenchOverviewAlertNotificationEvent,
    state: state as WorkbenchOverviewAlertDeliveryState,
    attempts,
    maxAttempts,
    body,
    createdAt,
    nextAttemptAt,
    lastAttemptAt,
    lastStatus,
    lastError,
    deliveredAt,
  });
}

interface DecodedOutboxDocument {
  readonly sequence: number;
  readonly entries: readonly WorkbenchOverviewAlertDeliveryEntry[];
}

function decodeDocument(value: unknown): DecodedOutboxDocument | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!DOCUMENT_KEYS.has(key)) return null;
  }
  if (value['schema'] !== WORKBENCH_OVERVIEW_ALERT_OUTBOX_SCHEMA) return null;
  const sequence = value['sequence'];
  if (!isNonNegativeInteger(sequence)) return null;
  const rawEntries = value['entries'];
  if (!Array.isArray(rawEntries)) return null;
  if (rawEntries.length > MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ENTRIES) return null;
  const entries: WorkbenchOverviewAlertDeliveryEntry[] = [];
  let previous = 0;
  for (const raw of rawEntries) {
    const entry = decodeEntry(raw);
    if (entry === null) return null;
    const numericId = Number(entry.deliveryId.slice(1));
    if (numericId <= previous || numericId > sequence) return null;
    previous = numericId;
    entries.push(entry);
  }
  return { sequence, entries: Object.freeze(entries) };
}

interface DeliveryOutcome {
  readonly ok: boolean;
  readonly status: number | null;
  readonly error: string | null;
}

/** Durable, bounded outbox that delivers alert notifications over HTTP. */
export class WorkbenchOverviewAlertOutbox {
  readonly #endpoint: ResolvedWorkbenchOverviewAlertNotifyOptions;
  readonly #filePath: string | null;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  #entries: WorkbenchOverviewAlertDeliveryEntry[] = [];
  #sequence = 0;
  #chain: Promise<void> = Promise.resolve();

  constructor(options: WorkbenchOverviewAlertOutboxOptions) {
    this.#endpoint = options.endpoint;
    this.#filePath = options.filePath ?? null;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? (() => Date.now());
    this.#restore();
  }

  #restore(): void {
    if (this.#filePath === null) return;
    let text: string;
    try {
      text = readFileSync(this.#filePath, 'utf8');
    } catch {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    const document = decodeDocument(parsed);
    if (document === null) return;
    this.#sequence = document.sequence;
    this.#entries = [...document.entries];
  }

  #save(): void {
    if (this.#filePath === null) return;
    const payload = `${JSON.stringify({
      schema: WORKBENCH_OVERVIEW_ALERT_OUTBOX_SCHEMA,
      sequence: this.#sequence,
      entries: this.#entries,
    })}\n`;
    const temporary = `${this.#filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dirname(this.#filePath), { recursive: true });
      writeFileSync(temporary, payload, { encoding: 'utf8', mode: 0o600 });
      renameSync(temporary, this.#filePath);
    } catch {
      try {
        unlinkSync(temporary);
      } catch {
        // A write that failed before creating the temporary file leaves nothing to remove.
      }
    }
  }

  /**
   * Append one notification delivery. `silenced: true` records the event as
   * `suppressed` without scheduling an attempt. When the entry cap is reached
   * the oldest non-pending entry is evicted first (or the oldest entry when
   * every entry is pending).
   */
  enqueue(
    notification: WorkbenchOverviewAlertNotification,
    options: { readonly silenced?: boolean } = {},
  ): WorkbenchOverviewAlertDeliveryEntry {
    const createdAt = this.#now();
    this.#sequence += 1;
    const deliveryId = `d${this.#sequence}`;
    const silenced = options.silenced === true;
    const entry: WorkbenchOverviewAlertDeliveryEntry = Object.freeze({
      deliveryId,
      ruleId: notification.ruleId,
      event: notification.event,
      state: silenced ? 'suppressed' : 'pending',
      attempts: 0,
      maxAttempts: this.#endpoint.maxAttempts,
      body: JSON.stringify({ deliveryId, ...notification }),
      createdAt,
      nextAttemptAt: silenced ? null : createdAt,
      lastAttemptAt: null,
      lastStatus: null,
      lastError: null,
      deliveredAt: null,
    });
    while (this.#entries.length >= MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ENTRIES) {
      const index = this.#entries.findIndex((candidate) => candidate.state !== 'pending');
      this.#entries.splice(index === -1 ? 0 : index, 1);
    }
    this.#entries.push(entry);
    this.#save();
    return entry;
  }

  /** Frozen entries in insertion order, optionally filtered by state. */
  list(
    state: WorkbenchOverviewAlertOutboxListState = 'all',
  ): readonly WorkbenchOverviewAlertDeliveryEntry[] {
    return Object.freeze(
      state === 'all'
        ? [...this.#entries]
        : this.#entries.filter((entry) => entry.state === state),
    );
  }

  /** Delivery counts per state. */
  counts(): WorkbenchOverviewAlertOutboxCounts {
    let pending = 0;
    let delivered = 0;
    let dead = 0;
    let suppressed = 0;
    for (const entry of this.#entries) {
      if (entry.state === 'pending') pending += 1;
      else if (entry.state === 'delivered') delivered += 1;
      else if (entry.state === 'dead') dead += 1;
      else suppressed += 1;
    }
    return Object.freeze({ pending, delivered, dead, suppressed });
  }

  /**
   * Attempt every pending entry whose `nextAttemptAt` has passed. Calls are
   * serialized so overlapping flushes never deliver the same entry twice.
   */
  flush(): Promise<void> {
    const run = this.#chain.then(() => this.#flushDue());
    this.#chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #flushDue(): Promise<void> {
    const now = this.#now();
    const due = this.#entries.filter(
      (entry) =>
        entry.state === 'pending' &&
        entry.nextAttemptAt !== null &&
        entry.nextAttemptAt <= now,
    );
    for (const entry of due) {
      const attemptAt = this.#now();
      const attempts = entry.attempts + 1;
      const outcome = await this.#deliver(entry);
      const index = this.#entries.findIndex(
        (candidate) => candidate.deliveryId === entry.deliveryId,
      );
      if (index === -1) continue;
      let updated: WorkbenchOverviewAlertDeliveryEntry;
      if (outcome.ok) {
        updated = Object.freeze({
          ...entry,
          state: 'delivered',
          attempts,
          lastAttemptAt: attemptAt,
          lastStatus: outcome.status,
          lastError: null,
          nextAttemptAt: null,
          deliveredAt: attemptAt,
        });
      } else if (attempts >= entry.maxAttempts) {
        updated = Object.freeze({
          ...entry,
          state: 'dead',
          attempts,
          lastAttemptAt: attemptAt,
          lastStatus: outcome.status,
          lastError: outcome.error,
          nextAttemptAt: null,
          deliveredAt: null,
        });
      } else {
        const delay = Math.min(
          this.#endpoint.baseDelayMs * 2 ** (attempts - 1),
          MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_RETRY_DELAY_MS,
        );
        updated = Object.freeze({
          ...entry,
          state: 'pending',
          attempts,
          lastAttemptAt: attemptAt,
          lastStatus: outcome.status,
          lastError: outcome.error,
          nextAttemptAt: attemptAt + delay,
          deliveredAt: null,
        });
      }
      this.#entries[index] = updated;
      this.#save();
    }
  }

  async #deliver(entry: WorkbenchOverviewAlertDeliveryEntry): Promise<DeliveryOutcome> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      [WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER]: entry.deliveryId,
      [WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER]: entry.event,
    };
    if (this.#endpoint.token !== null) {
      headers['authorization'] = `Bearer ${this.#endpoint.token}`;
    }
    if (this.#endpoint.secret !== null) {
      headers[WORKBENCH_OVERVIEW_ALERT_SIGNATURE_HEADER] =
        `sha256=${createHmac('sha256', this.#endpoint.secret).update(entry.body).digest('hex')}`;
    }
    try {
      const response = await this.#fetch(this.#endpoint.url, {
        method: 'POST',
        headers,
        body: entry.body,
        signal: AbortSignal.timeout(this.#endpoint.timeoutMs),
      });
      const text = await response.text();
      if (response.ok) {
        return { ok: true, status: response.status, error: null };
      }
      const detail = text.slice(0, 200);
      const error =
        detail.length === 0
          ? `webhook responded ${response.status}`
          : `webhook responded ${response.status}: ${detail}`;
      return { ok: false, status: response.status, error: error.slice(0, MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ERROR_LENGTH) };
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      const error = message.length === 0 ? 'webhook delivery failed' : message;
      return { ok: false, status: null, error: error.slice(0, MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ERROR_LENGTH) };
    }
  }

  /**
   * Return a dead delivery to `pending` with a fresh attempt budget and an
   * immediate schedule. Returns `null` when the delivery does not exist and
   * rejects other states with 422 `E_VIEW_BAD_INPUT`.
   */
  replay(deliveryId: string): WorkbenchOverviewAlertDeliveryEntry | null {
    const index = this.#entries.findIndex((entry) => entry.deliveryId === deliveryId);
    if (index === -1) return null;
    const entry = this.#entries[index]!;
    if (entry.state !== 'dead') {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `alert delivery ${deliveryId} is ${entry.state}; only dead deliveries can be replayed`,
      );
    }
    const updated: WorkbenchOverviewAlertDeliveryEntry = Object.freeze({
      ...entry,
      state: 'pending',
      attempts: 0,
      nextAttemptAt: this.#now(),
      lastAttemptAt: null,
      lastStatus: null,
      lastError: null,
      deliveredAt: null,
    });
    this.#entries[index] = updated;
    this.#save();
    return updated;
  }
}

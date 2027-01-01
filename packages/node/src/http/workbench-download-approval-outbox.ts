/**
 * Durable webhook outbox for Workbench download approval notifications.
 *
 * One atomically replaced schema 1 document (`0600`) under `dataDir` holds the
 * bounded delivery table in creation order. When the composition root
 * configures `workbenchDownloadApproval.notify`, requesting, approving,
 * rejecting or withdrawing an approval enqueues one notification entry and a
 * periodic scheduler flushes due entries over HTTP. Failed attempts stay
 * pending with an exponentially growing next-attempt timestamp until the
 * configured attempt budget is spent and the entry becomes a dead letter;
 * dead entries can be replayed explicitly. Successful deliveries become
 * delivered. A malformed document loads as an empty outbox instead of
 * failing startup, and persistence is best effort: a failed write leaves the
 * in-memory table intact.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATIONS,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_BODY_LENGTH,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_ERROR_LENGTH,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_MAX_ATTEMPTS,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_RETRY_DELAY_MS,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_DELIVERY_HEADER,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_EVENT_HEADER,
  buildWorkbenchDownloadApprovalNotification,
  filterWorkbenchDownloadApprovalNotifications,
  isWorkbenchDownloadApprovalId,
  isWorkbenchDownloadApprovalKind,
  isWorkbenchDownloadApprovalNotificationDeliveryId,
  isWorkbenchDownloadApprovalNotificationDeliveryState,
  isWorkbenchDownloadApprovalNotificationEvent,
  workbenchOverviewAlertRetryDelayMs,
  type WorkbenchDownloadApproval,
  type WorkbenchDownloadApprovalNotificationEntry,
  type WorkbenchDownloadApprovalNotificationEvent,
  type WorkbenchDownloadApprovalNotificationListPage,
  type WorkbenchDownloadApprovalNotificationListQuery,
} from '@agentix-e/novadb-extension-workbench';
import { isPlainObject } from '../envelope.ts';
import { NovaError } from '../errors.ts';
import type { WorkbenchDownloadApprovalNotifySettings } from './workbench-download-approvals.ts';

/** File inside `dataDir` holding the persisted notification deliveries. */
export const WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_FILE =
  'workbench-download-approval-outbox.json';

/** Schema version written to the notification outbox document. */
export const WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_SCHEMA = 1;

const DOCUMENT_KEYS: ReadonlySet<string> = new Set(['schema', 'entries']);
const ENTRY_KEYS: ReadonlySet<string> = new Set([
  'deliveryId',
  'approvalId',
  'kind',
  'event',
  'state',
  'attempts',
  'maxAttempts',
  'createdAt',
  'nextAttemptAt',
  'lastAttemptAt',
  'deliveredAt',
  'lastStatusCode',
  'lastError',
  'body',
]);

/** Options accepted by {@link WorkbenchDownloadApprovalOutbox}. */
export interface WorkbenchDownloadApprovalOutboxOptions {
  /** Optional document path; when set, deliveries load from and persist there. */
  readonly filePath?: string;
  readonly settings: WorkbenchDownloadApprovalNotifySettings;
  /** Optional clock returning epoch milliseconds; defaults to `Date.now`. */
  readonly now?: () => number;
  /** Optional delivery identifier generator; defaults to eight random bytes. */
  readonly newId?: () => string;
  /** Optional fetch implementation; defaults to the runtime fetch. */
  readonly fetch?: typeof fetch;
  /** Optional table bound (1..128); defaults to the shared maximum. */
  readonly maxEntries?: number;
}

interface DeliveryOutcome {
  readonly ok: boolean;
  readonly status: number | null;
  readonly error: string | null;
}

function isBoundedInteger(value: unknown, minimum: number, maximum: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= minimum &&
    value <= maximum
  );
}

function decodeEntry(value: unknown): WorkbenchDownloadApprovalNotificationEntry | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!ENTRY_KEYS.has(key)) return null;
  }
  const deliveryId = value['deliveryId'];
  const approvalId = value['approvalId'];
  const kind = value['kind'];
  const event = value['event'];
  const state = value['state'];
  const attempts = value['attempts'];
  const maxAttempts = value['maxAttempts'];
  if (!isWorkbenchDownloadApprovalNotificationDeliveryId(deliveryId)) return null;
  if (!isWorkbenchDownloadApprovalId(approvalId)) return null;
  if (!isWorkbenchDownloadApprovalKind(kind)) return null;
  if (!isWorkbenchDownloadApprovalNotificationEvent(event)) return null;
  if (!isWorkbenchDownloadApprovalNotificationDeliveryState(state)) return null;
  if (!isBoundedInteger(maxAttempts, 1, MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_MAX_ATTEMPTS)) {
    return null;
  }
  if (!isBoundedInteger(attempts, 0, maxAttempts)) return null;
  const createdAt = value['createdAt'];
  const nextAttemptAt = value['nextAttemptAt'];
  const lastAttemptAt = value['lastAttemptAt'];
  const deliveredAt = value['deliveredAt'];
  const lastStatusCode = value['lastStatusCode'];
  const lastError = value['lastError'];
  const body = value['body'];
  if (!isBoundedInteger(createdAt, 0, Number.MAX_SAFE_INTEGER)) return null;
  if (
    nextAttemptAt !== null &&
    !isBoundedInteger(nextAttemptAt, 0, Number.MAX_SAFE_INTEGER)
  ) {
    return null;
  }
  if (
    lastAttemptAt !== null &&
    !isBoundedInteger(lastAttemptAt, 0, Number.MAX_SAFE_INTEGER)
  ) {
    return null;
  }
  if (
    deliveredAt !== null &&
    !isBoundedInteger(deliveredAt, 0, Number.MAX_SAFE_INTEGER)
  ) {
    return null;
  }
  if (lastStatusCode !== null && !isBoundedInteger(lastStatusCode, 100, 599)) return null;
  if (
    lastError !== null &&
    (typeof lastError !== 'string' ||
      lastError.length < 1 ||
      lastError.length > MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_ERROR_LENGTH)
  ) {
    return null;
  }
  if (
    typeof body !== 'string' ||
    body.length < 1 ||
    body.length > MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_BODY_LENGTH
  ) {
    return null;
  }
  if (state === 'pending') {
    if (nextAttemptAt === null || deliveredAt !== null || attempts >= maxAttempts) return null;
  } else if (state === 'delivered') {
    if (nextAttemptAt !== null || deliveredAt === null || attempts < 1) return null;
  } else if (nextAttemptAt !== null || deliveredAt !== null || attempts < maxAttempts) {
    return null;
  }
  return Object.freeze({
    deliveryId,
    approvalId,
    kind,
    event,
    state,
    attempts,
    maxAttempts,
    createdAt,
    nextAttemptAt,
    lastAttemptAt,
    deliveredAt,
    lastStatusCode,
    lastError,
    body,
  });
}

function decodeDocument(
  value: unknown,
): readonly WorkbenchDownloadApprovalNotificationEntry[] | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!DOCUMENT_KEYS.has(key)) return null;
  }
  if (value['schema'] !== WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_SCHEMA) return null;
  const rawEntries = value['entries'];
  if (!Array.isArray(rawEntries)) return null;
  if (rawEntries.length > MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATIONS) return null;
  const seen = new Set<string>();
  const entries: WorkbenchDownloadApprovalNotificationEntry[] = [];
  for (const raw of rawEntries) {
    const entry = decodeEntry(raw);
    if (entry === null) return null;
    if (seen.has(entry.deliveryId)) return null;
    seen.add(entry.deliveryId);
    entries.push(entry);
  }
  return Object.freeze(entries);
}

function randomDeliveryId(): string {
  return `dln-${randomBytes(8).toString('hex')}`;
}

function deliveryFailureMessage(cause: unknown): string {
  if (cause instanceof Error && cause.message.length > 0) return cause.message;
  return String(cause);
}

/** Bounded, persisted webhook outbox for download approval notifications. */
export class WorkbenchDownloadApprovalOutbox {
  readonly #filePath: string | null;
  readonly #settings: WorkbenchDownloadApprovalNotifySettings;
  readonly #now: () => number;
  readonly #newId: () => string;
  readonly #fetch: typeof fetch;
  readonly #maxEntries: number;
  #entries: readonly WorkbenchDownloadApprovalNotificationEntry[] = Object.freeze([]);
  #chain: Promise<void> = Promise.resolve();

  constructor(options: WorkbenchDownloadApprovalOutboxOptions) {
    this.#filePath = options.filePath ?? null;
    this.#settings = options.settings;
    this.#now = options.now ?? (() => Date.now());
    this.#newId = options.newId ?? randomDeliveryId;
    this.#fetch = options.fetch ?? globalThis.fetch;
    const maxEntries = options.maxEntries ?? MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATIONS;
    if (
      !Number.isSafeInteger(maxEntries) ||
      maxEntries < 1 ||
      maxEntries > MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATIONS
    ) {
      throw new RangeError(
        `maxEntries must be an integer between 1 and ${MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATIONS}`,
      );
    }
    this.#maxEntries = maxEntries;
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
    const entries = decodeDocument(parsed);
    if (entries === null) return;
    this.#entries = entries;
  }

  #save(): void {
    if (this.#filePath === null) return;
    const payload = `${JSON.stringify({
      schema: WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_SCHEMA,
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

  #allocateId(): string {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = this.#newId();
      if (!isWorkbenchDownloadApprovalNotificationDeliveryId(candidate)) {
        throw new RangeError('notification delivery identifier generator returned a malformed identifier');
      }
      if (!this.#entries.some((entry) => entry.deliveryId === candidate)) return candidate;
    }
    throw new Error('notification delivery identifier generator exhausted unique identifiers');
  }

  /**
   * Record one notification for an approval event. Returns the frozen delivery
   * entry; when the table is full the oldest entry is dropped.
   */
  enqueue(
    approval: WorkbenchDownloadApproval,
    event: WorkbenchDownloadApprovalNotificationEvent,
    actor: string,
    reason: string | null,
    occurredAt: number,
  ): WorkbenchDownloadApprovalNotificationEntry {
    const payload = buildWorkbenchDownloadApprovalNotification(
      approval,
      event,
      actor,
      reason,
      occurredAt,
    );
    const entry: WorkbenchDownloadApprovalNotificationEntry = Object.freeze({
      deliveryId: this.#allocateId(),
      approvalId: approval.approvalId,
      kind: approval.kind,
      event,
      state: 'pending',
      attempts: 0,
      maxAttempts: this.#settings.maxAttempts,
      createdAt: occurredAt,
      nextAttemptAt: occurredAt,
      lastAttemptAt: null,
      deliveredAt: null,
      lastStatusCode: null,
      lastError: null,
      body: JSON.stringify(payload),
    });
    const next = [...this.#entries, entry];
    while (next.length > this.#maxEntries) next.shift();
    this.#entries = Object.freeze(next);
    this.#save();
    return entry;
  }

  /**
   * Attempt every due pending delivery in creation order until none is due.
   * Concurrent calls are serialized so one entry is never attempted twice by
   * overlapping flushes.
   */
  flush(): Promise<void> {
    const run = this.#chain.then(() => this.#drain());
    this.#chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #drain(): Promise<void> {
    for (;;) {
      const now = this.#now();
      const due = this.#entries.find(
        (entry) =>
          entry.state === 'pending' &&
          entry.nextAttemptAt !== null &&
          entry.nextAttemptAt <= now,
      );
      if (due === undefined) return;
      const outcome = await this.#deliver(due);
      this.#applyOutcome(due.deliveryId, outcome);
    }
  }

  async #deliver(entry: WorkbenchDownloadApprovalNotificationEntry): Promise<DeliveryOutcome> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      [WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_DELIVERY_HEADER]: entry.deliveryId,
      [WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_EVENT_HEADER]: entry.event,
    };
    if (this.#settings.token !== null) {
      headers['authorization'] = `Bearer ${this.#settings.token}`;
    }
    try {
      const response = await this.#fetch(this.#settings.url, {
        method: 'POST',
        headers,
        body: entry.body,
        signal: AbortSignal.timeout(this.#settings.timeoutMs),
      });
      const text = await response.text();
      if (response.ok) {
        return { ok: true, status: response.status, error: null };
      }
      const detail = text.slice(0, 200);
      const prefix = `webhook responded ${response.status}`;
      const error = (detail.length === 0 ? prefix : `${prefix}: ${detail}`).slice(
        0,
        MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_ERROR_LENGTH,
      );
      return { ok: false, status: response.status, error };
    } catch (cause) {
      const error = `webhook delivery failed: ${deliveryFailureMessage(cause)}`.slice(
        0,
        MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_ERROR_LENGTH,
      );
      return { ok: false, status: null, error };
    }
  }

  #applyOutcome(deliveryId: string, outcome: DeliveryOutcome): void {
    const index = this.#entries.findIndex((entry) => entry.deliveryId === deliveryId);
    if (index < 0) return;
    const entry = this.#entries[index]!;
    const at = this.#now();
    const attempts = entry.attempts + 1;
    let updated: WorkbenchDownloadApprovalNotificationEntry;
    if (outcome.ok) {
      updated = Object.freeze({
        ...entry,
        state: 'delivered',
        attempts,
        nextAttemptAt: null,
        lastAttemptAt: at,
        deliveredAt: at,
        lastStatusCode: outcome.status,
        lastError: null,
      });
    } else if (attempts >= entry.maxAttempts) {
      updated = Object.freeze({
        ...entry,
        state: 'dead',
        attempts,
        nextAttemptAt: null,
        lastAttemptAt: at,
        lastStatusCode: outcome.status,
        lastError: outcome.error,
      });
    } else {
      updated = Object.freeze({
        ...entry,
        attempts,
        nextAttemptAt:
          at +
          workbenchOverviewAlertRetryDelayMs({
            attempts,
            baseDelayMs: this.#settings.baseDelayMs,
            maxDelayMs: MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_RETRY_DELAY_MS,
            jitterMs: 0,
            key: deliveryId,
          }),
        lastAttemptAt: at,
        lastStatusCode: outcome.status,
        lastError: outcome.error,
      });
    }
    this.#entries = Object.freeze(
      this.#entries.map((current, position) => (position === index ? updated : current)),
    );
    this.#save();
  }

  /**
   * Return one dead delivery to `pending` with a fresh attempt budget and an
   * immediate schedule. Returns `null` when the delivery does not exist and
   * rejects other states with 422 `E_VIEW_BAD_INPUT`.
   */
  replay(deliveryId: string): WorkbenchDownloadApprovalNotificationEntry | null {
    const index = this.#entries.findIndex((entry) => entry.deliveryId === deliveryId);
    if (index < 0) return null;
    const entry = this.#entries[index]!;
    if (entry.state !== 'dead') {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `download approval notification ${deliveryId} is ${entry.state}; only dead deliveries can be replayed`,
      );
    }
    const updated: WorkbenchDownloadApprovalNotificationEntry = Object.freeze({
      ...entry,
      state: 'pending',
      attempts: 0,
      nextAttemptAt: this.#now(),
      lastAttemptAt: null,
      deliveredAt: null,
      lastStatusCode: null,
      lastError: null,
    });
    this.#entries = Object.freeze(
      this.#entries.map((current, position) => (position === index ? updated : current)),
    );
    this.#save();
    return updated;
  }

  /** Return the requested newest-first page of retained notification deliveries. */
  list(
    query: WorkbenchDownloadApprovalNotificationListQuery,
  ): WorkbenchDownloadApprovalNotificationListPage {
    return filterWorkbenchDownloadApprovalNotifications([...this.#entries].reverse(), query);
  }
}

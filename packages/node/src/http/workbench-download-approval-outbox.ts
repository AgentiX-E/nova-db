/**
 * Durable webhook outbox for Workbench download approval notifications.
 *
 * One atomically replaced schema 3 document (`0600`) under `dataDir` holds the
 * bounded delivery table in creation order. When the composition root
 * configures `workbenchDownloadApproval.notify`, requesting, approving,
 * rejecting or withdrawing an approval fans the notification out to every
 * subscribed target as one entry per target and a periodic scheduler flushes
 * due entries over HTTP. Failed attempts stay pending with an exponentially
 * growing next-attempt timestamp until the target attempt budget is spent and
 * the entry becomes a dead letter; dead entries can be replayed explicitly,
 * individually or in bulk per target, and pending entries can be cancelled
 * before they are delivered. Terminal entries (delivered, dead or cancelled)
 * can be purged, optionally scoped to one target. A delivery whose target is
 * no longer configured becomes a dead letter immediately. Targets with an HMAC
 * signing secret sign a canonical string of the signed timestamp, delivery
 * identifier, event and exact body with HMAC-SHA256 so receivers can reject
 * replays; each attempt carries the attempt instant, a previous secret
 * retained by a rotation still at the outbox clock co-signs the same string
 * until its expiry, and unsigned targets receive no signature headers. Each
 * target renders its stored body in its configured format: the generic
 * notification JSON, a Slack Block Kit payload or a PagerDuty Events API v2
 * envelope whose routing key is injected only when the envelope is sent and is
 * therefore covered by the signature but absent from the stored body. Successful deliveries become delivered and can afterwards carry one
 * signed inbound receipt (`acknowledged` or `rejected`) posted back by the
 * target: the receipt signature covers its canonical fields and a signed
 * timestamp bounded by an accepted clock skew window, is verified against the
 * target's current or rotation-window previous secret, and the first receipt
 * is kept as-is while a repeated state is an idempotent duplicate and a
 * conflicting state is rejected. The target table can be replaced at runtime
 * (`updateTargets`) so a rotated signing secret applies to later attempts and
 * receipts. A malformed document loads as an empty outbox
 * instead of failing startup; schema 1, 2 and 3 documents written before later
 * fields existed load with their entries and a `null` receipt, and persistence
 * is best effort: a failed write leaves the in-memory table intact.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TARGET_ID,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATIONS,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_BODY_LENGTH,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_ERROR_LENGTH,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_MAX_ATTEMPTS,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_RETRY_DELAY_MS,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_DELIVERY_HEADER,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_EVENT_HEADER,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_SIGNATURE_HEADER,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_HEADER,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_PREVIOUS_HEADER,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_TIMESTAMP_HEADER,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_TARGET_HEADER,
  attachWorkbenchDownloadApprovalNotificationPagerDutyRoutingKey,
  buildWorkbenchDownloadApprovalNotification,
  filterWorkbenchDownloadApprovalNotifications,
  isWorkbenchDownloadApprovalId,
  isWorkbenchDownloadApprovalKind,
  isWorkbenchDownloadApprovalNotificationDeliveryId,
  isWorkbenchDownloadApprovalNotificationDeliveryState,
  isWorkbenchDownloadApprovalNotificationEvent,
  isWorkbenchDownloadApprovalNotificationTargetId,
  parseWorkbenchDownloadApprovalNotificationReceipt,
  parseWorkbenchDownloadApprovalNotificationReceiptInput,
  parseWorkbenchDownloadApprovalNotificationReceiptTimestamp,
  renderWorkbenchDownloadApprovalNotificationBody,
  resolveWorkbenchDownloadApprovalNotificationReceipt,
  summarizeWorkbenchDownloadApprovalNotifications,
  verifyWorkbenchDownloadApprovalNotificationReceiptSignature,
  workbenchDownloadApprovalNotificationSignature,
  workbenchOverviewAlertRetryDelayMs,
  type WorkbenchDownloadApproval,
  type WorkbenchDownloadApprovalNotificationEntry,
  type WorkbenchDownloadApprovalNotificationEvent,
  type WorkbenchDownloadApprovalNotificationListPage,
  type WorkbenchDownloadApprovalNotificationListQuery,
  type WorkbenchDownloadApprovalNotificationReceipt,
} from '@agentix-e/novadb-extension-workbench';
import { isPlainObject } from '../envelope.ts';
import { NovaError } from '../errors.ts';
import type {
  WorkbenchDownloadApprovalNotifySettings,
  WorkbenchDownloadApprovalNotifyTargetSettings,
} from './workbench-download-approvals.ts';

/** File inside `dataDir` holding the persisted notification deliveries. */
export const WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_FILE =
  'workbench-download-approval-outbox.json';

/** Schema version written to the notification outbox document. */
export const WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_SCHEMA = 4;

const DOCUMENT_KEYS: ReadonlySet<string> = new Set(['schema', 'entries']);
const ACCEPTED_SCHEMAS: ReadonlySet<unknown> = new Set([1, 2, 3, 4]);
const ENTRY_KEYS_V1: ReadonlySet<string> = new Set([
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
const ENTRY_KEYS_V2: ReadonlySet<string> = new Set(['targetId', ...ENTRY_KEYS_V1]);
const ENTRY_KEYS_V4: ReadonlySet<string> = new Set(['receipt', ...ENTRY_KEYS_V2]);

/** Receipt authentication headers forwarded from an inbound request. */
export interface WorkbenchDownloadApprovalNotificationReceiptHeaders {
  readonly timestamp: string | undefined;
  readonly signature: string | undefined;
}

/** Recorded receipt returned by {@link WorkbenchDownloadApprovalOutbox.recordReceipt}. */
export interface WorkbenchDownloadApprovalNotificationReceiptOutcome {
  readonly receipt: WorkbenchDownloadApprovalNotificationReceipt;
  readonly duplicate: boolean;
}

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

function decodeEntry(
  value: unknown,
  schema: unknown,
): WorkbenchDownloadApprovalNotificationEntry | null {
  if (!isPlainObject(value)) return null;
  const entryKeys =
    schema === 1 ? ENTRY_KEYS_V1 : schema === 4 ? ENTRY_KEYS_V4 : ENTRY_KEYS_V2;
  for (const key of Object.keys(value)) {
    if (!entryKeys.has(key)) return null;
  }
  const deliveryId = value['deliveryId'];
  const targetId = schema === 1 ? DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TARGET_ID : value['targetId'];
  const approvalId = value['approvalId'];
  const kind = value['kind'];
  const event = value['event'];
  const state = value['state'];
  const attempts = value['attempts'];
  const maxAttempts = value['maxAttempts'];
  if (!isWorkbenchDownloadApprovalNotificationDeliveryId(deliveryId)) return null;
  if (!isWorkbenchDownloadApprovalNotificationTargetId(targetId)) return null;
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
  } else if (state === 'dead') {
    if (nextAttemptAt !== null || deliveredAt !== null || attempts < maxAttempts) return null;
  } else if (nextAttemptAt !== null || deliveredAt !== null || attempts >= maxAttempts) {
    return null;
  }
  let receipt: WorkbenchDownloadApprovalNotificationReceipt | null = null;
  if (schema === 4) {
    const rawReceipt = value['receipt'];
    if (rawReceipt !== null) {
      try {
        receipt = parseWorkbenchDownloadApprovalNotificationReceipt(rawReceipt, 'entry.receipt');
      } catch {
        return null;
      }
      if (receipt.deliveryId !== deliveryId) return null;
    }
  }
  const receiptAllowed = receipt === null || state === 'delivered';
  if (!receiptAllowed) {
    return null;
  }
  return Object.freeze({
    deliveryId,
    targetId,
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
    receipt,
  });
}

function decodeDocument(
  value: unknown,
): readonly WorkbenchDownloadApprovalNotificationEntry[] | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!DOCUMENT_KEYS.has(key)) return null;
  }
  const schema = value['schema'];
  if (!ACCEPTED_SCHEMAS.has(schema)) return null;
  const rawEntries = value['entries'];
  if (!Array.isArray(rawEntries)) return null;
  if (rawEntries.length > MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATIONS) return null;
  const seen = new Set<string>();
  const entries: WorkbenchDownloadApprovalNotificationEntry[] = [];
  for (const raw of rawEntries) {
    const entry = decodeEntry(raw, schema);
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
  readonly #now: () => number;
  readonly #newId: () => string;
  readonly #fetch: typeof fetch;
  readonly #maxEntries: number;
  #targets: readonly WorkbenchDownloadApprovalNotifyTargetSettings[];
  #entries: readonly WorkbenchDownloadApprovalNotificationEntry[] = Object.freeze([]);
  #chain: Promise<void> = Promise.resolve();

  constructor(options: WorkbenchDownloadApprovalOutboxOptions) {
    this.#filePath = options.filePath ?? null;
    this.#targets = options.settings.targets;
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

  #allocateIds(count: number): string[] {
    const taken = new Set(this.#entries.map((entry) => entry.deliveryId));
    const ids: string[] = [];
    for (let position = 0; position < count; position += 1) {
      let allocated: string | null = null;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const candidate = this.#newId();
        if (!isWorkbenchDownloadApprovalNotificationDeliveryId(candidate)) {
          throw new RangeError('notification delivery identifier generator returned a malformed identifier');
        }
        if (!taken.has(candidate)) {
          allocated = candidate;
          break;
        }
      }
      if (allocated === null) {
        throw new Error('notification delivery identifier generator exhausted unique identifiers');
      }
      taken.add(allocated);
      ids.push(allocated);
    }
    return ids;
  }

  #targetFor(targetId: string): WorkbenchDownloadApprovalNotifyTargetSettings | undefined {
    return this.#targets.find((target) => target.id === targetId);
  }

  /**
   * Replace the target table at runtime, e.g. after a signing-secret rotation.
   * Pending entries keep their payload and are delivered with the current
   * target settings; entries of a target removed from the table become dead
   * letters on their next attempt.
   */
  updateTargets(targets: readonly WorkbenchDownloadApprovalNotifyTargetSettings[]): void {
    this.#targets = Object.freeze([...targets]);
  }

  /**
   * Fan one approval event out to every subscribed target. Returns the frozen
   * delivery entries created for the matching targets, or an empty array when
   * no target subscribes to the event and download kind. When the table is
   * full the oldest entries are dropped.
   */
  enqueue(
    approval: WorkbenchDownloadApproval,
    event: WorkbenchDownloadApprovalNotificationEvent,
    actor: string,
    reason: string | null,
    occurredAt: number,
  ): readonly WorkbenchDownloadApprovalNotificationEntry[] {
    const matchingTargets = this.#targets.filter(
      (target) =>
        (target.events === null || target.events.includes(event)) &&
        (target.kinds === null || target.kinds.includes(approval.kind)),
    );
    if (matchingTargets.length === 0) return Object.freeze([]);
    const payload = buildWorkbenchDownloadApprovalNotification(
      approval,
      event,
      actor,
      reason,
      occurredAt,
    );
    const deliveryIds = this.#allocateIds(matchingTargets.length);
    const created = matchingTargets.map((target, index) =>
      Object.freeze({
        deliveryId: deliveryIds[index]!,
        targetId: target.id,
        approvalId: approval.approvalId,
        kind: approval.kind,
        event,
        state: 'pending' as const,
        attempts: 0,
        maxAttempts: target.maxAttempts,
        createdAt: occurredAt,
        nextAttemptAt: occurredAt,
        lastAttemptAt: null,
        deliveredAt: null,
        lastStatusCode: null,
        lastError: null,
        body: renderWorkbenchDownloadApprovalNotificationBody(
          payload,
          target.format,
          target.slack,
        ),
        receipt: null,
      }),
    );
    const next = [...this.#entries, ...created];
    while (next.length > this.#maxEntries) next.shift();
    this.#entries = Object.freeze(next);
    this.#save();
    return Object.freeze(created);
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
      const target = this.#targetFor(due.targetId);
      if (target === undefined) {
        this.#retireUnconfigured(due.deliveryId);
        continue;
      }
      const outcome = await this.#deliver(due, target);
      this.#applyOutcome(due.deliveryId, outcome, target);
    }
  }

  #retireUnconfigured(deliveryId: string): void {
    const index = this.#entries.findIndex((entry) => entry.deliveryId === deliveryId);
    const entry = this.#entries[index]!;
    const updated: WorkbenchDownloadApprovalNotificationEntry = Object.freeze({
      ...entry,
      state: 'dead',
      attempts: entry.maxAttempts,
      nextAttemptAt: null,
      lastAttemptAt: this.#now(),
      lastStatusCode: null,
      lastError: `notification target "${entry.targetId}" is not configured`,
    });
    this.#entries = Object.freeze(
      this.#entries.map((current, position) => (position === index ? updated : current)),
    );
    this.#save();
  }

  async #deliver(
    entry: WorkbenchDownloadApprovalNotificationEntry,
    target: WorkbenchDownloadApprovalNotifyTargetSettings,
  ): Promise<DeliveryOutcome> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      [WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_DELIVERY_HEADER]: entry.deliveryId,
      [WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_EVENT_HEADER]: entry.event,
      [WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_TARGET_HEADER]: entry.targetId,
    };
    // A PagerDuty routing key never lands in the stored delivery body; it is
    // injected into the envelope actually sent, and the HMAC signature covers
    // those injected bytes.
    const body =
      target.pagerduty === null
        ? entry.body
        : attachWorkbenchDownloadApprovalNotificationPagerDutyRoutingKey(
            entry.body,
            target.pagerduty.routingKey,
          );
    if (target.token !== null) {
      headers['authorization'] = `Bearer ${target.token}`;
    }
    if (target.secret !== null) {
      const signedAt = this.#now();
      const signed = { deliveryId: entry.deliveryId, event: entry.event, body };
      headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_TIMESTAMP_HEADER] =
        String(signedAt);
      headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_HEADER] =
        workbenchDownloadApprovalNotificationSignature(target.secret, signed, signedAt);
      if (
        target.previousSecret !== null &&
        target.previousSecretExpiresAt !== null &&
        target.previousSecretExpiresAt > signedAt
      ) {
        headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_PREVIOUS_HEADER] =
          workbenchDownloadApprovalNotificationSignature(
            target.previousSecret,
            signed,
            signedAt,
          );
      }
    }
    try {
      const response = await this.#fetch(target.url, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(target.timeoutMs),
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

  #applyOutcome(
    deliveryId: string,
    outcome: DeliveryOutcome,
    target: WorkbenchDownloadApprovalNotifyTargetSettings,
  ): void {
    const index = this.#entries.findIndex((entry) => entry.deliveryId === deliveryId);
    if (index < 0) return;
    const entry = this.#entries[index]!;
    // A cancellation that landed while the HTTP attempt was in flight wins:
    // the attempt outcome is discarded and the entry stays cancelled.
    if (entry.state !== 'pending') return;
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
            baseDelayMs: target.baseDelayMs,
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

  /**
   * Cancel one pending delivery so no further attempt is made. Returns the
   * cancelled entry, or `null` when the delivery does not exist. Deliveries in
   * any other state are rejected with 422 `E_VIEW_BAD_INPUT`; a cancellation
   * that lands while an attempt is in flight discards that attempt's outcome.
   */
  cancel(deliveryId: string): WorkbenchDownloadApprovalNotificationEntry | null {
    const index = this.#entries.findIndex((entry) => entry.deliveryId === deliveryId);
    if (index < 0) return null;
    const entry = this.#entries[index]!;
    if (entry.state !== 'pending') {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `download approval notification ${deliveryId} is ${entry.state}; only pending deliveries can be cancelled`,
      );
    }
    const updated: WorkbenchDownloadApprovalNotificationEntry = Object.freeze({
      ...entry,
      state: 'cancelled',
      nextAttemptAt: null,
    });
    this.#entries = Object.freeze(
      this.#entries.map((current, position) => (position === index ? updated : current)),
    );
    this.#save();
    return updated;
  }

  /**
   * Remove terminal deliveries (`delivered`, `dead` and `cancelled`) from the
   * retained table, optionally scoped to one target. Pending deliveries are
   * kept. Returns the number of removed entries; nothing is written when no
   * entry matches.
   */
  purge(target: string | null = null): number {
    const kept = this.#entries.filter(
      (entry) =>
        entry.state === 'pending' || (target !== null && entry.targetId !== target),
    );
    const removed = this.#entries.length - kept.length;
    if (removed === 0) return 0;
    this.#entries = Object.freeze(kept);
    this.#save();
    return removed;
  }

  /**
   * Return every dead delivery, optionally scoped to one target, to `pending`
   * with a fresh attempt budget and an immediate schedule. Deliveries in other
   * states are left untouched. Returns the number of replayed entries; nothing
   * is written when no entry matches.
   */
  replayDead(target: string | null = null): number {
    const now = this.#now();
    let replayed = 0;
    const next = this.#entries.map((entry) => {
      if (entry.state !== 'dead' || (target !== null && entry.targetId !== target)) {
        return entry;
      }
      replayed += 1;
      return Object.freeze({
        ...entry,
        state: 'pending' as const,
        attempts: 0,
        nextAttemptAt: now,
        lastAttemptAt: null,
        deliveredAt: null,
        lastStatusCode: null,
        lastError: null,
      });
    });
    if (replayed === 0) return 0;
    this.#entries = Object.freeze(next);
    this.#save();
    return replayed;
  }

  /**
   * Authenticate and record one inbound receipt for a delivered notification.
   *
   * The request body carries the delivery identifier, the receipt status and
   * optional actor and note; the identifier must match the request path. The
   * target owning the delivery authenticates the request: its current signing
   * secret or a previous secret still inside its rotation window must have
   * signed the canonical receipt string, and the signed timestamp must fall
   * within the accepted clock skew window around the outbox clock. Malformed
   * bodies raise 422 `E_VIEW_BAD_INPUT`; unknown deliveries raise 404
   * `E_VIEW_NOT_FOUND`; receivers without a signing secret, missing or stale
   * timestamps and signatures that match no usable secret raise 401
   * `E_UNAUTHORIZED`; undelivered entries and conflicting receipt states raise
   * 409 `E_VIEW_CONFLICT`. Repeating the recorded state is an idempotent
   * duplicate that leaves the table and document untouched.
   */
  recordReceipt(
    deliveryId: string,
    headers: WorkbenchDownloadApprovalNotificationReceiptHeaders,
    body: unknown,
  ): WorkbenchDownloadApprovalNotificationReceiptOutcome {
    const input = parseWorkbenchDownloadApprovalNotificationReceiptInput(body);
    if (input.deliveryId !== deliveryId) {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        'receipt.deliveryId must match the request path',
      );
    }
    const index = this.#entries.findIndex((entry) => entry.deliveryId === deliveryId);
    if (index < 0) {
      throw new NovaError(
        'E_VIEW_NOT_FOUND',
        `download approval notification ${deliveryId} does not exist`,
        { deliveryId },
      );
    }
    const entry = this.#entries[index]!;
    const target = this.#targetFor(entry.targetId);
    if (target === undefined || target.secret === null) {
      throw new NovaError(
        'E_UNAUTHORIZED',
        `receipt signature cannot be verified for delivery ${deliveryId}`,
      );
    }
    const now = this.#now();
    const timestamp = parseWorkbenchDownloadApprovalNotificationReceiptTimestamp(
      headers.timestamp,
      now,
    );
    const signature = headers.signature;
    if (typeof signature !== 'string') {
      throw new NovaError(
        'E_UNAUTHORIZED',
        `${WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_SIGNATURE_HEADER} is required`,
      );
    }
    const secrets = [target.secret];
    if (
      target.previousSecret !== null &&
      target.previousSecretExpiresAt !== null &&
      target.previousSecretExpiresAt > now
    ) {
      secrets.push(target.previousSecret);
    }
    if (
      !secrets.some((secret) =>
        verifyWorkbenchDownloadApprovalNotificationReceiptSignature(
          secret,
          input,
          timestamp,
          signature,
        ),
      )
    ) {
      throw new NovaError(
        'E_UNAUTHORIZED',
        'receipt signature does not match the target secret',
      );
    }
    if (entry.state !== 'delivered') {
      throw new NovaError(
        'E_VIEW_CONFLICT',
        `download approval notification ${deliveryId} is ${entry.state}; only delivered notifications can be receipted`,
      );
    }
    const resolution = resolveWorkbenchDownloadApprovalNotificationReceipt(
      entry.receipt,
      input,
      now,
    );
    if (resolution.kind === 'conflict') {
      throw new NovaError(
        'E_VIEW_CONFLICT',
        `receipt for delivery ${deliveryId} conflicts with its ${resolution.existing.status} state`,
      );
    }
    if (resolution.kind === 'duplicate') {
      return Object.freeze({ receipt: resolution.receipt, duplicate: true });
    }
    const updated: WorkbenchDownloadApprovalNotificationEntry = Object.freeze({
      ...entry,
      receipt: resolution.receipt,
    });
    this.#entries = Object.freeze(
      this.#entries.map((current, position) => (position === index ? updated : current)),
    );
    this.#save();
    return Object.freeze({ receipt: resolution.receipt, duplicate: false });
  }

  /** Return the requested newest-first page of retained notification deliveries. */
  list(
    query: WorkbenchDownloadApprovalNotificationListQuery,
  ): WorkbenchDownloadApprovalNotificationListPage {
    const page = filterWorkbenchDownloadApprovalNotifications([...this.#entries].reverse(), query);
    return Object.freeze({
      ...page,
      targets: Object.freeze(this.#targets.map((target) => target.id).sort()),
      summaries: summarizeWorkbenchDownloadApprovalNotifications(
        this.#entries,
        this.#targets.map((target) => target.id),
      ),
    });
  }
}

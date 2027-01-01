/**
 * Signed inbound receipts for Workbench overview alert deliveries.
 *
 * Downstream receivers (webhook consumers, paging gateways, chat bridges)
 * acknowledge, resolve or reject a delivered alert by calling the receipt
 * route with an HMAC-SHA256 signature over a canonical receipt string. The
 * signing secret is the receiver's current secret or the previous secret kept
 * during its bounded rotation window, so receipts keep verifying while a
 * secret rotates. The signed timestamp bounds replay: a receipt is rejected
 * once it falls outside the accepted clock skew window.
 *
 * Receipt states move forward only: a delivery starts unknown, may be
 * `acknowledged` and then reach the terminal `resolved` or `rejected` state.
 * Repeating the current state is an idempotent duplicate; any other move is a
 * conflict so out-of-order callbacks can never roll a terminal state back.
 * Every value here is pure and shared by the persisted store and the routes.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { NovaError } from './errors.ts';
import { isWorkbenchOverviewAlertReceiverName } from './overview-alert-routing.ts';

/** Receipt states accepted from authenticated receivers, in lifecycle order. */
export const WORKBENCH_OVERVIEW_ALERT_RECEIPT_STATUSES = Object.freeze([
  'acknowledged',
  'resolved',
  'rejected',
] as const);

/** One receipt state. */
export type WorkbenchOverviewAlertReceiptStatus =
  (typeof WORKBENCH_OVERVIEW_ALERT_RECEIPT_STATUSES)[number];

/** Header carrying the signed millisecond instant of a receipt request. */
export const WORKBENCH_OVERVIEW_ALERT_RECEIPT_TIMESTAMP_HEADER = 'x-nova-alert-receipt-timestamp';

/** Header carrying the `sha256=<hex>` receipt signature. */
export const WORKBENCH_OVERVIEW_ALERT_RECEIPT_SIGNATURE_HEADER = 'x-nova-alert-receipt-signature';

/** Largest number of receipts retained on one node. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPTS = 200;

/** Largest accepted actor identifier length on a receipt. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPT_ACTOR_LENGTH = 128;

/** Largest accepted free-form note length on a receipt. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPT_NOTE_LENGTH = 200;

/** Largest accepted difference between the receipt timestamp and node time. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPT_SKEW_MS = 300_000;

const RECEIPT_DELIVERY_ID_PATTERN = /^d[1-9][0-9]{0,9}$/;
const RECEIPT_SIGNATURE_PATTERN = /^sha256=[0-9a-f]{64}$/;
const RECEIPT_TIMESTAMP_PATTERN = /^[1-9][0-9]{0,15}$/;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;
const RECEIPT_INPUT_KEYS: ReadonlySet<string> = new Set([
  'deliveryId',
  'receiver',
  'status',
  'actor',
  'note',
]);
const RECEIPT_KEYS: ReadonlySet<string> = new Set([
  'sequence',
  'deliveryId',
  'receiver',
  'status',
  'actor',
  'note',
  'receivedAt',
]);

/** Validated receipt request fields before persistence. */
export interface WorkbenchOverviewAlertReceiptInput {
  readonly deliveryId: string;
  readonly receiver: string;
  readonly status: WorkbenchOverviewAlertReceiptStatus;
  readonly actor: string;
  readonly note: string;
}

/** One persisted receipt. */
export interface WorkbenchOverviewAlertReceipt extends WorkbenchOverviewAlertReceiptInput {
  readonly sequence: number;
  /** ISO 8601 UTC instant at which the node accepted the receipt. */
  readonly receivedAt: string;
}

/** Outcome of applying one receipt against the existing receipt of its delivery. */
export type WorkbenchOverviewAlertReceiptResolution =
  | { readonly kind: 'accepted'; readonly receipt: WorkbenchOverviewAlertReceipt }
  | { readonly kind: 'duplicate'; readonly receipt: WorkbenchOverviewAlertReceipt }
  | { readonly kind: 'conflict'; readonly existing: WorkbenchOverviewAlertReceipt };

function reject(detail: string): never {
  throw new NovaError('E_VIEW_BAD_INPUT', detail);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPrintableString(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.length <= maxLength &&
    !CONTROL_CHARACTER_PATTERN.test(value)
  );
}

/** Whether `value` is one of the recorded receipt states. */
export function isWorkbenchOverviewAlertReceiptStatus(
  value: unknown,
): value is WorkbenchOverviewAlertReceiptStatus {
  return (
    typeof value === 'string' &&
    (WORKBENCH_OVERVIEW_ALERT_RECEIPT_STATUSES as readonly string[]).includes(value)
  );
}

/**
 * Validate the untrusted receipt request body. Unknown keys, malformed
 * delivery identifiers, unknown receivers, unknown states, over-long actors
 * or notes and control characters are rejected with 422 `E_VIEW_BAD_INPUT`.
 * `actor` and `note` default to the empty string when omitted.
 */
export function parseWorkbenchOverviewAlertReceiptInput(
  value: unknown,
): WorkbenchOverviewAlertReceiptInput {
  if (!isRecord(value)) reject('receipt body must be a JSON object');
  for (const key of Object.keys(value)) {
    if (!RECEIPT_INPUT_KEYS.has(key)) reject(`receipt.${key} is not a supported field`);
  }
  const deliveryId = value['deliveryId'];
  if (typeof deliveryId !== 'string' || !RECEIPT_DELIVERY_ID_PATTERN.test(deliveryId)) {
    reject('receipt.deliveryId must be a valid alert delivery identifier');
  }
  const receiver = value['receiver'];
  if (!isWorkbenchOverviewAlertReceiverName(receiver)) {
    reject('receipt.receiver must be a lowercase receiver name of at most 32 characters');
  }
  const status = value['status'];
  if (!isWorkbenchOverviewAlertReceiptStatus(status)) {
    reject(
      `receipt.status must be one of ${WORKBENCH_OVERVIEW_ALERT_RECEIPT_STATUSES.join(', ')}`,
    );
  }
  const rawActor = value['actor'];
  const actor = rawActor === undefined ? '' : rawActor;
  if (!isPrintableString(actor, MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPT_ACTOR_LENGTH)) {
    reject(
      `receipt.actor must be a string of at most ${MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPT_ACTOR_LENGTH} printable characters`,
    );
  }
  const rawNote = value['note'];
  const note = rawNote === undefined ? '' : rawNote;
  if (!isPrintableString(note, MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPT_NOTE_LENGTH)) {
    reject(
      `receipt.note must be a string of at most ${MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPT_NOTE_LENGTH} printable characters`,
    );
  }
  return Object.freeze({ deliveryId, receiver, status, actor, note });
}

/**
 * Validate one untrusted persisted receipt and return a frozen copy.
 * Unknown keys, a non-positive or non-integer sequence, malformed fields and
 * non-ISO receive timestamps are rejected with 422 `E_VIEW_BAD_INPUT`.
 */
export function parseWorkbenchOverviewAlertReceipt(
  value: unknown,
  path: string = 'receipt',
): WorkbenchOverviewAlertReceipt {
  if (!isRecord(value)) reject(`${path} must be a JSON object`);
  for (const key of Object.keys(value)) {
    if (!RECEIPT_KEYS.has(key)) reject(`${path}.${key} is not a supported field`);
  }
  const sequence = value['sequence'];
  if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1) {
    reject(`${path}.sequence must be a positive integer`);
  }
  const input = parseWorkbenchOverviewAlertReceiptInput({
    deliveryId: value['deliveryId'],
    receiver: value['receiver'],
    status: value['status'],
    actor: value['actor'],
    note: value['note'],
  });
  const receivedAt = value['receivedAt'];
  if (
    typeof receivedAt !== 'string' ||
    receivedAt.length > 32 ||
    !ISO_TIMESTAMP_PATTERN.test(receivedAt) ||
    !Number.isFinite(Date.parse(receivedAt))
  ) {
    reject(`${path}.receivedAt must be an ISO 8601 UTC timestamp`);
  }
  return Object.freeze({ sequence, ...input, receivedAt });
}

/**
 * Validate a persisted or untrusted list of receipts. The list must be an
 * array of at most {@link MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPTS} receipts.
 */
export function parseWorkbenchOverviewAlertReceipts(
  value: unknown,
): readonly WorkbenchOverviewAlertReceipt[] {
  if (!Array.isArray(value)) reject('receipts must be an array');
  if (value.length > MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPTS) {
    reject(`at most ${MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPTS} receipts are supported`);
  }
  return Object.freeze(
    value.map((entry, index) => parseWorkbenchOverviewAlertReceipt(entry, `receipts[${index}]`)),
  );
}

/**
 * Canonical string covered by a receipt signature. Fields are joined with
 * newlines; printable-field validation guarantees no field can contain a
 * newline, so the encoding is unambiguous.
 */
export function workbenchOverviewAlertReceiptSignatureInput(
  input: WorkbenchOverviewAlertReceiptInput,
  timestampMs: number,
): string {
  return [
    'receipt.v1',
    String(timestampMs),
    input.receiver,
    input.deliveryId,
    input.status,
    input.actor,
    input.note,
  ].join('\n');
}

/** Compute the `sha256=<hex>` HMAC-SHA256 signature of one receipt. */
export function workbenchOverviewAlertReceiptSignature(
  secret: string,
  input: WorkbenchOverviewAlertReceiptInput,
  timestampMs: number,
): string {
  const digest = createHmac('sha256', secret)
    .update(workbenchOverviewAlertReceiptSignatureInput(input, timestampMs))
    .digest('hex');
  return `sha256=${digest}`;
}

/**
 * Constant-time verification of a receipt signature against one candidate
 * secret. A malformed signature header returns `false` without throwing.
 */
export function verifyWorkbenchOverviewAlertReceiptSignature(
  secret: string,
  input: WorkbenchOverviewAlertReceiptInput,
  timestampMs: number,
  signature: string,
): boolean {
  if (!RECEIPT_SIGNATURE_PATTERN.test(signature)) return false;
  const expected = Buffer.from(
    workbenchOverviewAlertReceiptSignature(secret, input, timestampMs),
    'utf8',
  );
  const provided = Buffer.from(signature, 'utf8');
  return timingSafeEqual(expected, provided);
}

/**
 * Validate the signed receipt timestamp header against the node clock. A
 * missing or malformed header and an instant outside the accepted clock skew
 * window raise 401 `E_UNAUTHORIZED`.
 */
export function parseWorkbenchOverviewAlertReceiptTimestamp(
  raw: unknown,
  now: number,
): number {
  if (typeof raw !== 'string' || !RECEIPT_TIMESTAMP_PATTERN.test(raw)) {
    throw new NovaError(
      'E_UNAUTHORIZED',
      `${WORKBENCH_OVERVIEW_ALERT_RECEIPT_TIMESTAMP_HEADER} must carry a positive integer millisecond instant`,
    );
  }
  const timestamp = Number(raw);
  if (!Number.isSafeInteger(timestamp)) {
    throw new NovaError(
      'E_UNAUTHORIZED',
      `${WORKBENCH_OVERVIEW_ALERT_RECEIPT_TIMESTAMP_HEADER} is outside the supported range`,
    );
  }
  if (Math.abs(now - timestamp) > MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPT_SKEW_MS) {
    throw new NovaError(
      'E_UNAUTHORIZED',
      `${WORKBENCH_OVERVIEW_ALERT_RECEIPT_TIMESTAMP_HEADER} is outside the accepted clock skew window`,
    );
  }
  return timestamp;
}

/**
 * Resolve one validated receipt against the existing receipt of its delivery
 * (if any). A missing receipt accepts the receipt at `sequence` and `now`.
 * Repeating the recorded state is a duplicate that keeps the recorded receipt.
 * A different state after the terminal `resolved` or `rejected` state, or a
 * receipt whose receiver differs from the recorded one, is a conflict.
 */
export function resolveWorkbenchOverviewAlertReceipt(
  existing: WorkbenchOverviewAlertReceipt | null,
  input: WorkbenchOverviewAlertReceiptInput,
  now: number,
  sequence: number,
): WorkbenchOverviewAlertReceiptResolution {
  if (!Number.isSafeInteger(sequence) || sequence < 1) {
    throw new RangeError('sequence must be a positive safe integer');
  }
  if (existing !== null) {
    if (existing.receiver !== input.receiver) {
      return Object.freeze({ kind: 'conflict', existing });
    }
    if (existing.status === input.status) {
      return Object.freeze({ kind: 'duplicate', receipt: existing });
    }
    if (existing.status !== 'acknowledged') {
      return Object.freeze({ kind: 'conflict', existing });
    }
  }
  return Object.freeze({
    kind: 'accepted',
    receipt: Object.freeze({
      sequence,
      deliveryId: input.deliveryId,
      receiver: input.receiver,
      status: input.status,
      actor: input.actor,
      note: input.note,
      receivedAt: new Date(now).toISOString(),
    }),
  });
}

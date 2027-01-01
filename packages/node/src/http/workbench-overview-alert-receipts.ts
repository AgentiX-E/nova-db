/**
 * Persisted inbound receipts of Workbench overview alert deliveries.
 *
 * One atomically replaced schema 1 document (`0600`) under `dataDir` holds
 * the bounded receipt table: at most one receipt per delivery id, kept in
 * ascending sequence order. Replacing an acknowledged receipt by its terminal
 * state keeps only the newest receipt of that delivery, so retained sequence
 * numbers strictly increase without necessarily being consecutive. Receipts
 * are accepted only after the signed request is authenticated against the
 * receiver's current secret or its previous secret while a rotation window is
 * open. Malformed, unreadable or inconsistent documents load as an empty
 * table. Persistence is best effort: a failed write leaves the in-memory
 * table intact.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPTS,
  WORKBENCH_OVERVIEW_ALERT_RECEIPT_SIGNATURE_HEADER,
  parseWorkbenchOverviewAlertReceiptInput,
  parseWorkbenchOverviewAlertReceipts,
  parseWorkbenchOverviewAlertReceiptTimestamp,
  resolveWorkbenchOverviewAlertReceipt,
  verifyWorkbenchOverviewAlertReceiptSignature,
  type WorkbenchOverviewAlertReceipt,
  type WorkbenchOverviewAlertReceiptInput,
} from '@agentix-e/novadb-extension-workbench';
import { isPlainObject } from '../envelope.ts';
import { NovaError } from '../errors.ts';
import type { WorkbenchOverviewAlertSecretRotation } from './workbench-overview-alert-outbox.ts';

/** File inside `dataDir` holding the persisted alert delivery receipts. */
export const WORKBENCH_OVERVIEW_ALERT_RECEIPTS_FILE = 'workbench-overview-alert-receipts.json';

/** Schema version written to the receipts document. */
export const WORKBENCH_OVERVIEW_ALERT_RECEIPTS_SCHEMA = 1;

const DOCUMENT_KEYS: ReadonlySet<string> = new Set(['schema', 'sequence', 'receipts']);

/** Options accepted by {@link WorkbenchOverviewAlertReceiptStore}. */
export interface WorkbenchOverviewAlertReceiptStoreOptions {
  /** Optional document path; when set, receipts are loaded and persisted there. */
  readonly filePath?: string;
}

/** Receipt authentication headers forwarded from an inbound request. */
export interface WorkbenchOverviewAlertReceiptRequestHeaders {
  readonly timestamp: string | undefined;
  readonly signature: string | undefined;
}

/** Signing material of one receiver consulted for receipt authentication. */
export interface WorkbenchOverviewAlertReceiptReceiver {
  readonly name: string;
  readonly secret: string | null;
}

/** Inputs accepted by {@link verifyWorkbenchOverviewAlertReceiptRequest}. */
export interface WorkbenchOverviewAlertReceiptRequestOptions {
  readonly headers: WorkbenchOverviewAlertReceiptRequestHeaders;
  readonly body: unknown;
  readonly receivers: readonly WorkbenchOverviewAlertReceiptReceiver[];
  readonly rotations: readonly WorkbenchOverviewAlertSecretRotation[];
  readonly now: number;
}

function decodeDocument(
  value: unknown,
): { sequence: number; receipts: readonly WorkbenchOverviewAlertReceipt[] } | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!DOCUMENT_KEYS.has(key)) return null;
  }
  if (value['schema'] !== WORKBENCH_OVERVIEW_ALERT_RECEIPTS_SCHEMA) return null;
  const sequence = value['sequence'];
  if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 0) {
    return null;
  }
  let receipts: readonly WorkbenchOverviewAlertReceipt[];
  try {
    receipts = parseWorkbenchOverviewAlertReceipts(value['receipts']);
  } catch {
    return null;
  }
  if (receipts.length === 0) {
    return sequence === 0 ? { sequence, receipts } : null;
  }
  if (receipts[receipts.length - 1]!.sequence !== sequence) return null;
  const deliveries = new Set<string>();
  let previous = 0;
  for (const receipt of receipts) {
    if (receipt.sequence <= previous) return null;
    previous = receipt.sequence;
    if (deliveries.has(receipt.deliveryId)) return null;
    deliveries.add(receipt.deliveryId);
  }
  return { sequence, receipts };
}

/**
 * Parse the untrusted receipt request, authenticate its signature and return
 * the validated receipt input. Malformed bodies raise 422 `E_VIEW_BAD_INPUT`;
 * an unknown or unsigned receiver, a missing or malformed timestamp header, a
 * timestamp outside the clock skew window and a signature that matches neither
 * the current secret nor an open rotation raise 401 `E_UNAUTHORIZED`.
 */
export function verifyWorkbenchOverviewAlertReceiptRequest(
  options: WorkbenchOverviewAlertReceiptRequestOptions,
): WorkbenchOverviewAlertReceiptInput {
  const input = parseWorkbenchOverviewAlertReceiptInput(options.body);
  const receiver = options.receivers.find((entry) => entry.name === input.receiver);
  if (receiver === undefined || receiver.secret === null) {
    throw new NovaError(
      'E_UNAUTHORIZED',
      `receipt signature cannot be verified for receiver ${input.receiver}`,
    );
  }
  const timestamp = parseWorkbenchOverviewAlertReceiptTimestamp(options.headers.timestamp, options.now);
  const signature = options.headers.signature;
  if (typeof signature !== 'string') {
    throw new NovaError(
      'E_UNAUTHORIZED',
      `${WORKBENCH_OVERVIEW_ALERT_RECEIPT_SIGNATURE_HEADER} is required`,
    );
  }
  const secrets = [receiver.secret];
  for (const rotation of options.rotations) {
    if (rotation.receiver === receiver.name && rotation.expiresAt > options.now) {
      secrets.push(rotation.previousSecret);
    }
  }
  if (
    !secrets.some((secret) =>
      verifyWorkbenchOverviewAlertReceiptSignature(secret, input, timestamp, signature),
    )
  ) {
    throw new NovaError('E_UNAUTHORIZED', 'receipt signature does not match the receiver secret');
  }
  return input;
}

/** Bounded, persisted table of inbound alert delivery receipts. */
export class WorkbenchOverviewAlertReceiptStore {
  readonly #filePath: string | null;
  #receipts: readonly WorkbenchOverviewAlertReceipt[] = Object.freeze([]);
  #sequence = 0;

  constructor(options: WorkbenchOverviewAlertReceiptStoreOptions = {}) {
    this.#filePath = options.filePath ?? null;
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
    this.#receipts = document.receipts;
  }

  #save(): void {
    if (this.#filePath === null) return;
    const payload = `${JSON.stringify({
      schema: WORKBENCH_OVERVIEW_ALERT_RECEIPTS_SCHEMA,
      sequence: this.#sequence,
      receipts: this.#receipts,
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
   * Validate and record one receipt stamped at `now`. A repeated state of the
   * recorded receipt is an idempotent duplicate that leaves the table
   * unchanged; a conflicting state or receiver raises 409 `E_VIEW_CONFLICT`
   * without changing the table. Malformed bodies raise 422
   * `E_VIEW_BAD_INPUT`. The table keeps at most
   * {@link MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPTS} receipts.
   */
  record(
    body: unknown,
    now: number,
  ): { readonly receipt: WorkbenchOverviewAlertReceipt; readonly duplicate: boolean } {
    const input = parseWorkbenchOverviewAlertReceiptInput(body);
    const existing = this.get(input.deliveryId);
    const resolution = resolveWorkbenchOverviewAlertReceipt(
      existing,
      input,
      now,
      this.#sequence + 1,
    );
    if (resolution.kind === 'conflict') {
      throw new NovaError(
        'E_VIEW_CONFLICT',
        `receipt for delivery ${input.deliveryId} conflicts with its ${resolution.existing.status} state`,
      );
    }
    if (resolution.kind === 'duplicate') {
      return Object.freeze({ receipt: resolution.receipt, duplicate: true });
    }
    this.#sequence = resolution.receipt.sequence;
    const next = this.#receipts.filter(
      (entry) => entry.deliveryId !== resolution.receipt.deliveryId,
    );
    next.push(resolution.receipt);
    if (next.length > MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPTS) {
      next.splice(0, next.length - MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPTS);
    }
    this.#receipts = Object.freeze(next);
    this.#save();
    return Object.freeze({ receipt: resolution.receipt, duplicate: false });
  }

  /** Return every retained receipt, most recent first. */
  list(): readonly WorkbenchOverviewAlertReceipt[] {
    return Object.freeze([...this.#receipts].reverse());
  }

  /** Return the retained receipt of one delivery, or `null`. */
  get(deliveryId: string): WorkbenchOverviewAlertReceipt | null {
    return this.#receipts.find((entry) => entry.deliveryId === deliveryId) ?? null;
  }

  /** Number of receipts currently retained. */
  get size(): number {
    return this.#receipts.length;
  }
}

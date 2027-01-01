/**
 * Persisted audit trail of Workbench overview alert receiver, silence and
 * delivery mutations.
 *
 * One atomically replaced schema 1 document (`0600`) under `dataDir` holds
 * the bounded audit events. Malformed, unreadable or inconsistent documents
 * load as an empty trail. Recording an event assigns the next sequence
 * number, stamps the ISO timestamp of the supplied instant and trims the
 * trail to the bound, keeping the most recent events. Persistence is best
 * effort: a failed write leaves the in-memory trail intact and never blocks
 * the receiver mutation that produced the event.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_EVENTS,
  filterWorkbenchOverviewAlertAuditEvents,
  parseWorkbenchOverviewAlertAuditEvent,
  parseWorkbenchOverviewAlertAuditEvents,
  parseWorkbenchOverviewAlertAuditQuery,
  type WorkbenchOverviewAlertAuditAction,
  type WorkbenchOverviewAlertAuditEvent,
  type WorkbenchOverviewAlertAuditField,
  type WorkbenchOverviewAlertAuditPage,
  type WorkbenchOverviewAlertAuditQueryInput,
  type WorkbenchOverviewAlertReceiptStatus,
} from '@agentix-e/novadb-extension-workbench';
import { isPlainObject } from '../envelope.ts';

/** File inside `dataDir` holding the persisted alert receiver audit trail. */
export const WORKBENCH_OVERVIEW_ALERT_AUDIT_FILE = 'workbench-overview-alert-audit.json';

/** Schema version written to the audit document. */
export const WORKBENCH_OVERVIEW_ALERT_AUDIT_SCHEMA = 1;

const DOCUMENT_KEYS: ReadonlySet<string> = new Set(['schema', 'sequence', 'events']);

/** Options accepted by {@link WorkbenchOverviewAlertAuditStore}. */
export interface WorkbenchOverviewAlertAuditStoreOptions {
  /** Optional document path; when set, events are loaded and persisted there. */
  readonly filePath?: string;
}

/** Sanitized mutation recorded in the audit trail. */
export interface WorkbenchOverviewAlertAuditRecordInput {
  readonly action: WorkbenchOverviewAlertAuditAction;
  /** Receiver name, or `null` for silence events. */
  readonly receiver: string | null;
  /** Receiver format, or `null` for silence events. */
  readonly format: string | null;
  /** Silence identifier for `silence.*` events; defaults to `null`. */
  readonly silenceId?: string | null;
  readonly actor: string;
  readonly changedFields: readonly WorkbenchOverviewAlertAuditField[];
  readonly expiresAt: string | null;
  /** Receipt state for `receipt.recorded` events; defaults to `null`. */
  readonly receiptStatus?: WorkbenchOverviewAlertReceiptStatus | null;
}

function decodeDocument(
  value: unknown,
): { sequence: number; events: readonly WorkbenchOverviewAlertAuditEvent[] } | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!DOCUMENT_KEYS.has(key)) return null;
  }
  if (value['schema'] !== WORKBENCH_OVERVIEW_ALERT_AUDIT_SCHEMA) return null;
  const sequence = value['sequence'];
  if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 0) {
    return null;
  }
  let events: readonly WorkbenchOverviewAlertAuditEvent[];
  try {
    events = parseWorkbenchOverviewAlertAuditEvents(value['events']);
  } catch {
    return null;
  }
  if (events.length === 0) {
    return sequence === 0 ? { sequence, events } : null;
  }
  const first = events[0]!.sequence;
  const last = events[events.length - 1]!.sequence;
  if (last !== sequence || first !== sequence - events.length + 1) return null;
  for (let index = 0; index < events.length; index += 1) {
    if (events[index]!.sequence !== first + index) return null;
  }
  return { sequence, events };
}

/** Bounded, persisted audit trail of alert receiver mutations. */
export class WorkbenchOverviewAlertAuditStore {
  readonly #filePath: string | null;
  #events: readonly WorkbenchOverviewAlertAuditEvent[] = Object.freeze([]);
  #sequence = 0;

  constructor(options: WorkbenchOverviewAlertAuditStoreOptions = {}) {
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
    this.#events = document.events;
  }

  #save(): void {
    if (this.#filePath === null) return;
    const payload = `${JSON.stringify({
      schema: WORKBENCH_OVERVIEW_ALERT_AUDIT_SCHEMA,
      sequence: this.#sequence,
      events: this.#events,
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
   * Validate, append and return one audit event stamped at `now`. The trail
   * keeps at most {@link MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_EVENTS} events.
   * Malformed events raise 422 `E_VIEW_BAD_INPUT` without changing the trail.
   */
  record(input: WorkbenchOverviewAlertAuditRecordInput, now: number): WorkbenchOverviewAlertAuditEvent {
    const event = parseWorkbenchOverviewAlertAuditEvent({
      sequence: this.#sequence + 1,
      at: new Date(now).toISOString(),
      action: input.action,
      receiver: input.receiver,
      format: input.format,
      silenceId: input.silenceId ?? null,
      actor: input.actor,
      changedFields: input.changedFields,
      expiresAt: input.expiresAt,
      receiptStatus: input.receiptStatus ?? null,
    });
    this.#sequence = event.sequence;
    const next = [...this.#events, event];
    if (next.length > MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_EVENTS) {
      next.splice(0, next.length - MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_EVENTS);
    }
    this.#events = Object.freeze(next);
    this.#save();
    return event;
  }

  /**
   * Return at most `limit` audit events, most recent first. The limit must
   * be an integer between 1 and the audit bound; anything else raises a
   * `RangeError`.
   */
  list(limit: number): readonly WorkbenchOverviewAlertAuditEvent[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_EVENTS) {
      throw new RangeError(
        `limit must be an integer between 1 and ${MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_EVENTS}`,
      );
    }
    const count = Math.min(limit, this.#events.length);
    return Object.freeze([...this.#events.slice(this.#events.length - count)].reverse());
  }

  /**
   * Validate raw query values and return one filtered, cursor-paginated
   * page of events, newest first. Malformed queries raise 422
   * `E_VIEW_BAD_INPUT` without changing the trail.
   */
  page(input: WorkbenchOverviewAlertAuditQueryInput): WorkbenchOverviewAlertAuditPage {
    const query = parseWorkbenchOverviewAlertAuditQuery(input);
    return filterWorkbenchOverviewAlertAuditEvents([...this.#events].reverse(), query);
  }

  /** Number of events currently retained. */
  get size(): number {
    return this.#events.length;
  }
}

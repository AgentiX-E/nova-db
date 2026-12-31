/**
 * Persisted audit trail of Workbench overview history view mutations.
 *
 * One atomically replaced schema 1 document (`0600`) under `dataDir` holds
 * the bounded audit events. Malformed, unreadable or inconsistent documents
 * load as an empty trail. Recording an event assigns the next sequence
 * number, stamps the ISO timestamp of the supplied instant and trims the
 * trail to the bound, keeping the most recent events. Persistence is best
 * effort: a failed write leaves the in-memory trail intact and never blocks
 * the view mutation that produced the event.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_EVENTS,
  filterWorkbenchOverviewHistoryViewAuditEvents,
  parseWorkbenchOverviewHistoryViewAuditEvent,
  parseWorkbenchOverviewHistoryViewAuditEvents,
  parseWorkbenchOverviewHistoryViewAuditQuery,
  type WorkbenchOverviewHistoryViewAuditAction,
  type WorkbenchOverviewHistoryViewAuditEvent,
  type WorkbenchOverviewHistoryViewAuditPage,
  type WorkbenchOverviewHistoryViewAuditQueryInput,
  type WorkbenchOverviewHistoryViewVisibility,
} from '@agentix-e/novadb-extension-workbench';
import { isPlainObject } from '../envelope.ts';

/** File inside `dataDir` holding the persisted saved view audit trail. */
export const WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_FILE =
  'workbench-overview-history-view-audit.json';

/** Schema version written to the audit document. */
export const WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_SCHEMA = 1;

const DOCUMENT_KEYS: ReadonlySet<string> = new Set(['schema', 'sequence', 'events']);

/** Options accepted by {@link WorkbenchOverviewHistoryViewAuditStore}. */
export interface WorkbenchOverviewHistoryViewAuditStoreOptions {
  /** Optional document path; when set, events are loaded and persisted there. */
  readonly filePath?: string;
}

/** Sanitized saved view mutation recorded in the audit trail. */
export interface WorkbenchOverviewHistoryViewAuditRecordInput {
  readonly action: WorkbenchOverviewHistoryViewAuditAction;
  readonly name: string;
  readonly visibility: WorkbenchOverviewHistoryViewVisibility;
  readonly owner: string;
  readonly actor: string;
}

function decodeDocument(
  value: unknown,
): { sequence: number; events: readonly WorkbenchOverviewHistoryViewAuditEvent[] } | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!DOCUMENT_KEYS.has(key)) return null;
  }
  if (value['schema'] !== WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_SCHEMA) return null;
  const sequence = value['sequence'];
  if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 0) {
    return null;
  }
  let events: readonly WorkbenchOverviewHistoryViewAuditEvent[];
  try {
    events = parseWorkbenchOverviewHistoryViewAuditEvents(value['events']);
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

/** Bounded, persisted audit trail of saved view mutations. */
export class WorkbenchOverviewHistoryViewAuditStore {
  readonly #filePath: string | null;
  #events: readonly WorkbenchOverviewHistoryViewAuditEvent[] = Object.freeze([]);
  #sequence = 0;

  constructor(options: WorkbenchOverviewHistoryViewAuditStoreOptions = {}) {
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
      schema: WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_SCHEMA,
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
   * keeps at most {@link MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_EVENTS}
   * events. Malformed events raise 422 `E_VIEW_BAD_INPUT` without changing
   * the trail.
   */
  record(
    input: WorkbenchOverviewHistoryViewAuditRecordInput,
    now: number,
  ): WorkbenchOverviewHistoryViewAuditEvent {
    const event = parseWorkbenchOverviewHistoryViewAuditEvent({
      sequence: this.#sequence + 1,
      at: new Date(now).toISOString(),
      action: input.action,
      name: input.name,
      visibility: input.visibility,
      owner: input.owner,
      actor: input.actor,
    });
    this.#sequence = event.sequence;
    const next = [...this.#events, event];
    if (next.length > MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_EVENTS) {
      next.splice(0, next.length - MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_EVENTS);
    }
    this.#events = Object.freeze(next);
    this.#save();
    return event;
  }

  /**
   * Validate raw query values and return one cursor-paginated page of events,
   * newest first. Malformed queries raise 422 `E_VIEW_BAD_INPUT` without
   * changing the trail.
   */
  page(
    input: WorkbenchOverviewHistoryViewAuditQueryInput,
  ): WorkbenchOverviewHistoryViewAuditPage {
    const query = parseWorkbenchOverviewHistoryViewAuditQuery(input);
    return filterWorkbenchOverviewHistoryViewAuditEvents([...this.#events].reverse(), query);
  }

  /** Number of events currently retained. */
  get size(): number {
    return this.#events.length;
  }
}

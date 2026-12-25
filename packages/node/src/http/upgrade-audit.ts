/**
 * Durable audit trail for extension-upgrade control operations.
 *
 * The upstream orchestrator reports an event list for its most recent operation
 * and keeps it in memory only. An operator who needs to explain an upgrade
 * after a restart, or to prove that a failed load restored the previous
 * version, needs those events on disk. Each control operation appends one JSON
 * line with its outcome and the orchestrator's event trail; reading tolerates a
 * truncated final line left by a crash so a damaged tail cannot hide earlier
 * history.
 *
 * Persistence is best effort: an audit write failure never fails the upgrade
 * it describes, because losing history is smaller than refusing a healthy
 * handover. The file lives directly under the node data directory.
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ExtensionUpgradeEvent } from '@agentix-e/db-node/extension';
import { isPlainObject } from '../envelope.ts';

/** File inside `dataDir` holding the extension-upgrade audit trail. */
export const EXTENSION_UPGRADE_AUDIT_FILE = 'extension-upgrade-audit.jsonl';

/** Audit entries returned when the caller omits `limit`. */
export const DEFAULT_EXTENSION_AUDIT_LIMIT = 100;

/** Largest page of audit entries one read may return. */
export const MAX_EXTENSION_AUDIT_LIMIT = 1000;

export type ExtensionUpgradeAuditAction = 'upgrade' | 'rollback' | 'retire';

/** Structured error summary stored for a refused control operation. */
export interface ExtensionUpgradeAuditError {
  readonly code: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

/** One control operation as recorded, before the log assigns a sequence number. */
export interface ExtensionUpgradeAuditRecord {
  readonly action: ExtensionUpgradeAuditAction;
  readonly slotId: string;
  readonly timestamp: number;
  readonly ok: boolean;
  readonly outcome: Readonly<Record<string, unknown>>;
  readonly error?: ExtensionUpgradeAuditError;
  readonly events: readonly ExtensionUpgradeEvent[];
}

/** One durably stored audit entry with its monotonic sequence number. */
export interface ExtensionUpgradeAuditEntry extends ExtensionUpgradeAuditRecord {
  readonly seq: number;
}

/** Page of audit entries for one slot, ordered oldest to newest. */
export interface ExtensionUpgradeAuditPage {
  readonly slotId: string;
  readonly total: number;
  readonly entries: readonly ExtensionUpgradeAuditEntry[];
}

export interface ExtensionUpgradeAuditLogOptions {
  readonly file: string;
}

function parseAuditEntry(line: string): ExtensionUpgradeAuditEntry | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line) as unknown;
  } catch {
    return null;
  }
  if (!isPlainObject(raw)) return null;
  const seq = raw['seq'];
  const action = raw['action'];
  const slotId = raw['slotId'];
  const timestamp = raw['timestamp'];
  const ok = raw['ok'];
  const outcome = raw['outcome'];
  const error = raw['error'];
  const events = raw['events'];
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1) return null;
  if (action !== 'upgrade' && action !== 'rollback' && action !== 'retire') return null;
  if (typeof slotId !== 'string' || slotId.length === 0) return null;
  if (typeof timestamp !== 'number' || !Number.isInteger(timestamp) || timestamp < 0) return null;
  if (typeof ok !== 'boolean') return null;
  if (!isPlainObject(outcome)) return null;
  if (error !== undefined) {
    if (!isPlainObject(error)) return null;
    if (typeof error['code'] !== 'string' || typeof error['message'] !== 'string') return null;
    if (error['details'] !== undefined && !isPlainObject(error['details'])) return null;
  }
  if (!Array.isArray(events)) return null;
  for (const event of events) {
    if (!isPlainObject(event)) return null;
    if (typeof event['type'] !== 'string' || typeof event['slotId'] !== 'string') return null;
    if (typeof event['timestamp'] !== 'number' || !Number.isInteger(event['timestamp'])) return null;
    if (!isPlainObject(event['details'])) return null;
    if (event['version'] !== undefined && typeof event['version'] !== 'string') return null;
  }
  return {
    seq,
    action,
    slotId,
    timestamp,
    ok,
    outcome,
    ...(error === undefined ? {} : { error: error as unknown as ExtensionUpgradeAuditError }),
    events: events as readonly ExtensionUpgradeEvent[],
  };
}

/**
 * Append-only JSON-lines log of extension-upgrade control operations. Sequence
 * numbers continue across restarts from the highest readable entry, so callers
 * can order entries and detect duplicates after a restart.
 */
export class ExtensionUpgradeAuditLog {
  readonly #file: string;
  #nextSeq: number | null = null;

  constructor(options: ExtensionUpgradeAuditLogOptions) {
    this.#file = options.file;
  }

  #readAll(): ExtensionUpgradeAuditEntry[] {
    let text: string;
    try {
      text = readFileSync(this.#file, 'utf8');
    } catch {
      return [];
    }
    const entries: ExtensionUpgradeAuditEntry[] = [];
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      const entry = parseAuditEntry(trimmed);
      if (entry !== null) entries.push(entry);
    }
    entries.sort((left, right) => left.seq - right.seq);
    return entries;
  }

  #lastSeq(): number {
    if (this.#nextSeq === null) {
      const entries = this.#readAll();
      this.#nextSeq = entries.length === 0 ? 0 : entries[entries.length - 1]!.seq;
    }
    return this.#nextSeq;
  }

  /**
   * Append one operation. Returns the stored entry with its sequence number, or
   * `null` when the audit file could not be written; the caller must treat a
   * `null` as non-fatal.
   */
  append(record: ExtensionUpgradeAuditRecord): ExtensionUpgradeAuditEntry | null {
    const seq = this.#lastSeq() + 1;
    const entry: ExtensionUpgradeAuditEntry = { seq, ...record };
    try {
      mkdirSync(dirname(this.#file), { recursive: true, mode: 0o700 });
      appendFileSync(this.#file, `${JSON.stringify(entry)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
    } catch {
      return null;
    }
    this.#nextSeq = seq;
    return entry;
  }

  /**
   * Read the newest `limit` entries for `slotId`, oldest first, with the total
   * count of readable entries for that slot. Unreadable, malformed and
   * truncated lines are ignored; a missing file is an empty history.
   */
  read(slotId: string, limit = DEFAULT_EXTENSION_AUDIT_LIMIT): ExtensionUpgradeAuditPage {
    const entries = this.#readAll().filter((entry) => entry.slotId === slotId);
    const total = entries.length;
    const start = Math.max(0, total - limit);
    return { slotId, total, entries: entries.slice(start) };
  }
}

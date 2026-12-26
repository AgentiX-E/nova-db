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
 *
 * Storage is bounded: before an append that would push the active file past
 * `maxBytes` (one MiB by default), the active file is gzipped to the next
 * numbered archive beside it and the active file starts empty. Only the newest
 * `keepArchives` archives are retained. Reading spans archives and the active
 * file so a rotated entry stays observable, while a failed rotation falls back
 * to appending in place instead of dropping the entry.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { ExtensionUpgradeEvent } from '@agentix-e/db-node/extension';
import { isPlainObject } from '../envelope.ts';
import { ConfigError } from '../errors.ts';

/** File inside `dataDir` holding the extension-upgrade audit trail. */
export const EXTENSION_UPGRADE_AUDIT_FILE = 'extension-upgrade-audit.jsonl';

/** Audit entries returned when the caller omits `limit`. */
export const DEFAULT_EXTENSION_AUDIT_LIMIT = 100;

/** Largest page of audit entries one read may return. */
export const MAX_EXTENSION_AUDIT_LIMIT = 1000;

/** Active audit file size that triggers rotation before the next append. */
export const DEFAULT_EXTENSION_AUDIT_MAX_BYTES = 1_048_576;

/** Largest configurable rotation threshold. */
export const MAX_EXTENSION_AUDIT_MAX_BYTES = 16_777_216;

/** Gzipped archives retained beside the active audit file. */
export const DEFAULT_EXTENSION_AUDIT_KEEP_ARCHIVES = 3;

/** Largest configurable archive retention count. */
export const MAX_EXTENSION_AUDIT_KEEP_ARCHIVES = 16;

function auditArchivePath(file: string, index: number): string {
  return `${file}.${index}.gz`;
}

function expectBoundedInteger(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(path, `must be an integer in [${min}, ${max}]`);
  }
  return value;
}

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

/**
 * Exclusive sequence cursors and page size for one audit page read. `before`
 * requires a positive sequence number, `after` a non-negative one; both may
 * be combined as a bounded range. The optional `since`/`until` bounds filter
 * entries by their timestamp, both inclusive.
 */
export interface ExtensionUpgradeAuditCursorQuery {
  readonly limit?: number;
  readonly before?: number;
  readonly after?: number;
  readonly since?: number;
  readonly until?: number;
}

/** Normalized audit cursor query with defaults resolved and bounds applied. */
export interface ResolvedExtensionUpgradeAuditCursorQuery {
  readonly limit: number;
  readonly before: number | null;
  readonly after: number | null;
  readonly since: number | null;
  readonly until: number | null;
}

/** One bidirectional cursor page of audit entries for one slot or every slot. */
export interface ExtensionUpgradeAuditCursorPage {
  readonly slotId: string | null;
  readonly total: number;
  readonly limit: number;
  readonly before: number | null;
  readonly after: number | null;
  readonly entries: readonly ExtensionUpgradeAuditEntry[];
  readonly hasOlder: boolean;
  readonly hasNewer: boolean;
  readonly olderCursor: number | null;
  readonly newerCursor: number | null;
}

/**
 * Normalize and validate one audit cursor query. Invalid limits, negative or
 * non-integer cursors and inverted ranges are caller configuration errors.
 */
export function resolveExtensionUpgradeAuditCursorQuery(
  query: ExtensionUpgradeAuditCursorQuery = {},
): ResolvedExtensionUpgradeAuditCursorQuery {
  const limit = expectBoundedInteger(
    query.limit ?? DEFAULT_EXTENSION_AUDIT_LIMIT,
    'extensionUpgradeAudit.limit',
    1,
    MAX_EXTENSION_AUDIT_LIMIT,
  );
  const before =
    query.before === undefined
      ? null
      : expectBoundedInteger(query.before, 'extensionUpgradeAudit.before', 1, Number.MAX_SAFE_INTEGER);
  const after =
    query.after === undefined
      ? null
      : expectBoundedInteger(query.after, 'extensionUpgradeAudit.after', 0, Number.MAX_SAFE_INTEGER);
  const since =
    query.since === undefined
      ? null
      : expectBoundedInteger(query.since, 'extensionUpgradeAudit.since', 0, Number.MAX_SAFE_INTEGER);
  const until =
    query.until === undefined
      ? null
      : expectBoundedInteger(query.until, 'extensionUpgradeAudit.until', 0, Number.MAX_SAFE_INTEGER);
  if (before !== null && after !== null && after >= before) {
    throw new ConfigError('extensionUpgradeAudit', 'after must be less than before');
  }
  if (since !== null && until !== null && since > until) {
    throw new ConfigError('extensionUpgradeAudit', 'since must not be after until');
  }
  return { limit, before, after, since, until };
}

export interface ExtensionUpgradeAuditLogOptions {
  readonly file: string;
  /** Rotate the active file before an append would push it past this size. */
  readonly maxBytes?: number;
  /** Number of gzipped archives kept beside the active file. */
  readonly keepArchives?: number;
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
  readonly #maxBytes: number;
  readonly #keepArchives: number;
  #nextSeq: number | null = null;

  constructor(options: ExtensionUpgradeAuditLogOptions) {
    this.#file = options.file;
    this.#maxBytes =
      options.maxBytes === undefined
        ? DEFAULT_EXTENSION_AUDIT_MAX_BYTES
        : expectBoundedInteger(
            options.maxBytes,
            'extensionUpgradeAudit.maxBytes',
            1,
            MAX_EXTENSION_AUDIT_MAX_BYTES,
          );
    this.#keepArchives =
      options.keepArchives === undefined
        ? DEFAULT_EXTENSION_AUDIT_KEEP_ARCHIVES
        : expectBoundedInteger(
            options.keepArchives,
            'extensionUpgradeAudit.keepArchives',
            1,
            MAX_EXTENSION_AUDIT_KEEP_ARCHIVES,
          );
  }

  #parseText(text: string, entries: Map<number, ExtensionUpgradeAuditEntry>): void {
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      const entry = parseAuditEntry(trimmed);
      if (entry !== null && !entries.has(entry.seq)) entries.set(entry.seq, entry);
    }
  }

  #readAll(): ExtensionUpgradeAuditEntry[] {
    const entries = new Map<number, ExtensionUpgradeAuditEntry>();
    const archiveTexts: string[] = [];
    for (let index = 1; index <= MAX_EXTENSION_AUDIT_KEEP_ARCHIVES; index += 1) {
      let compressed: Buffer;
      try {
        compressed = readFileSync(auditArchivePath(this.#file, index));
      } catch {
        break;
      }
      try {
        archiveTexts.push(gunzipSync(compressed).toString('utf8'));
      } catch {
        // A corrupt archive is skipped while the scan continues to older ones.
      }
    }
    for (const text of archiveTexts.reverse()) this.#parseText(text, entries);
    try {
      this.#parseText(readFileSync(this.#file, 'utf8'), entries);
    } catch {
      // A missing active file leaves the archives as the readable history.
    }
    return [...entries.values()].sort((left, right) => left.seq - right.seq);
  }

  #lastSeq(): number {
    if (this.#nextSeq === null) {
      const entries = this.#readAll();
      this.#nextSeq = entries.length === 0 ? 0 : entries[entries.length - 1]!.seq;
    }
    return this.#nextSeq;
  }

  /**
   * Move the active file into a gzipped archive when the next append would
   * exceed `maxBytes`. Shifting stops on any filesystem refusal; the caller
   * falls back to appending in place so the entry is never lost.
   */
  #rotate(incomingBytes: number): void {
    let size: number;
    try {
      size = statSync(this.#file).size;
    } catch {
      return;
    }
    if (size === 0 || size + incomingBytes <= this.#maxBytes) return;
    const compressed = gzipSync(readFileSync(this.#file));
    const temp = `${auditArchivePath(this.#file, 1)}.tmp`;
    for (let index = this.#keepArchives - 1; index >= 1; index -= 1) {
      const source = auditArchivePath(this.#file, index);
      if (existsSync(source)) renameSync(source, auditArchivePath(this.#file, index + 1));
    }
    writeFileSync(temp, compressed, { mode: 0o600 });
    renameSync(temp, auditArchivePath(this.#file, 1));
    writeFileSync(this.#file, '', { encoding: 'utf8', mode: 0o600 });
  }

  /**
   * Append one operation. Returns the stored entry with its sequence number, or
   * `null` when the audit file could not be written; the caller must treat a
   * `null` as non-fatal.
   */
  append(record: ExtensionUpgradeAuditRecord): ExtensionUpgradeAuditEntry | null {
    const seq = this.#lastSeq() + 1;
    const entry: ExtensionUpgradeAuditEntry = { seq, ...record };
    const line = `${JSON.stringify(entry)}\n`;
    try {
      mkdirSync(dirname(this.#file), { recursive: true, mode: 0o700 });
    } catch {
      return null;
    }
    try {
      this.#rotate(Buffer.byteLength(line, 'utf8'));
    } catch {
      // Rotation is best effort: keep appending in place rather than lose the entry.
    }
    try {
      appendFileSync(this.#file, line, { encoding: 'utf8', mode: 0o600 });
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

  /**
   * Read one cursor page of durable audit entries. Without `after`, pages walk
   * backward from the newest entry toward older ones using `before`; with
   * `after`, pages walk forward oldest first up to `before` when supplied.
   * `slotId: null` spans every slot. The optional inclusive time window filters
   * entries before counting `total` and resolving the page.
   */
  page(
    slotId: string | null,
    query: ExtensionUpgradeAuditCursorQuery = {},
  ): ExtensionUpgradeAuditCursorPage {
    const { limit, before, after, since, until } = resolveExtensionUpgradeAuditCursorQuery(query);
    const matched = this.#readAll().filter(
      (entry) =>
        (slotId === null || entry.slotId === slotId) &&
        (since === null || entry.timestamp >= since) &&
        (until === null || entry.timestamp <= until),
    );
    const bounded =
      after === null
        ? before === null
          ? matched
          : matched.filter((entry) => entry.seq < before)
        : matched.filter(
            (entry) => entry.seq > after && (before === null || entry.seq < before),
          );
    const entries =
      after === null
        ? bounded.slice(Math.max(0, bounded.length - limit))
        : bounded.slice(0, limit);
    const hasOlder =
      entries.length > 0 && matched.some((entry) => entry.seq < entries[0]!.seq);
    const hasNewer =
      entries.length > 0 &&
      matched.some((entry) => entry.seq > entries[entries.length - 1]!.seq);
    return {
      slotId,
      total: matched.length,
      limit,
      before,
      after,
      entries,
      hasOlder,
      hasNewer,
      olderCursor: hasOlder ? entries[0]!.seq : null,
      newerCursor: hasNewer ? entries[entries.length - 1]!.seq : null,
    };
  }
}

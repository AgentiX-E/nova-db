/**
 * Tiered disk archive and background maintenance for approval alarm events.
 *
 * The active alarm journal is bounded by `retentionMs` and a maximum number
 * of events, but pruning it only rewrites the file and drops what left the
 * active window. This module adds an archive tier: expired or capacity-evicted
 * events are first written to immutable JSON Lines segments under one archive
 * directory, then removed from the active journal, and background maintenance
 * periodically removes archive segments whose newest event is older than the
 * archive retention.
 *
 * Ordering is deliberate: a segment is written and renamed into place before
 * the active journal is pruned. When the archive write fails, maintenance
 * leaves the journal untouched and records the error, so a full disk or an
 * unwritable archive directory never silently loses alarm history. Reads and
 * prunes tolerate missing directories, malformed lines, foreign schema headers
 * and unreadable entries.
 */
import {
  mkdirSync,
  readdirSync,
  type Dirent,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { isPlainObject } from '../envelope.ts';
import { ConfigError, NovaError } from '../errors.ts';
import {
  DEFAULT_EXTENSION_APPROVAL_ALARM_REPLAY_LIMIT,
  ExtensionApprovalAlarmStream,
  MAX_EXTENSION_APPROVAL_ALARM_REPLAY_LIMIT,
  parseExtensionApprovalAlarmEvent,
  type ExtensionApprovalAlarmEvent,
} from './extension-alarm-stream.ts';

/** Schema version written in the header line of every archive segment. */
export const EXTENSION_ALARM_ARCHIVE_SCHEMA = 1;

/** Directory inside `dataDir` holding archived approval alarm segments. */
export const EXTENSION_ALARM_ARCHIVE_DIRECTORY = 'extension-approval-alarm-archive';

/** Default maximum age of an archived segment on disk, in milliseconds (7 days). */
export const DEFAULT_EXTENSION_ALARM_ARCHIVE_RETENTION_MS = 604_800_000;

/** Shortest archive retention a node may configure, in milliseconds. */
export const MIN_EXTENSION_ALARM_ARCHIVE_RETENTION_MS = 1_000;

/** Longest archive retention a node may configure, in milliseconds (365 days). */
export const MAX_EXTENSION_ALARM_ARCHIVE_RETENTION_MS = 31_536_000_000;

/** Default interval between background maintenance runs, in milliseconds. */
export const DEFAULT_EXTENSION_ALARM_MAINTENANCE_INTERVAL_MS = 30_000;

/** Shortest maintenance interval a node may configure, in milliseconds. */
export const MIN_EXTENSION_ALARM_MAINTENANCE_INTERVAL_MS = 20;

/** Longest maintenance interval a node may configure, in milliseconds. */
export const MAX_EXTENSION_ALARM_MAINTENANCE_INTERVAL_MS = 86_400_000;

/** Query keys accepted by the archived alarm events control route. */
export const EXTENSION_ALARM_ARCHIVE_QUERY_KEYS: ReadonlySet<string> = new Set([
  'since',
  'until',
  'after',
  'limit',
]);

const SEGMENT_FILE_PATTERN = /^alarm-archive-\d+-\d+\.jsonl$/;

/** Options for one alarm archive directory. */
export interface ExtensionApprovalAlarmArchiveOptions {
  /** Directory holding immutable archive segment files. */
  readonly directory: string;
  /** Oldest age, in milliseconds, a segment stays on disk; omitted keeps every segment. */
  readonly retentionMs?: number;
  /** Clock used for retention decisions; defaults to `Date.now`. */
  readonly now?: () => number;
}

/** One immutable archive segment and its measured bounds. */
export interface ExtensionApprovalAlarmArchiveSegment {
  /** Segment file name inside the archive directory. */
  readonly file: string;
  /** Number of valid events stored in the segment. */
  readonly events: number;
  /** Lowest sequence number in the segment. */
  readonly firstSeq: number;
  /** Highest sequence number in the segment. */
  readonly lastSeq: number;
  /** Earliest event timestamp in the segment. */
  readonly oldestAt: number;
  /** Latest event timestamp in the segment. */
  readonly newestAt: number;
  /** Segment file size in bytes. */
  readonly bytes: number;
}

/** Outcome of appending events to an archive directory. */
export interface ExtensionApprovalAlarmArchiveAppendResult {
  /** New segment file name, or `null` when every event was already archived. */
  readonly file: string | null;
  /** Number of events written into the new segment. */
  readonly archived: number;
}

/** Inclusive time bounds and exclusive sequence bound of an archive read. */
export interface ExtensionApprovalAlarmArchiveQuery {
  /** Oldest archived event timestamp included, inclusive; omitted has no lower bound. */
  readonly since?: number;
  /** Newest archived event timestamp included, inclusive; omitted has no upper bound. */
  readonly until?: number;
  /** Last sequence already seen; only archived events strictly above it return. */
  readonly after: number;
  /** Largest number of archived events the page may contain. */
  readonly limit: number;
}

/** One cursor page of archived alarm events. */
export interface ExtensionApprovalAlarmArchivePage {
  /** Matching archived events above `after`, oldest first, at most `limit`. */
  readonly events: readonly ExtensionApprovalAlarmEvent[];
  /** Number of events in this page. */
  readonly count: number;
  /** Whether matching archived events were left out by `limit`. */
  readonly more: boolean;
}

/** Options for one alarm maintenance loop; `intervalMs` omitted runs on demand only. */
export interface ExtensionApprovalAlarmMaintainerOptions {
  /** Stream whose active journal is archived and pruned. */
  readonly stream: ExtensionApprovalAlarmStream;
  /** Archive that receives reclaimed events and expires old segments. */
  readonly archive: ExtensionApprovalAlarmArchive;
  /** Background interval, in milliseconds; omitted starts no timer. */
  readonly intervalMs?: number;
}

/** Outcome of one archive maintenance run. */
export interface ExtensionApprovalAlarmMaintenanceReport {
  /** Epoch ms when the run finished. */
  readonly at: number;
  /** Number of events newly written into an archive segment. */
  readonly archived: number;
  /** Number of events removed from the active journal. */
  readonly pruned: number;
  /** Number of expired archive segments removed from disk. */
  readonly removedSegments: number;
  /** Error message when archiving failed and the journal was left untouched. */
  readonly error?: string;
}

/** Observed maintenance state: configured interval and last run report. */
export interface ExtensionApprovalAlarmMaintenanceStatus {
  readonly intervalMs: number | null;
  readonly lastReport: ExtensionApprovalAlarmMaintenanceReport | null;
}

function boundedInteger(
  value: unknown,
  path: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(path, `must be an integer in [${min}, ${max}]`);
  }
  return value;
}

function parseArchiveBound(url: URL, name: 'since' | 'until'): number | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `${name} must be a non-negative integer timestamp`,
      { [name]: raw },
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `${name} must be a non-negative integer timestamp`,
      { [name]: raw },
    );
  }
  return value;
}

function parseArchiveInteger(
  url: URL,
  name: 'after' | 'limit',
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `${name} must be an integer in [${min}, ${max}]`,
      { [name]: raw },
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `${name} must be an integer in [${min}, ${max}]`,
      { [name]: raw },
    );
  }
  return value;
}

/**
 * Parse `since`/`until` epoch millisecond bounds, the exclusive `after`
 * sequence cursor and `limit` for one archived alarm read. Unknown keys are
 * rejected by the HTTP router before this parser runs; any other invalid value
 * refuses with `E_VALIDATION_FAILED`.
 */
export function parseExtensionApprovalAlarmArchiveQuery(
  url: URL,
): ExtensionApprovalAlarmArchiveQuery {
  const since = parseArchiveBound(url, 'since');
  const until = parseArchiveBound(url, 'until');
  if (since !== undefined && until !== undefined && since > until) {
    throw new NovaError('E_VALIDATION_FAILED', 'since must not be after until', {
      since,
      until,
    });
  }
  const after = parseArchiveInteger(url, 'after', 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = parseArchiveInteger(
    url,
    'limit',
    DEFAULT_EXTENSION_APPROVAL_ALARM_REPLAY_LIMIT,
    1,
    MAX_EXTENSION_APPROVAL_ALARM_REPLAY_LIMIT,
  );
  return Object.freeze({
    after,
    limit,
    ...(since === undefined ? {} : { since }),
    ...(until === undefined ? {} : { until }),
  });
}

/**
 * Parse one archive segment body. Returns `null` when the segment declares a
 * foreign schema version, otherwise the valid distinct events ordered by
 * sequence; malformed and non-event lines (including the schema header) are
 * skipped.
 */
function parseArchiveSegment(
  text: string,
): readonly ExtensionApprovalAlarmEvent[] | null {
  const bySeq = new Map<number, ExtensionApprovalAlarmEvent>();
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (isPlainObject(parsed) && 'schema' in parsed) {
      if (parsed['schema'] !== EXTENSION_ALARM_ARCHIVE_SCHEMA) return null;
      continue;
    }
    const event = parseExtensionApprovalAlarmEvent(parsed);
    if (event !== null) bySeq.set(event.seq, event);
  }
  return Object.freeze([...bySeq.values()].sort((left, right) => left.seq - right.seq));
}

/**
 * Immutable segmented archive of approval alarm events with age-bounded
 * segment pruning. Every append validates its events, skips sequences already
 * stored in any segment and writes the remaining events through a temporary
 * file and rename.
 */
export class ExtensionApprovalAlarmArchive {
  readonly #directory: string;
  readonly #retentionMs: number | null;
  readonly #now: () => number;
  #writeSequence = 0;

  constructor(options: ExtensionApprovalAlarmArchiveOptions) {
    if (!isPlainObject(options)) {
      throw new ConfigError('extensionApprovalAlarmArchive', 'must be an object');
    }
    const directory = options.directory;
    if (typeof directory !== 'string' || directory.length === 0) {
      throw new ConfigError(
        'extensionApprovalAlarmArchive.directory',
        'must be a non-empty string',
      );
    }
    this.#directory = directory;
    const retentionValue = options.retentionMs;
    this.#retentionMs =
      retentionValue === undefined
        ? null
        : boundedInteger(
            retentionValue,
            'extensionApprovalAlarmArchive.retentionMs',
            DEFAULT_EXTENSION_ALARM_ARCHIVE_RETENTION_MS,
            MIN_EXTENSION_ALARM_ARCHIVE_RETENTION_MS,
            MAX_EXTENSION_ALARM_ARCHIVE_RETENTION_MS,
          );
    const nowValue = options.now;
    if (nowValue !== undefined && typeof nowValue !== 'function') {
      throw new ConfigError('extensionApprovalAlarmArchive.now', 'must be a function');
    }
    this.#now = (nowValue as (() => number) | undefined) ?? Date.now;
  }

  /** Directory holding the archive segments. */
  get directory(): string {
    return this.#directory;
  }

  /** Configured archive retention in milliseconds, or `null` when age is unbounded. */
  get retentionMs(): number | null {
    return this.#retentionMs;
  }

  /**
   * Valid segments ordered by first sequence number. A missing or unreadable
   * directory answers none; entries whose name does not match the segment
   * pattern, cannot be read, declare a foreign schema or hold no valid event
   * are skipped.
   */
  segments(): readonly ExtensionApprovalAlarmArchiveSegment[] {
    return Object.freeze(this.#scan().segments);
  }

  /**
   * Archived events matching the query, oldest first, at most `limit` per
   * page with the exclusive `after` cursor. Across segments duplicate
   * sequences keep the first segment in name order.
   */
  query(query: ExtensionApprovalAlarmArchiveQuery): ExtensionApprovalAlarmArchivePage {
    const matching = this.#scan().events.filter(
      (event) =>
        (query.since === undefined || event.at >= query.since) &&
        (query.until === undefined || event.at <= query.until) &&
        event.seq > query.after,
    );
    const events = Object.freeze(matching.slice(0, query.limit));
    return Object.freeze({
      events,
      count: events.length,
      more: matching.length > events.length,
    });
  }

  /**
   * Append events not already stored in the archive as a new immutable
   * segment. Answers the new file name and written count, or `null` and zero
   * when every input was already archived. Invalid inputs refuse with
   * `E_VALIDATION_FAILED`; I/O failures refuse with
   * `E_EXTENSION_ALARM_ARCHIVE_FAILED`.
   */
  append(
    events: readonly ExtensionApprovalAlarmEvent[],
  ): ExtensionApprovalAlarmArchiveAppendResult {
    if (!Array.isArray(events)) {
      throw new NovaError('E_VALIDATION_FAILED', 'archived alarm events must be an array');
    }
    const bySeq = new Map<number, ExtensionApprovalAlarmEvent>();
    for (const raw of events) {
      const event = parseExtensionApprovalAlarmEvent(raw);
      if (event === null) {
        throw new NovaError('E_VALIDATION_FAILED', 'archived alarm event is not valid');
      }
      bySeq.set(event.seq, event);
    }
    if (bySeq.size === 0) return Object.freeze({ file: null, archived: 0 });
    const archivedSeqs = new Set(this.#scan().events.map((event) => event.seq));
    const fresh = [...bySeq.values()]
      .filter((event) => !archivedSeqs.has(event.seq))
      .sort((left, right) => left.seq - right.seq);
    if (fresh.length === 0) return Object.freeze({ file: null, archived: 0 });
    const firstSeq = fresh[0]!.seq;
    const lastSeq = fresh[fresh.length - 1]!.seq;
    const file = `alarm-archive-${firstSeq}-${lastSeq}.jsonl`;
    const target = join(this.#directory, file);
    const temporary = `${target}.${process.pid}.${this.#writeSequence}.tmp`;
    this.#writeSequence += 1;
    try {
      mkdirSync(this.#directory, { recursive: true, mode: 0o700 });
      const lines = [
        JSON.stringify({
          schema: EXTENSION_ALARM_ARCHIVE_SCHEMA,
          firstSeq,
          lastSeq,
          count: fresh.length,
        }),
        ...fresh.map((event) => JSON.stringify(event)),
      ];
      writeFileSync(temporary, `${lines.join('\n')}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      renameSync(temporary, target);
    } catch {
      try {
        unlinkSync(temporary);
      } catch {
        // The temporary file was never created, was already moved or is not removable.
      }
      throw new NovaError(
        'E_EXTENSION_ALARM_ARCHIVE_FAILED',
        'alarm archive segment could not be written',
        { file },
      );
    }
    return Object.freeze({ file, archived: fresh.length });
  }

  /**
   * Remove archive segments whose newest event is older than the configured
   * retention and abandoned temporary files past the same age; answers the
   * removed segment file names. Without a retention nothing is removed, and a
   * missing or unreadable directory answers none.
   */
  prune(now: number = this.#now()): readonly string[] {
    const retention = this.#retentionMs;
    if (retention === null) return Object.freeze([]);
    let entries: Dirent[];
    try {
      entries = readdirSync(this.#directory, { withFileTypes: true });
    } catch {
      return Object.freeze([]);
    }
    const segments = new Map(
      this.segments().map((segment) => [segment.file, segment] as const),
    );
    const removed: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const path = join(this.#directory, entry.name);
      const segment = segments.get(entry.name);
      if (segment !== undefined) {
        if (now - segment.newestAt <= retention) continue;
        try {
          rmSync(path);
        } catch {
          continue;
        }
        removed.push(entry.name);
        continue;
      }
      if (!entry.name.startsWith('alarm-archive-') || !entry.name.endsWith('.tmp')) continue;
      let stale = false;
      try {
        stale = now - statSync(path).mtimeMs > retention;
      } catch {
        stale = false;
      }
      if (!stale) continue;
      try {
        rmSync(path);
      } catch {
        // An unremovable temporary file is harmless and retried next run.
      }
    }
    return Object.freeze(removed);
  }

  #scan(): {
    readonly segments: ExtensionApprovalAlarmArchiveSegment[];
    readonly events: ExtensionApprovalAlarmEvent[];
  } {
    let names: string[];
    try {
      names = readdirSync(this.#directory);
    } catch {
      return { segments: [], events: [] };
    }
    const segments: ExtensionApprovalAlarmArchiveSegment[] = [];
    const bySeq = new Map<number, ExtensionApprovalAlarmEvent>();
    for (const name of names.sort()) {
      if (!SEGMENT_FILE_PATTERN.test(name)) continue;
      let text: string;
      try {
        text = readFileSync(join(this.#directory, name), 'utf8');
      } catch {
        continue;
      }
      const events = parseArchiveSegment(text);
      if (events === null || events.length === 0) continue;
      let oldestAt = events[0]!.at;
      let newestAt = oldestAt;
      for (const event of events) {
        if (event.at < oldestAt) oldestAt = event.at;
        if (event.at > newestAt) newestAt = event.at;
        if (!bySeq.has(event.seq)) bySeq.set(event.seq, event);
      }
      segments.push({
        file: name,
        events: events.length,
        firstSeq: events[0]!.seq,
        lastSeq: events[events.length - 1]!.seq,
        oldestAt,
        newestAt,
        bytes: Buffer.byteLength(text, 'utf8'),
      });
    }
    segments.sort((left, right) => left.firstSeq - right.firstSeq);
    const events = [...bySeq.values()].sort((left, right) => left.seq - right.seq);
    return { segments, events };
  }
}

/**
 * Periodically archives events that left the active alarm journal and prunes
 * expired archive segments. A failed archive append leaves the active journal
 * untouched and is recorded on the report so the next run retries it.
 */
export class ExtensionApprovalAlarmMaintainer {
  readonly #stream: ExtensionApprovalAlarmStream;
  readonly #archive: ExtensionApprovalAlarmArchive;
  readonly #intervalMs: number | null;
  #lastReport: ExtensionApprovalAlarmMaintenanceReport | null = null;
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: ExtensionApprovalAlarmMaintainerOptions) {
    if (!isPlainObject(options)) {
      throw new ConfigError('extensionApprovalAlarmMaintainer', 'must be an object');
    }
    if (!(options.stream instanceof ExtensionApprovalAlarmStream)) {
      throw new ConfigError('extensionApprovalAlarmMaintainer.stream', 'must be an alarm stream');
    }
    if (!(options.archive instanceof ExtensionApprovalAlarmArchive)) {
      throw new ConfigError(
        'extensionApprovalAlarmMaintainer.archive',
        'must be an alarm archive',
      );
    }
    this.#stream = options.stream;
    this.#archive = options.archive;
    this.#intervalMs =
      options.intervalMs === undefined
        ? null
        : boundedInteger(
            options.intervalMs,
            'extensionApprovalAlarmMaintainer.intervalMs',
            DEFAULT_EXTENSION_ALARM_MAINTENANCE_INTERVAL_MS,
            MIN_EXTENSION_ALARM_MAINTENANCE_INTERVAL_MS,
            MAX_EXTENSION_ALARM_MAINTENANCE_INTERVAL_MS,
          );
    if (this.#intervalMs !== null) {
      this.#timer = setInterval(() => {
        this.runOnce();
      }, this.#intervalMs);
      this.#timer.unref();
    }
  }

  /** Configured background interval and the last maintenance report. */
  status(): ExtensionApprovalAlarmMaintenanceStatus {
    return Object.freeze({ intervalMs: this.#intervalMs, lastReport: this.#lastReport });
  }

  /**
   * Archive every event the active journal would drop, prune the journal and
   * remove expired archive segments once. Answers the run report; archive
   * write failures are recorded instead of thrown and leave the journal
   * untouched.
   */
  runOnce(): ExtensionApprovalAlarmMaintenanceReport {
    const reclaimable = this.#stream.reclaimableEvents();
    let archived = 0;
    let pruned = 0;
    let error: string | null = null;
    if (reclaimable.length > 0) {
      try {
        archived = this.#archive.append(reclaimable).archived;
      } catch (failure) {
        error = failure instanceof Error ? failure.message : String(failure);
      }
    }
    if (error === null) {
      this.#stream.pruneJournal();
      pruned = reclaimable.length;
    }
    const removedSegments = this.#archive.prune().length;
    const report: ExtensionApprovalAlarmMaintenanceReport = Object.freeze({
      at: Date.now(),
      archived,
      pruned,
      removedSegments,
      ...(error === null ? {} : { error }),
    });
    this.#lastReport = report;
    return report;
  }

  /** Stop the background maintenance timer; `runOnce` stays usable. */
  dispose(): void {
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }
}

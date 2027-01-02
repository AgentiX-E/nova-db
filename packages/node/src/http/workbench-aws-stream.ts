import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  WORKBENCH_AWS_STREAM_JOURNAL_EVENTS,
  isWorkbenchAwsStreamEventId,
  type WorkbenchAwsStreamJournal,
  type WorkbenchAwsStreamJournalEntry,
  type WorkbenchAwsStreamJournalEvent,
  type WorkbenchAwsStreamReplay,
} from '@agentix-e/novadb-extension-workbench';

export const WORKBENCH_AWS_STREAM_JOURNAL_FILE = 'workbench-aws-stream.json';
export const WORKBENCH_AWS_STREAM_JOURNAL_SCHEMA = 1;
export const MIN_WORKBENCH_AWS_STREAM_JOURNAL_CAPACITY = 1;
export const MAX_WORKBENCH_AWS_STREAM_JOURNAL_CAPACITY = 256;
export const DEFAULT_WORKBENCH_AWS_STREAM_JOURNAL_CAPACITY = 64;

/** Longest accepted timestamp string for one journaled frame. */
const MAX_WORKBENCH_AWS_STREAM_JOURNAL_AT_LENGTH = 64;

/** Most raw entries inspected when parsing one snapshot; bounds hostile input. */
const MAX_WORKBENCH_AWS_STREAM_JOURNAL_RAW_ENTRIES = 1024;

function normalizeCapacity(capacity: number | undefined): number {
  if (capacity === undefined) return DEFAULT_WORKBENCH_AWS_STREAM_JOURNAL_CAPACITY;
  if (
    !Number.isInteger(capacity) ||
    capacity < MIN_WORKBENCH_AWS_STREAM_JOURNAL_CAPACITY ||
    capacity > MAX_WORKBENCH_AWS_STREAM_JOURNAL_CAPACITY
  ) {
    return DEFAULT_WORKBENCH_AWS_STREAM_JOURNAL_CAPACITY;
  }
  return capacity;
}

function parseJournalEntry(value: unknown): WorkbenchAwsStreamJournalEntry | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const event = record['event'];
  const digest = record['digest'];
  const at = record['at'];
  if (
    typeof event !== 'string' ||
    !(WORKBENCH_AWS_STREAM_JOURNAL_EVENTS as readonly string[]).includes(event)
  ) {
    return null;
  }
  if (typeof digest !== 'string' || !isWorkbenchAwsStreamEventId(digest)) return null;
  if (
    typeof at !== 'string' ||
    at.length === 0 ||
    at.length > MAX_WORKBENCH_AWS_STREAM_JOURNAL_AT_LENGTH
  ) {
    return null;
  }
  return { event: event as WorkbenchAwsStreamJournalEvent, digest, at };
}

/**
 * Validate one persisted journal snapshot. Only `{schema: 1, entries: [...]}`
 * is accepted; malformed entries are skipped, raw input is capped before
 * parsing, and the retained window is trimmed to the configured capacity.
 */
export function parseWorkbenchAwsStreamJournal(
  value: unknown,
  capacity: number = DEFAULT_WORKBENCH_AWS_STREAM_JOURNAL_CAPACITY,
): readonly WorkbenchAwsStreamJournalEntry[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return [];
  const record = value as Record<string, unknown>;
  if (record['schema'] !== WORKBENCH_AWS_STREAM_JOURNAL_SCHEMA) return [];
  const raw = record['entries'];
  if (!Array.isArray(raw)) return [];
  const entries: WorkbenchAwsStreamJournalEntry[] = [];
  for (const item of raw.slice(0, MAX_WORKBENCH_AWS_STREAM_JOURNAL_RAW_ENTRIES)) {
    const entry = parseJournalEntry(item);
    if (entry !== null) entries.push(entry);
  }
  return entries.slice(-normalizeCapacity(capacity));
}

/** Options of {@link WorkbenchAwsStreamJournalStore}. */
export interface WorkbenchAwsStreamJournalStoreOptions {
  readonly filePath?: string | null;
  readonly capacity?: number;
  readonly now?: () => number;
}

/**
 * File-backed journal for the Workbench AWS connector observation stream. The
 * Workbench extension only knows the structural journal port; this store
 * implements it over the node data directory so resume markers survive a
 * restart and are shared by every process pointing at the same directory.
 * Every operation re-reads the file, so frames appended by another process are
 * visible immediately. Writes are atomic (temporary file + rename, mode 0600)
 * and tolerate an unreadable or malformed file as an empty journal.
 */
export class WorkbenchAwsStreamJournalStore implements WorkbenchAwsStreamJournal {
  readonly #filePath: string | null;
  readonly #capacity: number;
  readonly #now: () => number;

  constructor(options: WorkbenchAwsStreamJournalStoreOptions = {}) {
    this.#filePath = options.filePath ?? null;
    this.#capacity = normalizeCapacity(options.capacity);
    this.#now = options.now ?? Date.now;
  }

  append(event: WorkbenchAwsStreamJournalEvent, digest: string): void {
    const filePath = this.#filePath;
    if (filePath === null) return;
    if (!isWorkbenchAwsStreamEventId(digest)) return;
    const entries = this.#load(filePath);
    const head = entries.at(-1);
    if (head !== undefined && head.digest === digest) return;
    entries.push({ event, digest, at: new Date(this.#now()).toISOString() });
    this.#save(filePath, entries.slice(-this.#capacity));
  }

  replayAfter(digest: string): WorkbenchAwsStreamReplay {
    const filePath = this.#filePath;
    if (filePath === null || !isWorkbenchAwsStreamEventId(digest)) {
      return { kind: 'unknown', entries: [] };
    }
    const entries = this.#load(filePath);
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]!;
      if (entry.digest === digest) {
        return { kind: 'replayed', entries: entries.slice(index + 1) };
      }
    }
    return { kind: 'unknown', entries: [] };
  }

  #load(filePath: string): WorkbenchAwsStreamJournalEntry[] {
    let text: string;
    try {
      text = readFileSync(filePath, 'utf8');
    } catch {
      return [];
    }
    try {
      return [...parseWorkbenchAwsStreamJournal(JSON.parse(text) as unknown, this.#capacity)];
    } catch {
      return [];
    }
  }

  #save(filePath: string, entries: readonly WorkbenchAwsStreamJournalEntry[]): void {
    const payload = `${JSON.stringify({ schema: WORKBENCH_AWS_STREAM_JOURNAL_SCHEMA, entries })}\n`;
    const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(temporary, payload, { encoding: 'utf8', mode: 0o600 });
      renameSync(temporary, filePath);
    } catch {
      try {
        unlinkSync(temporary);
      } catch {
        // A write that failed before creating the temporary file leaves nothing to remove.
      }
    }
  }
}

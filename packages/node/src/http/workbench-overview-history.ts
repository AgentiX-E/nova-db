/**
 * Bounded history of local Workbench overview samples.
 *
 * The node records one sample whenever its local overview is read (directly or
 * as part of a cluster overview request) and, when configured, on a fixed
 * background interval. Samples live in a bounded ring, are summarized on read
 * through the Workbench history projection and can be mirrored to one
 * atomically replaced JSON file under `dataDir` so the series survives a
 * restart. Persistence is best effort: a failed write leaves the previous
 * document untouched and never disturbs request handling.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  DEFAULT_WORKBENCH_OVERVIEW_HISTORY_LIMIT,
  MAX_WORKBENCH_OVERVIEW_HISTORY_LIMIT,
  MAX_WORKBENCH_OVERVIEW_HISTORY_STEP_MS,
  MIN_WORKBENCH_OVERVIEW_HISTORY_STEP_MS,
  formatWorkbenchOverviewHistoryExport,
  parseWorkbenchOverview,
  removeWorkbenchOverviewHistorySamples,
  selectWorkbenchOverviewHistorySamples,
  summarizeWorkbenchOverviewHistory,
  type WorkbenchOverview,
  type WorkbenchOverviewHistory,
  type WorkbenchOverviewHistoryQuery,
  type WorkbenchOverviewHistoryRange,
  type WorkbenchOverviewSample,
} from '@agentix-e/novadb-extension-workbench';
import { isPlainObject } from '../envelope.ts';

/** Retained samples kept per node by default. */
export const DEFAULT_WORKBENCH_OVERVIEW_HISTORY_SAMPLES = 120;

/** Upper bound accepted when constructing a history store. */
export const MAX_WORKBENCH_OVERVIEW_HISTORY_SAMPLES = 1000;

/** File inside `dataDir` holding the persisted overview history. */
export const WORKBENCH_OVERVIEW_HISTORY_FILE = 'workbench-overview-history.json';

/** Schema version written to the history document. */
export const WORKBENCH_OVERVIEW_HISTORY_SCHEMA = 1;

/** Default fixed sampling interval in milliseconds. */
export const DEFAULT_WORKBENCH_OVERVIEW_SAMPLE_INTERVAL_MS = 30_000;

/** Minimum non-zero sampling interval accepted by the sampler. */
export const MIN_WORKBENCH_OVERVIEW_SAMPLE_INTERVAL_MS = 10;

/** Maximum sampling interval accepted by the sampler. */
export const MAX_WORKBENCH_OVERVIEW_SAMPLE_INTERVAL_MS = 3_600_000;

/** Options accepted by {@link WorkbenchOverviewHistoryStore}. */
export interface WorkbenchOverviewHistoryStoreOptions {
  /** Maximum retained samples; defaults to 120 and must be 1..1000. */
  readonly maxSamples?: number;
  /** Clock used to timestamp recorded samples; defaults to `Date.now`. */
  readonly now?: () => number;
  /** Optional document path; when set, samples are loaded and persisted there. */
  readonly filePath?: string;
}

interface StoredHistoryDocument {
  readonly samples: readonly WorkbenchOverviewSample[];
  readonly total: number;
  readonly dropped: number;
  readonly removed: number;
}

function validateStoredHistory(value: unknown, maxSamples: number): StoredHistoryDocument | null {
  if (!isPlainObject(value) || value['schema'] !== WORKBENCH_OVERVIEW_HISTORY_SCHEMA) {
    return null;
  }
  const total = value['total'];
  const dropped = value['dropped'];
  // Documents written before range deletion existed carry no `removed` count.
  const removed = value['removed'] ?? 0;
  const rawSamples = value['samples'];
  if (
    typeof total !== 'number' ||
    !Number.isSafeInteger(total) ||
    total < 0 ||
    typeof dropped !== 'number' ||
    !Number.isSafeInteger(dropped) ||
    dropped < 0 ||
    typeof removed !== 'number' ||
    !Number.isSafeInteger(removed) ||
    removed < 0 ||
    !Array.isArray(rawSamples)
  ) {
    return null;
  }
  if (rawSamples.length > total || dropped + removed + rawSamples.length !== total) return null;
  const samples: WorkbenchOverviewSample[] = [];
  let previousAt = -1;
  for (const entry of rawSamples) {
    if (!isPlainObject(entry)) return null;
    const at = entry['at'];
    if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0 || at < previousAt) {
      return null;
    }
    const overview = parseWorkbenchOverview(entry['overview']);
    if (overview === null) return null;
    samples.push(Object.freeze({ at, overview }));
    previousAt = at;
  }
  const kept = samples.length > maxSamples ? samples.slice(-maxSamples) : samples;
  return {
    samples: Object.freeze(kept),
    total,
    dropped: total - removed - kept.length,
    removed,
  };
}

/** Bounded ring of overview samples with frozen, projected reads. */
export class WorkbenchOverviewHistoryStore {
  readonly #maxSamples: number;
  readonly #now: () => number;
  readonly #filePath: string | null;
  readonly #samples: WorkbenchOverviewSample[];
  #total = 0;
  #dropped = 0;
  #removed = 0;

  constructor(options: WorkbenchOverviewHistoryStoreOptions = {}) {
    const maxSamples = options.maxSamples ?? DEFAULT_WORKBENCH_OVERVIEW_HISTORY_SAMPLES;
    if (
      !Number.isSafeInteger(maxSamples) ||
      maxSamples < 1 ||
      maxSamples > MAX_WORKBENCH_OVERVIEW_HISTORY_SAMPLES
    ) {
      throw new RangeError(
        `maxSamples must be an integer between 1 and ${MAX_WORKBENCH_OVERVIEW_HISTORY_SAMPLES}`,
      );
    }
    this.#maxSamples = maxSamples;
    this.#now = options.now ?? Date.now;
    this.#filePath = options.filePath ?? null;
    this.#samples = [];
    this.#restore();
  }

  /** Configured sample capacity. */
  get maxSamples(): number {
    return this.#maxSamples;
  }

  /** Retained samples currently in the ring. */
  get size(): number {
    return this.#samples.length;
  }

  /** Samples evicted by the ring since construction. */
  get dropped(): number {
    return this.#dropped;
  }

  /** Samples deleted through retention ranges since construction. */
  get removed(): number {
    return this.#removed;
  }

  /** Record one overview observation, evicting the oldest sample when full. */
  record(overview: WorkbenchOverview): WorkbenchOverviewSample {
    const sample: WorkbenchOverviewSample = Object.freeze({ at: this.#now(), overview });
    this.#samples.push(sample);
    this.#total += 1;
    if (this.#samples.length > this.#maxSamples) {
      this.#samples.shift();
      this.#dropped += 1;
    }
    this.#persist();
    return sample;
  }

  /**
   * Project retained samples using the supplied bound and limit. The gateway
   * validates query parameters first; invalid direct calls are rejected so the
   * store never returns an unbounded series.
   */
  query(query: WorkbenchOverviewHistoryQuery = {}): WorkbenchOverviewHistory {
    const limit = query.limit ?? DEFAULT_WORKBENCH_OVERVIEW_HISTORY_LIMIT;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_WORKBENCH_OVERVIEW_HISTORY_LIMIT) {
      throw new RangeError(
        `limit must be an integer between 1 and ${MAX_WORKBENCH_OVERVIEW_HISTORY_LIMIT}`,
      );
    }
    const step = query.step ?? null;
    if (
      step !== null &&
      (!Number.isSafeInteger(step) ||
        step < MIN_WORKBENCH_OVERVIEW_HISTORY_STEP_MS ||
        step > MAX_WORKBENCH_OVERVIEW_HISTORY_STEP_MS)
    ) {
      throw new RangeError(
        `step must be an integer between ${MIN_WORKBENCH_OVERVIEW_HISTORY_STEP_MS} and ${MAX_WORKBENCH_OVERVIEW_HISTORY_STEP_MS}`,
      );
    }
    const before = query.before ?? null;
    if (before !== null && (!Number.isSafeInteger(before) || before < 0)) {
      throw new RangeError('before must be a non-negative integer epoch millisecond cursor');
    }
    return summarizeWorkbenchOverviewHistory({
      samples: this.#samples,
      total: this.#total,
      dropped: this.#dropped,
      limit,
      since: query.since ?? null,
      until: query.until ?? null,
      step,
      aggregate: query.aggregate ?? 'last',
      quantiles: query.quantiles ?? 'exact',
      before,
    });
  }

  /**
   * Delete the retained samples inside an inclusive range and return how many
   * were removed. The ring, the `removed` counter and the persisted document
   * change together; a range that matches nothing neither mutates nor writes.
   */
  removeRange(range: WorkbenchOverviewHistoryRange): number {
    const outcome = removeWorkbenchOverviewHistorySamples(this.#samples, range);
    if (outcome.removed === 0) return 0;
    this.#samples.splice(0, this.#samples.length, ...outcome.kept);
    this.#removed += outcome.removed;
    this.#persist();
    return outcome.removed;
  }

  /**
   * Count the retained samples inside an inclusive range without mutating the
   * ring, the counters or the persisted document.
   */
  previewRange(range: WorkbenchOverviewHistoryRange): number {
    return selectWorkbenchOverviewHistorySamples(this.#samples, range).length;
  }

  /**
   * Render the retained samples inside an inclusive range as a deterministic
   * schema 1 JSON export document stamped with `exportedAt`.
   */
  exportRange(range: WorkbenchOverviewHistoryRange, exportedAt: number): string {
    return formatWorkbenchOverviewHistoryExport({
      samples: selectWorkbenchOverviewHistorySamples(this.#samples, range),
      total: this.#total,
      dropped: this.#dropped,
      removed: this.#removed,
      range,
      exportedAt,
    });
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
    const document = validateStoredHistory(parsed, this.#maxSamples);
    if (document === null) return;
    this.#samples.push(...document.samples);
    this.#total = document.total;
    this.#dropped = document.dropped;
    this.#removed = document.removed;
  }

  #persist(): void {
    if (this.#filePath === null) return;
    const temporary = `${this.#filePath}.${process.pid}.${randomUUID()}.tmp`;
    const payload = `${JSON.stringify({
      schema: WORKBENCH_OVERVIEW_HISTORY_SCHEMA,
      total: this.#total,
      dropped: this.#dropped,
      removed: this.#removed,
      samples: this.#samples,
    })}\n`;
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
}

/** Options accepted by {@link WorkbenchOverviewSampler}. */
export interface WorkbenchOverviewSamplerOptions {
  /** Callback invoked synchronously on every interval tick. */
  readonly sample: () => void;
  /** Sampling interval in milliseconds; must be an integer in 10..3600000. */
  readonly intervalMs: number;
}

/**
 * Fixed-interval sampler that invokes a callback on an unref'd timer. A
 * throwing callback is swallowed so one failed capture never stops sampling
 * or crashes the process; `start()` and `stop()` are idempotent.
 */
export class WorkbenchOverviewSampler {
  readonly #sample: () => void;
  readonly #intervalMs: number;
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: WorkbenchOverviewSamplerOptions) {
    if (
      !Number.isSafeInteger(options.intervalMs) ||
      options.intervalMs < MIN_WORKBENCH_OVERVIEW_SAMPLE_INTERVAL_MS ||
      options.intervalMs > MAX_WORKBENCH_OVERVIEW_SAMPLE_INTERVAL_MS
    ) {
      throw new RangeError(
        `intervalMs must be an integer between ${MIN_WORKBENCH_OVERVIEW_SAMPLE_INTERVAL_MS} and ${MAX_WORKBENCH_OVERVIEW_SAMPLE_INTERVAL_MS}`,
      );
    }
    this.#sample = options.sample;
    this.#intervalMs = options.intervalMs;
  }

  /** Configured sampling interval in milliseconds. */
  get intervalMs(): number {
    return this.#intervalMs;
  }

  /** Whether the interval timer is currently scheduled. */
  get running(): boolean {
    return this.#timer !== null;
  }

  /** Start sampling; calling `start()` while running is a no-op. */
  start(): void {
    if (this.#timer !== null) return;
    const timer = setInterval(() => {
      try {
        this.#sample();
      } catch {
        // Background sampling is best effort; the next tick retries.
      }
    }, this.#intervalMs);
    timer.unref();
    this.#timer = timer;
  }

  /** Stop sampling and release the timer; safe to call when already stopped. */
  stop(): void {
    if (this.#timer === null) return;
    clearInterval(this.#timer);
    this.#timer = null;
  }
}

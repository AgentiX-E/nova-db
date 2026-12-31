/**
 * Bounded in-memory history of local Workbench overview samples.
 *
 * The node records one sample whenever its local overview is read (directly or
 * as part of a cluster overview request). Samples live only in process memory,
 * are capped by a ring bound, and are summarized on read through the Workbench
 * history projection. Nothing is persisted and no timer is scheduled.
 */
import {
  DEFAULT_WORKBENCH_OVERVIEW_HISTORY_LIMIT,
  MAX_WORKBENCH_OVERVIEW_HISTORY_LIMIT,
  summarizeWorkbenchOverviewHistory,
  type WorkbenchOverview,
  type WorkbenchOverviewHistory,
  type WorkbenchOverviewHistoryQuery,
  type WorkbenchOverviewSample,
} from '@agentix-e/novadb-extension-workbench';

/** Retained samples kept per node by default. */
export const DEFAULT_WORKBENCH_OVERVIEW_HISTORY_SAMPLES = 120;

/** Upper bound accepted when constructing a history store. */
export const MAX_WORKBENCH_OVERVIEW_HISTORY_SAMPLES = 1000;

/** Options accepted by {@link WorkbenchOverviewHistoryStore}. */
export interface WorkbenchOverviewHistoryStoreOptions {
  /** Maximum retained samples; defaults to 120 and must be 1..1000. */
  readonly maxSamples?: number;
  /** Clock used to timestamp recorded samples; defaults to `Date.now`. */
  readonly now?: () => number;
}

/** Bounded ring of overview samples with frozen, projected reads. */
export class WorkbenchOverviewHistoryStore {
  readonly #maxSamples: number;
  readonly #now: () => number;
  readonly #samples: WorkbenchOverviewSample[] = [];
  #total = 0;
  #dropped = 0;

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

  /** Record one overview observation, evicting the oldest sample when full. */
  record(overview: WorkbenchOverview): WorkbenchOverviewSample {
    const sample: WorkbenchOverviewSample = Object.freeze({ at: this.#now(), overview });
    this.#samples.push(sample);
    this.#total += 1;
    if (this.#samples.length > this.#maxSamples) {
      this.#samples.shift();
      this.#dropped += 1;
    }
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
    return summarizeWorkbenchOverviewHistory({
      samples: this.#samples,
      total: this.#total,
      dropped: this.#dropped,
      limit,
      since: query.since ?? null,
      until: query.until ?? null,
    });
  }
}

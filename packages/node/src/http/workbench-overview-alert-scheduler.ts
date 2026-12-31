/**
 * Background delivery scheduler for the Workbench overview alert outbox.
 *
 * The scheduler drives periodic outbox flushes independently of overview reads
 * and sampling, so grouped batches whose `group_wait` or `group_interval`
 * elapsed, quiet-group repeats and retry backoff entries are dispatched on
 * time even while nobody opens the Workbench. Ticks never overlap: while an
 * asynchronous tick is still running further ticks are counted as skipped, and
 * both synchronous throws and rejected promises are swallowed so one failing
 * tick never stops the schedule or crashes the process.
 */
import {
  MAX_WORKBENCH_OVERVIEW_ALERT_SCHEDULER_INTERVAL_MS,
  MIN_WORKBENCH_OVERVIEW_ALERT_SCHEDULER_INTERVAL_MS,
} from '@agentix-e/novadb-extension-workbench';
import { ConfigError } from '../errors.ts';

/**
 * Validate the optional `overviewAlertDeliveryIntervalMs` server option: an
 * integer number of milliseconds between the minimum and maximum scheduler
 * intervals. Anything else is rejected with `ConfigError` at startup.
 */
export function parseWorkbenchOverviewAlertDeliveryIntervalMs(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < MIN_WORKBENCH_OVERVIEW_ALERT_SCHEDULER_INTERVAL_MS ||
    value > MAX_WORKBENCH_OVERVIEW_ALERT_SCHEDULER_INTERVAL_MS
  ) {
    throw new ConfigError(
      'overviewAlertDeliveryIntervalMs',
      `must be an integer between ${MIN_WORKBENCH_OVERVIEW_ALERT_SCHEDULER_INTERVAL_MS} and ${MAX_WORKBENCH_OVERVIEW_ALERT_SCHEDULER_INTERVAL_MS}`,
    );
  }
  return value;
}

/** Options accepted by {@link WorkbenchOverviewAlertScheduler}. */
export interface WorkbenchOverviewAlertSchedulerOptions {
  /** Callback invoked on every interval tick; may return a promise. */
  readonly tick: () => void | Promise<void>;
  /** Tick interval in milliseconds; must be an integer in 10..3600000. */
  readonly intervalMs: number;
}

/**
 * Fixed-interval delivery scheduler that invokes a callback on an unref'd
 * timer. While a tick's promise is pending subsequent ticks are skipped
 * instead of overlapping; synchronous throws and rejections are swallowed so
 * the next tick retries. `start()` and `stop()` are idempotent.
 */
export class WorkbenchOverviewAlertScheduler {
  readonly #tick: () => void | Promise<void>;
  readonly #intervalMs: number;
  #timer: ReturnType<typeof setInterval> | null = null;
  #inFlight = false;
  #ticks = 0;
  #skippedTicks = 0;

  constructor(options: WorkbenchOverviewAlertSchedulerOptions) {
    if (
      !Number.isSafeInteger(options.intervalMs) ||
      options.intervalMs < MIN_WORKBENCH_OVERVIEW_ALERT_SCHEDULER_INTERVAL_MS ||
      options.intervalMs > MAX_WORKBENCH_OVERVIEW_ALERT_SCHEDULER_INTERVAL_MS
    ) {
      throw new RangeError(
        `intervalMs must be an integer between ${MIN_WORKBENCH_OVERVIEW_ALERT_SCHEDULER_INTERVAL_MS} and ${MAX_WORKBENCH_OVERVIEW_ALERT_SCHEDULER_INTERVAL_MS}`,
      );
    }
    this.#tick = options.tick;
    this.#intervalMs = options.intervalMs;
  }

  /** Configured tick interval in milliseconds. */
  get intervalMs(): number {
    return this.#intervalMs;
  }

  /** Whether the interval timer is currently scheduled. */
  get running(): boolean {
    return this.#timer !== null;
  }

  /** Number of ticks started so far. */
  get ticks(): number {
    return this.#ticks;
  }

  /** Number of ticks skipped because an asynchronous tick was still pending. */
  get skippedTicks(): number {
    return this.#skippedTicks;
  }

  /** Start scheduling; calling `start()` while running is a no-op. */
  start(): void {
    if (this.#timer !== null) return;
    const timer = setInterval(() => {
      this.#runTick();
    }, this.#intervalMs);
    timer.unref();
    this.#timer = timer;
  }

  /** Stop scheduling and release the timer; safe to call when already stopped. */
  stop(): void {
    if (this.#timer === null) return;
    clearInterval(this.#timer);
    this.#timer = null;
  }

  #runTick(): void {
    if (this.#inFlight) {
      this.#skippedTicks += 1;
      return;
    }
    this.#ticks += 1;
    let result: void | Promise<void>;
    try {
      result = this.#tick();
    } catch {
      return;
    }
    if (result === undefined) return;
    this.#inFlight = true;
    void result
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => {
        this.#inFlight = false;
      });
  }
}

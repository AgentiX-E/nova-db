/**
 * Coalescing signal hub for the Workbench AWS connector observation stream.
 *
 * The Workbench extension never watches node state files itself. The
 * composition root observes cross-process changes (for example by watching the
 * node data directory) and publishes a signal; the hub fans that signal out to
 * every live stream subscriber. Each subscriber owns a single pending slot: a
 * signal that arrives before the subscriber released the previous one is
 * coalesced into it instead of being queued, so a slow or saturated subscriber
 * cannot grow an unbounded backlog. A signal only means "re-read the connector
 * plane", so coalescing never loses information: the next refresh observes the
 * latest state.
 */

/** One pending signal handed to a stream subscriber. */
export interface WorkbenchAwsStreamSignal {
  /** Further signals absorbed into this pending one while it was not released. */
  readonly coalesced: number;
  /**
   * Releases the subscriber's pending slot so the next published signal wakes it
   * again. Safe to call more than once; a late release of an older signal never
   * clears a newer pending slot.
   */
  release(): void;
}

/** Structural source of change signals for the AWS connector stream. */
export interface WorkbenchAwsStreamSignalSource {
  /**
   * Registers a listener for published signals and returns a detach function.
   * The listener is never called before its own subscription is released again.
   */
  subscribe(listener: (signal: WorkbenchAwsStreamSignal) => void): () => void;
}

interface PendingSignal {
  coalesced: number;
  release(): void;
}

interface HubSubscriber {
  readonly listener: (signal: WorkbenchAwsStreamSignal) => void;
  pending: PendingSignal | null;
}

/**
 * Broadcast hub implementing the signal source with one pending slot per
 * subscriber. Publishing is reentrancy-safe: a listener that publishes while it
 * is still handling its own signal only coalesces into its pending slot.
 */
export class WorkbenchAwsStreamSignalHub implements WorkbenchAwsStreamSignalSource {
  readonly #subscribers = new Set<HubSubscriber>();

  /** Number of attached stream subscribers. */
  get subscriberCount(): number {
    return this.#subscribers.size;
  }

  subscribe(listener: (signal: WorkbenchAwsStreamSignal) => void): () => void {
    const subscriber: HubSubscriber = { listener, pending: null };
    this.#subscribers.add(subscriber);
    return () => {
      subscriber.pending = null;
      this.#subscribers.delete(subscriber);
    };
  }

  /**
   * Wakes every subscriber that released its previous signal and coalesces
   * into the pending signal of every subscriber that did not. Returns the
   * number of subscribers woken by this call.
   */
  publish(): number {
    let woken = 0;
    for (const subscriber of [...this.#subscribers]) {
      if (!this.#subscribers.has(subscriber)) continue;
      const pending = subscriber.pending;
      if (pending !== null) {
        pending.coalesced += 1;
        continue;
      }
      const next: PendingSignal = {
        coalesced: 0,
        release: () => {
          if (subscriber.pending === next) subscriber.pending = null;
        },
      };
      subscriber.pending = next;
      woken += 1;
      subscriber.listener(next);
    }
    return woken;
  }
}

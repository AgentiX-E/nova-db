import { watch, mkdirSync, type FSWatcher } from 'node:fs';
import type { WorkbenchAwsStreamSignalSource } from '@agentix-e/novadb-extension-workbench';
import { WorkbenchAwsStreamSignalHub } from '@agentix-e/novadb-extension-workbench';
import { AWS_CONNECTOR_APPROVAL_FILE } from './aws-connector-approvals.ts';
import { AWS_CONNECTOR_REGISTRY_FILE } from './aws-connector-registry.ts';

/** Data-directory files whose change wakes the Workbench AWS connector stream. */
export const WORKBENCH_AWS_SIGNAL_FILES: readonly string[] = [
  AWS_CONNECTOR_REGISTRY_FILE,
  AWS_CONNECTOR_APPROVAL_FILE,
];

/** Options of {@link WorkbenchAwsStreamSignalWatcher}. */
export interface WorkbenchAwsStreamSignalWatcherOptions {
  readonly dataDir: string;
  /** File names inside `dataDir` that publish a signal; defaults to the AWS plane files. */
  readonly fileNames?: readonly string[];
}

/**
 * Cross-process change watcher for the Workbench AWS connector stream. The
 * connector registry and the push-approval ledger are files under the node data
 * directory, so every node process pointing at that directory can observe
 * writes made by any other process. The watcher joins all directory events
 * into one coalescing hub: a live stream subscriber wakes as soon as one of the
 * AWS plane files changes and re-reads the plane, instead of waiting for the
 * next poll tick. The stream keeps its poll interval as a fallback, so a
 * missing or failed watcher degrades to polling instead of failing the stream.
 */
export class WorkbenchAwsStreamSignalWatcher implements WorkbenchAwsStreamSignalSource {
  readonly #hub = new WorkbenchAwsStreamSignalHub();
  readonly #fileNames: ReadonlySet<string>;
  #watcher: FSWatcher | null = null;

  constructor(options: WorkbenchAwsStreamSignalWatcherOptions) {
    this.#fileNames = new Set(options.fileNames ?? WORKBENCH_AWS_SIGNAL_FILES);
    try {
      mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
      const watcher = watch(options.dataDir, { persistent: false }, (_event, changed) => {
        if (changed != null && !this.#fileNames.has(changed)) return;
        this.#hub.publish();
      });
      watcher.on('error', this.close.bind(this));
      this.#watcher = watcher;
    } catch {
      this.#watcher = null;
    }
  }

  /** True while the directory watcher is attached. */
  get watching(): boolean {
    return this.#watcher !== null;
  }

  /** Number of attached stream subscribers. */
  get subscriberCount(): number {
    return this.#hub.subscriberCount;
  }

  subscribe(listener: Parameters<WorkbenchAwsStreamSignalSource['subscribe']>[0]): () => void {
    return this.#hub.subscribe(listener);
  }

  /**
   * Publishes one signal to every ready subscriber and returns how many were
   * woken. Exposed for hosts that mutate the plane in-process and for tests.
   */
  publish(): number {
    return this.#hub.publish();
  }

  /** Detaches the directory watcher; subscribed streams stay attached to the hub. */
  close(): void {
    const watcher = this.#watcher;
    if (watcher === null) return;
    this.#watcher = null;
    watcher.close();
  }
}

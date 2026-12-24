import { readFileSync } from 'node:fs';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import {
  metricsIndexSnapshotLines,
  parseMetricsIndexSnapshot,
  type MetricsIndex,
} from '@agentix-e/novadb-extension-monitor';

/** Directory inside `dataDir` holding per-table metrics index snapshots. */
export const MONITOR_INDEX_SNAPSHOT_DIR = 'monitor-index';

/**
 * Idle delay before a refreshed index is written back to disk. Writes are
 * merged while the engine is busy ingesting, and shutdown flushes them.
 */
export const MONITOR_INDEX_SNAPSHOT_DEBOUNCE_MS = 2000;

/** Serialized bytes buffered before one asynchronous snapshot write. */
export const MONITOR_INDEX_SNAPSHOT_CHUNK_BYTES = 1 << 20;

/** Snapshot lines encoded before yielding back to the event loop. */
export const MONITOR_INDEX_SNAPSHOT_YIELD_LINES = 16;

export interface MonitorIndexSnapshotStoreOptions {
  readonly dir: string;
  readonly debounceMs?: number | undefined;
}

interface SnapshotTask {
  readonly tenant: string;
  readonly table: string;
  readonly revision: number;
  readonly index: MetricsIndex;
}

async function releaseFile(handle: FileHandle): Promise<void> {
  await handle.close();
}

/**
 * Persist metrics index snapshots next to the WAL. Snapshots are validated
 * against the engine table revision and a checksum on load, so a stale,
 * truncated or corrupt file only costs a rebuild and never returns wrong data.
 */
export class MonitorIndexSnapshotStore {
  readonly #dir: string;
  readonly #debounceMs: number;
  readonly #pending = new Map<string, SnapshotTask>();
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
  #queue: Promise<void> = Promise.resolve();
  #sequence = 0;

  constructor(options: MonitorIndexSnapshotStoreOptions) {
    this.#dir = options.dir;
    this.#debounceMs = options.debounceMs ?? MONITOR_INDEX_SNAPSHOT_DEBOUNCE_MS;
  }

  /** Deterministic, collision-free file name for one tenant/table pair. */
  pathFor(tenant: string, table: string): string {
    const tenantPart = Buffer.from(tenant, 'utf8').toString('base64url');
    const tablePart = Buffer.from(table, 'utf8').toString('base64url');
    return join(this.#dir, `${tenantPart}.${tablePart}.ndjson`);
  }

  /** Load a snapshot when it exists and matches the expected revision. */
  load(tenant: string, table: string, revision: number): MetricsIndex | null {
    let text: string;
    try {
      text = readFileSync(this.pathFor(tenant, table), 'utf8');
    } catch {
      return null;
    }
    return parseMetricsIndexSnapshot(text, revision);
  }

  /**
   * Queue `index` to be written after a short idle delay. Repeated calls for
   * the same table collapse into one write of the latest index.
   */
  schedule(tenant: string, table: string, revision: number, index: MetricsIndex): void {
    const key = `${tenant}\u0000${table}`;
    this.#pending.set(key, { tenant, table, revision, index });
    const armed = this.#timers.get(key);
    if (armed !== undefined) clearTimeout(armed);
    const timer = setTimeout(() => {
      this.#timers.delete(key);
      this.#enqueue(key);
    }, this.#debounceMs);
    timer.unref();
    this.#timers.set(key, timer);
  }

  /** Write every pending snapshot immediately and wait for completion. */
  async flush(): Promise<void> {
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    for (const key of [...this.#pending.keys()]) this.#enqueue(key);
    await this.#queue;
  }

  #enqueue(key: string): void {
    this.#queue = this.#queue.then(async () => {
      const task = this.#pending.get(key);
      if (task === undefined) return;
      this.#pending.delete(key);
      try {
        await this.#write(task);
      } catch {
        // Snapshot persistence is best effort: the next query rebuilds.
      }
    });
  }

  async #write(task: SnapshotTask): Promise<void> {
    await mkdir(this.#dir, { recursive: true });
    const target = this.pathFor(task.tenant, task.table);
    const temp = `${target}.${process.pid}.${this.#sequence}.tmp`;
    this.#sequence += 1;
    const handle = await open(temp, 'w');
    try {
      let chunk = '';
      let linesInBatch = 0;
      for (const line of metricsIndexSnapshotLines(task.index, task.revision)) {
        chunk += `${line}\n`;
        linesInBatch += 1;
        if (linesInBatch >= MONITOR_INDEX_SNAPSHOT_YIELD_LINES) {
          linesInBatch = 0;
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        if (chunk.length >= MONITOR_INDEX_SNAPSHOT_CHUNK_BYTES) {
          await handle.write(chunk);
          chunk = '';
        }
      }
      if (chunk.length > 0) await handle.write(chunk);
      await handle.close();
      await rename(temp, target);
    } catch (error) {
      await releaseFile(handle);
      await unlink(temp);
      throw error;
    }
  }
}

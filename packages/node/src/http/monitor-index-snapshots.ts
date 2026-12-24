import { readFileSync } from 'node:fs';
import { mkdir, open, rename, rm, unlink, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  buildMetricColumnarFiles,
  metricsIndexSnapshotDelta,
  metricsIndexSnapshotLines,
  openMetricColumnarTable,
  parseMetricsIndexSnapshotChain,
  type ColumnarMetricsTable,
  type MetricsIndex,
} from '@agentix-e/novadb-extension-monitor';

/** Directory inside `dataDir` holding per-table metrics index snapshots. */
export const MONITOR_INDEX_SNAPSHOT_DIR = 'monitor-index';

/** Sibling directory holding columnar metric segment tables. */
export const MONITOR_COLUMNAR_DIR = 'monitor-columnar';

/**
 * Idle delay before a refreshed index is written back to disk. Writes are
 * merged while the engine is busy ingesting, and shutdown flushes them.
 */
export const MONITOR_INDEX_SNAPSHOT_DEBOUNCE_MS = 2000;

/** Serialized bytes buffered before one asynchronous snapshot write. */
export const MONITOR_INDEX_SNAPSHOT_CHUNK_BYTES = 1 << 20;

/** Snapshot lines encoded before yielding back to the event loop. */
export const MONITOR_INDEX_SNAPSHOT_YIELD_LINES = 16;

/**
 * Delta documents appended after a base snapshot before the store rewrites a
 * compact base. Bounded chains keep load time proportional to one base plus a
 * few row chunks while avoiding a full rewrite on every ingest burst.
 */
export const MONITOR_INDEX_SNAPSHOT_MAX_DELTAS = 16;

export interface MonitorIndexSnapshotStoreOptions {
  readonly dir: string;
  readonly debounceMs?: number | undefined;
  /**
   * Additional snapshot directories consulted after `dir` when the local
   * snapshot is missing or stale (for example a shared volume written by
   * another replica). Shared snapshots are read-only for this store: a restore
   * from them is cached in memory and the next write publishes a local base.
   */
  readonly readDirs?: readonly string[] | undefined;
  /**
   * Also persist a columnar segment table for each base snapshot and prefer it
   * when loading a table at the current revision. Defaults to true; disabling
   * it falls back to the NDJSON snapshot path only.
   */
  readonly columnar?: boolean | undefined;
  /**
   * Directory holding columnar tables; defaults to the `monitor-columnar`
   * sibling of `dir`. Shared `readDirs` are looked up through the same sibling
   * layout.
   */
  readonly columnarDir?: string | undefined;
}

interface SnapshotTask {
  readonly tenant: string;
  readonly table: string;
  readonly revision: number;
  readonly index: MetricsIndex;
  /** Inserted rows since the last published revision, or null for a full rewrite. */
  readonly rows: readonly Readonly<Record<string, unknown>>[] | null;
}

interface PublishedSnapshot {
  readonly revision: number;
  readonly checksum: string;
  readonly deltas: number;
}

async function releaseFile(handle: FileHandle): Promise<void> {
  await handle.close();
}

function keyFor(tenant: string, table: string): string {
  return `${tenant}\u0000${table}`;
}

/**
 * Persist metrics index snapshots next to the WAL. Snapshots are validated
 * against the engine table revision and an unbroken checksum chain on load, so
 * a stale, truncated or corrupt file only costs a rebuild and never returns
 * wrong data. Insert-only refreshes append compact row deltas to the base
 * snapshot; rebuilds, overwrites, deletes and full chains compact with one
 * atomic base rewrite.
 */
export class MonitorIndexSnapshotStore {
  readonly #dir: string;
  readonly #readDirs: readonly string[];
  readonly #columnarDir: string;
  readonly #columnar: boolean;
  readonly #debounceMs: number;
  readonly #pending = new Map<string, SnapshotTask>();
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #published = new Map<string, PublishedSnapshot>();
  #queue: Promise<void> = Promise.resolve();
  #sequence = 0;

  constructor(options: MonitorIndexSnapshotStoreOptions) {
    this.#dir = options.dir;
    this.#readDirs = options.readDirs ?? [];
    this.#columnarDir = options.columnarDir ?? join(dirname(options.dir), MONITOR_COLUMNAR_DIR);
    this.#columnar = options.columnar ?? true;
    this.#debounceMs = options.debounceMs ?? MONITOR_INDEX_SNAPSHOT_DEBOUNCE_MS;
  }

  /** Deterministic, collision-free file name for one tenant/table pair. */
  pathFor(tenant: string, table: string): string {
    return this.#pathIn(this.#dir, tenant, table);
  }

  #baseName(tenant: string, table: string): string {
    const tenantPart = Buffer.from(tenant, 'utf8').toString('base64url');
    const tablePart = Buffer.from(table, 'utf8').toString('base64url');
    return `${tenantPart}.${tablePart}`;
  }

  #pathIn(dir: string, tenant: string, table: string): string {
    return join(dir, `${this.#baseName(tenant, table)}.ndjson`);
  }

  /**
   * Load a snapshot when it exists and its chain ends at `revision`. The local
   * directory is tried first; configured shared directories are consulted in
   * order when the local snapshot is missing or stale.
   */
  load(tenant: string, table: string, revision: number): MetricsIndex | null {
    const candidates = [this.#dir, ...this.#readDirs];
    for (let index = 0; index < candidates.length; index += 1) {
      let text: string;
      try {
        text = readFileSync(this.#pathIn(candidates[index]!, tenant, table), 'utf8');
      } catch {
        continue;
      }
      const parsed = parseMetricsIndexSnapshotChain(text, revision);
      if (parsed === null) continue;
      if (index === 0) {
        this.#published.set(keyFor(tenant, table), {
          revision: parsed.revision,
          checksum: parsed.checksum,
          deltas: parsed.documents - 1,
        });
      }
      return parsed.index;
    }
    return null;
  }

  /**
   * Open the columnar segment table for `tenant`/`table` when one exists at
   * `revision`. The local columnar directory is tried first, then the sibling
   * columnar directory of each shared snapshot directory. A missing, stale or
   * structurally invalid table returns `null` so the caller falls back to the
   * snapshot chain or a rebuild. Disabled columnar persistence never reads.
   */
  loadColumnar(tenant: string, table: string, revision: number): ColumnarMetricsTable | null {
    if (!this.#columnar) return null;
    const base = this.#baseName(tenant, table);
    const dirs = [
      this.#columnarDir,
      ...this.#readDirs.map((dir) => join(dirname(dir), MONITOR_COLUMNAR_DIR)),
    ];
    for (const dir of dirs) {
      const opened = openMetricColumnarTable({
        manifestPath: join(dir, `${base}.manifest.json`),
        segmentsPath: join(dir, `${base}.segments.bin`),
        expectedRevision: revision,
      });
      if (opened !== null) return opened;
    }
    return null;
  }

  /**
   * Queue `index` to be written after a short idle delay. Repeated calls for
   * the same table collapse into one write of the latest index. `rows` are the
   * rows inserted since the previous published revision, letting the write
   * append a delta document; calls without rows (or after a rebuild) rewrite
   * the base snapshot atomically.
   */
  schedule(
    tenant: string,
    table: string,
    revision: number,
    index: MetricsIndex,
    rows?: readonly Readonly<Record<string, unknown>>[],
  ): void {
    const key = keyFor(tenant, table);
    const existing = this.#pending.get(key);
    const rowsGiven = rows !== undefined && rows.length > 0;
    const mergedRows =
      rowsGiven && (existing === undefined || existing.rows !== null)
        ? [...(existing?.rows ?? []), ...rows]
        : null;
    this.#pending.set(key, { tenant, table, revision, index, rows: mergedRows });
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
    const key = keyFor(task.tenant, task.table);
    const published = this.#published.get(key);
    if (
      task.rows !== null &&
      published !== undefined &&
      published.deltas < MONITOR_INDEX_SNAPSHOT_MAX_DELTAS &&
      task.revision > published.revision
    ) {
      const delta = metricsIndexSnapshotDelta({
        revision: task.revision,
        baseRevision: published.revision,
        baseChecksum: published.checksum,
        rows: task.rows,
        series: task.index.seriesCount,
        samples: task.index.sampleCount,
      });
      if (await this.#appendDelta(task, delta.lines)) {
        this.#published.set(key, {
          revision: task.revision,
          checksum: delta.checksum,
          deltas: published.deltas + 1,
        });
        return;
      }
    }
    await this.#writeBase(task);
  }

  async #appendDelta(task: SnapshotTask, lines: readonly string[]): Promise<boolean> {
    const target = this.pathFor(task.tenant, task.table);
    try {
      const handle = await open(target, 'a');
      try {
        await handle.write(`${lines.join('\n')}\n`);
      } finally {
        await handle.close();
      }
      return true;
    } catch {
      return false;
    }
  }

  async #writeBase(task: SnapshotTask): Promise<void> {
    const target = this.pathFor(task.tenant, task.table);
    const temp = `${target}.${process.pid}.${this.#sequence}.tmp`;
    this.#sequence += 1;
    const handle = await open(temp, 'w');
    let checksum = '';
    try {
      const sequence = metricsIndexSnapshotLines(task.index, task.revision);
      let chunk = '';
      let linesInBatch = 0;
      let step = sequence.next();
      while (!step.done) {
        chunk += `${step.value}\n`;
        linesInBatch += 1;
        if (linesInBatch >= MONITOR_INDEX_SNAPSHOT_YIELD_LINES) {
          linesInBatch = 0;
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        if (chunk.length >= MONITOR_INDEX_SNAPSHOT_CHUNK_BYTES) {
          await handle.write(chunk);
          chunk = '';
        }
        step = sequence.next();
      }
      checksum = step.value;
      if (chunk.length > 0) await handle.write(chunk);
      await handle.close();
      await rename(temp, target);
    } catch (error) {
      await releaseFile(handle);
      await unlink(temp);
      throw error;
    }
    this.#published.set(keyFor(task.tenant, task.table), {
      revision: task.revision,
      checksum,
      deltas: 0,
    });
    if (this.#columnar) await this.#writeColumnar(task);
  }

  async #writeColumnar(task: SnapshotTask): Promise<void> {
    try {
      const files = buildMetricColumnarFiles(task.index, task.revision);
      await mkdir(this.#columnarDir, { recursive: true });
      const base = this.#baseName(task.tenant, task.table);
      await this.#replaceFile(join(this.#columnarDir, `${base}.segments.bin`), files.segments);
      await this.#replaceFile(join(this.#columnarDir, `${base}.manifest.json`), files.manifest);
    } catch {
      // Columnar persistence is best effort: snapshots remain authoritative.
    }
  }

  async #replaceFile(target: string, data: Buffer | string): Promise<void> {
    const temp = `${target}.${process.pid}.${this.#sequence}.tmp`;
    this.#sequence += 1;
    try {
      await writeFile(temp, data);
      await rename(temp, target);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
  }
}

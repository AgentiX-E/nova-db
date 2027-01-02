import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  DvsDataPlanePersistence,
  DvsDataPlaneSnapshot,
} from '@agentix-e/novadb-extension-dvs';

export const DVS_DATA_PLANE_FILE = 'dvs-data-plane.json';

export interface DvsDataPlaneStoreOptions {
  readonly filePath?: string | null;
}

/**
 * File-backed DVS data-plane persistence. The extension owns the snapshot
 * schema, validation and counters; this store only reads and writes the
 * snapshot atomically with 0600 permissions and tolerates a missing,
 * unreadable or malformed file as empty state.
 */
export class DvsDataPlaneStore implements DvsDataPlanePersistence {
  readonly #filePath: string | null;

  constructor(options: DvsDataPlaneStoreOptions = {}) {
    this.#filePath = options.filePath ?? null;
  }

  load(): unknown {
    if (this.#filePath === null) return null;
    let text: string;
    try {
      text = readFileSync(this.#filePath, 'utf8');
    } catch {
      return null;
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return null;
    }
  }

  save(snapshot: DvsDataPlaneSnapshot): void {
    if (this.#filePath === null) return;
    const payload = `${JSON.stringify(snapshot)}\n`;
    const temporary = `${this.#filePath}.${process.pid}.${randomUUID()}.tmp`;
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

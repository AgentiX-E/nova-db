import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { GcpConnectorPersistence, GcpConnectorSnapshot } from '@agentix-e/novadb-extension-gcp';

export const GCP_CONNECTOR_REGISTRY_FILE = 'gcp-connectors.json';

export interface GcpConnectorRegistryStoreOptions {
  readonly filePath?: string | null;
}

/**
 * File-backed connector registry persistence. The registry schema and
 * validation live in the GCP extension; this store only reads and writes the
 * snapshot atomically, tolerating a malformed or unreadable file as empty.
 */
export class GcpConnectorRegistryStore implements GcpConnectorPersistence {
  readonly #filePath: string | null;

  constructor(options: GcpConnectorRegistryStoreOptions = {}) {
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

  save(snapshot: GcpConnectorSnapshot): void {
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

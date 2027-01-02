import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AwsConnectorPersistence, AwsConnectorSnapshot } from '@agentix-e/novadb-extension-aws';

export const AWS_CONNECTOR_REGISTRY_FILE = 'aws-connectors.json';

export interface AwsConnectorRegistryStoreOptions {
  readonly filePath?: string | null;
}

/**
 * File-backed connector registry persistence. The registry schema and
 * validation live in the AWS extension; this store only reads and writes the
 * snapshot atomically, tolerating a malformed or unreadable file as empty.
 */
export class AwsConnectorRegistryStore implements AwsConnectorPersistence {
  readonly #filePath: string | null;

  constructor(options: AwsConnectorRegistryStoreOptions = {}) {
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

  save(snapshot: AwsConnectorSnapshot): void {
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

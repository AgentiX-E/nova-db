import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  AwsConnectorAuditEntry,
  AwsConnectorPersistence,
  AwsConnectorSnapshot,
} from '@agentix-e/novadb-extension-aws';
import { ConnectorAuditArchive } from './connector-audit-archive.ts';

export const AWS_CONNECTOR_REGISTRY_FILE = 'aws-connectors.json';
export const AWS_CONNECTOR_AUDIT_ARCHIVE_FILE = 'aws-connector-audit.jsonl';
export const AWS_CONNECTOR_AUDIT_ANCHOR_FILE = 'aws-connector-audit.anchor.json';

export interface AwsConnectorRegistryStoreOptions {
  readonly filePath?: string | null;
  /** Append-only audit archive path; defaults next to `filePath`. */
  readonly archiveFilePath?: string | null;
  /** Chain-head anchor path; defaults next to `filePath`. */
  readonly anchorFilePath?: string | null;
}

/**
 * File-backed connector registry persistence. The registry schema and
 * validation live in the AWS extension; this store only reads and writes the
 * snapshot atomically, tolerating a malformed or unreadable file as empty.
 */
export class AwsConnectorRegistryStore implements AwsConnectorPersistence {
  readonly #filePath: string | null;
  readonly #archive: ConnectorAuditArchive<AwsConnectorAuditEntry> | null;

  constructor(options: AwsConnectorRegistryStoreOptions = {}) {
    this.#filePath = options.filePath ?? null;
    if (this.#filePath === null || options.archiveFilePath === null || options.anchorFilePath === null) {
      this.#archive = null;
      return;
    }
    const directory = dirname(this.#filePath);
    this.#archive = new ConnectorAuditArchive<AwsConnectorAuditEntry>({
      filePath: options.archiveFilePath ?? join(directory, AWS_CONNECTOR_AUDIT_ARCHIVE_FILE),
      anchorPath: options.anchorFilePath ?? join(directory, AWS_CONNECTOR_AUDIT_ANCHOR_FILE),
      digestOf: (entry) => entry.hash,
    });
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
      return;
    }
    const last = snapshot.audit.entries.at(-1);
    this.#archive?.sync(snapshot.audit.entries, last ?? snapshot.audit.anchor);
  }
}

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  GcpConnectorAuditEntry,
  GcpConnectorPersistence,
  GcpConnectorSnapshot,
  GcpCredentialsConfig,
  GcpCredentialsPersistence,
  GcpHealthHistoryPersistence,
  GcpHealthProbeSnapshot,
} from '@agentix-e/novadb-extension-gcp';
import { ConnectorAuditArchive } from './connector-audit-archive.ts';

export const GCP_CONNECTOR_REGISTRY_FILE = 'gcp-connectors.json';
export const GCP_CREDENTIALS_FILE = 'gcp-credentials.json';
export const GCP_HEALTH_PROBES_FILE = 'gcp-health-probes.json';
export const GCP_CONNECTOR_AUDIT_ARCHIVE_FILE = 'gcp-connector-audit.jsonl';
export const GCP_CONNECTOR_AUDIT_ANCHOR_FILE = 'gcp-connector-audit.anchor.json';

export interface GcpConnectorRegistryStoreOptions {
  readonly filePath?: string | null;
  /** Append-only audit archive path; defaults next to `filePath`. */
  readonly archiveFilePath?: string | null;
  /** Chain-head anchor path; defaults next to `filePath`. */
  readonly anchorFilePath?: string | null;
}

/**
 * File-backed connector registry persistence. The registry schema and
 * validation live in the GCP extension; this store only reads and writes the
 * snapshot atomically, tolerating a malformed or unreadable file as empty.
 */
export class GcpConnectorRegistryStore implements GcpConnectorPersistence {
  readonly #filePath: string | null;
  readonly #archive: ConnectorAuditArchive<GcpConnectorAuditEntry> | null;

  constructor(options: GcpConnectorRegistryStoreOptions = {}) {
    this.#filePath = options.filePath ?? null;
    if (this.#filePath === null || options.archiveFilePath === null || options.anchorFilePath === null) {
      this.#archive = null;
      return;
    }
    const directory = dirname(this.#filePath);
    this.#archive = new ConnectorAuditArchive<GcpConnectorAuditEntry>({
      filePath: options.archiveFilePath ?? join(directory, GCP_CONNECTOR_AUDIT_ARCHIVE_FILE),
      anchorPath: options.anchorFilePath ?? join(directory, GCP_CONNECTOR_AUDIT_ANCHOR_FILE),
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
      return;
    }
    const last = snapshot.audit.entries.at(-1);
    this.#archive?.sync(snapshot.audit.entries, last ?? snapshot.audit.anchor);
  }
}

export interface GcpCredentialsStoreOptions {
  readonly filePath?: string | null;
}

/**
 * File-backed credential descriptor persistence. Only the declared provider
 * and cache lifetime are stored; the descriptor itself never carries secrets.
 * Writes are atomic and the reader tolerates a missing or malformed file.
 */
export class GcpCredentialsStore implements GcpCredentialsPersistence {
  readonly #filePath: string | null;

  constructor(options: GcpCredentialsStoreOptions = {}) {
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

  save(config: GcpCredentialsConfig): void {
    if (this.#filePath === null) return;
    const payload = `${JSON.stringify(config)}\n`;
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

export interface GcpHealthHistoryStoreOptions {
  readonly filePath?: string | null;
}

/**
 * File-backed health probe history persistence. Records and bounds live in
 * the GCP extension; this store only reads and writes the snapshot
 * atomically and tolerates a missing or malformed file as empty.
 */
export class GcpHealthHistoryStore implements GcpHealthHistoryPersistence {
  readonly #filePath: string | null;

  constructor(options: GcpHealthHistoryStoreOptions = {}) {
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

  save(snapshot: GcpHealthProbeSnapshot): void {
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

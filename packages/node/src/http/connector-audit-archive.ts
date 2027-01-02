import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const CONNECTOR_AUDIT_ANCHOR_SCHEMA = 1;

/** Minimal shape an archived connector audit entry must expose. */
export interface ConnectorAuditArchiveEntry {
  readonly seq: number;
  readonly hash: string;
}

/** Chain head stored next to the append-only archive. */
export interface ConnectorAuditArchiveAnchor {
  readonly seq: number;
  readonly hash: string;
}

export interface ConnectorAuditArchiveOptions<T extends { readonly seq: number }> {
  /** Append-only JSONL archive file. */
  readonly filePath: string;
  /** Anchor file recording the newest archived entry. */
  readonly anchorPath: string;
  /** Chain digest of one audit entry; the archive records it as the head anchor. */
  readonly digestOf: (entry: T) => string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parse one stored anchor document. Returns null for a missing schema, a
 * non-positive or non-integer sequence or a digest that is not 64 hex digits.
 */
export function parseConnectorAuditArchiveAnchor(
  value: unknown,
): ConnectorAuditArchiveAnchor | null {
  if (!isRecord(value) || value['schema'] !== CONNECTOR_AUDIT_ANCHOR_SCHEMA) return null;
  const seq = value['seq'];
  const hash = value['hash'];
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) return null;
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return null;
  return { seq, hash };
}

/**
 * Append-only archive for one connector audit chain. Every accepted registry
 * mutation appends complete JSONL entries that are never rewritten, and the
 * anchor file records the newest archived chain head atomically so another
 * process can verify the archive against an externally held anchor.
 */
export class ConnectorAuditArchive<T extends { readonly seq: number }> {
  readonly #filePath: string;
  readonly #anchorPath: string;
  readonly #digestOf: (entry: T) => string;
  #lastSeq = 0;
  #loaded = false;

  constructor(options: ConnectorAuditArchiveOptions<T>) {
    this.#filePath = options.filePath;
    this.#anchorPath = options.anchorPath;
    this.#digestOf = options.digestOf;
  }

  /** Sequence number of the newest archived entry, or 0 when empty. */
  get lastSeq(): number {
    this.#load();
    return this.#lastSeq;
  }

  #load(): void {
    if (this.#loaded) return;
    this.#loaded = true;
    try {
      const parsed = JSON.parse(readFileSync(this.#anchorPath, 'utf8')) as unknown;
      const anchor = parseConnectorAuditArchiveAnchor(parsed);
      if (anchor !== null) {
        this.#lastSeq = anchor.seq;
        return;
      }
    } catch {
      // A missing or unreadable anchor falls back to the archive tail below.
    }
    try {
      const lines = readFileSync(this.#filePath, 'utf8').split('\n');
      let newest = 0;
      for (const line of lines) {
        if (line.length === 0) continue;
        try {
          const entry = JSON.parse(line) as unknown;
          if (isRecord(entry) && typeof entry['seq'] === 'number' && Number.isSafeInteger(entry['seq'])) {
            if (entry['seq'] > newest) newest = entry['seq'];
          }
        } catch {
          // Ignore a torn trailing line and keep scanning earlier entries.
        }
      }
      this.#lastSeq = newest;
    } catch {
      this.#lastSeq = 0;
    }
  }

  /**
   * Append every entry newer than the last archived sequence number and write
   * the resulting chain-head anchor atomically. Returns how many entries were
   * appended. Failed writes never advance the in-memory watermark past what
   * reached the archive.
   */
  sync(entries: readonly T[], anchor: ConnectorAuditArchiveAnchor | null): number {
    this.#load();
    const newer = [...entries]
      .filter((entry) => Number.isSafeInteger(entry.seq) && entry.seq > this.#lastSeq)
      .sort((left, right) => left.seq - right.seq);
    let appended = 0;
    let archiveOk = true;
    let newest: ConnectorAuditArchiveAnchor | null =
      anchor !== null && anchor.seq > this.#lastSeq ? anchor : null;
    try {
      mkdirSync(dirname(this.#filePath), { recursive: true, mode: 0o700 });
      for (const entry of newer) {
        const digest = this.#digestOf(entry);
        if (typeof digest !== 'string') continue;
        appendFileSync(this.#filePath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
        this.#lastSeq = entry.seq;
        newest = { seq: entry.seq, hash: digest };
        appended += 1;
      }
    } catch {
      // The snapshot file remains the source of truth; the archive retries on the next save.
      archiveOk = false;
    }
    if (archiveOk && newest !== null && newest.seq > 0) {
      if (this.#writeAnchor(newest) && newest.seq > this.#lastSeq) {
        this.#lastSeq = newest.seq;
      }
    }
    return appended;
  }

  #writeAnchor(anchor: ConnectorAuditArchiveAnchor): boolean {
    const payload = `${JSON.stringify({
      schema: CONNECTOR_AUDIT_ANCHOR_SCHEMA,
      seq: anchor.seq,
      hash: anchor.hash,
    })}\n`;
    const temporary = `${this.#anchorPath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dirname(this.#anchorPath), { recursive: true, mode: 0o700 });
      writeFileSync(temporary, payload, { encoding: 'utf8', mode: 0o600 });
      renameSync(temporary, this.#anchorPath);
      return true;
    } catch {
      try {
        unlinkSync(temporary);
      } catch {
        // A write that failed before creating the temporary file leaves nothing to remove.
      }
      return false;
    }
  }
}

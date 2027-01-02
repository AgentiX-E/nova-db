import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  createDvsPullApprovals,
  type DvsPullApproval,
  type DvsPullApprovalAuditEntry,
  type DvsPullApprovalAuditPage,
  type DvsPullApprovalAuditQuery,
  type DvsPullApprovalAuditVerification,
  type DvsPullApprovalCreateInput,
  type DvsPullApprovalLedger,
  type DvsPullApprovalPage,
  type DvsPullApprovalQuery,
  type DvsPullApprovalSnapshot,
} from '@agentix-e/novadb-extension-dvs';
import { ConnectorAuditArchive } from './connector-audit-archive.ts';

export const DVS_PULL_APPROVAL_FILE = 'dvs-pull-approvals.json';
export const DVS_PULL_APPROVAL_AUDIT_ARCHIVE_FILE = 'dvs-pull-approval-audit.jsonl';
export const DVS_PULL_APPROVAL_AUDIT_ANCHOR_FILE = 'dvs-pull-approval-audit.anchor.json';

export interface DvsPullApprovalStoreOptions {
  readonly filePath?: string | null;
  /** Append-only audit archive path; defaults next to `filePath`. */
  readonly archiveFilePath?: string | null;
  /** Chain-head anchor path; defaults next to `filePath`. */
  readonly anchorFilePath?: string | null;
  readonly now?: () => number;
  /** Lifetime of one pull approval before it expires. */
  readonly ttlMs?: number;
  /** Distinct approvers one pull approval requires. */
  readonly quorum?: number;
  /** Optional approver allowlist; empty or omitted accepts every principal. */
  readonly approvers?: readonly string[];
}

/**
 * File-backed DVS pull approval ledger. The state machine lives in the DVS
 * extension; this store persists every transition atomically, appends new
 * audit entries to an immutable JSONL archive and never advances the archive
 * watermark for a snapshot that could not be written.
 */
export class DvsPullApprovalStore implements DvsPullApprovalLedger {
  readonly #filePath: string | null;
  readonly #archive: ConnectorAuditArchive<DvsPullApprovalAuditEntry> | null;
  readonly #ledger: DvsPullApprovalLedger;

  constructor(options: DvsPullApprovalStoreOptions = {}) {
    this.#filePath = options.filePath ?? null;
    if (
      this.#filePath === null ||
      options.archiveFilePath === null ||
      options.anchorFilePath === null
    ) {
      this.#archive = null;
    } else {
      const directory = dirname(this.#filePath);
      this.#archive = new ConnectorAuditArchive<DvsPullApprovalAuditEntry>({
        filePath: options.archiveFilePath ?? join(directory, DVS_PULL_APPROVAL_AUDIT_ARCHIVE_FILE),
        anchorPath: options.anchorFilePath ?? join(directory, DVS_PULL_APPROVAL_AUDIT_ANCHOR_FILE),
        digestOf: (entry) => entry.hash,
      });
    }
    this.#ledger = createDvsPullApprovals({
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
      ...(options.quorum === undefined ? {} : { quorum: options.quorum }),
      ...(options.approvers === undefined ? {} : { approvers: options.approvers }),
      snapshot: this.#readSnapshot(),
      onChange: (snapshot) => {
        this.#save(snapshot);
      },
    });
  }

  #readSnapshot(): unknown {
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

  #save(snapshot: DvsPullApprovalSnapshot): boolean {
    if (this.#filePath === null) return false;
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
      return false;
    }
    this.#archive?.sync(
      snapshot.audit.entries,
      snapshot.audit.entries[snapshot.audit.entries.length - 1]!,
    );
    return true;
  }

  request(input: DvsPullApprovalCreateInput): DvsPullApproval {
    return this.#ledger.request(input);
  }

  list(query?: DvsPullApprovalQuery): DvsPullApprovalPage {
    return this.#ledger.list(query);
  }

  get(approvalId: string): DvsPullApproval | null {
    return this.#ledger.get(approvalId);
  }

  approve(approvalId: string, actor: string, reason?: string | null): DvsPullApproval {
    return this.#ledger.approve(approvalId, actor, reason);
  }

  reject(approvalId: string, actor: string, reason?: string | null): DvsPullApproval {
    return this.#ledger.reject(approvalId, actor, reason);
  }

  withdraw(approvalId: string, actor: string, reason?: string | null): DvsPullApproval {
    return this.#ledger.withdraw(approvalId, actor, reason);
  }

  authorize(
    approvalId: string,
    connectorId: string,
    table: string,
    actor: string,
  ): DvsPullApproval {
    return this.#ledger.authorize(approvalId, connectorId, table, actor);
  }

  audit(query?: DvsPullApprovalAuditQuery): DvsPullApprovalAuditPage {
    return this.#ledger.audit(query);
  }

  verifyAudit(): DvsPullApprovalAuditVerification {
    return this.#ledger.verifyAudit();
  }

  snapshot(): DvsPullApprovalSnapshot {
    return this.#ledger.snapshot();
  }
}

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  createAwsPushApprovals,
  type AwsPushApprovalAuditEntry,
  type AwsPushApprovalAuditPage,
  type AwsPushApprovalAuditQuery,
  type AwsPushApprovalAuditVerification,
  type AwsPushApprovalCreateInput,
  type AwsPushApprovalFailure,
  type AwsPushApprovalGroup,
  type AwsPushApprovalLedger,
  type AwsPushApprovalQuery,
  type AwsPushApprovalRecord,
  type AwsPushApprovalResult,
  type AwsPushApprovalSnapshot,
  type AwsPushApprovalView,
} from '@agentix-e/novadb-extension-aws';
import { ConnectorAuditArchive } from './connector-audit-archive.ts';

export const AWS_CONNECTOR_APPROVAL_FILE = 'aws-connector-approvals.json';
export const AWS_PUSH_APPROVAL_AUDIT_ARCHIVE_FILE = 'aws-push-approval-audit.jsonl';
export const AWS_PUSH_APPROVAL_AUDIT_ANCHOR_FILE = 'aws-push-approval-audit.anchor.json';

export interface AwsConnectorPushApprovalStoreOptions {
  readonly filePath?: string | null;
  /** Append-only audit archive path; defaults next to `filePath`. */
  readonly archiveFilePath?: string | null;
  /** Chain-head anchor path; defaults next to `filePath`. */
  readonly anchorFilePath?: string | null;
  readonly now?: () => number;
  /** Lifetime of one pending approval before it expires; defaults to 24 hours. */
  readonly ttlMs?: number;
  /** Distinct approvers one approval requires; defaults to 1. */
  readonly quorum?: number;
  /** Optional approver allowlist; empty or omitted accepts every principal. */
  readonly approvers?: readonly string[];
  /** Named approval groups connectors may reference by name. */
  readonly groups?: readonly AwsPushApprovalGroup[];
}

/**
 * File-backed AWS push approval ledger. The state machine lives in the AWS
 * extension; this store persists every transition atomically, appends new
 * audit entries to an immutable JSONL archive and never advances the archive
 * watermark for a snapshot that could not be written.
 */
export class AwsConnectorPushApprovalStore implements AwsPushApprovalLedger {
  readonly #filePath: string | null;
  readonly #archive: ConnectorAuditArchive<AwsPushApprovalAuditEntry> | null;
  readonly #ledger: AwsPushApprovalLedger;

  constructor(options: AwsConnectorPushApprovalStoreOptions = {}) {
    this.#filePath = options.filePath ?? null;
    if (
      this.#filePath === null ||
      options.archiveFilePath === null ||
      options.anchorFilePath === null
    ) {
      this.#archive = null;
    } else {
      const directory = dirname(this.#filePath);
      this.#archive = new ConnectorAuditArchive<AwsPushApprovalAuditEntry>({
        filePath: options.archiveFilePath ?? join(directory, AWS_PUSH_APPROVAL_AUDIT_ARCHIVE_FILE),
        anchorPath: options.anchorFilePath ?? join(directory, AWS_PUSH_APPROVAL_AUDIT_ANCHOR_FILE),
        digestOf: (entry) => entry.digest,
      });
    }
    this.#ledger = createAwsPushApprovals({
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
      ...(options.quorum === undefined ? {} : { quorum: options.quorum }),
      ...(options.approvers === undefined ? {} : { approvers: options.approvers }),
      ...(options.groups === undefined ? {} : { groups: options.groups }),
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

  #save(snapshot: AwsPushApprovalSnapshot): void {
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
    const last = snapshot.audit.entries[snapshot.audit.entries.length - 1]!;
    this.#archive?.sync(snapshot.audit.entries, { seq: last.seq, hash: last.digest });
  }

  request(input: AwsPushApprovalCreateInput): AwsPushApprovalRecord {
    return this.#ledger.request(input);
  }

  list(query?: AwsPushApprovalQuery): readonly AwsPushApprovalView[] {
    return this.#ledger.list(query);
  }

  get(approvalId: string): AwsPushApprovalView | null {
    return this.#ledger.get(approvalId);
  }

  claim(approvalId: string, actor: string, decisionReason: string | null): AwsPushApprovalRecord {
    return this.#ledger.claim(approvalId, actor, decisionReason);
  }

  reject(approvalId: string, actor: string, decisionReason: string | null): AwsPushApprovalView {
    return this.#ledger.reject(approvalId, actor, decisionReason);
  }

  complete(approvalId: string, result: AwsPushApprovalResult): AwsPushApprovalView {
    return this.#ledger.complete(approvalId, result);
  }

  fail(approvalId: string, error: AwsPushApprovalFailure): AwsPushApprovalView {
    return this.#ledger.fail(approvalId, error);
  }

  audit(query?: AwsPushApprovalAuditQuery): AwsPushApprovalAuditPage {
    return this.#ledger.audit(query);
  }

  verifyAudit(): AwsPushApprovalAuditVerification {
    return this.#ledger.verifyAudit();
  }

  snapshot(): AwsPushApprovalSnapshot {
    return this.#ledger.snapshot();
  }
}

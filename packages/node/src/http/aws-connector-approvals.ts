import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  createAwsPushApprovals,
  type AwsPushApprovalAuditPage,
  type AwsPushApprovalAuditQuery,
  type AwsPushApprovalAuditVerification,
  type AwsPushApprovalCreateInput,
  type AwsPushApprovalFailure,
  type AwsPushApprovalLedger,
  type AwsPushApprovalQuery,
  type AwsPushApprovalRecord,
  type AwsPushApprovalResult,
  type AwsPushApprovalSnapshot,
  type AwsPushApprovalView,
} from '@agentix-e/novadb-extension-aws';

export const AWS_CONNECTOR_APPROVAL_FILE = 'aws-connector-approvals.json';

export interface AwsConnectorPushApprovalStoreOptions {
  readonly filePath?: string | null;
  readonly now?: () => number;
  /** Lifetime of one pending approval before it expires; defaults to 24 hours. */
  readonly ttlMs?: number;
  /** Distinct approvers one approval requires; defaults to 1. */
  readonly quorum?: number;
  /** Optional approver allowlist; empty or omitted accepts every principal. */
  readonly approvers?: readonly string[];
}

/**
 * File-backed AWS push approval ledger. The state machine lives in the AWS
 * extension; this store only persists every transition and tolerates a
 * malformed or unreadable file by starting empty.
 */
export class AwsConnectorPushApprovalStore implements AwsPushApprovalLedger {
  readonly #filePath: string | null;
  readonly #ledger: AwsPushApprovalLedger;

  constructor(options: AwsConnectorPushApprovalStoreOptions = {}) {
    this.#filePath = options.filePath ?? null;
    this.#ledger = createAwsPushApprovals({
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
    }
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

/**
 * Read-only Workbench projection of immutable audit archive verification.
 *
 * The Workbench extension never imports node modules. The composition root
 * verifies every append-only audit archive on the node and hands a neutral
 * observation to the gateway through `auditArchivePlane`; this module defines
 * that observation, validates the closed query surface and summarizes the
 * verification counts for the audit archive route.
 */
import { NovaError } from './errors.ts';

/** Every immutable audit archive chain a node verifies, in verification order. */
export const WORKBENCH_AUDIT_ARCHIVE_CHAINS = [
  'aws-connector-audit',
  'gcp-connector-audit',
  'dvs-connector-audit',
  'dvs-pull-approval-audit',
  'aws-push-approval-audit',
] as const;

/** Name of one immutable audit archive chain. */
export type WorkbenchAuditArchiveChain = (typeof WORKBENCH_AUDIT_ARCHIVE_CHAINS)[number];

/** Chain head or stored anchor of one immutable audit archive. */
export interface WorkbenchAuditArchiveAnchorObservation {
  readonly seq: number;
  readonly hash: string;
}

/** Verification result for one immutable audit archive as observed by the Workbench. */
export interface WorkbenchAuditArchiveObservation {
  readonly chain: WorkbenchAuditArchiveChain;
  readonly archiveFile: string;
  readonly anchorFile: string;
  /** True when a file occupies the archive path, even if it cannot be read. */
  readonly present: boolean;
  readonly valid: boolean;
  /** Entries whose hash chain was recomputed from the genesis digest. */
  readonly checked: number;
  /** Newest verified chain link, or null when no entry verified. */
  readonly head: WorkbenchAuditArchiveAnchorObservation | null;
  /** Stored anchor document, or null when missing or malformed. */
  readonly anchor: WorkbenchAuditArchiveAnchorObservation | null;
  readonly brokenAt: number | null;
  readonly reason: string | null;
}

/** Complete audit archive verification plane observed from one data directory. */
export interface WorkbenchAuditArchivePlaneObservation {
  readonly ok: boolean;
  /** Archives present on disk; absent archives with absent anchors verify trivially. */
  readonly verified: number;
  readonly invalid: number;
  readonly archives: readonly WorkbenchAuditArchiveObservation[];
}

/** Host reader projecting live audit archive verification into Workbench observations. */
export type WorkbenchAuditArchivePlaneSource = () => WorkbenchAuditArchivePlaneObservation | null;

/** Aggregate counts of one observed audit archive listing. */
export interface WorkbenchAuditArchiveSummary {
  readonly ok: boolean;
  readonly verified: number;
  readonly invalid: number;
}

/**
 * Validate the audit archive listing query. The route takes no parameters, so
 * any query key answers `400 E_VALIDATION_FAILED` rather than being ignored.
 */
export function parseWorkbenchAuditArchiveQuery(url: URL): void {
  const keys = [...url.searchParams.keys()];
  if (keys.length > 0) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `query parameters are not supported here: ${keys.join(', ')}`,
    );
  }
}

/**
 * Summarize one observed audit archive listing. `verified` counts archives
 * present on disk and `invalid` counts archives whose chain or anchor check
 * failed; `ok` is true only when no archive is invalid.
 */
export function summarizeWorkbenchAuditArchives(
  archives: readonly WorkbenchAuditArchiveObservation[],
): WorkbenchAuditArchiveSummary {
  const verified = archives.filter((archive) => archive.present).length;
  const invalid = archives.filter((archive) => !archive.valid).length;
  return { ok: invalid === 0, verified, invalid };
}

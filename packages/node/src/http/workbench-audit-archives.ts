/**
 * Projects the node's immutable audit archive verification report into the
 * neutral Workbench observation shape.
 *
 * The Workbench extension package never imports node modules, so this
 * composition-root module is the only place that sees both. Every read
 * re-verifies the archive files under the data directory; nothing is cached
 * and nothing is modified, matching the offline `novadb verify-audit` report
 * except that the absolute data directory stays hidden from the browser.
 */
import type {
  WorkbenchAuditArchiveAnchorObservation,
  WorkbenchAuditArchiveObservation,
  WorkbenchAuditArchivePlaneObservation,
} from '@agentix-e/novadb-extension-workbench';
import { verifyAuditArchives, type AuditArchiveVerification } from './audit-archive-verify.ts';

function projectAnchor(
  anchor: { readonly seq: number; readonly hash: string } | null,
): WorkbenchAuditArchiveAnchorObservation | null {
  return anchor === null ? null : { seq: anchor.seq, hash: anchor.hash };
}

function projectArchive(archive: AuditArchiveVerification): WorkbenchAuditArchiveObservation {
  return {
    chain: archive.chain,
    archiveFile: archive.archiveFile,
    anchorFile: archive.anchorFile,
    present: archive.present,
    valid: archive.valid,
    checked: archive.checked,
    head: projectAnchor(archive.head),
    anchor: projectAnchor(archive.anchor),
    brokenAt: archive.brokenAt,
    reason: archive.reason,
  };
}

/**
 * Observe every immutable audit archive under `dataDir` by verifying its hash
 * chain and head anchor on each read. Absent archives with absent anchors
 * verify trivially; missing, malformed or tampered files answer an invalid
 * archive with the exact broken position and reason.
 */
export function observeWorkbenchAuditArchives(
  dataDir: string,
): WorkbenchAuditArchivePlaneObservation {
  const report = verifyAuditArchives(dataDir);
  return {
    ok: report.ok,
    verified: report.verified,
    invalid: report.invalid,
    archives: report.archives.map(projectArchive),
  };
}

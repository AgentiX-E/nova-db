import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AWS_CONNECTOR_AUDIT_GENESIS,
  awsConnectorAuditEntryHash,
  awsPushApprovalAuditDigest,
  type AwsConnectorAuditEntry,
  type AwsPushApprovalAuditEntry,
} from '@agentix-e/novadb-extension-aws';
import {
  dvsConnectorAuditEntryHash,
  dvsPullApprovalAuditEntryHash,
  type DvsConnectorAuditEntry,
  type DvsPullApprovalAuditEntry,
} from '@agentix-e/novadb-extension-dvs';
import {
  gcpConnectorAuditEntryHash,
  type GcpConnectorAuditEntry,
} from '@agentix-e/novadb-extension-gcp';
import {
  AWS_PUSH_APPROVAL_AUDIT_ANCHOR_FILE,
  AWS_PUSH_APPROVAL_AUDIT_ARCHIVE_FILE,
} from './aws-connector-approvals.ts';
import {
  AWS_CONNECTOR_AUDIT_ANCHOR_FILE,
  AWS_CONNECTOR_AUDIT_ARCHIVE_FILE,
} from './aws-connector-registry.ts';
import {
  parseConnectorAuditArchiveAnchor,
  type ConnectorAuditArchiveAnchor,
} from './connector-audit-archive.ts';
import {
  DVS_CONNECTOR_AUDIT_ANCHOR_FILE,
  DVS_CONNECTOR_AUDIT_ARCHIVE_FILE,
} from './dvs-connector-registry.ts';
import {
  DVS_PULL_APPROVAL_AUDIT_ANCHOR_FILE,
  DVS_PULL_APPROVAL_AUDIT_ARCHIVE_FILE,
} from './dvs-pull-approvals.ts';
import {
  GCP_CONNECTOR_AUDIT_ANCHOR_FILE,
  GCP_CONNECTOR_AUDIT_ARCHIVE_FILE,
} from './gcp-connector-registry.ts';

/** Every append-only audit archive this node writes, in verification order. */
export const AUDIT_ARCHIVE_CHAINS = [
  'aws-connector-audit',
  'gcp-connector-audit',
  'dvs-connector-audit',
  'dvs-pull-approval-audit',
  'aws-push-approval-audit',
] as const;

export type AuditArchiveChain = (typeof AUDIT_ARCHIVE_CHAINS)[number];

/** Verification result for one immutable audit archive and its head anchor. */
export interface AuditArchiveVerification {
  readonly chain: AuditArchiveChain;
  readonly archiveFile: string;
  readonly anchorFile: string;
  /** True when a file occupies the archive path, even if it cannot be read. */
  readonly present: boolean;
  readonly valid: boolean;
  /** Entries whose hash chain was recomputed from the genesis digest. */
  readonly checked: number;
  /** Newest verified chain link, or null when no entry verified. */
  readonly head: ConnectorAuditArchiveAnchor | null;
  /** Stored anchor document, or null when missing or malformed. */
  readonly anchor: ConnectorAuditArchiveAnchor | null;
  readonly brokenAt: number | null;
  readonly reason: string | null;
}

/** Verification result across every known audit archive in one data directory. */
export interface AuditArchiveReport {
  readonly dataDir: string;
  readonly ok: boolean;
  /** Archives present on disk; absent archives with absent anchors verify trivially. */
  readonly verified: number;
  readonly invalid: number;
  readonly archives: readonly AuditArchiveVerification[];
}

interface AuditArchiveChainDefinition {
  readonly archiveFile: string;
  readonly anchorFile: string;
  readonly digestField: 'hash' | 'digest';
  readonly digestOf: (entry: Record<string, unknown>) => string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function withoutHash(entry: Record<string, unknown>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(entry)) {
    if (name !== 'hash') body[name] = value;
  }
  return body;
}

function connectorDigestOf(
  hash: (entry: Omit<AwsConnectorAuditEntry, 'hash'>) => string,
): (entry: Record<string, unknown>) => string {
  return (entry) => hash(withoutHash(entry) as unknown as Omit<AwsConnectorAuditEntry, 'hash'>);
}

const CHAIN_DEFINITIONS: Readonly<Record<AuditArchiveChain, AuditArchiveChainDefinition>> = {
  'aws-connector-audit': {
    archiveFile: AWS_CONNECTOR_AUDIT_ARCHIVE_FILE,
    anchorFile: AWS_CONNECTOR_AUDIT_ANCHOR_FILE,
    digestField: 'hash',
    digestOf: connectorDigestOf(awsConnectorAuditEntryHash),
  },
  'gcp-connector-audit': {
    archiveFile: GCP_CONNECTOR_AUDIT_ARCHIVE_FILE,
    anchorFile: GCP_CONNECTOR_AUDIT_ANCHOR_FILE,
    digestField: 'hash',
    digestOf: connectorDigestOf(gcpConnectorAuditEntryHash),
  },
  'dvs-connector-audit': {
    archiveFile: DVS_CONNECTOR_AUDIT_ARCHIVE_FILE,
    anchorFile: DVS_CONNECTOR_AUDIT_ANCHOR_FILE,
    digestField: 'hash',
    digestOf: connectorDigestOf(dvsConnectorAuditEntryHash),
  },
  'dvs-pull-approval-audit': {
    archiveFile: DVS_PULL_APPROVAL_AUDIT_ARCHIVE_FILE,
    anchorFile: DVS_PULL_APPROVAL_AUDIT_ANCHOR_FILE,
    digestField: 'hash',
    digestOf: (entry) =>
      dvsPullApprovalAuditEntryHash(
        withoutHash(entry) as unknown as Omit<DvsPullApprovalAuditEntry, 'hash'>,
      ),
  },
  'aws-push-approval-audit': {
    archiveFile: AWS_PUSH_APPROVAL_AUDIT_ARCHIVE_FILE,
    anchorFile: AWS_PUSH_APPROVAL_AUDIT_ANCHOR_FILE,
    digestField: 'digest',
    digestOf: (entry) =>
      awsPushApprovalAuditDigest(entry as unknown as Omit<AwsPushApprovalAuditEntry, 'digest'>),
  },
};

interface ChainCheck {
  readonly valid: boolean;
  readonly checked: number;
  readonly head: ConnectorAuditArchiveAnchor | null;
  readonly brokenAt: number | null;
  readonly reason: string | null;
}

function checkArchiveEntries(
  definition: AuditArchiveChainDefinition,
  text: string,
): ChainCheck {
  let previous = AWS_CONNECTOR_AUDIT_GENESIS;
  let expectedSeq = 1;
  let head: ConnectorAuditArchiveAnchor | null = null;
  let checked = 0;
  const broken = (brokenAt: number | null, reason: string): ChainCheck => ({
    valid: false,
    checked,
    head,
    brokenAt,
    reason,
  });
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.length === 0) continue;
    const malformed = `malformed archive entry at line ${index + 1}`;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      return broken(null, malformed);
    }
    if (!isRecord(parsed)) return broken(null, malformed);
    const seq = parsed['seq'];
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) {
      return broken(null, malformed);
    }
    if (seq !== expectedSeq) return broken(seq, 'archive sequence gap');
    if (parsed['prev'] !== previous) return broken(seq, 'previous digest mismatch');
    const digest = definition.digestOf(parsed);
    if (parsed[definition.digestField] !== digest) return broken(seq, 'digest mismatch');
    previous = digest;
    expectedSeq += 1;
    checked += 1;
    head = { seq, hash: digest };
  }
  return { valid: true, checked, head, brokenAt: null, reason: null };
}

interface ArchiveRead {
  readonly present: boolean;
  readonly text: string | null;
}

function readArchive(path: string): ArchiveRead {
  try {
    return { present: true, text: readFileSync(path, 'utf8') };
  } catch {
    return { present: existsSync(path), text: null };
  }
}

interface AnchorRead {
  readonly anchor: ConnectorAuditArchiveAnchor | null;
  readonly malformed: boolean;
}

function readAnchor(path: string): AnchorRead {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return { anchor: null, malformed: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return { anchor: null, malformed: true };
  }
  const anchor = parseConnectorAuditArchiveAnchor(parsed);
  return anchor === null ? { anchor: null, malformed: true } : { anchor, malformed: false };
}

/**
 * Verify one immutable audit archive against its hash chain and head anchor.
 * The archive must be the complete chain from sequence 1, every entry must
 * chain from the genesis digest through its predecessor and the stored anchor
 * must name the newest archive entry.
 */
export function verifyAuditArchive(
  chain: AuditArchiveChain,
  dataDir: string,
): AuditArchiveVerification {
  const definition = CHAIN_DEFINITIONS[chain];
  const archiveFile = definition.archiveFile;
  const anchorFile = definition.anchorFile;
  const loaded = readArchive(join(dataDir, archiveFile));
  const stored = readAnchor(join(dataDir, anchorFile));
  const report = (
    present: boolean,
    valid: boolean,
    checked: number,
    head: ConnectorAuditArchiveAnchor | null,
    brokenAt: number | null,
    reason: string | null,
  ): AuditArchiveVerification => ({
    chain,
    archiveFile,
    anchorFile,
    present,
    valid,
    checked,
    head,
    anchor: stored.anchor,
    brokenAt,
    reason,
  });
  if (loaded.text === null) {
    if (loaded.present) return report(true, false, 0, null, null, 'archive is unreadable');
    if (stored.malformed) return report(false, false, 0, null, null, 'anchor file is malformed');
    if (stored.anchor !== null) {
      return report(false, false, 0, null, null, 'anchor present without archive entry');
    }
    return report(false, true, 0, null, null, null);
  }
  const check = checkArchiveEntries(definition, loaded.text);
  if (!check.valid) {
    return report(true, false, check.checked, check.head, check.brokenAt, check.reason);
  }
  if (stored.malformed) return report(true, false, check.checked, check.head, null, 'anchor file is malformed');
  if (check.head === null) {
    if (stored.anchor !== null) {
      return report(true, false, 0, null, null, 'anchor present without archive entry');
    }
    return report(true, true, 0, null, null, null);
  }
  if (stored.anchor === null) {
    return report(true, false, check.checked, check.head, null, 'anchor is missing');
  }
  if (stored.anchor.seq !== check.head.seq) {
    return report(true, false, check.checked, check.head, null, 'anchor sequence mismatch');
  }
  if (stored.anchor.hash !== check.head.hash) {
    return report(true, false, check.checked, check.head, null, 'anchor digest mismatch');
  }
  return report(true, true, check.checked, check.head, null, null);
}

/** Verify every known audit archive under `dataDir` independently. */
export function verifyAuditArchives(dataDir: string): AuditArchiveReport {
  const archives = AUDIT_ARCHIVE_CHAINS.map((chain) => verifyAuditArchive(chain, dataDir));
  const verified = archives.filter((item) => item.present).length;
  const invalid = archives.filter((item) => !item.valid).length;
  return { dataDir, ok: invalid === 0, verified, invalid, archives };
}

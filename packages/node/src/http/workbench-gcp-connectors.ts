/**
 * Projects the node's GCP connector registry into the neutral Workbench
 * observation shape.
 *
 * The Workbench extension package never imports the GCP extension package, so
 * this composition-root module is the only place that sees both. The
 * projection is read-only and bounded; connector locations and credential
 * references are redacted, matching the Workbench DVS and AWS connector
 * surfaces so the Workbench never exposes more than the control plane already
 * does.
 */
import { readFileSync } from 'node:fs';
import {
  MAX_WORKBENCH_GCP_CONNECTORS,
  type WorkbenchGcpAuditAnchorObservation,
  type WorkbenchGcpAuditObservation,
  type WorkbenchGcpConnectorAuditEntryObservation,
  type WorkbenchGcpConnectorObservation,
  type WorkbenchGcpConnectorPlaneObservation,
  type WorkbenchGcpCredentialDescriptorObservation,
} from '@agentix-e/novadb-extension-workbench';
import {
  createGcpConnectorRegistry,
  gcpCredentialDescriptor,
  parseStoredGcpCredentials,
  type GcpConnectorAuditAnchor,
  type GcpConnectorAuditEntry,
  type GcpConnectorAuditVerification,
  type GcpConnectorListEntry,
  type GcpCredentialDescriptor,
} from '@agentix-e/novadb-extension-gcp';

/** Files that define the shared GCP connector plane. */
export interface GcpConnectorPlaneFileInputs {
  readonly registryFile: string;
  /** Credential descriptor file; omitted or null observes the default chain. */
  readonly credentialsFile?: string | null;
}

function projectConnector(entry: GcpConnectorListEntry): WorkbenchGcpConnectorObservation {
  return {
    id: entry.id,
    kind: entry.kind,
    location: '[redacted]',
    credentialsRef: '[redacted]',
    priority: entry.priority,
    capabilities: [...entry.capabilities],
  };
}

function projectAnchor(
  anchor: GcpConnectorAuditAnchor | null,
): WorkbenchGcpAuditAnchorObservation | null {
  return anchor === null ? null : { seq: anchor.seq, hash: anchor.hash };
}

function projectAudit(verification: GcpConnectorAuditVerification): WorkbenchGcpAuditObservation {
  return {
    entries: verification.checked,
    head: projectAnchor(verification.head),
    anchor: projectAnchor(verification.anchor),
    valid: verification.valid,
  };
}

function projectCredentials(
  descriptor: GcpCredentialDescriptor,
): WorkbenchGcpCredentialDescriptorObservation {
  return {
    chain: [...descriptor.chain],
    provider: descriptor.provider,
    source: descriptor.source,
    expireAfterMs: descriptor.expireAfterMs,
    secretsInConfig: false,
  };
}

function readCredentialsSnapshot(filePath: string | null | undefined): unknown {
  return typeof filePath === 'string' ? readJsonSnapshot(filePath) : null;
}

function projectAuditEntry(
  entry: GcpConnectorAuditEntry,
): WorkbenchGcpConnectorAuditEntryObservation {
  return {
    seq: entry.seq,
    at: entry.at,
    action: entry.action,
    connectorId: entry.connectorId,
    connectorKind: entry.connectorKind,
    digest: entry.digest,
    hash: entry.hash,
  };
}

function readJsonSnapshot(filePath: string): unknown {
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/**
 * Observe the shared GCP connector plane from its durable file instead of one
 * process's in-memory registry. Every node process pointing at the same data
 * directory therefore observes the same connectors and connector mutation
 * audit chain, including changes committed by another process. A missing,
 * unreadable or malformed file reads as an empty plane; a snapshot whose audit
 * log is missing or malformed still projects its connectors and reports the
 * audit chain as invalid.
 */
export function observeGcpConnectorPlaneFiles(
  inputs: GcpConnectorPlaneFileInputs,
): WorkbenchGcpConnectorPlaneObservation {
  const registry = createGcpConnectorRegistry({
    snapshot: readJsonSnapshot(inputs.registryFile),
  });
  return {
    credentials: projectCredentials(
      gcpCredentialDescriptor(
        parseStoredGcpCredentials(readCredentialsSnapshot(inputs.credentialsFile)),
      ),
    ),
    connectors: registry
      .list()
      .slice(0, MAX_WORKBENCH_GCP_CONNECTORS)
      .map(projectConnector),
    audit: projectAudit(registry.verifyAudit()),
    entries: registry.snapshot().audit.entries.map(projectAuditEntry),
  };
}

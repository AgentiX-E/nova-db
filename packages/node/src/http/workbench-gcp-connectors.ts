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
  type WorkbenchGcpCredentialBindingObservation,
  type WorkbenchGcpCredentialDescriptorObservation,
  type WorkbenchGcpHealthProbeObservation,
} from '@agentix-e/novadb-extension-workbench';
import {
  DEFAULT_GCP_CREDENTIALS_REF,
  createGcpConnectorRegistry,
  gcpCredentialDescriptor,
  parseGcpHealthProbeSnapshot,
  parseStoredGcpCredentials,
  type GcpConnectorAuditAnchor,
  type GcpConnectorAuditEntry,
  type GcpConnectorAuditVerification,
  type GcpConnectorListEntry,
  type GcpCredentialDescriptor,
  type GcpHealthProbeRecord,
} from '@agentix-e/novadb-extension-gcp';

/** Files that define the shared GCP connector plane. */
export interface GcpConnectorPlaneFileInputs {
  readonly registryFile: string;
  /** Credential descriptor file; omitted or null observes the default chain. */
  readonly credentialsFile?: string | null;
  /** Health probe history file; omitted or null observes no probes. */
  readonly healthHistoryFile?: string | null;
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

function projectBindings(
  connectors: readonly GcpConnectorListEntry[],
  descriptor: GcpCredentialDescriptor,
): WorkbenchGcpCredentialBindingObservation[] {
  const groups = new Map<string, string[]>();
  for (const connector of connectors) {
    const ids = groups.get(connector.credentialsRef);
    if (ids === undefined) {
      groups.set(connector.credentialsRef, [connector.id]);
    } else {
      ids.push(connector.id);
    }
  }
  const namedRefs = [...groups.keys()]
    .filter((reference) => reference !== DEFAULT_GCP_CREDENTIALS_REF)
    .sort();
  const labels = new Map<string, { readonly binding: string; readonly kind: 'default' | 'named' }>([
    [DEFAULT_GCP_CREDENTIALS_REF, { binding: 'default', kind: 'default' }],
  ]);
  for (const [index, reference] of namedRefs.entries()) {
    labels.set(reference, { binding: `named-${index + 1}`, kind: 'named' });
  }
  const ordered = [
    DEFAULT_GCP_CREDENTIALS_REF,
    ...namedRefs,
  ];
  const bindings: WorkbenchGcpCredentialBindingObservation[] = [];
  for (const reference of ordered) {
    const ids = groups.get(reference);
    if (ids === undefined) continue;
    const label = labels.get(reference)!;
    bindings.push({
      binding: label.binding,
      kind: label.kind,
      connectors: ids,
      provider: descriptor.provider,
      source: descriptor.source,
    });
  }
  return bindings;
}

function projectProbe(probe: GcpHealthProbeRecord): WorkbenchGcpHealthProbeObservation {
  return {
    at: probe.at,
    connectorId: probe.connectorId,
    connectorKind: probe.connectorKind,
    ok: probe.ok,
    latencyMs: probe.latencyMs,
    message: probe.message,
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
  const entries = registry.list();
  const descriptor = gcpCredentialDescriptor(
    parseStoredGcpCredentials(readCredentialsSnapshot(inputs.credentialsFile)),
  );
  const probes =
    typeof inputs.healthHistoryFile === 'string'
      ? parseGcpHealthProbeSnapshot(readJsonSnapshot(inputs.healthHistoryFile))
      : [];
  return {
    credentials: projectCredentials(descriptor),
    bindings: projectBindings(entries, descriptor),
    probes: probes.map(projectProbe),
    connectors:
      entries.slice(0, MAX_WORKBENCH_GCP_CONNECTORS).map(projectConnector),
    audit: projectAudit(registry.verifyAudit()),
    entries: registry.snapshot().audit.entries.map(projectAuditEntry),
  };
}

import {
  createDvsConnectorAuditLog,
  type DvsConnectorAuditLog,
  type DvsConnectorAuditPage,
  type DvsConnectorAuditQuery,
  type DvsConnectorAuditVerification,
} from './connector-audit.ts';
import { NovaError } from './errors.ts';
import {
  MAX_DVS_PULL_APPROVAL_QUORUM,
  MAX_DVS_PULL_APPROVERS,
  MAX_DVS_PULL_APPROVER_LENGTH,
  MAX_DVS_PULL_APPROVAL_TTL_MS,
  MIN_DVS_PULL_APPROVAL_QUORUM,
  MIN_DVS_PULL_APPROVAL_TTL_MS,
} from './pull-approvals.ts';

export const VIRTUALIZATION_CAPABILITIES = [
  'virtualization.connectors',
  'virtualization.trino',
  'virtualization.spi',
  'virtualization.duckdb',
  'virtualization.federation',
] as const;

export const BUILTIN_CONNECTOR_KINDS = ['novadb', 'postgres', 'mysql', 'duckdb', 'trino', 'aws-s3', 'gcp-gcs'] as const;
export type BuiltinConnectorKind = (typeof BUILTIN_CONNECTOR_KINDS)[number];

export const DVS_PULL_APPROVAL_POLICIES = ['none', 'required'] as const;
export type DvsPullApprovalPolicy = (typeof DVS_PULL_APPROVAL_POLICIES)[number];
export const DEFAULT_DVS_PULL_APPROVAL_POLICY: DvsPullApprovalPolicy = 'none';

/** Tenant scope shared by every tenant. */
export const DVS_TENANT_WILDCARD = '*';
/** Tenant scope grammar for connector registrations and policy rules. */
export const DVS_TENANT_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

const THIRD_PARTY_KIND = /^x-[a-z0-9][a-z0-9-]{0,63}$/;
const CONNECTOR_FIELDS = [
  'id',
  'kind',
  'location',
  'tenant',
  'credentialsRef',
  'priority',
  'pullApproval',
  'pullApprovalQuorum',
  'pullApprovalApprovers',
  'pullApprovalTtlMs',
] as const;
const NOVADB_LOCATION = /^novadb:\/\/([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(?::([0-9]{1,5}))?$/;

export interface ConnectorRegistration {
  readonly id: string;
  readonly kind: string;
  readonly location: string;
  /** Tenant scope owning this connector; `*` shares it with every tenant. */
  readonly tenant: string;
  readonly credentialsRef: string | null;
  readonly priority: number;
  /** Whether a pull through this connector requires a human approval first. */
  readonly pullApproval: DvsPullApprovalPolicy;
  /** Per-connector pull approval quorum override; null uses the node default. */
  readonly pullApprovalQuorum: number | null;
  /** Per-connector pull approval allowlist override; null uses the node default. */
  readonly pullApprovalApprovers: readonly string[] | null;
  /** Per-connector pull approval lifetime override; null uses the node default. */
  readonly pullApprovalTtlMs: number | null;
}

export interface ConnectorListEntry extends ConnectorRegistration {
  readonly capabilities: readonly string[];
}

export interface ConnectorResolution {
  readonly selected: string;
  readonly reason: string;
  readonly candidates: readonly string[];
}

export const DVS_CONNECTOR_SNAPSHOT_SCHEMA = 1;

export interface ConnectorSnapshot {
  readonly schema: typeof DVS_CONNECTOR_SNAPSHOT_SCHEMA;
  readonly frozen: boolean;
  readonly connectors: readonly ConnectorRegistration[];
  readonly audit: DvsConnectorAuditLog;
}

export interface ConnectorRegistryOptions {
  /** Persisted snapshot restored before any registration is accepted. */
  readonly snapshot?: unknown;
  /** Called with the full snapshot after every accepted mutation. */
  readonly onChange?: (snapshot: ConnectorSnapshot) => void;
  /** Clock used to stamp audit entries; defaults to the wall clock. */
  readonly now?: () => number;
  /** Retained audit entries before trimming into the prefix anchor. */
  readonly auditCapacity?: number;
}

export interface ConnectorRegistry {
  register(body: unknown, tenant?: string): ConnectorRegistration;
  update(id: string, body: unknown, tenant?: string): ConnectorRegistration;
  remove(id: string): ConnectorRegistration;
  get(id: string): ConnectorRegistration | undefined;
  list(kind: string | undefined, tenant?: string): readonly ConnectorListEntry[];
  resolve(kind: string, tenant?: string): ConnectorResolution;
  audit(query?: DvsConnectorAuditQuery): DvsConnectorAuditPage;
  verifyAudit(): DvsConnectorAuditVerification;
  snapshot(): ConnectorSnapshot;
}

interface RestoredConnectorState {
  readonly connectors: readonly ConnectorRegistration[];
  readonly frozen: boolean;
  readonly audit: unknown;
}

function restoreConnectorState(snapshot: unknown): RestoredConnectorState {
  if (!isRecord(snapshot) || snapshot['schema'] !== DVS_CONNECTOR_SNAPSHOT_SCHEMA || !Array.isArray(snapshot['connectors'])) {
    return { connectors: Object.freeze([]), frozen: false, audit: undefined };
  }
  const connectors: ConnectorRegistration[] = [];
  for (const raw of snapshot['connectors']) {
    let registration: ConnectorRegistration;
    try {
      registration = parseConnectorRegistration(raw);
    } catch {
      continue;
    }
    if (connectors.some((entry) => entry.id === registration.id)) continue;
    connectors.push(registration);
  }
  return {
    connectors: Object.freeze(connectors),
    frozen: snapshot['frozen'] === true,
    audit: snapshot['audit'],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireNonEmpty(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new NovaError('E_VIRTUALIZATION_BAD_REQUEST', `${label} must be a non-empty string`);
  }
  return value;
}

export function isValidConnectorKind(kind: string): boolean {
  return (BUILTIN_CONNECTOR_KINDS as readonly string[]).includes(kind) || THIRD_PARTY_KIND.test(kind);
}

/** Whether a tenant value is the shared wildcard or a valid tenant name. */
export function isValidDvsTenantScope(value: string): boolean {
  return value === DVS_TENANT_WILDCARD || DVS_TENANT_PATTERN.test(value);
}

/** Whether a connector scoped to `connectorTenant` is visible to `tenant`. */
export function isConnectorVisibleTo(
  connector: Pick<ConnectorRegistration, 'tenant'>,
  tenant: string,
): boolean {
  return connector.tenant === DVS_TENANT_WILDCARD || connector.tenant === tenant;
}

export interface DvsPullApprovalPolicyFields {
  readonly pullApproval: DvsPullApprovalPolicy;
  readonly pullApprovalQuorum: number | null;
  readonly pullApprovalApprovers: readonly string[] | null;
  readonly pullApprovalTtlMs: number | null;
}

/**
 * Validate the closed pull approval policy fields shared by connector
 * registrations and policy matrix rules. Overrides are accepted only when the
 * policy is `required`, bounds are enforced and the allowlist must be able to
 * satisfy the quorum.
 */
export function parseDvsPullApprovalPolicyFields(body: Record<string, unknown>): DvsPullApprovalPolicyFields {
  const pullApprovalRaw = body['pullApproval'] === undefined ? DEFAULT_DVS_PULL_APPROVAL_POLICY : body['pullApproval'];
  if (
    typeof pullApprovalRaw !== 'string' ||
    !(DVS_PULL_APPROVAL_POLICIES as readonly string[]).includes(pullApprovalRaw)
  ) {
    throw new NovaError(
      'E_VIRTUALIZATION_BAD_REQUEST',
      `pullApproval must be one of ${DVS_PULL_APPROVAL_POLICIES.join(', ')}`,
      { field: 'pullApproval' },
    );
  }
  const pullApproval = pullApprovalRaw as DvsPullApprovalPolicy;
  const quorumRaw = readPullApprovalPolicyField(body, 'pullApprovalQuorum', pullApproval);
  let pullApprovalQuorum: number | null = null;
  if (quorumRaw !== null) {
    if (
      typeof quorumRaw !== 'number' ||
      !Number.isInteger(quorumRaw) ||
      quorumRaw < MIN_DVS_PULL_APPROVAL_QUORUM ||
      quorumRaw > MAX_DVS_PULL_APPROVAL_QUORUM
    ) {
      throw new NovaError(
        'E_VIRTUALIZATION_BAD_REQUEST',
        `pullApprovalQuorum must be an integer between ${MIN_DVS_PULL_APPROVAL_QUORUM} and ${MAX_DVS_PULL_APPROVAL_QUORUM}`,
        { field: 'pullApprovalQuorum' },
      );
    }
    pullApprovalQuorum = quorumRaw;
  }
  const approversRaw = readPullApprovalPolicyField(body, 'pullApprovalApprovers', pullApproval);
  const pullApprovalApprovers = parsePullApprovalApprovers(approversRaw);
  const ttlRaw = readPullApprovalPolicyField(body, 'pullApprovalTtlMs', pullApproval);
  let pullApprovalTtlMs: number | null = null;
  if (ttlRaw !== null) {
    if (
      typeof ttlRaw !== 'number' ||
      !Number.isInteger(ttlRaw) ||
      ttlRaw < MIN_DVS_PULL_APPROVAL_TTL_MS ||
      ttlRaw > MAX_DVS_PULL_APPROVAL_TTL_MS
    ) {
      throw new NovaError(
        'E_VIRTUALIZATION_BAD_REQUEST',
        `pullApprovalTtlMs must be an integer between ${MIN_DVS_PULL_APPROVAL_TTL_MS} and ${MAX_DVS_PULL_APPROVAL_TTL_MS}`,
        { field: 'pullApprovalTtlMs' },
      );
    }
    pullApprovalTtlMs = ttlRaw;
  }
  if (
    pullApprovalQuorum !== null &&
    pullApprovalApprovers !== null &&
    pullApprovalQuorum > pullApprovalApprovers.length
  ) {
    throw new NovaError(
      'E_VIRTUALIZATION_BAD_REQUEST',
      'pullApprovalQuorum cannot exceed the number of pullApprovalApprovers',
      { field: 'pullApprovalQuorum' },
    );
  }
  return { pullApproval, pullApprovalQuorum, pullApprovalApprovers, pullApprovalTtlMs };
}

export function connectorCapabilities(kind: string): readonly string[] {
  if (kind === 'novadb') return Object.freeze(['read']);
  return Object.freeze(['read', 'write']);
}

/**
 * Parse a `novadb://host[:port]` connector location into the HTTP base URL of
 * the peer node. Paths, query strings, userinfo and explicit schemes are not
 * accepted so a connector cannot smuggle credentials or traversal segments
 * into the location field.
 */
export function parseNovadbEndpoint(location: string): string {
  const match = NOVADB_LOCATION.exec(location);
  if (match === null) {
    throw new NovaError('E_VIRTUALIZATION_BAD_REQUEST', `location ${location} is not a novadb://host[:port] URI`, {
      location,
    });
  }
  const host = match[1]!.toLowerCase();
  const portText = match[2];
  if (portText !== undefined) {
    const port = Number(portText);
    if (port < 1 || port > 65535) {
      throw new NovaError('E_VIRTUALIZATION_BAD_REQUEST', `location ${location} has an out-of-range port`, {
        location,
      });
    }
    return `http://${host}:${port}`;
  }
  return `http://${host}`;
}

export function parseConnectorRegistration(body: unknown): ConnectorRegistration {
  if (!isRecord(body)) {
    throw new NovaError('E_VIRTUALIZATION_BAD_REQUEST', 'connector registration must be an object');
  }
  for (const field of Object.keys(body)) {
    if (!(CONNECTOR_FIELDS as readonly string[]).includes(field)) {
      throw new NovaError('E_VIRTUALIZATION_BAD_REQUEST', `connector field ${field} is not declared`, { field });
    }
  }
  const id = requireNonEmpty(body['id'], 'id');
  const kind = requireNonEmpty(body['kind'], 'kind');
  if (!isValidConnectorKind(kind)) {
    throw new NovaError('E_VIRTUALIZATION_BAD_REQUEST', `kind ${kind} is neither builtin nor an x-* extension kind`);
  }
  const location = requireNonEmpty(body['location'], 'location');
  if (kind === 'novadb') parseNovadbEndpoint(location);
  const tenantRaw = body['tenant'] === undefined ? DVS_TENANT_WILDCARD : body['tenant'];
  if (typeof tenantRaw !== 'string' || !isValidDvsTenantScope(tenantRaw)) {
    throw new NovaError(
      'E_VIRTUALIZATION_BAD_REQUEST',
      `tenant must be ${DVS_TENANT_WILDCARD} or a tenant name matching ${DVS_TENANT_PATTERN.source}`,
      { field: 'tenant' },
    );
  }
  const credentialsRefRaw = body['credentialsRef'];
  let credentialsRef: string | null = null;
  if (credentialsRefRaw !== undefined && credentialsRefRaw !== null) {
    credentialsRef = requireNonEmpty(credentialsRefRaw, 'credentialsRef');
  }
  const priorityRaw = body['priority'] === undefined ? 100 : body['priority'];
  if (typeof priorityRaw !== 'number' || !Number.isInteger(priorityRaw) || priorityRaw < 0 || priorityRaw > 1000) {
    throw new NovaError('E_VIRTUALIZATION_BAD_REQUEST', 'priority must be an integer between 0 and 1000');
  }
  return Object.freeze({
    id,
    kind,
    location,
    tenant: tenantRaw,
    credentialsRef,
    priority: priorityRaw,
    ...parseDvsPullApprovalPolicyFields(body),
  });
}

function readPullApprovalPolicyField(
  body: Record<string, unknown>,
  field: 'pullApprovalQuorum' | 'pullApprovalApprovers' | 'pullApprovalTtlMs',
  policy: DvsPullApprovalPolicy,
): unknown {
  const value = body[field];
  if (value === undefined || value === null) return null;
  if (policy !== 'required') {
    throw new NovaError(
      'E_VIRTUALIZATION_BAD_REQUEST',
      `${field} is only allowed when pullApproval is required`,
      { field },
    );
  }
  return value;
}

function parsePullApprovalApprovers(value: unknown): readonly string[] | null {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_DVS_PULL_APPROVERS) {
    throw new NovaError(
      'E_VIRTUALIZATION_BAD_REQUEST',
      `pullApprovalApprovers must be an array of 1 to ${MAX_DVS_PULL_APPROVERS} principals`,
      { field: 'pullApprovalApprovers' },
    );
  }
  const seen = new Set<string>();
  for (const entry of value) {
    if (
      typeof entry !== 'string' ||
      entry.trim().length === 0 ||
      entry.length > MAX_DVS_PULL_APPROVER_LENGTH
    ) {
      throw new NovaError(
        'E_VIRTUALIZATION_BAD_REQUEST',
        `pullApprovalApprovers must contain non-empty strings of at most ${MAX_DVS_PULL_APPROVER_LENGTH} characters`,
        { field: 'pullApprovalApprovers' },
      );
    }
    if (seen.has(entry)) {
      throw new NovaError('E_VIRTUALIZATION_BAD_REQUEST', 'pullApprovalApprovers must not contain duplicates', {
        field: 'pullApprovalApprovers',
      });
    }
    seen.add(entry);
  }
  return Object.freeze([...value] as string[]);
}

export function createConnectorRegistry(options: ConnectorRegistryOptions = {}): ConnectorRegistry {
  const registry = new Map<string, ConnectorRegistration>();
  const onChange = options.onChange;
  const restored = restoreConnectorState(options.snapshot);
  let frozen = restored.frozen;
  const auditLog = createDvsConnectorAuditLog({
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.auditCapacity === undefined ? {} : { capacity: options.auditCapacity }),
    ...(restored.audit === undefined ? {} : { snapshot: restored.audit }),
  });
  for (const registration of restored.connectors) {
    registry.set(registration.id, registration);
  }

  const ensureMutable = (): void => {
    if (frozen) {
      throw new NovaError('E_REGISTRY_FROZEN', 'connector registry is frozen after first resolve');
    }
  };

  const sorted = (entries: readonly ConnectorRegistration[]): ConnectorRegistration[] => {
    return [...entries].sort((left, right) => {
      if (left.kind !== right.kind) return left.kind < right.kind ? -1 : 1;
      if (left.priority !== right.priority) return right.priority - left.priority;
      return left.id < right.id ? -1 : 1;
    });
  };

  const snapshot = (): ConnectorSnapshot =>
    Object.freeze({
      schema: DVS_CONNECTOR_SNAPSHOT_SCHEMA,
      frozen,
      connectors: Object.freeze(sorted([...registry.values()])),
      audit: auditLog.snapshot(),
    });

  const notify = (): void => {
    if (onChange !== undefined) onChange(snapshot());
  };

  return {
    register(body, tenant) {
      ensureMutable();
      const registration = parseConnectorRegistration(body);
      if (tenant !== undefined && !isConnectorVisibleTo(registration, tenant)) {
        throw new NovaError(
          'E_DVS_TENANT_FORBIDDEN',
          `connector ${registration.id} cannot be scoped to another tenant`,
          { id: registration.id, tenant },
        );
      }
      if (registry.has(registration.id)) {
        throw new NovaError('E_CONNECTOR_CONFLICT', `connector ${registration.id} is already registered`, {
          id: registration.id,
        });
      }
      registry.set(registration.id, registration);
      auditLog.append('register', registration);
      notify();
      return registration;
    },
    update(id, body, tenant) {
      ensureMutable();
      if (!registry.has(id)) {
        throw new NovaError('E_CONNECTOR_UNKNOWN', `connector ${id} is not registered`, { id });
      }
      if (!isRecord(body)) {
        throw new NovaError('E_VIRTUALIZATION_BAD_REQUEST', 'connector registration must be an object');
      }
      if (body['id'] !== undefined && body['id'] !== id) {
        throw new NovaError(
          'E_VIRTUALIZATION_BAD_REQUEST',
          'connector id in the body must match the path id',
          { id },
        );
      }
      const registration = parseConnectorRegistration({ ...body, id });
      if (tenant !== undefined && !isConnectorVisibleTo(registration, tenant)) {
        throw new NovaError(
          'E_DVS_TENANT_FORBIDDEN',
          `connector ${id} cannot be scoped to another tenant`,
          { id, tenant },
        );
      }
      registry.set(id, registration);
      auditLog.append('update', registration);
      notify();
      return registration;
    },
    remove(id) {
      ensureMutable();
      const entry = registry.get(id);
      if (entry === undefined) {
        throw new NovaError('E_CONNECTOR_UNKNOWN', `connector ${id} is not registered`, { id });
      }
      registry.delete(id);
      auditLog.append('remove', entry);
      notify();
      return entry;
    },
    get(id) {
      return registry.get(id);
    },
    list(kind, tenant) {
      const entries = [...registry.values()].filter(
        (entry) =>
          (kind === undefined || entry.kind === kind) &&
          (tenant === undefined || isConnectorVisibleTo(entry, tenant)),
      );
      return Object.freeze(
        sorted(entries).map((entry) => Object.freeze({ ...entry, capabilities: connectorCapabilities(entry.kind) })),
      );
    },
    resolve(kind, tenant) {
      const requested = requireNonEmpty(kind, 'kind');
      const ofKind = sorted([...registry.values()].filter((entry) => entry.kind === requested));
      const candidates =
        tenant === undefined ? ofKind : ofKind.filter((entry) => isConnectorVisibleTo(entry, tenant));
      const selected = candidates[0];
      if (selected === undefined) {
        if (ofKind.length > 0 && tenant !== undefined) {
          throw new NovaError(
            'E_DVS_TENANT_FORBIDDEN',
            `connectors of kind ${requested} are not visible to tenant ${tenant}`,
            { kind: requested, tenant },
          );
        }
        throw new NovaError('E_CONNECTOR_KIND_UNKNOWN', `no connector is registered for kind ${requested}`, {
          kind: requested,
        });
      }
      const tied = candidates.filter((entry) => entry.priority === selected.priority);
      if (tied.length > 1) {
        throw new NovaError(
          'E_TIE_BROKEN',
          `connectors ${tied.map((entry) => entry.id).join(', ')} share priority ${selected.priority} for kind ${requested}`,
          { kind: requested, priority: selected.priority },
        );
      }
      frozen = true;
      notify();
      return Object.freeze({
        selected: selected.id,
        reason: `priority=${selected.priority}`,
        candidates: Object.freeze(candidates.map((entry) => entry.id)),
      });
    },
    audit(query) {
      return auditLog.page(query);
    },
    verifyAudit() {
      return auditLog.verify();
    },
    snapshot,
  };
}

import {
  createGcpConnectorAuditLog,
  type GcpConnectorAuditEntry,
  type GcpConnectorAuditLog,
  type GcpConnectorAuditPage,
  type GcpConnectorAuditQuery,
  type GcpConnectorAuditVerification,
} from './connector-audit.ts';
import { GCP_CONNECTOR_KINDS, connectorCapabilities, type GcpConnectorKind } from './credentials.ts';
import { NovaError } from './errors.ts';

export const MAX_GCP_CONNECTORS = 64;
export const MAX_GCP_CONNECTOR_PRIORITY = 1000;
export const MIN_GCP_CONNECTOR_PRIORITY = 0;
export const DEFAULT_GCP_CONNECTOR_PRIORITY = 100;
export const DEFAULT_GCP_CREDENTIALS_REF = 'gcp://default';
export const GCP_CONNECTOR_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
export const GCP_CREDENTIALS_REF_PATTERN = /^gcp:\/\/[a-z][a-z0-9-]{0,31}$/;

const PROJECT_PATTERN = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const BIGQUERY_IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const PUBSUB_TOPIC_PATTERN = /^[A-Za-z][A-Za-z0-9._~+%-]{2,254}$/;
const GCS_BUCKET_PATTERN = /^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/;
const GCS_PREFIX_PATTERN = /^[A-Za-z0-9._/-]{1,1024}$/;

const CONNECTOR_FIELDS: readonly string[] = ['id', 'kind', 'location', 'credentialsRef', 'priority'];
const RESOLVE_FIELDS: readonly string[] = ['kind'];

export interface GcpConnectorRegistration {
  readonly id: string;
  readonly kind: GcpConnectorKind;
  readonly location: string;
  readonly credentialsRef: string;
  readonly priority: number;
}

export interface GcpConnectorListEntry extends GcpConnectorRegistration {
  readonly capabilities: readonly string[];
}

export type GcpConnectorTarget =
  | { readonly kind: 'pubsub'; readonly project: string; readonly topic: string }
  | {
      readonly kind: 'bigquery';
      readonly project: string;
      readonly dataset: string;
      readonly table: string;
    }
  | { readonly kind: 'gcs'; readonly bucket: string; readonly prefix: string | null };

export interface GcpConnectorResolution {
  readonly selected: string;
  readonly reason: string;
  readonly candidates: readonly string[];
}

export interface GcpConnectorSnapshot {
  readonly schema: 2;
  readonly connectors: readonly GcpConnectorRegistration[];
  readonly audit: GcpConnectorAuditLog;
}

export interface GcpConnectorRegistryOptions {
  /** Persisted snapshot restored before any registration is accepted. */
  readonly snapshot?: unknown;
  /** Called with the full snapshot after every accepted registration. */
  readonly onChange?: (snapshot: GcpConnectorSnapshot) => void;
  /** Clock used to stamp audit entries; defaults to the wall clock. */
  readonly now?: () => number;
  /** Retained connector audit entries before trimming into the prefix anchor. */
  readonly auditCapacity?: number;
}

export interface GcpConnectorRegistry {
  register(body: unknown): GcpConnectorRegistration;
  update(id: string, body: unknown): GcpConnectorRegistration;
  remove(id: string): GcpConnectorRegistration;
  list(): readonly GcpConnectorListEntry[];
  get(id: string): GcpConnectorListEntry;
  resolve(kind: string): GcpConnectorResolution;
  audit(query?: GcpConnectorAuditQuery): GcpConnectorAuditPage;
  verifyAudit(): GcpConnectorAuditVerification;
  snapshot(): GcpConnectorSnapshot;
  size(): number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function badLocation(kind: string, expected: string): NovaError {
  return new NovaError(
    'E_GCP_BAD_CONNECTORS',
    `${kind} connector location must match ${expected}`,
    { field: 'location', kind },
  );
}

/**
 * Validate a connector location and decode it into the resource identifiers
 * the connector driver needs. Each connector kind owns one closed location
 * grammar: `pubsub://<project>/<topic>`, `bigquery://<project>/<dataset>/<table>`
 * and `gs://<bucket>[/<prefix>]`.
 */
export function parseGcpConnectorLocation(
  kind: GcpConnectorKind,
  location: string,
): GcpConnectorTarget {
  if (typeof location !== 'string' || location.length === 0) {
    throw badLocation(kind, 'a non-empty location string');
  }
  if (kind === 'pubsub') {
    const match = /^pubsub:\/\/([^/]+)\/([^/]+)$/.exec(location);
    if (match === null) throw badLocation(kind, 'pubsub://<project>/<topic>');
    const project = match[1] as string;
    const topic = match[2] as string;
    if (!PROJECT_PATTERN.test(project) || !PUBSUB_TOPIC_PATTERN.test(topic)) {
      throw badLocation(kind, 'pubsub://<project>/<topic>');
    }
    return Object.freeze({ kind, project, topic });
  }
  if (kind === 'bigquery') {
    const match = /^bigquery:\/\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(location);
    if (match === null) throw badLocation(kind, 'bigquery://<project>/<dataset>/<table>');
    const project = match[1] as string;
    const dataset = match[2] as string;
    const table = match[3] as string;
    if (
      !PROJECT_PATTERN.test(project) ||
      !BIGQUERY_IDENTIFIER_PATTERN.test(dataset) ||
      !BIGQUERY_IDENTIFIER_PATTERN.test(table)
    ) {
      throw badLocation(kind, 'bigquery://<project>/<dataset>/<table>');
    }
    return Object.freeze({ kind, project, dataset, table });
  }
  const match = /^gs:\/\/([^/]+)(?:\/(.+))?$/.exec(location);
  if (match === null) throw badLocation(kind, 'gs://<bucket>[/<prefix>]');
  const bucket = match[1] as string;
  const prefix = match[2] === undefined ? null : (match[2] as string);
  if (!GCS_BUCKET_PATTERN.test(bucket)) {
    throw badLocation(kind, 'gs://<bucket>[/<prefix>]');
  }
  if (prefix !== null && !GCS_PREFIX_PATTERN.test(prefix)) {
    throw badLocation(kind, 'gs://<bucket>[/<prefix>]');
  }
  return Object.freeze({ kind: 'gcs', bucket, prefix });
}

function requireFieldString(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new NovaError('E_GCP_BAD_CONNECTORS', `${field} must be a non-empty string`, { field });
  }
  return value;
}

/** Validate a connector registration body against the closed GCP connector schema. */
export function parseGcpConnectorRegistration(body: unknown): GcpConnectorRegistration {
  if (!isRecord(body)) {
    throw new NovaError('E_GCP_BAD_CONNECTORS', 'connector registration must be an object');
  }
  for (const field of Object.keys(body)) {
    if (!CONNECTOR_FIELDS.includes(field)) {
      throw new NovaError('E_GCP_BAD_CONNECTORS', `connector field ${field} is not declared`, {
        field,
      });
    }
  }
  const id = requireFieldString(body, 'id');
  if (!GCP_CONNECTOR_ID_PATTERN.test(id)) {
    throw new NovaError(
      'E_GCP_BAD_CONNECTORS',
      'id must match a lowercase kebab identifier of at most 64 characters',
      { field: 'id' },
    );
  }
  const kind = requireFieldString(body, 'kind');
  if (!(GCP_CONNECTOR_KINDS as readonly string[]).includes(kind)) {
    throw new NovaError(
      'E_GCP_BAD_CONNECTORS',
      `kind must be one of ${GCP_CONNECTOR_KINDS.join(', ')}`,
      { field: 'kind' },
    );
  }
  const location = requireFieldString(body, 'location');
  parseGcpConnectorLocation(kind as GcpConnectorKind, location);
  const credentialsRefRaw = body['credentialsRef'];
  let credentialsRef = DEFAULT_GCP_CREDENTIALS_REF;
  if (credentialsRefRaw !== undefined) {
    if (
      typeof credentialsRefRaw !== 'string' ||
      !GCP_CREDENTIALS_REF_PATTERN.test(credentialsRefRaw)
    ) {
      throw new NovaError('E_GCP_BAD_CONNECTORS', 'credentialsRef must match gcp://<name>', {
        field: 'credentialsRef',
      });
    }
    credentialsRef = credentialsRefRaw;
  }
  const priorityRaw =
    body['priority'] === undefined ? DEFAULT_GCP_CONNECTOR_PRIORITY : body['priority'];
  if (
    typeof priorityRaw !== 'number' ||
    !Number.isInteger(priorityRaw) ||
    priorityRaw < MIN_GCP_CONNECTOR_PRIORITY ||
    priorityRaw > MAX_GCP_CONNECTOR_PRIORITY
  ) {
    throw new NovaError('E_GCP_BAD_CONNECTORS', 'priority must be an integer between 0 and 1000', {
      field: 'priority',
    });
  }
  return Object.freeze({
    id,
    kind: kind as GcpConnectorKind,
    location,
    credentialsRef,
    priority: priorityRaw,
  });
}

/** Parse the resolve request body; only the connector kind is declared. */
export function parseGcpConnectorResolve(body: unknown): string {
  if (!isRecord(body)) {
    throw new NovaError('E_GCP_BAD_CONNECTORS', 'resolve request body must be an object');
  }
  for (const field of Object.keys(body)) {
    if (!RESOLVE_FIELDS.includes(field)) {
      throw new NovaError('E_GCP_BAD_CONNECTORS', `resolve field ${field} is not declared`, {
        field,
      });
    }
  }
  const kind = body['kind'];
  if (typeof kind !== 'string' || kind.trim().length === 0) {
    throw new NovaError('E_GCP_BAD_CONNECTORS', 'kind must be a non-empty string', {
      field: 'kind',
    });
  }
  return kind;
}

export const GCP_CONNECTOR_SNAPSHOT_SCHEMA = 2;
export const GCP_CONNECTOR_SNAPSHOT_LEGACY_SCHEMA = 1;

/** Audit log restored for legacy schema 1 snapshots that predate auditing. */
const LEGACY_AUDIT_LOG: GcpConnectorAuditLog = Object.freeze({
  anchor: null,
  entries: Object.freeze([]),
  intact: false,
});

interface GcpConnectorState {
  readonly connectors: readonly GcpConnectorRegistration[];
  readonly audit: unknown;
}

function parseGcpConnectorState(snapshot: unknown): GcpConnectorState {
  const legacy = isRecord(snapshot) && snapshot['schema'] === GCP_CONNECTOR_SNAPSHOT_LEGACY_SCHEMA;
  if (
    !isRecord(snapshot) ||
    (snapshot['schema'] !== GCP_CONNECTOR_SNAPSHOT_SCHEMA && !legacy) ||
    !Array.isArray(snapshot['connectors'])
  ) {
    return { connectors: Object.freeze([]), audit: undefined };
  }
  const connectors: GcpConnectorRegistration[] = [];
  for (const raw of snapshot['connectors']) {
    if (connectors.length >= MAX_GCP_CONNECTORS) break;
    let registration: GcpConnectorRegistration;
    try {
      registration = parseGcpConnectorRegistration(raw);
    } catch {
      continue;
    }
    if (connectors.some((entry) => entry.id === registration.id)) continue;
    connectors.push(registration);
  }
  return {
    connectors: Object.freeze(connectors),
    audit: legacy ? LEGACY_AUDIT_LOG : snapshot['audit'],
  };
}

/**
 * Restore a persisted registry snapshot. Malformed entries, duplicate ids and
 * entries beyond the registry capacity are skipped so one bad record never
 * discards the rest of the registry; container shapes that match neither the
 * current schema nor legacy schema 1 restore nothing.
 */
export function parseGcpConnectorSnapshot(snapshot: unknown): readonly GcpConnectorRegistration[] {
  return parseGcpConnectorState(snapshot).connectors;
}

export function createGcpConnectorRegistry(
  options: GcpConnectorRegistryOptions = {},
): GcpConnectorRegistry {
  const entries = new Map<string, GcpConnectorRegistration>();
  const onChange = options.onChange;
  const state = parseGcpConnectorState(options.snapshot);
  const auditLog = createGcpConnectorAuditLog({
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.auditCapacity === undefined ? {} : { capacity: options.auditCapacity }),
    ...(state.audit === undefined ? {} : { snapshot: state.audit }),
  });

  const sorted = (source: readonly GcpConnectorRegistration[]): GcpConnectorRegistration[] => {
    return [...source].sort((left, right) => {
      if (left.kind !== right.kind) return left.kind < right.kind ? -1 : 1;
      if (left.priority !== right.priority) return right.priority - left.priority;
      return left.id < right.id ? -1 : 1;
    });
  };

  const withCapabilities = (entry: GcpConnectorRegistration): GcpConnectorListEntry => {
    return Object.freeze({ ...entry, capabilities: connectorCapabilities(entry.kind) });
  };

  const takeSnapshot = (): GcpConnectorSnapshot => {
    return Object.freeze({
      schema: GCP_CONNECTOR_SNAPSHOT_SCHEMA,
      connectors: Object.freeze(sorted([...entries.values()])),
      audit: auditLog.snapshot(),
    });
  };

  for (const registration of state.connectors) {
    entries.set(registration.id, registration);
  }

  return {
    register(body) {
      const registration = parseGcpConnectorRegistration(body);
      if (entries.has(registration.id)) {
        throw new NovaError(
          'E_GCP_CONNECTOR_CONFLICT',
          `GCP connector ${registration.id} is already registered`,
          { id: registration.id },
        );
      }
      if (entries.size >= MAX_GCP_CONNECTORS) {
        throw new NovaError(
          'E_GCP_CONNECTORS_LIMIT',
          `GCP connector registry holds at most ${MAX_GCP_CONNECTORS} connectors`,
        );
      }
      entries.set(registration.id, registration);
      auditLog.append('register', registration);
      if (onChange !== undefined) onChange(takeSnapshot());
      return registration;
    },
    update(id, body) {
      if (!entries.has(id)) {
        throw new NovaError(
          'E_GCP_CONNECTOR_NOT_FOUND',
          `GCP connector ${id} is not registered`,
          { id },
        );
      }
      if (!isRecord(body)) {
        throw new NovaError('E_GCP_BAD_CONNECTORS', 'connector registration must be an object');
      }
      if (body['id'] !== undefined && body['id'] !== id) {
        throw new NovaError(
          'E_GCP_BAD_CONNECTORS',
          'connector id in the body must match the path id',
          { id },
        );
      }
      const registration = parseGcpConnectorRegistration({ ...body, id });
      entries.set(id, registration);
      auditLog.append('update', registration);
      if (onChange !== undefined) onChange(takeSnapshot());
      return registration;
    },
    remove(id) {
      const entry = entries.get(id);
      if (entry === undefined) {
        throw new NovaError(
          'E_GCP_CONNECTOR_NOT_FOUND',
          `GCP connector ${id} is not registered`,
          { id },
        );
      }
      entries.delete(id);
      auditLog.append('remove', entry);
      if (onChange !== undefined) onChange(takeSnapshot());
      return entry;
    },
    list() {
      return Object.freeze(sorted([...entries.values()]).map(withCapabilities));
    },
    get(id) {
      const entry = entries.get(id);
      if (entry === undefined) {
        throw new NovaError('E_GCP_CONNECTOR_NOT_FOUND', `GCP connector ${id} is not registered`, {
          id,
        });
      }
      return withCapabilities(entry);
    },
    resolve(kind) {
      const requested = typeof kind === 'string' ? kind.trim() : '';
      if (requested.length === 0) {
        throw new NovaError('E_GCP_BAD_CONNECTORS', 'kind must be a non-empty string', {
          field: 'kind',
        });
      }
      const candidates = sorted(
        [...entries.values()].filter((entry) => entry.kind === requested),
      );
      if (candidates.length === 0) {
        throw new NovaError(
          'E_CONNECTOR_KIND_UNKNOWN',
          `no GCP connector is registered for kind ${requested}`,
          { kind: requested },
        );
      }
      const selected = candidates[0] as GcpConnectorRegistration;
      const tied = candidates.filter((entry) => entry.priority === selected.priority);
      if (tied.length > 1) {
        throw new NovaError(
          'E_TIE_BROKEN',
          `GCP connectors ${tied.map((entry) => entry.id).join(', ')} share priority ${selected.priority} for kind ${requested}`,
          { kind: requested, priority: selected.priority },
        );
      }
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
    snapshot() {
      return takeSnapshot();
    },
    size() {
      return entries.size;
    },
  };
}

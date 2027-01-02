import {
  createAwsConnectorAuditLog,
  type AwsConnectorAuditLog,
  type AwsConnectorAuditPage,
  type AwsConnectorAuditQuery,
  type AwsConnectorAuditVerification,
} from './connector-audit.ts';
import { AWS_CONNECTOR_KINDS, connectorCapabilities, type AwsConnectorKind } from './credentials.ts';
import { NovaError } from './errors.ts';

export const MAX_AWS_CONNECTORS = 64;
export const MAX_AWS_CONNECTOR_PRIORITY = 1000;
export const MIN_AWS_CONNECTOR_PRIORITY = 0;
export const DEFAULT_AWS_CONNECTOR_PRIORITY = 100;
export const DEFAULT_AWS_CREDENTIALS_REF = 'aws://default';
export const AWS_CONNECTOR_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
export const AWS_CREDENTIALS_REF_PATTERN = /^aws:\/\/[a-z][a-z0-9-]{0,31}$/;
export const AWS_CONNECTOR_APPROVAL_POLICIES = ['none', 'required'] as const;
export type AwsConnectorApprovalPolicy = (typeof AWS_CONNECTOR_APPROVAL_POLICIES)[number];
export const DEFAULT_AWS_CONNECTOR_APPROVAL: AwsConnectorApprovalPolicy = 'none';
export const MIN_AWS_CONNECTOR_APPROVAL_QUORUM = 1;
export const MAX_AWS_CONNECTOR_APPROVAL_QUORUM = 5;
export const MAX_AWS_CONNECTOR_APPROVAL_APPROVERS = 64;
export const MAX_AWS_CONNECTOR_APPROVAL_APPROVER_LENGTH = 256;
export const MIN_AWS_CONNECTOR_APPROVAL_TTL_MS = 1000;
export const MAX_AWS_CONNECTOR_APPROVAL_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Most approval groups one request or connector may reference. */
export const MAX_AWS_PUSH_APPROVAL_GROUPS = 16;
/** Most principals one approval group may hold. */
export const MAX_AWS_PUSH_APPROVAL_GROUP_MEMBERS = 64;
/** Closed slug grammar of approval group names. */
export const AWS_PUSH_APPROVAL_GROUP_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

const CONNECTOR_FIELDS: readonly string[] = [
  'id',
  'kind',
  'location',
  'credentialsRef',
  'priority',
  'approval',
  'approvalQuorum',
  'approvalApprovers',
  'approvalGroups',
  'approvalTtlMs',
];

const S3_LOCATION = /^s3:\/\/[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const SNS_LOCATION = /^arn:aws[a-z-]*:sns:[a-z0-9-]+:\d{12}:[A-Za-z0-9_-]{1,256}(?:\.fifo)?$/;
const DYNAMODB_LOCATION = /^dynamodb:\/\/[A-Za-z0-9_.-]{3,255}$/;
const KINESIS_LOCATION = /^kinesis:\/\/[A-Za-z0-9_.-]{1,128}$/;
const CLOUDWATCH_METRICS_LOCATION = /^cloudwatch:\/\/[A-Za-z0-9_.-]{1,255}$/;
const CLOUDWATCH_LOGS_LOCATION = /^cloudwatch-logs:\/\/([./#A-Za-z0-9_-]{1,512})(?::([./#A-Za-z0-9_-]{1,512}))?$/;
const AURORA_LOCATION = /^aurora:\/\/([A-Za-z_][A-Za-z0-9_]{0,63})\/(arn:aws[a-z-]*:rds:[a-z0-9-]+:\d{12}:cluster:[A-Za-z0-9-]+)\/(arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:\d{12}:secret:[A-Za-z0-9/_+=.@-]+)$/;
const OPENSEARCH_PATH = /^\/([a-z0-9][a-z0-9._-]{0,254})$/;

export interface AwsConnectorRegistration {
  readonly id: string;
  readonly kind: AwsConnectorKind;
  readonly location: string;
  readonly credentialsRef: string;
  readonly priority: number;
  readonly approval: AwsConnectorApprovalPolicy;
  /** Per-connector push approval quorum override; null uses the node setting. */
  readonly approvalQuorum: number | null;
  /** Per-connector push approval allowlist override; null uses the node allowlist. */
  readonly approvalApprovers: readonly string[] | null;
  /** Per-connector push approval groups from the node registry; null uses none. */
  readonly approvalGroups: readonly string[] | null;
  /** Per-connector push approval lifetime override; null uses the node TTL. */
  readonly approvalTtlMs: number | null;
}

export interface AwsConnectorListEntry extends AwsConnectorRegistration {
  readonly capabilities: readonly string[];
}

export type AwsConnectorTarget =
  | { readonly kind: 's3'; readonly bucket: string }
  | { readonly kind: 'sqs'; readonly queueUrl: string }
  | { readonly kind: 'sns'; readonly topicArn: string }
  | { readonly kind: 'dynamodb'; readonly tableName: string }
  | { readonly kind: 'kinesis'; readonly streamName: string }
  | { readonly kind: 'cloudwatch-metrics'; readonly namespace: string }
  | { readonly kind: 'cloudwatch-logs'; readonly logGroupName: string; readonly logStreamName: string | null }
  | { readonly kind: 'aurora'; readonly database: string; readonly resourceArn: string; readonly secretArn: string }
  | { readonly kind: 'opensearch'; readonly endpoint: string; readonly index: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function badLocation(kind: string, expected: string): NovaError {
  return new NovaError('E_AWS_BAD_CONNECTORS', `${kind} connector location must match ${expected}`, {
    field: 'location',
    kind,
  });
}

function parseHttpLocation(kind: AwsConnectorKind, location: string, expected: string): URL {
  let url: URL;
  try {
    url = new URL(location);
  } catch {
    throw badLocation(kind, expected);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw badLocation(kind, expected);
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw badLocation(kind, expected);
  }
  return url;
}

/**
 * Validate a connector location and decode it into the resource identifiers the
 * connector driver needs. Each connector kind owns one closed location grammar.
 */
export function parseAwsConnectorLocation(kind: AwsConnectorKind, location: string): AwsConnectorTarget {
  if (typeof location !== 'string' || location.length === 0) {
    throw badLocation(kind, 'a non-empty location string');
  }
  switch (kind) {
    case 's3': {
      if (!S3_LOCATION.test(location)) throw badLocation(kind, 's3://<bucket>');
      return Object.freeze({ kind, bucket: location.slice('s3://'.length) });
    }
    case 'sqs': {
      const url = parseHttpLocation(kind, location, 'an absolute http(s) queue URL');
      if (url.pathname.length < 2) throw badLocation(kind, 'an absolute http(s) queue URL with a path');
      return Object.freeze({ kind, queueUrl: location });
    }
    case 'sns': {
      if (!SNS_LOCATION.test(location)) throw badLocation(kind, 'arn:aws:sns:<region>:<account>:<topic>');
      return Object.freeze({ kind, topicArn: location });
    }
    case 'dynamodb': {
      if (!DYNAMODB_LOCATION.test(location)) throw badLocation(kind, 'dynamodb://<table>');
      return Object.freeze({ kind, tableName: location.slice('dynamodb://'.length) });
    }
    case 'kinesis': {
      if (!KINESIS_LOCATION.test(location)) throw badLocation(kind, 'kinesis://<stream>');
      return Object.freeze({ kind, streamName: location.slice('kinesis://'.length) });
    }
    case 'cloudwatch-metrics': {
      if (!CLOUDWATCH_METRICS_LOCATION.test(location)) throw badLocation(kind, 'cloudwatch://<namespace>');
      return Object.freeze({ kind, namespace: location.slice('cloudwatch://'.length) });
    }
    case 'cloudwatch-logs': {
      const match = CLOUDWATCH_LOGS_LOCATION.exec(location);
      if (match === null) throw badLocation(kind, 'cloudwatch-logs://<log-group>[:<log-stream>]');
      return Object.freeze({
        kind,
        logGroupName: match[1] as string,
        logStreamName: match[2] === undefined ? null : (match[2] as string),
      });
    }
    case 'aurora': {
      const match = AURORA_LOCATION.exec(location);
      if (match === null) throw badLocation(kind, 'aurora://<database>/<cluster-arn>/<secret-arn>');
      return Object.freeze({
        kind,
        database: match[1] as string,
        resourceArn: match[2] as string,
        secretArn: match[3] as string,
      });
    }
    case 'opensearch': {
      const url = parseHttpLocation(kind, location, 'https://<domain>/<index>');
      const match = OPENSEARCH_PATH.exec(url.pathname);
      if (match === null) throw badLocation(kind, 'https://<domain>/<index>');
      return Object.freeze({ kind, endpoint: url.origin, index: match[1] as string });
    }
  }
}

function requireFieldString(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new NovaError('E_AWS_BAD_CONNECTORS', `${field} must be a non-empty string`, { field });
  }
  return value;
}

function parseConnectorApprovers(value: unknown): readonly string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_AWS_CONNECTOR_APPROVAL_APPROVERS
  ) {
    throw new NovaError(
      'E_AWS_BAD_CONNECTORS',
      `approvalApprovers must be an array of between 1 and ${MAX_AWS_CONNECTOR_APPROVAL_APPROVERS} principals`,
      { field: 'approvalApprovers' },
    );
  }
  const approvers: string[] = [];
  for (const raw of value) {
    if (
      typeof raw !== 'string' ||
      raw.trim().length === 0 ||
      raw.length > MAX_AWS_CONNECTOR_APPROVAL_APPROVER_LENGTH
    ) {
      throw new NovaError(
        'E_AWS_BAD_CONNECTORS',
        `approvalApprovers must contain non-empty strings of at most ${MAX_AWS_CONNECTOR_APPROVAL_APPROVER_LENGTH} characters`,
        { field: 'approvalApprovers' },
      );
    }
    if (approvers.includes(raw)) {
      throw new NovaError('E_AWS_BAD_CONNECTORS', 'approvalApprovers must not contain duplicates', {
        field: 'approvalApprovers',
      });
    }
    approvers.push(raw);
  }
  return Object.freeze(approvers);
}

function parseConnectorApprovalGroups(value: unknown): readonly string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_AWS_PUSH_APPROVAL_GROUPS
  ) {
    throw new NovaError(
      'E_AWS_BAD_CONNECTORS',
      `approvalGroups must be an array of between 1 and ${MAX_AWS_PUSH_APPROVAL_GROUPS} group names`,
      { field: 'approvalGroups' },
    );
  }
  const groups: string[] = [];
  for (const raw of value) {
    if (typeof raw !== 'string' || !AWS_PUSH_APPROVAL_GROUP_PATTERN.test(raw)) {
      throw new NovaError(
        'E_AWS_BAD_CONNECTORS',
        'approvalGroups must contain group names matching [a-z][a-z0-9-]{0,31}',
        { field: 'approvalGroups' },
      );
    }
    if (groups.includes(raw)) {
      throw new NovaError('E_AWS_BAD_CONNECTORS', 'approvalGroups must not contain duplicates', {
        field: 'approvalGroups',
      });
    }
    groups.push(raw);
  }
  return Object.freeze(groups);
}

function readConnectorPolicyField(
  body: Record<string, unknown>,
  field: string,
  approval: AwsConnectorApprovalPolicy,
): unknown {
  const raw = body[field];
  if (raw !== undefined && approval !== 'required') {
    throw new NovaError(
      'E_AWS_BAD_CONNECTORS',
      `${field} is only allowed when approval is required`,
      { field },
    );
  }
  return raw;
}

/** Validate a connector registration body against the closed AWS connector schema. */
export function parseAwsConnectorRegistration(body: unknown): AwsConnectorRegistration {
  if (!isRecord(body)) {
    throw new NovaError('E_AWS_BAD_CONNECTORS', 'connector registration must be an object');
  }
  for (const field of Object.keys(body)) {
    if (!CONNECTOR_FIELDS.includes(field)) {
      throw new NovaError('E_AWS_BAD_CONNECTORS', `connector field ${field} is not declared`, { field });
    }
  }
  const id = requireFieldString(body, 'id');
  if (!AWS_CONNECTOR_ID_PATTERN.test(id)) {
    throw new NovaError('E_AWS_BAD_CONNECTORS', 'id must match a lowercase kebab identifier of at most 64 characters', {
      field: 'id',
    });
  }
  const kind = requireFieldString(body, 'kind');
  if (!(AWS_CONNECTOR_KINDS as readonly string[]).includes(kind)) {
    throw new NovaError('E_AWS_BAD_CONNECTORS', `kind must be one of ${AWS_CONNECTOR_KINDS.join(', ')}`, {
      field: 'kind',
    });
  }
  const location = requireFieldString(body, 'location');
  parseAwsConnectorLocation(kind as AwsConnectorKind, location);
  const credentialsRefRaw = body['credentialsRef'];
  let credentialsRef = DEFAULT_AWS_CREDENTIALS_REF;
  if (credentialsRefRaw !== undefined) {
    if (typeof credentialsRefRaw !== 'string' || !AWS_CREDENTIALS_REF_PATTERN.test(credentialsRefRaw)) {
      throw new NovaError('E_AWS_BAD_CONNECTORS', 'credentialsRef must match aws://<name>', {
        field: 'credentialsRef',
      });
    }
    credentialsRef = credentialsRefRaw;
  }
  const priorityRaw = body['priority'] === undefined ? DEFAULT_AWS_CONNECTOR_PRIORITY : body['priority'];
  if (
    typeof priorityRaw !== 'number' ||
    !Number.isInteger(priorityRaw) ||
    priorityRaw < MIN_AWS_CONNECTOR_PRIORITY ||
    priorityRaw > MAX_AWS_CONNECTOR_PRIORITY
  ) {
    throw new NovaError('E_AWS_BAD_CONNECTORS', 'priority must be an integer between 0 and 1000', {
      field: 'priority',
    });
  }
  const approvalRaw = body['approval'] === undefined ? DEFAULT_AWS_CONNECTOR_APPROVAL : body['approval'];
  if (
    typeof approvalRaw !== 'string' ||
    !(AWS_CONNECTOR_APPROVAL_POLICIES as readonly string[]).includes(approvalRaw)
  ) {
    throw new NovaError(
      'E_AWS_BAD_CONNECTORS',
      `approval must be one of ${AWS_CONNECTOR_APPROVAL_POLICIES.join(', ')}`,
      { field: 'approval' },
    );
  }
  const approval = approvalRaw as AwsConnectorApprovalPolicy;
  const quorumRaw = readConnectorPolicyField(body, 'approvalQuorum', approval);
  let approvalQuorum: number | null = null;
  if (quorumRaw !== undefined) {
    if (
      typeof quorumRaw !== 'number' ||
      !Number.isInteger(quorumRaw) ||
      quorumRaw < MIN_AWS_CONNECTOR_APPROVAL_QUORUM ||
      quorumRaw > MAX_AWS_CONNECTOR_APPROVAL_QUORUM
    ) {
      throw new NovaError(
        'E_AWS_BAD_CONNECTORS',
        `approvalQuorum must be an integer between ${MIN_AWS_CONNECTOR_APPROVAL_QUORUM} and ${MAX_AWS_CONNECTOR_APPROVAL_QUORUM}`,
        { field: 'approvalQuorum' },
      );
    }
    approvalQuorum = quorumRaw;
  }
  const approversRaw = readConnectorPolicyField(body, 'approvalApprovers', approval);
  const approvalApprovers =
    approversRaw === undefined ? null : parseConnectorApprovers(approversRaw);
  const groupsRaw = readConnectorPolicyField(body, 'approvalGroups', approval);
  const approvalGroups =
    groupsRaw === undefined ? null : parseConnectorApprovalGroups(groupsRaw);
  const ttlRaw = readConnectorPolicyField(body, 'approvalTtlMs', approval);
  let approvalTtlMs: number | null = null;
  if (ttlRaw !== undefined) {
    if (
      typeof ttlRaw !== 'number' ||
      !Number.isInteger(ttlRaw) ||
      ttlRaw < MIN_AWS_CONNECTOR_APPROVAL_TTL_MS ||
      ttlRaw > MAX_AWS_CONNECTOR_APPROVAL_TTL_MS
    ) {
      throw new NovaError(
        'E_AWS_BAD_CONNECTORS',
        `approvalTtlMs must be an integer between ${MIN_AWS_CONNECTOR_APPROVAL_TTL_MS} and ${MAX_AWS_CONNECTOR_APPROVAL_TTL_MS}`,
        { field: 'approvalTtlMs' },
      );
    }
    approvalTtlMs = ttlRaw;
  }
  if (
    approvalQuorum !== null &&
    approvalApprovers !== null &&
    approvalQuorum > approvalApprovers.length
  ) {
    throw new NovaError(
      'E_AWS_BAD_CONNECTORS',
      'approvalQuorum cannot exceed the number of approvalApprovers',
      { field: 'approvalQuorum' },
    );
  }
  return Object.freeze({
    id,
    kind: kind as AwsConnectorKind,
    location,
    credentialsRef,
    priority: priorityRaw,
    approval,
    approvalQuorum,
    approvalApprovers,
    approvalGroups,
    approvalTtlMs,
  });
}

export const AWS_CONNECTOR_SNAPSHOT_SCHEMA = 3;
export const AWS_CONNECTOR_SNAPSHOT_LEGACY_SCHEMA = 1;

/** Audit log restored for legacy schema 1 snapshots that predate auditing. */
const LEGACY_AUDIT_LOG: AwsConnectorAuditLog = Object.freeze({
  anchor: null,
  entries: Object.freeze([]),
  intact: false,
});

/** Persisted connector registry: schema 2 stores registrations and the audit log. */
export interface AwsConnectorSnapshot {
  readonly schema: typeof AWS_CONNECTOR_SNAPSHOT_SCHEMA;
  readonly connectors: readonly AwsConnectorRegistration[];
  readonly audit: AwsConnectorAuditLog;
}

const SNAPSHOT_NULLABLE_POLICY_FIELDS: readonly string[] = [
  'approvalQuorum',
  'approvalApprovers',
  'approvalGroups',
  'approvalTtlMs',
];

function normalizeStoredConnector(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const candidate: Record<string, unknown> = { ...value };
  for (const field of SNAPSHOT_NULLABLE_POLICY_FIELDS) {
    if (candidate[field] === null) delete candidate[field];
  }
  return candidate;
}

interface AwsConnectorState {
  readonly connectors: readonly AwsConnectorRegistration[];
  readonly audit: unknown;
}

function parseAwsConnectorState(snapshot: unknown): AwsConnectorState {
  const schema = isRecord(snapshot) ? snapshot['schema'] : undefined;
  const legacy = schema === AWS_CONNECTOR_SNAPSHOT_LEGACY_SCHEMA;
  // Schema 2 introduced the audit log and stored it beside the connectors;
  // schema 3 adds per-connector approval groups.
  const auditedLegacy = schema === 2;
  if (
    !isRecord(snapshot) ||
    (schema !== AWS_CONNECTOR_SNAPSHOT_SCHEMA && !legacy && !auditedLegacy) ||
    !Array.isArray(snapshot['connectors'])
  ) {
    return { connectors: Object.freeze([]), audit: undefined };
  }
  const connectors: AwsConnectorRegistration[] = [];
  for (const raw of snapshot['connectors']) {
    if (connectors.length >= MAX_AWS_CONNECTORS) break;
    let registration: AwsConnectorRegistration;
    try {
      registration = parseAwsConnectorRegistration(normalizeStoredConnector(raw));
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
export function parseAwsConnectorSnapshot(snapshot: unknown): readonly AwsConnectorRegistration[] {
  return parseAwsConnectorState(snapshot).connectors;
}

export interface AwsConnectorRegistryOptions {
  /** Persisted snapshot to restore before any registration is accepted. */
  readonly snapshot?: unknown;
  /** Called with the full snapshot after every accepted registration. */
  readonly onChange?: (snapshot: AwsConnectorSnapshot) => void;
  /** Clock used to stamp audit entries; defaults to the wall clock. */
  readonly now?: () => number;
  /** Retained connector audit entries before trimming into the prefix anchor. */
  readonly auditCapacity?: number;
}

export interface AwsConnectorRegistry {
  register(body: unknown): AwsConnectorRegistration;
  update(id: string, body: unknown): AwsConnectorRegistration;
  remove(id: string): AwsConnectorRegistration;
  list(): readonly AwsConnectorListEntry[];
  get(id: string): AwsConnectorListEntry;
  audit(query?: AwsConnectorAuditQuery): AwsConnectorAuditPage;
  verifyAudit(): AwsConnectorAuditVerification;
  snapshot(): AwsConnectorSnapshot;
  size(): number;
}

export function createAwsConnectorRegistry(options: AwsConnectorRegistryOptions = {}): AwsConnectorRegistry {
  const entries = new Map<string, AwsConnectorRegistration>();
  const onChange = options.onChange;
  const state = parseAwsConnectorState(options.snapshot);
  const auditLog = createAwsConnectorAuditLog({
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.auditCapacity === undefined ? {} : { capacity: options.auditCapacity }),
    ...(state.audit === undefined ? {} : { snapshot: state.audit }),
  });

  const sorted = (): AwsConnectorRegistration[] => {
    return [...entries.values()].sort((left, right) => {
      if (left.kind !== right.kind) return left.kind < right.kind ? -1 : 1;
      if (left.priority !== right.priority) return right.priority - left.priority;
      return left.id < right.id ? -1 : 1;
    });
  };

  const withCapabilities = (entry: AwsConnectorRegistration): AwsConnectorListEntry => {
    return Object.freeze({ ...entry, capabilities: connectorCapabilities(entry.kind) });
  };

  const takeSnapshot = (): AwsConnectorSnapshot => {
    return Object.freeze({
      schema: AWS_CONNECTOR_SNAPSHOT_SCHEMA,
      connectors: Object.freeze(sorted()),
      audit: auditLog.snapshot(),
    });
  };

  for (const registration of state.connectors) {
    entries.set(registration.id, registration);
  }

  return {
    register(body) {
      const registration = parseAwsConnectorRegistration(body);
      if (entries.has(registration.id)) {
        throw new NovaError('E_AWS_CONNECTOR_CONFLICT', `AWS connector ${registration.id} is already registered`, {
          id: registration.id,
        });
      }
      if (entries.size >= MAX_AWS_CONNECTORS) {
        throw new NovaError(
          'E_AWS_CONNECTORS_LIMIT',
          `AWS connector registry holds at most ${MAX_AWS_CONNECTORS} connectors`,
        );
      }
      entries.set(registration.id, registration);
      auditLog.append('register', registration);
      if (onChange !== undefined) onChange(takeSnapshot());
      return registration;
    },
    update(id, body) {
      if (!entries.has(id)) {
        throw new NovaError('E_AWS_CONNECTOR_NOT_FOUND', `AWS connector ${id} is not registered`, { id });
      }
      if (!isRecord(body)) {
        throw new NovaError('E_AWS_BAD_CONNECTORS', 'connector registration must be an object');
      }
      if (body['id'] !== undefined && body['id'] !== id) {
        throw new NovaError(
          'E_AWS_BAD_CONNECTORS',
          'connector id in the body must match the path id',
          { id },
        );
      }
      const registration = parseAwsConnectorRegistration({ ...body, id });
      entries.set(id, registration);
      auditLog.append('update', registration);
      if (onChange !== undefined) onChange(takeSnapshot());
      return registration;
    },
    remove(id) {
      const entry = entries.get(id);
      if (entry === undefined) {
        throw new NovaError('E_AWS_CONNECTOR_NOT_FOUND', `AWS connector ${id} is not registered`, { id });
      }
      entries.delete(id);
      auditLog.append('remove', entry);
      if (onChange !== undefined) onChange(takeSnapshot());
      return entry;
    },
    list() {
      return Object.freeze(sorted().map(withCapabilities));
    },
    get(id) {
      const entry = entries.get(id);
      if (entry === undefined) {
        throw new NovaError('E_AWS_CONNECTOR_NOT_FOUND', `AWS connector ${id} is not registered`, { id });
      }
      return withCapabilities(entry);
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

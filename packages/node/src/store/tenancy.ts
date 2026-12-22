import {
  GENESIS_DIGEST,
  canonicalJson,
  chainDigest,
} from '@agentix-e/db-node/audit';
import {
  defineTenancyVocabulary,
  validateRoleOperationsWith,
  type TenancyVocabulary,
} from '@agentix-e/db-node/auth';
import type {
  AuditEntry,
  BindingSelector,
  ErasureReceipt,
  JsonValue,
  QuotaLimits,
  TenantCeiling,
  TenantState,
} from '@agentix-e/novadb-specs';
import { isPlainObject } from '../envelope.ts';
import { NovaError } from '../errors.ts';

export const TENANT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const PRINCIPAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,47}$/;
export const ROLE_ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
export const SELECTOR_TYPE_PATTERN = /^[a-z][a-z0-9_.:-]{0,63}$/;
export const SCOPE_SEGMENT_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Operations that only the platform identity may ever hold. */
export const PLATFORM_ONLY_OPERATIONS: readonly string[] = [
  'novadb.tenant:create',
  'novadb.tenant:admin.assign',
  'novadb.tenant:support',
];

/**
 * Host-declared resource vocabulary. Operation names are derived as
 * `<type>:<verb>` by the db-stack tenancy primitive, so NovaDB holds no second
 * copy of the catalog or of the validation rule.
 */
export const TENANCY_VOCABULARY: TenancyVocabulary = defineTenancyVocabulary({
  resourceTypes: {
    'novadb.table': { operations: ['read', 'write'], attributes: {} },
    'novadb.view': { operations: ['read'], attributes: {} },
    'novadb.query': { operations: ['execute'], attributes: {} },
    'novadb.role': { operations: ['read', 'write'], attributes: {} },
    'novadb.quota': { operations: ['read', 'write'], attributes: {} },
    'novadb.audit': { operations: ['read'], attributes: {} },
    'novadb.resource': { operations: ['read', 'manage'], attributes: {} },
    'novadb.extension.embedding': { operations: ['query'], attributes: {} },
    'novadb.extension.llm': { operations: ['invoke'], attributes: {} },
    'novadb.ontology.document': {
      operations: ['read', 'propose', 'approve', 'publish'],
      attributes: { domain: 'string' },
    },
    'novadb.ontology.projection': {
      operations: ['read', 'query', 'entail', 'validate'],
      attributes: { face: ['query', 'grounding', 'reasoning'] },
    },
    'novadb.ontology.grounding': {
      operations: ['read', 'ground', 'resolve'],
      attributes: { vocabulary: 'string' },
    },
    'novadb.ontology.binding': {
      operations: ['read', 'propose', 'approve', 'publish'],
      attributes: { table: 'string' },
    },
    'novadb.ai.provider': {
      operations: ['invoke', 'read'],
      attributes: { capability: ['llm', 'embedding'] },
    },
  },
});

/** Operation vocabulary a tenant ceiling may delegate. */
export const DELEGABLE_OPERATIONS: readonly string[] = TENANCY_VOCABULARY.operations;

/** Roles seeded into every tenant and immutable through the API. */
export const RESERVED_ROLES: Readonly<Record<string, readonly string[]>> = {
  'tenant-admin': [
    'novadb.table:read',
    'novadb.query:execute',
    'novadb.role:read',
    'novadb.role:write',
    'novadb.quota:read',
    'novadb.quota:write',
    'novadb.audit:read',
  ],
  member: [
    'novadb.table:read',
    'novadb.query:execute',
    'novadb.role:read',
    'novadb.quota:read',
  ],
};

export const TENANT_STATES: readonly TenantState[] = [
  'ACTIVE',
  'SUSPENDED',
  'ARCHIVING',
  'DELETED',
];

const ALLOWED_TRANSITIONS: Readonly<Record<TenantState, readonly TenantState[]>> = {
  ACTIVE: ['SUSPENDED', 'ARCHIVING'],
  SUSPENDED: ['ACTIVE', 'ARCHIVING'],
  ARCHIVING: ['DELETED'],
  DELETED: [],
};

const LIMIT_BOUNDS: Readonly<Record<keyof QuotaLimits, readonly [number, number]>> = {
  concurrency: [1, 65_536],
  rows: [1, 1_000_000_000_000],
  bytes: [1, 1_000_000_000_000_000],
};

export const SUPPORT_MAX_TTL_SECONDS = 3600;

export const AUDIT_GENESIS = GENESIS_DIGEST;

function isVocabularyOperation(operation: string): boolean {
  try {
    validateRoleOperationsWith(TENANCY_VOCABULARY, [operation]);
    return true;
  } catch {
    return false;
  }
}

function rejectUnknown(
  value: Record<string, unknown>,
  allowed: readonly string[],
  what: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `${what}.${key} is not a supported field`);
    }
  }
}

export function assertJsonValue(value: unknown, path: string): asserts value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new NovaError('E_VALIDATION_FAILED', `${path} must be a finite number`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((child, index) => assertJsonValue(child, `${path}[${index}]`));
    return;
  }
  if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      assertJsonValue(child, `${path}.${key}`);
    }
    return;
  }
  throw new NovaError('E_VALIDATION_FAILED', `${path} is not a JSON value`);
}

export function parseTenantId(raw: unknown): string {
  if (typeof raw !== 'string' || !TENANT_ID_PATTERN.test(raw)) {
    throw new NovaError('E_VALIDATION_FAILED', 'tenantId must match [a-z0-9][a-z0-9-]{0,31}');
  }
  return raw;
}

export function parsePrincipal(raw: unknown, what = 'principal'): string {
  if (typeof raw !== 'string' || !PRINCIPAL_PATTERN.test(raw)) {
    throw new NovaError('E_VALIDATION_FAILED', `${what} must match [A-Za-z0-9][A-Za-z0-9_.@-]{0,47}`);
  }
  return raw;
}

export function parseRoleId(raw: unknown): string {
  if (typeof raw !== 'string' || !ROLE_ID_PATTERN.test(raw)) {
    throw new NovaError('E_VALIDATION_FAILED', 'roleId must match [a-z][a-z0-9_-]{0,63}');
  }
  return raw;
}

export function parseQuotaLimits(raw: unknown, what: string): QuotaLimits {
  if (!isPlainObject(raw)) {
    throw new NovaError('E_VALIDATION_FAILED', `${what} must be an object`);
  }
  rejectUnknown(raw, Object.keys(LIMIT_BOUNDS), what);
  const out: Record<string, number> = {};
  for (const [name, [min, max]] of Object.entries(LIMIT_BOUNDS)) {
    const value = raw[name];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      throw new NovaError('E_VALIDATION_FAILED', `${what}.${name} must be an integer in [${min}, ${max}]`);
    }
    out[name] = value;
  }
  return { concurrency: out.concurrency!, rows: out.rows!, bytes: out.bytes! };
}

function assertCeilingCovers(quota: QuotaLimits, ceiling: QuotaLimits): void {
  for (const name of Object.keys(LIMIT_BOUNDS) as (keyof QuotaLimits)[]) {
    if (quota[name] > ceiling[name]) {
      throw new NovaError(
        'E_CEILING_EXCEEDED',
        `quota.${name} ${quota[name]} exceeds ceiling ${ceiling[name]}`,
      );
    }
  }
}

export function parseCeiling(raw: unknown, quota: QuotaLimits): TenantCeiling {
  if (raw === undefined) {
    return { ...quota, operations: DELEGABLE_OPERATIONS };
  }
  if (!isPlainObject(raw)) {
    throw new NovaError('E_VALIDATION_FAILED', 'ceiling must be an object');
  }
  rejectUnknown(raw, [...Object.keys(LIMIT_BOUNDS), 'operations'], 'ceiling');
  const dims: Record<string, number> = { ...quota };
  for (const [name, [min, max]] of Object.entries(LIMIT_BOUNDS)) {
    if (raw[name] === undefined) continue;
    const value = raw[name];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      throw new NovaError('E_VALIDATION_FAILED', `ceiling.${name} must be an integer in [${min}, ${max}]`);
    }
    dims[name] = value;
  }
  let operations = DELEGABLE_OPERATIONS;
  if (raw.operations !== undefined) {
    if (!Array.isArray(raw.operations) || raw.operations.some((op) => typeof op !== 'string')) {
      throw new NovaError('E_VALIDATION_FAILED', 'ceiling.operations must be an array of strings');
    }
    for (const op of raw.operations as string[]) {
      if (!DELEGABLE_OPERATIONS.includes(op)) {
        throw new NovaError('E_VALIDATION_FAILED', `ceiling.operations contains unknown operation ${op}`);
      }
    }
    operations = raw.operations as string[];
  }
  const ceiling: TenantCeiling = {
    concurrency: dims.concurrency!,
    rows: dims.rows!,
    bytes: dims.bytes!,
    operations,
  };
  assertCeilingCovers(quota, ceiling);
  return ceiling;
}

export interface TenantCreateInput {
  readonly tenantId: string;
  readonly displayName: string;
  readonly quota: QuotaLimits;
  readonly ceiling: TenantCeiling;
  readonly opId: string | undefined;
}

export function parseTenantCreate(body: unknown): TenantCreateInput {
  if (!isPlainObject(body)) {
    throw new NovaError('E_VALIDATION_FAILED', 'request body must be an object');
  }
  rejectUnknown(body, ['tenantId', 'displayName', 'ceiling', 'quota', 'opId'], 'body');
  const tenantId = parseTenantId(body.tenantId);
  if (typeof body.displayName !== 'string' || body.displayName.trim().length === 0 || body.displayName.length > 128) {
    throw new NovaError('E_VALIDATION_FAILED', 'displayName must be a non-empty string of at most 128 characters');
  }
  const quota = parseQuotaLimits(body.quota, 'quota');
  const ceiling = parseCeiling(body.ceiling, quota);
  let opId: string | undefined;
  if (body.opId !== undefined) {
    if (typeof body.opId !== 'string' || body.opId.length === 0 || body.opId.length > 128) {
      throw new NovaError('E_VALIDATION_FAILED', 'opId must be a string of 1..128 characters');
    }
    opId = body.opId;
  }
  return { tenantId, displayName: body.displayName, quota, ceiling, opId };
}

function parseErasureReceipt(raw: unknown): ErasureReceipt {
  if (!isPlainObject(raw)) {
    throw new NovaError('E_VALIDATION_FAILED', 'receipt must be an object');
  }
  rejectUnknown(raw, ['tenantId', 'objects', 'digest'], 'receipt');
  const tenantId = parseTenantId(raw.tenantId);
  const objects = raw.objects;
  if (typeof objects !== 'number' || !Number.isInteger(objects) || objects < 0) {
    throw new NovaError('E_VALIDATION_FAILED', 'receipt.objects must be a non-negative integer');
  }
  if (typeof raw.digest !== 'string' || raw.digest.length === 0 || raw.digest.length > 128) {
    throw new NovaError('E_VALIDATION_FAILED', 'receipt.digest must be a non-empty string');
  }
  return { tenantId, objects, digest: raw.digest };
}

export interface TenantPatchInput {
  readonly state: TenantState | undefined;
  readonly quota: QuotaLimits | undefined;
  readonly receipt: ErasureReceipt | undefined;
}

export function parseTenantPatch(body: unknown): TenantPatchInput {
  if (!isPlainObject(body)) {
    throw new NovaError('E_VALIDATION_FAILED', 'request body must be an object');
  }
  rejectUnknown(body, ['state', 'quota', 'receipt'], 'body');
  let state: TenantState | undefined;
  if (body.state !== undefined) {
    if (typeof body.state !== 'string' || !TENANT_STATES.includes(body.state as TenantState)) {
      throw new NovaError('E_VALIDATION_FAILED', `state must be one of ${TENANT_STATES.join(', ')}`);
    }
    state = body.state as TenantState;
  }
  const quota = body.quota === undefined ? undefined : parseQuotaLimits(body.quota, 'quota');
  const receipt = body.receipt === undefined ? undefined : parseErasureReceipt(body.receipt);
  if (state === undefined && quota === undefined) {
    throw new NovaError('E_VALIDATION_FAILED', 'PATCH must change state or quota');
  }
  return { state, quota, receipt };
}

export function transitionTenant(from: TenantState, to: TenantState): TenantState {
  if (!ALLOWED_TRANSITIONS[from].includes(to)) {
    throw new NovaError(
      'E_INVALID_TRANSITION',
      `cannot transition tenant from ${from} to ${to}`,
      { from, to },
    );
  }
  return to;
}

export function validateDelegableOperations(operations: readonly string[], ceiling: TenantCeiling): void {
  for (const operation of operations) {
    if (PLATFORM_ONLY_OPERATIONS.includes(operation)) {
      throw new NovaError('E_PLATFORM_ONLY', `operation ${operation} is platform-only`, { operation });
    }
    if (!isVocabularyOperation(operation)) {
      throw new NovaError('E_OPERATION_UNKNOWN', `operation ${operation} is not in the catalog`, {
        operation,
      });
    }
    if (!ceiling.operations.includes(operation)) {
      throw new NovaError('E_CEILING_EXCEEDED', `outside the tenant ceiling: ${operation}`, {
        operation,
      });
    }
  }
}

export interface RoleInput {
  readonly operations: readonly string[];
  readonly attributes: Readonly<Record<string, JsonValue>>;
}

export function parseRoleBody(body: unknown): RoleInput {
  if (!isPlainObject(body)) {
    throw new NovaError('E_VALIDATION_FAILED', 'request body must be an object');
  }
  rejectUnknown(body, ['operations', 'attributes'], 'body');
  const operations = body.operations;
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new NovaError('E_VALIDATION_FAILED', 'operations must be a non-empty array');
  }
  if (operations.some((op) => typeof op !== 'string' || op.length === 0)) {
    throw new NovaError('E_VALIDATION_FAILED', 'operations must contain non-empty strings');
  }
  const attributes: Record<string, JsonValue> = {};
  if (body.attributes !== undefined) {
    if (!isPlainObject(body.attributes)) {
      throw new NovaError('E_VALIDATION_FAILED', 'attributes must be an object');
    }
    for (const [key, value] of Object.entries(body.attributes)) {
      assertJsonValue(value, `attributes.${key}`);
      attributes[key] = value;
    }
  }
  return { operations: operations as string[], attributes };
}

export interface BindingInput {
  readonly effect: 'ALLOW' | 'DENY';
  readonly selector: BindingSelector | undefined;
}

export function parseBindingBody(body: unknown): BindingInput {
  if (!isPlainObject(body)) {
    throw new NovaError('E_VALIDATION_FAILED', 'request body must be an object');
  }
  rejectUnknown(body, ['selector', 'effect'], 'body');
  const effect = body.effect ?? 'ALLOW';
  if (effect !== 'ALLOW' && effect !== 'DENY') {
    throw new NovaError('E_VALIDATION_FAILED', "effect must be 'ALLOW' or 'DENY'");
  }
  if (body.selector === undefined) {
    return { effect, selector: undefined };
  }
  if (!isPlainObject(body.selector)) {
    throw new NovaError('E_VALIDATION_FAILED', 'selector must be an object');
  }
  rejectUnknown(body.selector, ['type', 'resource'], 'selector');
  const selector: { type?: string; resource?: Readonly<Record<string, unknown>> } = {};
  if (body.selector.type !== undefined) {
    const type = body.selector.type;
    if (typeof type !== 'string' || !SELECTOR_TYPE_PATTERN.test(type)) {
      throw new NovaError('E_VALIDATION_FAILED', 'selector.type is not a valid resource type');
    }
    selector.type = type;
  }
  if (body.selector.resource !== undefined) {
    const resource = body.selector.resource;
    if (!isPlainObject(resource)) {
      throw new NovaError('E_VALIDATION_FAILED', 'selector.resource must be an object');
    }
    assertJsonValue(resource, 'selector.resource');
    selector.resource = resource;
  }
  if (selector.type === undefined && selector.resource === undefined) {
    throw new NovaError('E_VALIDATION_FAILED', 'selector must declare type or resource');
  }
  return { effect, selector };
}

export function normalizeQuotaScope(tenantId: string, raw: string): string {
  const segments = raw.split('.');
  for (const segment of segments) {
    if (!SCOPE_SEGMENT_PATTERN.test(segment)) {
      throw new NovaError('E_VALIDATION_FAILED', `quota scope segment ${segment} is invalid`);
    }
  }
  return `${tenantId}/${segments.join('/')}`;
}

export function canonicalBindingId(
  principal: string,
  roleId: string,
  effect: 'ALLOW' | 'DENY',
  selector: BindingSelector | undefined,
): string {
  const digest = chainDigest(
    canonicalJson({ principal, roleId, effect, selector: selector ?? null }),
  );
  return `bind-${digest.slice(0, 16)}`;
}

export function supportGrantId(index: number): string {
  return `sg-${String(index).padStart(4, '0')}`;
}

export interface GrantInput {
  readonly operations: readonly string[];
  readonly ttlSeconds: number;
  readonly reason: string;
  readonly approverId: string;
}

export function parseGrantBody(body: unknown): GrantInput {
  if (!isPlainObject(body)) {
    throw new NovaError('E_VALIDATION_FAILED', 'request body must be an object');
  }
  rejectUnknown(body, ['operations', 'ttlSeconds', 'reason', 'approverId'], 'body');
  const operations = body.operations;
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new NovaError('E_VALIDATION_FAILED', 'operations must be a non-empty array');
  }
  if (operations.some((op) => typeof op !== 'string' || op.length === 0)) {
    throw new NovaError('E_VALIDATION_FAILED', 'operations must contain non-empty strings');
  }
  const ttlSeconds = body.ttlSeconds;
  if (
    typeof ttlSeconds !== 'number' ||
    !Number.isInteger(ttlSeconds) ||
    ttlSeconds < 1 ||
    ttlSeconds > SUPPORT_MAX_TTL_SECONDS
  ) {
    throw new NovaError('E_VALIDATION_FAILED', `ttlSeconds must be an integer in [1, ${SUPPORT_MAX_TTL_SECONDS}]`);
  }
  if (typeof body.reason !== 'string' || body.reason.trim().length === 0 || body.reason.length > 512) {
    throw new NovaError('E_VALIDATION_FAILED', 'reason must be a non-empty string of at most 512 characters');
  }
  const approverId = parsePrincipal(body.approverId, 'approverId');
  return { operations: operations as string[], ttlSeconds, reason: body.reason, approverId };
}

export function auditHash(
  prev: string,
  payload: { readonly operation: string; readonly tenant: string; readonly atEpoch: number },
): string {
  return chainDigest(`${prev}\n${canonicalJson(payload)}`);
}

export function makeAuditEntry(
  writer: string,
  chain: readonly AuditEntry[],
  operation: string,
  tenant: string,
  atEpoch: number,
): AuditEntry {
  const last = chain.at(-1);
  const seq = last === undefined ? 1 : last.chain.seq + 1;
  const prev = last === undefined ? AUDIT_GENESIS : last.chain.hash;
  const hash = auditHash(prev, { operation, tenant, atEpoch });
  const slug = writer.replaceAll('/', '-');
  return {
    id: `evt-${slug}-${String(seq).padStart(5, '0')}`,
    tenant,
    operation,
    atEpoch,
    chain: { writer, seq, prev, hash },
  };
}

export function isPlatformPrincipal(principal: string): boolean {
  return principal === 'root@platform';
}

/**
 * Governance plane for the MQS extension.
 *
 * Each tenant owns a governance document: declared resources (queues and
 * subscriptions), operation-set bindings, an XACML-style policy, a
 * log-materialized super-admin set and a prevDigest-linked decision chain.
 * Vocabulary validation, operation-set judging, binding evaluation and the
 * access check itself are delegated to host-supplied tenancy primitives so the
 * node composition root keeps inheriting `@agentix-e/db-node/auth` (db-stack)
 * and `@agentix-e/db-node/audit` instead of reimplementing them.
 */

import { NovaError } from './errors.ts';
import type { MqsQueuePolicyVerdict } from './policy.ts';
import type { MqsStore } from './store.ts';

export const MQS_QUEUE_TYPE = 'mqs.queue';
export const MQS_SUBSCRIPTION_TYPE = 'mqs.subscription';

export const MQS_QUEUE_OPERATIONS: readonly string[] = Object.freeze([
  'create',
  'describe',
  'send',
  'receive',
  'purge',
  'tag',
  'acl',
  'seek',
  'attributes',
  'delete',
]);

export const MQS_SUBSCRIPTION_OPERATIONS: readonly string[] = Object.freeze([
  'create',
  'describe',
  'receive',
  'ack',
  'seek',
  'filter',
  'snapshot',
  'delete',
]);

export const MQS_QUEUE_ATTRIBUTES: Readonly<Record<string, 'string'>> = Object.freeze({ queue: 'string' });
export const MQS_SUBSCRIPTION_ATTRIBUTES: Readonly<Record<string, 'string'>> = Object.freeze({ topic: 'string' });

export const MQS_ALGORITHMS: readonly string[] = Object.freeze([
  'deny-overrides',
  'permit-overrides',
  'first-applicable',
  'only-one-applicable',
]);

/** Principal assumed when a caller carries no explicit `x-nova-principal`. */
export const MQS_DEFAULT_PRINCIPAL = 'root@platform';

/** Root identities seeded into every tenant's super-admin set. */
export const MQS_ROOT_PRINCIPALS: readonly string[] = Object.freeze(['root', MQS_DEFAULT_PRINCIPAL]);

/** Default and maximum page sizes for the decision audit chain. */
export const MQS_DECISIONS_DEFAULT_LIMIT = 20;
export const MQS_DECISIONS_MAX_LIMIT = 100;

const DECISION_CHAIN_GENESIS = 'sha256:genesis';
const DEFAULT_RESOURCE_ATTRIBUTES: Readonly<Record<string, unknown>> = Object.freeze({
  classification: 'internal',
  region: 'eu',
});
const PRINCIPAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,47}$/;
const RESOURCE_ID_PATTERN = /^[a-z0-9._:-]+$/;

export interface MqsMask {
  readonly property: string;
  readonly unless?: Readonly<Record<string, unknown>>;
}

export interface MqsTenancyBinding {
  readonly type: string;
  readonly effect: 'allow' | 'deny';
  readonly condition?: Readonly<Record<string, unknown>>;
  readonly mask?: readonly MqsMask[];
}

export interface MqsAccessCheckInput {
  readonly principal: string;
  readonly operation: string;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly resourceAttributes: Readonly<Record<string, unknown>>;
  readonly roleOperations: readonly string[];
  readonly bindings: readonly MqsTenancyBinding[];
}

export interface MqsAccessVerdict {
  readonly allowed: boolean;
  readonly code?: string;
  readonly masked: readonly string[];
}

export interface MqsResourceRegistration {
  readonly resourceId: string;
  readonly operations: readonly string[];
  readonly source: string;
  readonly integrity: string;
}

export interface MqsOperationVerdict {
  readonly code: string;
  readonly units: readonly string[];
}

export interface MqsAssignmentItem {
  readonly roleId: string;
  readonly resourceId: string;
  readonly operationSet: readonly string[];
  readonly registered: readonly string[];
  readonly grantorOperations?: readonly string[];
}

export interface MqsAssignmentResult {
  readonly code: string;
  readonly materialized: number;
  readonly units?: readonly string[];
}

/** Host-supplied db-stack primitives the governance plane delegates to. */
export interface MqsAuthzPrimitives {
  readonly operations: readonly string[];
  validateResourceAttributes(resourceType: string, attributes: Readonly<Record<string, unknown>>): void;
  validateBinding(binding: MqsTenancyBinding): void;
  registerResource(registration: MqsResourceRegistration): void;
  judgeOperationSet(
    registered: readonly string[],
    selected: readonly string[],
    options: { readonly contiguous: boolean },
  ): MqsOperationVerdict;
  assignOperationSets(items: readonly MqsAssignmentItem[]): MqsAssignmentResult;
  checkAccess(input: MqsAccessCheckInput): MqsAccessVerdict;
  canonicalize(value: unknown): string;
  digest(preimage: string): string;
}

export interface MqsGovernedResource {
  readonly resourceId: string;
  readonly kind: string;
  readonly operations: readonly string[];
  readonly source: string;
  readonly integrity: string;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
}

export interface MqsRoleBinding {
  readonly roleId: string;
  readonly resourceId: string;
  readonly operationSet: readonly string[];
  readonly effect: 'allow' | 'deny';
  readonly condition?: Readonly<Record<string, unknown>>;
  readonly mask?: readonly MqsMask[];
  readonly createdAt: number;
}

export interface MqsPolicyRule {
  readonly id?: string;
  readonly effect: 'permit' | 'deny' | 'indeterminate';
  readonly subjectMatch?: string;
  readonly actionMatch?: string;
  readonly resourceMatch?: string;
  readonly operation?: string;
  readonly resourceType?: string;
}

export interface MqsGovernancePolicy {
  readonly id: string;
  readonly combining: string;
  readonly rules: readonly MqsPolicyRule[];
}

export interface MqsDecisionEntry {
  readonly seq: number;
  readonly prevDigest: string;
  readonly at: number;
  readonly actor: string;
  readonly operation: string;
  readonly resourceId: string;
  readonly type: string;
  readonly allowed: boolean;
  readonly code: string;
  readonly masked: readonly string[];
  readonly plan: Readonly<Record<string, unknown>>;
  digest: string;
}

export interface MqsGovernanceState {
  readonly resources: MqsGovernedResource[];
  readonly bindings: MqsRoleBinding[];
  policy: MqsGovernancePolicy | null;
  readonly superAdmins: string[];
  readonly decisions: MqsDecisionEntry[];
}

export interface MqsDecisionInput {
  readonly principal: string;
  readonly operation: string;
  readonly resourceId: string;
  readonly resourceType: string;
  readonly resourceAttributes?: Readonly<Record<string, unknown>>;
  readonly resourcePolicy?: MqsQueuePolicyVerdict;
}

export interface MqsDecision {
  readonly allowed: boolean;
  readonly code: string;
  readonly masked: readonly string[];
  readonly plan: Readonly<Record<string, unknown>>;
}

export interface MqsEnforcedDecision extends MqsDecision {
  readonly audit: { readonly seq: number; readonly digest: string };
}

export interface MqsChainReport {
  readonly valid: boolean;
  readonly length: number;
  readonly headDigest: string;
  readonly at?: number;
}

export interface MqsValidationReport {
  readonly codes: readonly string[];
  readonly unknownUnit: readonly string[] | null;
  readonly rangeHole: readonly string[] | null;
  readonly missingUnits: boolean;
  readonly allOrNothing: boolean;
}

export interface MqsGovernanceSummary {
  readonly resources: number;
  readonly bindings: number;
  readonly policyId: string | null;
  readonly chainLength: number;
  readonly chainHead: string;
  readonly chainValid: boolean;
}

export interface MqsDecisionsQuery {
  readonly before?: number;
  readonly after?: number;
  readonly limit?: number;
}

export interface MqsDecisionPage {
  readonly entries: readonly MqsDecisionEntry[];
  readonly limit: number;
  readonly before: number | null;
  readonly after: number | null;
  readonly hasMore: boolean;
  readonly nextBefore: number | null;
  readonly nextAfter: number | null;
}

export interface MqsGovernance {
  resources(tenant: string): readonly MqsGovernedResource[];
  bindings(tenant: string): readonly MqsRoleBinding[];
  superAdmins(tenant: string): readonly string[];
  decisions(tenant: string): readonly MqsDecisionEntry[];
  decisionsPage(tenant: string, query?: MqsDecisionsQuery): MqsDecisionPage;
  operationsForType(kind: string): readonly string[];
  registerResource(tenant: string, input: unknown): MqsGovernedResource;
  ensureResource(tenant: string, kind: string, resourceId: string, attributes: Readonly<Record<string, unknown>>): void;
  unregisterResource(tenant: string, resourceId: string): boolean;
  bindOperations(tenant: string, input: unknown): { readonly code: 'OK'; readonly materialized: number };
  setPolicy(tenant: string, body: unknown): { readonly policy: MqsGovernancePolicy; readonly digest: string };
  policy(tenant: string): MqsGovernancePolicy | null;
  isSuperAdmin(tenant: string, principal: string): boolean;
  setSuperAdmin(tenant: string, body: unknown): readonly string[];
  decide(tenant: string, input: MqsDecisionInput): MqsDecision;
  enforce(tenant: string, input: MqsDecisionInput): MqsEnforcedDecision;
  auditChainValid(tenant: string): MqsChainReport;
  validate(body: unknown): MqsValidationReport;
  summary(tenant: string): MqsGovernanceSummary;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(value: Record<string, unknown>, allowed: readonly string[], what: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new NovaError('E_MQS_BAD_REQUEST', `${what}.${key} is not a supported field`);
    }
  }
}

/** Lowercase-safe reversible encoding of a name into a resource-id segment. */
function resourceSegment(raw: string): string {
  let out = '';
  for (const byte of Buffer.from(raw, 'utf8')) {
    const char = String.fromCharCode(byte);
    if ((char >= 'a' && char <= 'z') || (char >= '0' && char <= '9') || char === '.' || char === '-') {
      out += char;
    } else {
      out += `_${byte.toString(16).padStart(2, '0')}`;
    }
  }
  return out;
}

/** Canonical governed-resource id of a queue in a project. */
export function queueResourceId(project: string, queueName: string): string {
  return `${MQS_QUEUE_TYPE}:${resourceSegment(project)}:${resourceSegment(queueName)}`;
}

/** Canonical governed-resource id of a subscription attached to a queue. */
export function subscriptionResourceId(project: string, queueName: string, subscriptionId: string): string {
  return `${MQS_SUBSCRIPTION_TYPE}:${resourceSegment(project)}:${resourceSegment(queueName)}:${resourceSegment(subscriptionId)}`;
}

function codeOf(error: unknown, fallback: string): string {
  const raw =
    isRecord(error) && typeof error['code'] === 'string'
      ? error['code']
      : error instanceof Error
        ? error.message.split(':')[0]!.trim()
        : '';
  return /^E_[A-Z_]+$/.test(raw) ? raw : fallback;
}

function detailOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function defaultGovernanceState(): MqsGovernanceState {
  return {
    resources: [],
    bindings: [],
    policy: null,
    superAdmins: [...MQS_ROOT_PRINCIPALS],
    decisions: [],
  };
}

function ruleMatches(rule: MqsPolicyRule, input: MqsDecisionInput): boolean {
  if (rule.subjectMatch !== undefined && rule.subjectMatch !== '*' && rule.subjectMatch !== input.principal) {
    return false;
  }
  if (rule.actionMatch !== undefined && rule.actionMatch !== '*' && rule.actionMatch !== input.operation) {
    return false;
  }
  if (rule.resourceMatch !== undefined && rule.resourceMatch !== '*' && rule.resourceMatch !== input.resourceId) {
    return false;
  }
  if (rule.operation !== undefined && rule.operation !== input.operation) return false;
  if (rule.resourceType !== undefined && rule.resourceType !== input.resourceType) return false;
  return true;
}

interface PolicyCombination {
  readonly outcome: 'permit' | 'deny' | 'indeterminate' | 'not-applicable';
  readonly ruleId: string | null;
}

/**
 * Combine the matching rules of a policy with its XACML-style combining
 * algorithm: `deny-overrides` (deny > indeterminate > permit),
 * `permit-overrides` (permit > indeterminate > deny), `first-applicable`
 * (first matching rule in order) and `only-one-applicable` (exactly one
 * matching rule, otherwise indeterminate).
 */
function combinePolicy(policy: MqsGovernancePolicy, input: MqsDecisionInput): PolicyCombination {
  const matched = policy.rules.filter((rule) => ruleMatches(rule, input));
  const ruleIdOf = (rule: MqsPolicyRule): string | null => rule.id ?? null;
  if (policy.combining === 'first-applicable') {
    const first = matched[0];
    return first === undefined
      ? { outcome: 'not-applicable', ruleId: null }
      : { outcome: first.effect, ruleId: ruleIdOf(first) };
  }
  if (policy.combining === 'only-one-applicable') {
    if (matched.length === 0) return { outcome: 'not-applicable', ruleId: null };
    if (matched.length > 1) return { outcome: 'indeterminate', ruleId: null };
    const only = matched[0]!;
    return { outcome: only.effect, ruleId: ruleIdOf(only) };
  }
  const order: readonly MqsPolicyRule['effect'][] =
    policy.combining === 'permit-overrides' ? ['permit', 'indeterminate', 'deny'] : ['deny', 'indeterminate', 'permit'];
  for (const effect of order) {
    const hit = matched.find((rule) => rule.effect === effect);
    if (hit !== undefined) return { outcome: effect, ruleId: ruleIdOf(hit) };
  }
  return { outcome: 'not-applicable', ruleId: null };
}

function parsePolicyRule(raw: unknown, index: number): MqsPolicyRule {
  if (!isRecord(raw)) {
    throw new NovaError('E_INVALID_POLICY', `rules[${index}] must be an object`);
  }
  rejectUnknownKeys(
    raw,
    ['id', 'effect', 'subjectMatch', 'actionMatch', 'resourceMatch', 'operation', 'resourceType'],
    `rules[${index}]`,
  );
  const effect = raw['effect'];
  if (effect !== 'permit' && effect !== 'deny' && effect !== 'indeterminate') {
    throw new NovaError('E_INVALID_EFFECT', `rules[${index}].effect must be permit, deny or indeterminate`);
  }
  const rule: {
    id?: string;
    effect: 'permit' | 'deny' | 'indeterminate';
    subjectMatch?: string;
    actionMatch?: string;
    resourceMatch?: string;
    operation?: string;
    resourceType?: string;
  } = { effect };
  for (const field of ['id', 'subjectMatch', 'actionMatch', 'resourceMatch', 'operation', 'resourceType'] as const) {
    const value = raw[field];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.length === 0) {
      throw new NovaError('E_INVALID_POLICY', `rules[${index}].${field} must be a non-empty string`);
    }
    rule[field] = value;
  }
  return rule;
}

interface PreparedBinding {
  readonly roleId: string;
  readonly resourceId: string;
  readonly operationSet: readonly string[];
  readonly effect: 'allow' | 'deny';
  readonly condition: Readonly<Record<string, unknown>> | undefined;
  readonly mask: readonly MqsMask[] | undefined;
  readonly resource: MqsGovernedResource;
}

function parseMaskList(raw: unknown, path: string): readonly MqsMask[] {
  if (!Array.isArray(raw)) {
    throw new NovaError('E_MQS_BAD_REQUEST', `${path} must be an array`);
  }
  return raw.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new NovaError('E_MQS_BAD_REQUEST', `${path}[${index}] must be an object`);
    }
    rejectUnknownKeys(entry, ['property', 'unless'], `${path}[${index}]`);
    const property = entry['property'];
    if (typeof property !== 'string' || property.length === 0) {
      throw new NovaError('E_MQS_BAD_REQUEST', `${path}[${index}].property must be a non-empty string`);
    }
    const unless = entry['unless'];
    if (unless !== undefined && !isRecord(unless)) {
      throw new NovaError('E_MQS_BAD_REQUEST', `${path}[${index}].unless must be an object`);
    }
    return { property, ...(unless === undefined ? {} : { unless: unless as Readonly<Record<string, unknown>> }) };
  });
}

export function createMqsGovernance(store: MqsStore, primitives: MqsAuthzPrimitives): MqsGovernance {
  const book: Record<string, MqsGovernanceState> = { ...store.governanceStates() };
  const stateOf = (tenant: string): MqsGovernanceState => {
    const existing = book[tenant];
    if (existing !== undefined) return existing;
    const created = defaultGovernanceState();
    book[tenant] = created;
    store.setGovernanceStates(book);
    return created;
  };
  const persist = (): void => {
    store.setGovernanceStates(book);
    store.save();
  };
  const operationsForType = (kind: string): readonly string[] =>
    primitives.operations.filter((operation) => operation.startsWith(`${kind}:`));
  const attributesFor = (state: MqsGovernanceState, resourceId: string): Readonly<Record<string, unknown>> => {
    const resource = state.resources.find((entry) => entry.resourceId === resourceId);
    return { ...DEFAULT_RESOURCE_ATTRIBUTES, ...(resource?.attributes ?? {}) };
  };
  const registerResource = (tenant: string, input: unknown): MqsGovernedResource => {
    const state = stateOf(tenant);
    if (!isRecord(input)) {
      throw new NovaError('E_MQS_BAD_REQUEST', 'resource body must be an object');
    }
    rejectUnknownKeys(input, ['resourceId', 'kind', 'attributes', 'source', 'integrity', 'operations'], 'resource');
    const resourceId = input['resourceId'];
    const kind = input['kind'];
    if (typeof resourceId !== 'string' || resourceId.length === 0) {
      throw new NovaError('E_MQS_BAD_REQUEST', 'resource.resourceId must be a non-empty string');
    }
    if (typeof kind !== 'string' || kind.length === 0) {
      throw new NovaError('E_MQS_BAD_REQUEST', 'resource.kind must be a non-empty string');
    }
    const attributes = input['attributes'] === undefined ? {} : input['attributes'];
    if (!isRecord(attributes)) {
      throw new NovaError('E_MQS_BAD_REQUEST', 'resource.attributes must be an object');
    }
    if (state.resources.some((entry) => entry.resourceId === resourceId)) {
      throw new NovaError('E_ALREADY_REGISTERED', `resource ${resourceId} is already registered`, { resourceId });
    }
    try {
      primitives.validateResourceAttributes(kind, attributes);
    } catch (error) {
      throw new NovaError(codeOf(error, 'E_MQS_BAD_REQUEST'), detailOf(error));
    }
    let operations = operationsForType(kind);
    if (input['operations'] !== undefined) {
      const requested = input['operations'];
      if (!Array.isArray(requested) || requested.some((entry) => typeof entry !== 'string')) {
        throw new NovaError('E_MQS_BAD_REQUEST', 'resource.operations must be an array of strings');
      }
      operations = requested as readonly string[];
    }
    const source = input['source'] === undefined ? 'extension' : input['source'];
    if (source !== 'host' && source !== 'extension') {
      throw new NovaError('E_UNKNOWN_SOURCE', `resource source ${String(source)} is unknown`);
    }
    const integrity = input['integrity'];
    if (integrity !== undefined && (typeof integrity !== 'string' || integrity.length === 0)) {
      throw new NovaError('E_MQS_BAD_REQUEST', 'resource.integrity must be a non-empty string');
    }
    const digest =
      integrity === undefined
        ? primitives.digest(primitives.canonicalize({ resourceId, kind, attributes }))
        : (integrity as string);
    try {
      primitives.registerResource({ resourceId, operations, source, integrity: digest });
    } catch (error) {
      throw new NovaError(codeOf(error, 'E_MQS_BAD_REQUEST'), detailOf(error));
    }
    const resource: MqsGovernedResource = {
      resourceId,
      kind,
      operations: Object.freeze([...operations]),
      source,
      integrity: digest,
      attributes,
      createdAt: store.now(),
    };
    state.resources.push(resource);
    persist();
    return resource;
  };
  const ensureResource = (
    tenant: string,
    kind: string,
    resourceId: string,
    attributes: Readonly<Record<string, unknown>>,
  ): void => {
    const state = stateOf(tenant);
    if (state.resources.some((entry) => entry.resourceId === resourceId)) return;
    registerResource(tenant, { resourceId, kind, attributes, source: 'extension' });
  };
  const unregisterResource = (tenant: string, resourceId: string): boolean => {
    const state = stateOf(tenant);
    const index = state.resources.findIndex((entry) => entry.resourceId === resourceId);
    if (index < 0) return false;
    state.resources.splice(index, 1);
    for (let cursor = state.bindings.length - 1; cursor >= 0; cursor -= 1) {
      if (state.bindings[cursor]!.resourceId === resourceId) state.bindings.splice(cursor, 1);
    }
    persist();
    return true;
  };
  const prepareBinding = (state: MqsGovernanceState, raw: unknown, index: number): PreparedBinding => {
    if (!isRecord(raw)) {
      throw new NovaError('E_MQS_BAD_REQUEST', `items[${index}] must be an object`);
    }
    rejectUnknownKeys(
      raw,
      ['roleId', 'resourceId', 'operationSet', 'effect', 'condition', 'mask', 'grantorOperations'],
      `items[${index}]`,
    );
    const roleId = raw['roleId'];
    if (typeof roleId !== 'string' || !PRINCIPAL_PATTERN.test(roleId)) {
      throw new NovaError('E_MQS_BAD_REQUEST', `items[${index}].roleId must match ${String(PRINCIPAL_PATTERN)}`);
    }
    const resourceId = raw['resourceId'];
    if (typeof resourceId !== 'string' || !RESOURCE_ID_PATTERN.test(resourceId)) {
      throw new NovaError('E_MQS_BAD_REQUEST', `items[${index}].resourceId must match ${String(RESOURCE_ID_PATTERN)}`);
    }
    const resource = state.resources.find((entry) => entry.resourceId === resourceId);
    if (resource === undefined) {
      throw new NovaError('E_RESOURCE_NOT_FOUND', `resource ${resourceId} does not exist`, { resourceId });
    }
    const operationSet = raw['operationSet'];
    if (!Array.isArray(operationSet) || operationSet.some((entry) => typeof entry !== 'string')) {
      throw new NovaError('E_MQS_BAD_REQUEST', `items[${index}].operationSet must be an array of strings`);
    }
    const effect = raw['effect'] === undefined ? 'allow' : raw['effect'];
    if (effect !== 'allow' && effect !== 'deny') {
      throw new NovaError('E_MQS_BAD_REQUEST', `items[${index}].effect must be allow or deny`);
    }
    const condition = raw['condition'];
    if (condition !== undefined && !isRecord(condition)) {
      throw new NovaError('E_MQS_BAD_REQUEST', `items[${index}].condition must be an object`);
    }
    const mask = raw['mask'] === undefined ? undefined : parseMaskList(raw['mask'], `items[${index}].mask`);
    const tenancyBinding: MqsTenancyBinding = {
      type: resource.kind,
      effect,
      ...(condition === undefined ? {} : { condition: condition as Readonly<Record<string, unknown>> }),
      ...(mask === undefined ? {} : { mask }),
    };
    try {
      primitives.validateBinding(tenancyBinding);
    } catch (error) {
      throw new NovaError(codeOf(error, 'E_CONDITION_INVALID'), detailOf(error));
    }
    const verdict = primitives.judgeOperationSet(resource.operations, operationSet as readonly string[], {
      contiguous: false,
    });
    if (verdict.code !== 'OK') {
      throw new NovaError(verdict.code, `operation set rejected: ${verdict.code}`, {
        materialized: 0,
        units: [...verdict.units],
      });
    }
    const grantor = raw['grantorOperations'];
    if (grantor !== undefined && (!Array.isArray(grantor) || grantor.some((entry) => typeof entry !== 'string'))) {
      throw new NovaError('E_MQS_BAD_REQUEST', `items[${index}].grantorOperations must be an array of strings`);
    }
    return {
      roleId,
      resourceId,
      operationSet: operationSet as readonly string[],
      effect,
      condition: condition as Readonly<Record<string, unknown>> | undefined,
      mask,
      resource,
    };
  };
  const bindOperations = (tenant: string, input: unknown): { readonly code: 'OK'; readonly materialized: number } => {
    const state = stateOf(tenant);
    if (!isRecord(input) || !Array.isArray(input['items'])) {
      throw new NovaError('E_MQS_BAD_REQUEST', 'bindings body must carry an items array');
    }
    const rawItems = input['items'] as readonly unknown[];
    const prepared = rawItems.map((raw, index) => ({ raw, binding: prepareBinding(state, raw, index) }));
    try {
      const result = primitives.assignOperationSets(
        prepared.map(({ raw, binding }) => {
          const grantor = isRecord(raw) ? raw['grantorOperations'] : undefined;
          return {
            roleId: binding.roleId,
            resourceId: binding.resourceId,
            operationSet: binding.operationSet,
            registered: binding.resource.operations,
            ...(grantor === undefined ? {} : { grantorOperations: grantor as readonly string[] }),
          };
        }),
      );
      if (result.code !== 'OK') {
        throw new NovaError(result.code, `binding batch rejected: ${result.code}`, {
          materialized: 0,
          ...(result.units === undefined ? {} : { units: [...result.units] }),
        });
      }
    } catch (error) {
      if (error instanceof NovaError) throw error;
      throw new NovaError(codeOf(error, 'E_PARTIAL_FAILURE'), detailOf(error), { materialized: 0 });
    }
    const timestamp = store.now();
    for (const { binding } of prepared) {
      for (let cursor = state.bindings.length - 1; cursor >= 0; cursor -= 1) {
        const existing = state.bindings[cursor]!;
        if (existing.roleId === binding.roleId && existing.resourceId === binding.resourceId) {
          state.bindings.splice(cursor, 1);
        }
      }
      state.bindings.push({
        roleId: binding.roleId,
        resourceId: binding.resourceId,
        operationSet: Object.freeze([...binding.operationSet]),
        effect: binding.effect,
        ...(binding.condition === undefined ? {} : { condition: binding.condition }),
        ...(binding.mask === undefined ? {} : { mask: binding.mask }),
        createdAt: timestamp,
      });
    }
    persist();
    return { code: 'OK', materialized: prepared.length };
  };
  const setPolicy = (
    tenant: string,
    body: unknown,
  ): { readonly policy: MqsGovernancePolicy; readonly digest: string } => {
    const state = stateOf(tenant);
    if (!isRecord(body)) {
      throw new NovaError('E_INVALID_POLICY', 'policy body must be an object');
    }
    rejectUnknownKeys(body, ['id', 'combining', 'rules'], 'policy');
    const combining = body['combining'] === undefined ? 'deny-overrides' : body['combining'];
    if (typeof combining !== 'string' || !MQS_ALGORITHMS.includes(combining)) {
      throw new NovaError('E_INVALID_POLICY', `policy.combining must be one of ${MQS_ALGORITHMS.join(', ')}`);
    }
    const rules = body['rules'];
    if (!Array.isArray(rules)) {
      throw new NovaError('E_INVALID_POLICY', 'policy.rules must be an array');
    }
    const parsedRules = rules.map((rule, index) => parsePolicyRule(rule, index));
    const explicitId = body['id'];
    if (explicitId !== undefined && (typeof explicitId !== 'string' || explicitId.length === 0)) {
      throw new NovaError('E_INVALID_POLICY', 'policy.id must be a non-empty string');
    }
    const draft = { combining, rules: parsedRules };
    const digest = primitives.digest(primitives.canonicalize(draft));
    const policy: MqsGovernancePolicy = {
      id: explicitId === undefined ? `policy-${digest.slice(0, 12)}` : (explicitId as string),
      combining,
      rules: parsedRules,
    };
    state.policy = policy;
    persist();
    return { policy, digest };
  };
  const policyOf = (tenant: string): MqsGovernancePolicy | null => stateOf(tenant).policy;
  const isSuperAdmin = (tenant: string, principal: string): boolean =>
    stateOf(tenant).superAdmins.includes(principal);
  const setSuperAdmin = (tenant: string, body: unknown): readonly string[] => {
    const state = stateOf(tenant);
    if (!isRecord(body)) {
      throw new NovaError('E_MQS_BAD_REQUEST', 'principal body must be an object');
    }
    rejectUnknownKeys(body, ['principal', 'grant'], 'principal');
    const principal = body['principal'];
    if (typeof principal !== 'string' || !PRINCIPAL_PATTERN.test(principal)) {
      throw new NovaError('E_MQS_BAD_REQUEST', `principal.principal must match ${String(PRINCIPAL_PATTERN)}`);
    }
    const grant = body['grant'];
    if (typeof grant !== 'boolean') {
      throw new NovaError('E_MQS_BAD_REQUEST', 'principal.grant must be a boolean');
    }
    const present = state.superAdmins.includes(principal);
    if (grant && !present) state.superAdmins.push(principal);
    if (!grant && present) state.superAdmins.splice(state.superAdmins.indexOf(principal), 1);
    persist();
    return Object.freeze([...state.superAdmins]);
  };
  const decide = (tenant: string, input: MqsDecisionInput): MqsDecision => {
    const state = stateOf(tenant);
    if (isSuperAdmin(tenant, input.principal)) {
      return {
        allowed: true,
        code: 'SUPERADMIN',
        masked: [],
        plan: { roleOperations: ['*'], bindingCount: 0 },
      };
    }
    const policy = state.policy;
    if (policy !== null) {
      const combined = combinePolicy(policy, input);
      if (combined.outcome === 'deny' || combined.outcome === 'indeterminate') {
        return {
          allowed: false,
          code: combined.outcome === 'deny' ? 'E_POLICY_DENY' : 'E_INDETERMINATE_DENY',
          masked: [],
          plan: { policyId: policy.id, ruleId: combined.ruleId },
        };
      }
    }
    const resourcePolicy = input.resourcePolicy;
    if (resourcePolicy !== undefined && resourcePolicy.effect === 'deny') {
      return {
        allowed: false,
        code: 'E_RESOURCE_POLICY_DENY',
        masked: [],
        plan: { resourcePolicy: { effect: resourcePolicy.effect, sid: resourcePolicy.sid } },
      };
    }
    const roleOperations: string[] = [];
    const tenancyBindings: MqsTenancyBinding[] = [];
    for (const binding of state.bindings) {
      if (binding.roleId !== input.principal || binding.resourceId !== input.resourceId) continue;
      roleOperations.push(...binding.operationSet);
      tenancyBindings.push({
        type: input.resourceType,
        effect: binding.effect,
        ...(binding.condition === undefined ? {} : { condition: binding.condition }),
        ...(binding.mask === undefined ? {} : { mask: binding.mask }),
      });
    }
    const verdict = primitives.checkAccess({
      principal: input.principal,
      operation: input.operation,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      resourceAttributes: input.resourceAttributes ?? attributesFor(state, input.resourceId),
      roleOperations,
      bindings: tenancyBindings,
    });
    const plan = {
      roleOperations: [...new Set(roleOperations)],
      bindingCount: tenancyBindings.length,
      ...(resourcePolicy === undefined
        ? {}
        : { resourcePolicy: { effect: resourcePolicy.effect, sid: resourcePolicy.sid } }),
    };
    if (!verdict.allowed && resourcePolicy !== undefined && resourcePolicy.effect === 'allow') {
      return {
        allowed: true,
        code: 'RESOURCE_POLICY_ALLOW',
        masked: [],
        plan,
      };
    }
    return {
      allowed: verdict.allowed,
      code: verdict.code ?? 'OK',
      masked: Object.freeze([...verdict.masked]),
      plan,
    };
  };
  const enforce = (tenant: string, input: MqsDecisionInput): MqsEnforcedDecision => {
    const state = stateOf(tenant);
    const decision = decide(tenant, input);
    const entries = state.decisions;
    const previous = entries[entries.length - 1];
    const prevDigest = previous === undefined ? DECISION_CHAIN_GENESIS : previous.digest;
    const body = {
      seq: entries.length + 1,
      prevDigest,
      at: store.now(),
      actor: input.principal,
      operation: input.operation,
      resourceId: input.resourceId,
      type: input.resourceType,
      allowed: decision.allowed,
      code: decision.code,
      masked: decision.masked,
      plan: decision.plan,
    };
    const entry: MqsDecisionEntry = { ...body, digest: primitives.digest(primitives.canonicalize(body)) };
    entries.push(entry);
    persist();
    return { ...decision, audit: { seq: entry.seq, digest: entry.digest } };
  };
  const auditChainValid = (tenant: string): MqsChainReport => {
    const state = stateOf(tenant);
    let previous = DECISION_CHAIN_GENESIS;
    for (const entry of state.decisions) {
      if (entry.prevDigest !== previous) {
        return { valid: false, length: state.decisions.length, headDigest: previous, at: entry.seq };
      }
      const { digest, ...body } = entry;
      if (primitives.digest(primitives.canonicalize(body)) !== digest) {
        return { valid: false, length: state.decisions.length, headDigest: previous, at: entry.seq };
      }
      previous = digest;
    }
    return { valid: true, length: state.decisions.length, headDigest: previous };
  };
  const decisionsPage = (tenant: string, query: MqsDecisionsQuery = {}): MqsDecisionPage => {
    const state = stateOf(tenant);
    const limit = query.limit === undefined ? MQS_DECISIONS_DEFAULT_LIMIT : query.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > MQS_DECISIONS_MAX_LIMIT) {
      throw new NovaError(
        'E_MQS_BAD_REQUEST',
        `decisions.limit must be an integer between 1 and ${MQS_DECISIONS_MAX_LIMIT}`,
      );
    }
    const before = query.before;
    if (before !== undefined && (!Number.isInteger(before) || before < 1)) {
      throw new NovaError('E_MQS_BAD_REQUEST', 'decisions.before must be a positive integer');
    }
    const after = query.after;
    if (after !== undefined && (!Number.isInteger(after) || after < 0)) {
      throw new NovaError('E_MQS_BAD_REQUEST', 'decisions.after must be a non-negative integer');
    }
    if (after !== undefined && before !== undefined && after >= before) {
      throw new NovaError('E_MQS_BAD_REQUEST', 'decisions.after must be less than decisions.before');
    }
    if (after !== undefined) {
      const bounded = state.decisions.filter(
        (entry) => entry.seq > after && (before === undefined || entry.seq < before),
      );
      const hasMore = bounded.length > limit;
      const entries = bounded.slice(0, limit);
      return {
        entries,
        limit,
        before: before ?? null,
        after,
        hasMore,
        nextBefore: null,
        nextAfter: hasMore ? entries[entries.length - 1]!.seq : null,
      };
    }
    const bounded = before === undefined ? state.decisions : state.decisions.filter((entry) => entry.seq < before);
    const hasMore = bounded.length > limit;
    const entries = bounded.slice(hasMore ? bounded.length - limit : 0);
    return {
      entries,
      limit,
      before: before ?? null,
      after: null,
      hasMore,
      nextBefore: hasMore ? entries[0]!.seq : null,
      nextAfter: null,
    };
  };
  const decisions = (tenant: string): readonly MqsDecisionEntry[] => stateOf(tenant).decisions;
  const validate = (body: unknown): MqsValidationReport => {
    if (!isRecord(body)) {
      throw new NovaError('E_MQS_BAD_REQUEST', 'validate body must be an object');
    }
    rejectUnknownKeys(body, ['kind', 'attributes', 'operations', 'contiguous'], 'validate');
    const kind = body['kind'];
    if (typeof kind !== 'string' || kind.length === 0) {
      throw new NovaError('E_MQS_BAD_REQUEST', 'validate.kind must be a non-empty string');
    }
    const attributes = body['attributes'] === undefined ? {} : body['attributes'];
    if (!isRecord(attributes)) {
      throw new NovaError('E_MQS_BAD_REQUEST', 'validate.attributes must be an object');
    }
    const codes: string[] = [];
    try {
      primitives.validateResourceAttributes(kind, attributes);
    } catch (error) {
      codes.push(codeOf(error, 'E_MQS_BAD_REQUEST'));
    }
    let unknownUnit: readonly string[] | null = null;
    let rangeHole: readonly string[] | null = null;
    let missingUnits = false;
    const operations = body['operations'];
    if (operations !== undefined) {
      if (!Array.isArray(operations) || operations.some((entry) => typeof entry !== 'string')) {
        throw new NovaError('E_MQS_BAD_REQUEST', 'validate.operations must be an array of strings');
      }
      const verdict = primitives.judgeOperationSet(operationsForType(kind), operations as readonly string[], {
        contiguous: body['contiguous'] === true,
      });
      if (verdict.code === 'E_UNKNOWN_UNIT') unknownUnit = Object.freeze([...verdict.units]);
      if (verdict.code === 'E_RANGE_HOLE') rangeHole = Object.freeze([...verdict.units]);
      if (verdict.code === 'E_MISSING_UNITS') missingUnits = true;
      if (verdict.code !== 'OK') codes.push(verdict.code);
    }
    return {
      codes: Object.freeze(codes),
      unknownUnit,
      rangeHole,
      missingUnits,
      allOrNothing: true,
    };
  };
  const summary = (tenant: string): MqsGovernanceSummary => {
    const state = stateOf(tenant);
    const chain = auditChainValid(tenant);
    return {
      resources: state.resources.length,
      bindings: state.bindings.length,
      policyId: state.policy === null ? null : state.policy.id,
      chainLength: state.decisions.length,
      chainHead: chain.headDigest,
      chainValid: chain.valid,
    };
  };
  return {
    resources(tenant) {
      return stateOf(tenant).resources;
    },
    bindings(tenant) {
      return stateOf(tenant).bindings;
    },
    superAdmins(tenant) {
      return stateOf(tenant).superAdmins;
    },
    decisions,
    decisionsPage,
    operationsForType,
    registerResource,
    ensureResource,
    unregisterResource,
    bindOperations,
    setPolicy,
    policy: policyOf,
    isSuperAdmin,
    setSuperAdmin,
    decide,
    enforce,
    auditChainValid,
    validate,
    summary,
  };
}

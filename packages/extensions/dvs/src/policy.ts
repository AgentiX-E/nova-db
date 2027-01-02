import { NovaError } from './errors.ts';
import {
  DVS_TENANT_PATTERN,
  DVS_TENANT_WILDCARD,
  isValidConnectorKind,
  isValidDvsTenantScope,
  parseDvsPullApprovalPolicyFields,
  type ConnectorRegistration,
  type DvsPullApprovalPolicy,
} from './registry.ts';

/** Most policy matrix rules accepted by one node. */
export const MAX_DVS_POLICY_RULES = 64;

const POLICY_RULE_FIELDS = [
  'tenant',
  'kind',
  'pullApproval',
  'pullApprovalQuorum',
  'pullApprovalApprovers',
  'pullApprovalTtlMs',
] as const;

/**
 * One node-level pull approval policy rule. `tenant` and `kind` each accept
 * the wildcard `*`, so a matrix can express per-kind defaults, per-tenant
 * overrides or the global fallback.
 */
export interface DvsPolicyRule {
  readonly tenant: string;
  readonly kind: string;
  readonly pullApproval: DvsPullApprovalPolicy;
  readonly pullApprovalQuorum: number | null;
  readonly pullApprovalApprovers: readonly string[] | null;
  readonly pullApprovalTtlMs: number | null;
}

/** Coordinates of the policy rule that matched one request. */
export interface DvsPolicyRuleRef {
  readonly tenant: string;
  readonly kind: string;
}

/** Effective pull approval policy after composing all applied layers. */
export interface DvsEffectivePullPolicy {
  readonly pullApproval: DvsPullApprovalPolicy;
  readonly pullApprovalQuorum: number | null;
  readonly pullApprovalApprovers: readonly string[] | null;
  readonly pullApprovalTtlMs: number | null;
  /** Most specific rule that matched the connector kind and request tenant. */
  readonly rule: DvsPolicyRuleRef | null;
}

export interface DvsPolicyMatrix {
  readonly rules: readonly DvsPolicyRule[];
  match(kind: string, tenant: string): DvsPolicyRule | null;
  resolve(connector: ConnectorRegistration, tenant: string): DvsEffectivePullPolicy;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function badPolicy(detail: string, field: string): NovaError {
  return new NovaError('E_VIRTUALIZATION_BAD_REQUEST', detail, { field });
}

function policyConflict(connector: ConnectorRegistration, tenant: string, detail: string): NovaError {
  return new NovaError('E_DVS_POLICY_CONFLICT', detail, {
    connectorId: connector.id,
    kind: connector.kind,
    tenant,
  });
}

/** Validate one policy matrix rule. */
export function parseDvsPolicyRule(raw: unknown): DvsPolicyRule {
  if (!isRecord(raw)) throw badPolicy('policy rule must be an object', 'rules');
  for (const key of Object.keys(raw)) {
    if (!(POLICY_RULE_FIELDS as readonly string[]).includes(key)) {
      throw badPolicy(`policy rule field ${key} is not declared`, key);
    }
  }
  const tenant = raw['tenant'];
  if (typeof tenant !== 'string' || !isValidDvsTenantScope(tenant)) {
    throw badPolicy(
      `tenant must be ${DVS_TENANT_WILDCARD} or a tenant name matching ${DVS_TENANT_PATTERN.source}`,
      'tenant',
    );
  }
  const kind = raw['kind'];
  if (typeof kind !== 'string' || (kind !== DVS_TENANT_WILDCARD && !isValidConnectorKind(kind))) {
    throw badPolicy(`kind must be ${DVS_TENANT_WILDCARD}, a builtin kind or an x-* kind`, 'kind');
  }
  return Object.freeze({ tenant, kind, ...parseDvsPullApprovalPolicyFields(raw) });
}

/** Validate the closed policy matrix, rejecting duplicate coordinates. */
export function parseDvsPolicyRules(input: unknown): readonly DvsPolicyRule[] {
  if (input === undefined || input === null) return Object.freeze([]);
  if (!Array.isArray(input)) throw badPolicy('policy matrix must be an array of rules', 'rules');
  if (input.length > MAX_DVS_POLICY_RULES) {
    throw badPolicy(`policy matrix accepts at most ${MAX_DVS_POLICY_RULES} rules`, 'rules');
  }
  const rules: DvsPolicyRule[] = [];
  const seen = new Set<string>();
  for (const raw of input) {
    const rule = parseDvsPolicyRule(raw);
    const key = `${rule.tenant}|${rule.kind}`;
    if (seen.has(key)) {
      throw badPolicy(
        `duplicate policy rule for tenant ${rule.tenant} and kind ${rule.kind}`,
        'rules',
      );
    }
    seen.add(key);
    rules.push(rule);
  }
  return Object.freeze(rules);
}

function intersectApprovers(
  connector: readonly string[] | null,
  rule: readonly string[] | null,
): readonly string[] | null {
  if (connector === null) return rule;
  if (rule === null) return connector;
  const allowed = new Set(rule);
  return Object.freeze(connector.filter((entry) => allowed.has(entry)));
}

function maxOptional(values: readonly (number | null)[]): number | null {
  const present = values.filter((value): value is number => value !== null);
  return present.length === 0 ? null : Math.max(...present);
}

function minOptional(values: readonly (number | null)[]): number | null {
  const present = values.filter((value): value is number => value !== null);
  return present.length === 0 ? null : Math.min(...present);
}

/**
 * Resolve the effective pull approval policy for one connector and request
 * tenant. The most specific rule wins (`(tenant, kind)` over `(tenant, *)`
 * over `(*, kind)` over `(*, *)`). Policy layers only tighten: a requirement
 * from the connector or the matched rule is kept, the largest quorum, the
 * shortest lifetime and the intersection of both approver allowlists apply.
 */
export function resolveDvsPullPolicy(
  connector: ConnectorRegistration,
  tenant: string,
  rule: DvsPolicyRule | null,
): DvsEffectivePullPolicy {
  const ruleRef: DvsPolicyRuleRef | null =
    rule === null ? null : Object.freeze({ tenant: rule.tenant, kind: rule.kind });
  const required = connector.pullApproval === 'required' || rule?.pullApproval === 'required';
  if (!required) {
    return Object.freeze({
      pullApproval: 'none',
      pullApprovalQuorum: null,
      pullApprovalApprovers: null,
      pullApprovalTtlMs: null,
      rule: ruleRef,
    });
  }
  const pullApprovalQuorum = maxOptional([
    connector.pullApprovalQuorum,
    rule === null ? null : rule.pullApprovalQuorum,
  ]);
  const pullApprovalTtlMs = minOptional([
    connector.pullApprovalTtlMs,
    rule === null ? null : rule.pullApprovalTtlMs,
  ]);
  const pullApprovalApprovers = intersectApprovers(
    connector.pullApprovalApprovers,
    rule === null ? null : rule.pullApprovalApprovers,
  );
  if (pullApprovalApprovers !== null && pullApprovalApprovers.length === 0) {
    throw policyConflict(connector, tenant, 'policy approver allowlists do not intersect');
  }
  if (
    pullApprovalQuorum !== null &&
    pullApprovalApprovers !== null &&
    pullApprovalQuorum > pullApprovalApprovers.length
  ) {
    throw policyConflict(
      connector,
      tenant,
      `effective pull approval quorum ${pullApprovalQuorum} exceeds ${pullApprovalApprovers.length} effective approvers`,
    );
  }
  return Object.freeze({
    pullApproval: 'required',
    pullApprovalQuorum,
    pullApprovalApprovers,
    pullApprovalTtlMs,
    rule: ruleRef,
  });
}

/** Build the node-level policy matrix used to resolve effective pull policies. */
export function createDvsPolicyMatrix(input?: unknown): DvsPolicyMatrix {
  const rules = parseDvsPolicyRules(input);
  const index = new Map<string, DvsPolicyRule>();
  for (const rule of rules) {
    index.set(`${rule.tenant}|${rule.kind}`, rule);
  }
  const match = (kind: string, tenant: string): DvsPolicyRule | null => {
    const keys =
      tenant === DVS_TENANT_WILDCARD
        ? [`${DVS_TENANT_WILDCARD}|${kind}`, `${DVS_TENANT_WILDCARD}|${DVS_TENANT_WILDCARD}`]
        : [
            `${tenant}|${kind}`,
            `${tenant}|${DVS_TENANT_WILDCARD}`,
            `${DVS_TENANT_WILDCARD}|${kind}`,
            `${DVS_TENANT_WILDCARD}|${DVS_TENANT_WILDCARD}`,
          ];
    for (const key of keys) {
      const rule = index.get(key);
      if (rule !== undefined) return rule;
    }
    return null;
  };
  return Object.freeze({
    rules,
    match,
    resolve(connector: ConnectorRegistration, tenant: string): DvsEffectivePullPolicy {
      return resolveDvsPullPolicy(connector, tenant, match(connector.kind, tenant));
    },
  });
}

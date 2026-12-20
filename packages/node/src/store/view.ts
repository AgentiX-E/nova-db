import { createHash } from 'node:crypto';
import type { ViewLang } from '@agentix-e/novadb-specs';
import { canonicalJson, isPlainObject } from '../envelope.ts';
import { NovaError } from '../errors.ts';

const NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const FIELD_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const COLUMN_TYPE_PATTERN = /^(?:STRING|INT64|TIMESTAMP|BOOL|FLOAT|FLOAT\[[1-9][0-9]{0,3}\])$/;
const CLOSURE_POLICIES: readonly string[] = ['NONE', 'RDFS', 'OWL_RL'];
const SHAPE_CONSTRAINT_KEYS: readonly string[] = ['path', 'minCount', 'maxCount', 'datatype', 'class'];

/** Languages accepted by POST /views, in contract order. */
export const VIEW_LANGS: readonly ViewLang[] = ['sql', 'cypher', 'ontology', 'shape', 'rules'];

export interface NormalizedView {
  readonly name: string;
  readonly lang: ViewLang;
  readonly declaration: Readonly<Record<string, unknown>>;
  readonly digest: string;
}

function expectPlain(value: unknown, what: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new NovaError('E_VALIDATION_FAILED', `${what} must be an object`);
  }
  return value;
}

function expectKeys(value: Record<string, unknown>, allowed: readonly string[], what: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `${what}.${key} is not a supported field`);
    }
  }
}

function expectName(value: unknown, what: string): string {
  if (typeof value !== 'string' || !NAME_PATTERN.test(value)) {
    throw new NovaError('E_VALIDATION_FAILED', `${what} must match [A-Za-z][A-Za-z0-9_-]{0,63}`);
  }
  return value;
}

function expectText(value: unknown, what: string, maxLength: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new NovaError('E_VALIDATION_FAILED', `${what} must be a non-empty string up to ${maxLength} characters`);
  }
  return value;
}

function expectArray(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new NovaError('E_VALIDATION_FAILED', `${what} must be an array`);
  }
  return value;
}

function expectColumns(value: unknown, what: string): Record<string, string> {
  const raw = expectPlain(value, what);
  const entries = Object.entries(raw);
  if (entries.length === 0) {
    throw new NovaError('E_VALIDATION_FAILED', `${what} must declare at least one column`);
  }
  const out: Record<string, string> = {};
  for (const [field, type] of entries) {
    if (!FIELD_PATTERN.test(field)) {
      throw new NovaError('E_VALIDATION_FAILED', `${what}.${field} is not a valid column name`);
    }
    if (typeof type !== 'string' || !COLUMN_TYPE_PATTERN.test(type)) {
      throw new NovaError('E_VALIDATION_FAILED', `${what}.${field} has an unsupported column type`);
    }
    out[field] = type;
  }
  return out;
}

function normalizeSql(body: Record<string, unknown>): Record<string, unknown> {
  expectKeys(body, ['name', 'lang', 'columns'], 'body');
  return { columns: expectColumns(body.columns, 'body.columns') };
}

function normalizeCypher(body: Record<string, unknown>): Record<string, unknown> {
  expectKeys(body, ['name', 'lang', 'nodes', 'edges'], 'body');
  const rawNodes = expectArray(body.nodes, 'body.nodes');
  if (rawNodes.length === 0) {
    throw new NovaError('E_VALIDATION_FAILED', 'body.nodes must declare at least one node');
  }
  const labels = new Set<string>();
  const nodes = rawNodes.map((raw, index) => {
    const node = expectPlain(raw, `body.nodes[${index}]`);
    expectKeys(node, ['label', 'columns'], `body.nodes[${index}]`);
    const label = expectName(node.label, `body.nodes[${index}].label`);
    if (labels.has(label)) {
      throw new NovaError('E_VALIDATION_FAILED', `body.nodes[${index}].label duplicates ${label}`);
    }
    labels.add(label);
    return { label, columns: expectColumns(node.columns, `body.nodes[${index}].columns`) };
  });
  const rawEdges = body.edges === undefined ? [] : expectArray(body.edges, 'body.edges');
  const edges = rawEdges.map((raw, index) => {
    const edge = expectPlain(raw, `body.edges[${index}]`);
    expectKeys(edge, ['type', 'from', 'to'], `body.edges[${index}]`);
    const type = expectName(edge.type, `body.edges[${index}].type`);
    const from = expectName(edge.from, `body.edges[${index}].from`);
    const to = expectName(edge.to, `body.edges[${index}].to`);
    if (!labels.has(from) || !labels.has(to)) {
      throw new NovaError('E_VALIDATION_FAILED', `body.edges[${index}] must connect declared node labels`);
    }
    return { type, from, to };
  });
  return { nodes, edges };
}

function normalizeOntology(body: Record<string, unknown>): Record<string, unknown> {
  expectKeys(body, ['name', 'lang', 'ruleSetId', 'imports'], 'body');
  const ruleSetId = expectName(body.ruleSetId, 'body.ruleSetId');
  const rawImports = body.imports === undefined ? [] : expectArray(body.imports, 'body.imports');
  if (rawImports.length > 64) {
    throw new NovaError('E_VALIDATION_FAILED', 'body.imports must contain at most 64 entries');
  }
  const imports = rawImports.map((raw, index) => expectText(raw, `body.imports[${index}]`, 512));
  return { ruleSetId, imports };
}

function normalizeShape(body: Record<string, unknown>): Record<string, unknown> {
  expectKeys(body, ['name', 'lang', 'targetClass', 'constraints'], 'body');
  const targetClass = expectText(body.targetClass, 'body.targetClass', 256);
  const rawConstraints = expectArray(body.constraints, 'body.constraints');
  if (rawConstraints.length === 0) {
    throw new NovaError('E_VALIDATION_FAILED', 'body.constraints must declare at least one constraint');
  }
  const constraints = rawConstraints.map((raw, index) => {
    const constraint = expectPlain(raw, `body.constraints[${index}]`);
    expectKeys(constraint, SHAPE_CONSTRAINT_KEYS, `body.constraints[${index}]`);
    const path = expectText(constraint.path, `body.constraints[${index}].path`, 256);
    const out: Record<string, unknown> = { path };
    let predicates = 0;
    for (const field of ['minCount', 'maxCount'] as const) {
      const value = constraint[field];
      if (value !== undefined) {
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
          throw new NovaError('E_VALIDATION_FAILED', `body.constraints[${index}].${field} must be a non-negative integer`);
        }
        out[field] = value;
        predicates += 1;
      }
    }
    for (const field of ['datatype', 'class'] as const) {
      const value = constraint[field];
      if (value !== undefined) {
        out[field] = expectText(value, `body.constraints[${index}].${field}`, 256);
        predicates += 1;
      }
    }
    if (predicates === 0) {
      throw new NovaError('E_VALIDATION_FAILED', `body.constraints[${index}] needs a predicate besides path`);
    }
    return out;
  });
  return { targetClass, constraints };
}

function normalizeRules(body: Record<string, unknown>): Record<string, unknown> {
  expectKeys(body, ['name', 'lang', 'rules', 'closurePolicy'], 'body');
  const rawRules = expectArray(body.rules, 'body.rules');
  if (rawRules.length === 0) {
    throw new NovaError('E_VALIDATION_FAILED', 'body.rules must declare at least one rule');
  }
  const ids = new Set<string>();
  const rules = rawRules.map((raw, index) => {
    const rule = expectPlain(raw, `body.rules[${index}]`);
    expectKeys(rule, ['id', 'body'], `body.rules[${index}]`);
    const id = expectName(rule.id, `body.rules[${index}].id`);
    if (ids.has(id)) {
      throw new NovaError('E_VALIDATION_FAILED', `body.rules[${index}].id duplicates ${id}`);
    }
    ids.add(id);
    return { id, body: expectText(rule.body, `body.rules[${index}].body`, 4096) };
  });
  if (typeof body.closurePolicy !== 'string' || !CLOSURE_POLICIES.includes(body.closurePolicy)) {
    throw new NovaError('E_VALIDATION_FAILED', 'body.closurePolicy must be NONE, RDFS or OWL_RL');
  }
  return { rules, closurePolicy: body.closurePolicy };
}

function normalizeDeclaration(lang: ViewLang, body: Record<string, unknown>): Record<string, unknown> {
  switch (lang) {
    case 'sql':
      return normalizeSql(body);
    case 'cypher':
      return normalizeCypher(body);
    case 'ontology':
      return normalizeOntology(body);
    case 'shape':
      return normalizeShape(body);
    case 'rules':
      return normalizeRules(body);
  }
}

/**
 * Validate and normalize a view registration body. The name is immutable and
 * the digest covers the name, language and normalized declaration.
 */
export function normalizeView(body: unknown): NormalizedView {
  if (!isPlainObject(body)) {
    throw new NovaError('E_VALIDATION_FAILED', 'request body must be an object');
  }
  const rawLang = body.lang;
  if (typeof rawLang !== 'string' || !VIEW_LANGS.includes(rawLang as ViewLang)) {
    throw new NovaError('E_VALIDATION_FAILED', 'lang must be one of sql, cypher, ontology, shape, rules');
  }
  const lang = rawLang as ViewLang;
  const name = expectName(body.name, 'name');
  const declaration = normalizeDeclaration(lang, body);
  const digest = createHash('sha256')
    .update(canonicalJson({ name, lang, declaration }))
    .digest('hex');
  return { name, lang, declaration, digest };
}

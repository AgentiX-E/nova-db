import { createHash } from 'node:crypto';
import type {
  JsonValue,
  ViewAcl,
  ViewAction,
  ViewDescriptor,
  WorkbenchContract,
} from '@agentix-e/novadb-specs';
import { canonicalJson, isPlainObject } from './support/primitives.ts';
import { NovaError } from './errors.ts';

/** Contract advertised by every view descriptor produced or accepted by Workbench. */
export const WORKBENCH_VIEW_CONTRACT: WorkbenchContract = Object.freeze({
  name: 'novadb.workbench.view',
  major: 1,
  minor: 0,
});

/** Closed set of AG-UI core events; extension events use `Namespace.VERB`. */
export const AGUI_CORE_EVENTS: readonly string[] = Object.freeze([
  'RUN_STARTED',
  'RUN_FINISHED',
  'RUN_ERROR',
  'STEP_STARTED',
  'STEP_FINISHED',
  'TOOL_CALL_START',
  'TOOL_CALL_ARGS',
  'TOOL_CALL_END',
  'TOOL_CALL_RESULT',
  'STATE_SNAPSHOT',
  'STATE_DELTA',
  'CUSTOM',
  'TEXT_MESSAGE_START',
  'TEXT_MESSAGE_CONTENT',
  'TEXT_MESSAGE_END',
]);

/** Backend-state field names that must never appear anywhere inside a payload. */
export const FORBIDDEN_PAYLOAD_KEYS: readonly string[] = Object.freeze([
  'closureEpoch',
  'axiom',
  'digest',
  'logWrites',
]);

const TOP_LEVEL_KEYS = new Set(['viewId', 'kind', 'title', 'payload', 'actions', 'contract', 'acl']);
const ACTION_KEYS = new Set(['id', 'label', 'emits', 'payloadSchema', 'description']);
const ACL_KEYS = new Set(['fieldRoles', 'rowScope']);
const CONTRACT_KEYS = new Set(['name', 'major', 'minor']);
const VIEW_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const KIND_PATTERN = /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9-]*)+$/;
const ACTION_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

/** Whether a string is a namespaced `namespace.name` view kind. */
export function isWorkbenchKind(value: unknown): value is string {
  return typeof value === 'string' && KIND_PATTERN.test(value);
}

/** Whether a string names a core AG-UI event. */
export function isCoreAgUiEvent(value: string): boolean {
  return AGUI_CORE_EVENTS.includes(value);
}

function rejectUnknownKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  code: 'E_BAD_DESCRIPTOR' | 'E_UNSUPPORTED_ACTION' | 'E_ACL_BAD_SHAPE' | 'E_CONTRACT_MAJOR_MALFORMED',
  what: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new NovaError(code, `${what} field ${key} is not allowed`, { field: key });
    }
  }
}

function validatePayloadValue(value: unknown, path: string): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new NovaError('E_BAD_DESCRIPTOR', `payload value at ${path} must be a finite number`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      validatePayloadValue(item, `${path}[${index}]`);
    });
    return;
  }
  if (!isPlainObject(value)) {
    throw new NovaError('E_BAD_DESCRIPTOR', `payload value at ${path} is not JSON data`);
  }
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_PAYLOAD_KEYS.includes(key)) {
      throw new NovaError('E_BAD_DESCRIPTOR', `payload field ${key} is a backend field name`, { field: key });
    }
    validatePayloadValue(child, `${path}.${key}`);
  }
}

/** Collect every object key appearing anywhere inside a JSON payload. */
export function collectPayloadFields(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectPayloadFields(item, out);
    return out;
  }
  if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      out.add(key);
      collectPayloadFields(child, out);
    }
  }
  return out;
}

function validateRoleList(raw: unknown, what: string): readonly string[] {
  if (!Array.isArray(raw) || raw.some((entry) => typeof entry !== 'string' || entry.length === 0)) {
    throw new NovaError('E_ACL_BAD_SHAPE', `${what} must be an array of non-empty role names`);
  }
  return [...(raw as string[])];
}

function validateAcl(raw: unknown, fields: ReadonlySet<string>): ViewAcl {
  if (!isPlainObject(raw)) throw new NovaError('E_ACL_BAD_SHAPE', 'acl must be an object');
  rejectUnknownKeys(raw, ACL_KEYS, 'E_ACL_BAD_SHAPE', 'acl');
  const acl: {
    fieldRoles?: Readonly<Record<string, readonly string[]>>;
    rowScope?: { readonly column: string; readonly groups: Readonly<Record<string, readonly string[]>> };
  } = {};
  if (raw.fieldRoles !== undefined) {
    if (!isPlainObject(raw.fieldRoles)) {
      throw new NovaError('E_ACL_BAD_SHAPE', 'acl.fieldRoles must be an object');
    }
    const fieldRoles: Record<string, readonly string[]> = {};
    for (const [field, roles] of Object.entries(raw.fieldRoles)) {
      if (!fields.has(field)) {
        throw new NovaError('E_ACL_UNKNOWN_FIELD', `acl.fieldRoles references unknown field ${field}`, { field });
      }
      fieldRoles[field] = validateRoleList(roles, `acl.fieldRoles.${field}`);
    }
    acl.fieldRoles = fieldRoles;
  }
  if (raw.rowScope !== undefined) {
    if (!isPlainObject(raw.rowScope)) {
      throw new NovaError('E_ACL_BAD_SHAPE', 'acl.rowScope must be an object');
    }
    rejectUnknownKeys(raw.rowScope, new Set(['column', 'groups']), 'E_ACL_BAD_SHAPE', 'acl.rowScope');
    const column = raw.rowScope.column;
    if (typeof column !== 'string' || !fields.has(column)) {
      throw new NovaError('E_ACL_UNKNOWN_FIELD', `acl.rowScope.column references unknown field ${String(column)}`);
    }
    if (!isPlainObject(raw.rowScope.groups)) {
      throw new NovaError('E_ACL_BAD_SHAPE', 'acl.rowScope.groups must be an object');
    }
    const groups: Record<string, readonly string[]> = {};
    for (const [role, values] of Object.entries(raw.rowScope.groups)) {
      groups[role] = validateRoleList(values, `acl.rowScope.groups.${role}`);
    }
    acl.rowScope = { column, groups };
  }
  return acl;
}

function validateActions(raw: unknown): readonly ViewAction[] {
  if (!Array.isArray(raw)) throw new NovaError('E_UNSUPPORTED_ACTION', 'actions must be an array');
  return raw.map((entry, index) => {
    if (!isPlainObject(entry)) {
      throw new NovaError('E_UNSUPPORTED_ACTION', `actions[${index}] must be an object`);
    }
    rejectUnknownKeys(entry, ACTION_KEYS, 'E_UNSUPPORTED_ACTION', `actions[${index}]`);
    const id = entry.id;
    const label = entry.label;
    const emits = entry.emits;
    if (typeof id !== 'string' || !ACTION_ID_PATTERN.test(id)) {
      throw new NovaError('E_UNSUPPORTED_ACTION', `actions[${index}].id is malformed`);
    }
    if (typeof label !== 'string' || label.length === 0) {
      throw new NovaError('E_UNSUPPORTED_ACTION', `actions[${index}].label must be a non-empty string`);
    }
    if (typeof emits !== 'string' || !isCoreAgUiEvent(emits)) {
      throw new NovaError('E_UNSUPPORTED_ACTION', `actions[${index}].emits must be a core AG-UI event`, {
        emits,
      });
    }
    let payloadSchema: Readonly<Record<string, string>> | undefined;
    if (entry.payloadSchema !== undefined) {
      if (!isPlainObject(entry.payloadSchema) || Object.values(entry.payloadSchema).some((v) => typeof v !== 'string')) {
        throw new NovaError('E_UNSUPPORTED_ACTION', `actions[${index}].payloadSchema must map fields to type names`);
      }
      payloadSchema = { ...(entry.payloadSchema as Record<string, string>) };
    }
    if (entry.description !== undefined && typeof entry.description !== 'string') {
      throw new NovaError('E_UNSUPPORTED_ACTION', `actions[${index}].description must be a string`);
    }
    return {
      id,
      label,
      emits,
      ...(payloadSchema === undefined ? {} : { payloadSchema }),
      ...(entry.description === undefined ? {} : { description: entry.description }),
    };
  });
}

function validateContract(raw: unknown): WorkbenchContract {
  if (!isPlainObject(raw)) {
    throw new NovaError('E_CONTRACT_MAJOR_MALFORMED', 'contract must be an object');
  }
  rejectUnknownKeys(raw, CONTRACT_KEYS, 'E_CONTRACT_MAJOR_MALFORMED', 'contract');
  if (typeof raw.name !== 'string' || raw.name.length === 0) {
    throw new NovaError('E_CONTRACT_MAJOR_MALFORMED', 'contract.name must be a non-empty string');
  }
  if (typeof raw.major !== 'number' || !Number.isInteger(raw.major) || raw.major < 1) {
    throw new NovaError('E_CONTRACT_MAJOR_MALFORMED', 'contract.major must be a positive integer');
  }
  if (typeof raw.minor !== 'number' || !Number.isInteger(raw.minor) || raw.minor < 0) {
    throw new NovaError('E_CONTRACT_MAJOR_MALFORMED', 'contract.minor must be a non-negative integer');
  }
  return { name: raw.name, major: raw.major, minor: raw.minor };
}

/** Derive a stable view id from the view's facts. */
export function deriveViewId(
  kind: string,
  payload: Readonly<Record<string, JsonValue>>,
  title?: string,
): string {
  const facts = { kind, payload, ...(title === undefined ? {} : { title }) };
  const digest = createHash('sha256').update(canonicalJson(facts)).digest('hex').slice(0, 12);
  return `view-${kind.replaceAll('.', '-')}-${digest}`;
}

export interface ValidatedView {
  readonly view: ViewDescriptor;
  readonly contractInferred: boolean;
}

/**
 * Validate and normalise an untrusted descriptor. Top-level keys are a closed
 * set, payloads reject backend field names at any depth, and a missing contract
 * defaults to major 1 with `contractInferred` reported.
 */
export function validateViewDescriptor(input: unknown): ValidatedView {
  if (!isPlainObject(input)) {
    throw new NovaError('E_BAD_DESCRIPTOR', 'view descriptor must be a JSON object');
  }
  rejectUnknownKeys(input, TOP_LEVEL_KEYS, 'E_BAD_DESCRIPTOR', 'descriptor');
  const kind = input.kind;
  if (!isWorkbenchKind(kind)) {
    throw new NovaError('E_BAD_KIND', 'kind must be a dotted namespace.name identifier');
  }
  const payload = input.payload;
  if (!isPlainObject(payload)) {
    throw new NovaError('E_BAD_DESCRIPTOR', 'payload must be a JSON object');
  }
  validatePayloadValue(payload, 'payload');
  const title = input.title;
  if (title !== undefined) {
    if (typeof title !== 'string' || title.length === 0 || title.length > 200) {
      throw new NovaError('E_BAD_DESCRIPTOR', 'title must be a non-empty string of at most 200 characters');
    }
  }
  let viewId: string;
  if (input.viewId !== undefined) {
    if (typeof input.viewId !== 'string' || !VIEW_ID_PATTERN.test(input.viewId)) {
      throw new NovaError('E_BAD_DESCRIPTOR', 'viewId is malformed');
    }
    viewId = input.viewId;
  } else {
    viewId = deriveViewId(kind, payload as Readonly<Record<string, JsonValue>>, title);
  }
  const contractInferred = input.contract === undefined;
  const contract = contractInferred ? { ...WORKBENCH_VIEW_CONTRACT } : validateContract(input.contract);
  const actions = input.actions === undefined ? undefined : validateActions(input.actions);
  const acl = input.acl === undefined ? undefined : validateAcl(input.acl, collectPayloadFields(payload));
  const view: ViewDescriptor = {
    viewId,
    kind,
    ...(title === undefined ? {} : { title }),
    payload: payload as Readonly<Record<string, JsonValue>>,
    ...(actions === undefined ? {} : { actions }),
    ...(contractInferred ? {} : { contract }),
    ...(acl === undefined ? {} : { acl }),
  };
  return { view, contractInferred };
}

import type { JsonValue, ViewDescriptor } from '@agentix-e/novadb-specs';
import { isPlainObject } from '../envelope.ts';

export interface RedactionReport {
  readonly fields: readonly string[];
  readonly rowsRemoved: number;
}

function stripFields(value: JsonValue, forbidden: ReadonlySet<string>): JsonValue {
  if (Array.isArray(value)) return value.map((item) => stripFields(item, forbidden));
  if (isPlainObject(value)) {
    const out: Record<string, JsonValue> = {};
    for (const [key, child] of Object.entries(value)) {
      if (forbidden.has(key)) continue;
      out[key] = stripFields(child as JsonValue, forbidden);
    }
    return out;
  }
  return value;
}

/**
 * Enforce a descriptor's `acl` at the exit of the view layer. Restricted fields
 * are removed recursively and row-scoped rows are filtered fail-closed; the ACL
 * itself is never returned to the caller.
 */
export function applyViewAcl(
  view: ViewDescriptor,
  roles: readonly string[],
): { readonly view: ViewDescriptor; readonly redactions: RedactionReport } {
  const acl = view.acl;
  if (acl === undefined) {
    return { view, redactions: { fields: [], rowsRemoved: 0 } };
  }
  const roleSet = new Set(roles);
  const hiddenFields = new Set<string>();
  if (acl.fieldRoles !== undefined) {
    for (const [field, allowed] of Object.entries(acl.fieldRoles)) {
      if (!allowed.some((role) => roleSet.has(role))) hiddenFields.add(field);
    }
  }
  let payload = view.payload;
  if (hiddenFields.size > 0) {
    payload = stripFields(payload as JsonValue, hiddenFields) as Readonly<Record<string, JsonValue>>;
  }
  let rowsRemoved = 0;
  const rowScope = acl.rowScope;
  if (rowScope !== undefined && Array.isArray(payload.rows)) {
    const allowedValues = new Set<string>();
    for (const role of roles) {
      for (const value of rowScope.groups[role] ?? []) allowedValues.add(value);
    }
    const kept = payload.rows.filter((row) => {
      if (!isPlainObject(row)) return false;
      const value = row[rowScope.column];
      return typeof value === 'string' && allowedValues.has(value);
    });
    rowsRemoved = payload.rows.length - kept.length;
    payload = { ...payload, rows: kept };
  }
  const { acl: _dropped, ...rest } = view;
  return {
    view: { ...rest, payload },
    redactions: { fields: [...hiddenFields].sort(), rowsRemoved },
  };
}

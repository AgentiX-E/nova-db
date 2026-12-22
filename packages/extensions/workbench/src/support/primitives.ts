/**
 * Shared runtime primitives for the extension packages. They mirror the core
 * envelope helpers so the extension has no import edge back to the node package.
 */

export { canonicalJson } from '@agentix-e/db-node/audit';

/** True for plain JSON objects (non-null, non-array, prototype-less or Object). */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as object | null;
  return proto === Object.prototype || proto === null;
}

import type { JsonValue, ViewDescriptor, WindowRequest, WindowSpec } from '@agentix-e/novadb-specs';
import { NovaError } from '../errors.ts';

const DIGITS = /^[0-9]+$/;

function parseNonNegativeInteger(raw: string, code: 'E_WINDOW_OUT_OF_RANGE' | 'E_WINDOW_LIMIT_INVALID', name: string): number {
  if (!DIGITS.test(raw)) {
    throw new NovaError(code, `${name} must be a non-negative integer`, { [name]: raw });
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new NovaError(code, `${name} exceeds the supported integer range`, { [name]: raw });
  }
  return value;
}

/**
 * Parse window query parameters (`field`, `cursor`, `limit`). Returns undefined
 * when none is present so the plain view read path stays unchanged.
 */
export function parseWindowQuery(read: (name: string) => string | null): WindowRequest | undefined {
  const field = read('field');
  const cursorRaw = read('cursor');
  const limitRaw = read('limit');
  if (field === null && cursorRaw === null && limitRaw === null) return undefined;
  if (field === null || field.length === 0) {
    throw new NovaError('E_WINDOW_FIELD_MISSING', 'window pagination requires a field name');
  }
  const cursor = cursorRaw === null ? undefined : parseNonNegativeInteger(cursorRaw, 'E_WINDOW_OUT_OF_RANGE', 'cursor');
  let limit: number | undefined;
  if (limitRaw !== null) {
    limit = parseNonNegativeInteger(limitRaw, 'E_WINDOW_LIMIT_INVALID', 'limit');
    if (limit <= 0) {
      throw new NovaError('E_WINDOW_LIMIT_INVALID', 'limit must be a positive integer', { limit: limitRaw });
    }
  }
  return {
    field,
    ...(cursor === undefined ? {} : { cursor }),
    ...(limit === undefined ? {} : { limit }),
  };
}

/**
 * Slice one payload array field without reordering it and report the window
 * metadata. Traversing every page covers the full array exactly once.
 */
export function paginateView(
  view: ViewDescriptor,
  request: WindowRequest,
): { readonly view: ViewDescriptor; readonly window: WindowSpec } {
  if (!(request.field in view.payload)) {
    throw new NovaError('E_WINDOW_FIELD_MISSING', `payload has no field ${request.field}`, {
      field: request.field,
    });
  }
  const raw = view.payload[request.field];
  if (!Array.isArray(raw)) {
    throw new NovaError('E_WINDOW_NOT_ARRAY', `payload field ${request.field} is not an array`, {
      field: request.field,
    });
  }
  const total = raw.length;
  const cursor = request.cursor ?? 0;
  if (!Number.isInteger(cursor) || cursor < 0 || cursor > total) {
    throw new NovaError('E_WINDOW_OUT_OF_RANGE', `cursor ${cursor} is outside the collection of ${total}`, {
      cursor,
      total,
    });
  }
  const limit = request.limit ?? total;
  if (request.limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) {
    throw new NovaError('E_WINDOW_LIMIT_INVALID', 'limit must be a positive integer', { limit });
  }
  const end = Math.min(total, cursor + limit);
  const nextCursor = end < total ? end : null;
  return {
    view: {
      ...view,
      payload: { ...view.payload, [request.field]: raw.slice(cursor, end) as JsonValue[] },
    },
    window: { cursor, limit, total, nextCursor },
  };
}

import type { DataSort, DataSortRequest } from '@agentix-e/novadb-specs';
import { NovaError } from './errors.ts';

/** One cached result row; values are already validated JSON data. */
export type SortableRow = Readonly<Record<string, unknown>>;

function describeValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function comparePresent(left: unknown, right: unknown): number {
  if (typeof left === 'number' && typeof right === 'number') {
    return left < right ? -1 : left > right ? 1 : 0;
  }
  const leftText = describeValue(left);
  const rightText = describeValue(right);
  return leftText < rightText ? -1 : leftText > rightText ? 1 : 0;
}

/**
 * Parse the `sort` and `order` query parameters of a data read. Returns
 * undefined when neither is present so the plain data path stays unchanged.
 */
export function parseDataSortQuery(read: (name: string) => string | null): DataSort | undefined {
  const column = read('sort');
  const orderRaw = read('order');
  if (column === null && orderRaw === null) return undefined;
  if (column === null || column.length === 0) {
    throw new NovaError('E_DATA_SORT_MALFORMED', 'order requires a non-empty sort column');
  }
  if (orderRaw !== null && orderRaw !== 'asc' && orderRaw !== 'desc') {
    throw new NovaError('E_DATA_SORT_MALFORMED', "order must be 'asc' or 'desc'", { order: orderRaw });
  }
  return { column, order: orderRaw === null ? 'asc' : orderRaw };
}

/** Validate a sort request against the result columns and resolve its direction. */
export function resolveDataSort(columns: readonly string[], request: DataSortRequest): DataSort {
  const order = request.order ?? 'asc';
  if (order !== 'asc' && order !== 'desc') {
    throw new NovaError('E_DATA_SORT_MALFORMED', "order must be 'asc' or 'desc'", { order });
  }
  if (!columns.includes(request.column)) {
    throw new NovaError(
      'E_DATA_SORT_UNKNOWN_COLUMN',
      `column ${request.column} is not part of the result set`,
      { column: request.column },
    );
  }
  return { column: request.column, order };
}

/**
 * Order rows deterministically the way the browser table orders them: numbers
 * compare numerically, everything else compares by its textual form, missing
 * values always sit last, and ties keep their original relative order.
 */
export function sortRows<T extends SortableRow>(rows: readonly T[], sort: DataSort): T[] {
  const sign = sort.order === 'desc' ? -1 : 1;
  return rows
    .map((row, index) => ({ row, index }))
    .sort((left, right) => {
      const a = left.row[sort.column];
      const b = right.row[sort.column];
      const aMissing = a === null || a === undefined;
      const bMissing = b === null || b === undefined;
      if (aMissing || bMissing) {
        if (aMissing === bMissing) return left.index - right.index;
        return aMissing ? 1 : -1;
      }
      const compared = comparePresent(a, b) * sign;
      return compared === 0 ? left.index - right.index : compared;
    })
    .map((entry) => entry.row);
}

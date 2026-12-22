import type { GroundingDocument, GroundingTableDefinition } from './model.ts';

/** Closed set of drift kinds detected between bindings, vocabulary and catalog. */
export const DRIFT_KINDS = [
  'column-missing',
  'unknown-table',
  'unbound-property',
  'unbound-column',
] as const;
/** One kind of mapping drift. */
export type DriftKind = (typeof DRIFT_KINDS)[number];

/** One drift item; the calibration loop either repairs it or suspends it. */
export interface DriftItem {
  readonly kind: DriftKind;
  readonly subject: string | null;
  readonly table: string | null;
  readonly column: string | null;
}

const KIND_ORDER: Readonly<Record<DriftKind, number>> = {
  'column-missing': 0,
  'unknown-table': 1,
  'unbound-property': 2,
  'unbound-column': 3,
};

function bindKey(table: string, column: string): string {
  return `${table}\u0000${column}`;
}

function compareText(left: string | null, right: string | null): number {
  const a = left ?? '';
  const b = right ?? '';
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Detect drift between the committed bindings and the current catalog. The
 * result is deterministic and sorted; an empty list means the mapping and the
 * catalog are converged. `column-missing` and `unknown-table` cover logical
 * properties pointing at absent physical objects, `unbound-property` covers
 * properties without a physical binding and `unbound-column` covers catalog
 * columns no logical property binds.
 */
export function detectDrift(
  document: GroundingDocument,
  catalog: readonly GroundingTableDefinition[],
): readonly DriftItem[] {
  const tablesByName = new Map(catalog.map((table) => [table.name, table] as const));
  const bound = new Set<string>();
  const items: DriftItem[] = [];
  for (const term of document.terms) {
    if (term.table === null || term.column === null) {
      if (term.kind === 'property') {
        items.push({
          kind: 'unbound-property',
          subject: term.iri,
          table: null,
          column: null,
        });
      }
      continue;
    }
    bound.add(bindKey(term.table, term.column));
    const table = tablesByName.get(term.table);
    if (table === undefined) {
      items.push({
        kind: 'unknown-table',
        subject: term.iri,
        table: term.table,
        column: term.column,
      });
      continue;
    }
    if (!table.columns.some((column) => column.name === term.column)) {
      items.push({
        kind: 'column-missing',
        subject: term.iri,
        table: term.table,
        column: term.column,
      });
    }
  }
  for (const table of catalog) {
    for (const column of table.columns) {
      if (!bound.has(bindKey(table.name, column.name))) {
        items.push({
          kind: 'unbound-column',
          subject: null,
          table: table.name,
          column: column.name,
        });
      }
    }
  }
  items.sort((left, right) => {
    if (left.kind !== right.kind) return KIND_ORDER[left.kind] - KIND_ORDER[right.kind];
    return (
      compareText(left.subject, right.subject) ||
      compareText(left.table, right.table) ||
      compareText(left.column, right.column)
    );
  });
  return items;
}

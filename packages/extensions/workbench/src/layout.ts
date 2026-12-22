import { createHash } from 'node:crypto';
import type { JsonValue, ViewDescriptor } from '@agentix-e/novadb-specs';
import { canonicalJson, isPlainObject } from './support/primitives.ts';
import { NovaError } from './errors.ts';
import { WORKBENCH_VIEW_CONTRACT } from './descriptor.ts';

/** Reserved kind whose payload carries composed panels instead of a new top-level key. */
export const LAYOUT_KIND = 'workbench.layout';

const REQUEST_KEYS = new Set(['views']);
const PANEL_KEYS = new Set(['viewId', 'region', 'weight']);
const REGION_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** Whether a descriptor is a composed layout view. */
export function isLayoutView(view: ViewDescriptor): boolean {
  return view.kind === LAYOUT_KIND;
}

function regionRank(region: string): number {
  if (region === 'main') return 0;
  if (region === 'side') return 1;
  return 2;
}

function comparePanels(
  left: { readonly region: string; readonly order: number },
  right: { readonly region: string; readonly order: number },
): number {
  const rank = regionRank(left.region) - regionRank(right.region);
  if (rank !== 0) return rank;
  if (left.region < right.region) return -1;
  if (left.region > right.region) return 1;
  return left.order - right.order;
}

/**
 * Compose existing views into a `workbench.layout` descriptor. Panels are
 * ordered deterministically (`main`, then `side`, then other regions by name),
 * nesting is refused, and the view id derives from the composed content.
 */
export function buildLayoutView(
  body: unknown,
  resolve: (viewId: string) => ViewDescriptor | undefined,
): ViewDescriptor {
  if (!isPlainObject(body)) throw new NovaError('E_VIEW_BAD_INPUT', 'layout body must be an object');
  for (const key of Object.keys(body)) {
    if (!REQUEST_KEYS.has(key)) {
      throw new NovaError('E_VIEW_BAD_INPUT', `layout field ${key} is not supported`, { field: key });
    }
  }
  const views = body.views;
  if (!Array.isArray(views)) throw new NovaError('E_LAYOUT_BAD_PANEL', 'layout views must be an array');
  if (views.length === 0) throw new NovaError('E_LAYOUT_EMPTY', 'layout needs at least one panel');
  const panels: {
    readonly region: string;
    readonly weight: number;
    readonly order: number;
    readonly view: ViewDescriptor;
  }[] = [];
  views.forEach((entry, index) => {
    if (!isPlainObject(entry)) {
      throw new NovaError('E_LAYOUT_BAD_PANEL', `layout panel ${index} must be an object`, { index });
    }
    for (const key of Object.keys(entry)) {
      if (!PANEL_KEYS.has(key)) {
        throw new NovaError('E_LAYOUT_BAD_PANEL', `layout panel ${index} field ${key} is not supported`, {
          index,
          field: key,
        });
      }
    }
    const viewId = entry.viewId;
    const region = entry.region;
    const weight = entry.weight === undefined ? 1 : entry.weight;
    if (typeof viewId !== 'string' || viewId.length === 0) {
      throw new NovaError('E_LAYOUT_BAD_PANEL', `layout panel ${index} requires a viewId`, { index });
    }
    if (typeof region !== 'string' || !REGION_PATTERN.test(region)) {
      throw new NovaError('E_LAYOUT_BAD_PANEL', `layout panel ${index} requires a lowercase region`, { index });
    }
    if (typeof weight !== 'number' || !Number.isInteger(weight) || weight <= 0) {
      throw new NovaError('E_LAYOUT_BAD_PANEL', `layout panel ${index} weight must be a positive integer`, {
        index,
      });
    }
    const view = resolve(viewId);
    if (view === undefined) {
      throw new NovaError('E_VIEW_NOT_FOUND', `view ${viewId} does not exist`, { viewId });
    }
    if (isLayoutView(view)) {
      throw new NovaError('E_LAYOUT_NESTED', `layout panel ${index} embeds layout ${viewId}`, {
        index,
        viewId,
      });
    }
    panels.push({ region, weight, order: index, view });
  });
  panels.sort(comparePanels);
  const payload = {
    panels: panels.map((panel) => ({
      region: panel.region,
      weight: panel.weight,
      view: panel.view as unknown as JsonValue,
    })),
  };
  const digest = createHash('sha256').update(canonicalJson(payload as unknown as JsonValue)).digest('hex');
  return {
    viewId: `view-layout-2-${digest.slice(0, 12)}`,
    kind: LAYOUT_KIND,
    payload,
    contract: { ...WORKBENCH_VIEW_CONTRACT },
  };
}

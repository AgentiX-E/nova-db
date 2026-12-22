import type { ActionDispatchEvent, JsonValue } from '@agentix-e/novadb-specs';
import { isPlainObject } from './support/primitives.ts';
import { NovaError } from './errors.ts';

const ACTION_REQUEST_KEYS = new Set(['viewId', 'actionId', 'payload']);
const ONTOLOGY_REVIEW_ACTIONS: readonly string[] = ['approve', 'reject', 'edit'];

/** Parsed `POST /workbench/actions` body; the payload defaults to an empty object. */
export interface ParsedActionRequest {
  readonly viewId: string;
  readonly actionId: string;
  readonly payload: JsonValue;
}

/** Validate the closed request shape for action dispatch. */
export function parseActionRequest(body: unknown): ParsedActionRequest {
  if (!isPlainObject(body)) throw new NovaError('E_VIEW_BAD_INPUT', 'action body must be an object');
  for (const key of Object.keys(body)) {
    if (!ACTION_REQUEST_KEYS.has(key)) {
      throw new NovaError('E_VIEW_BAD_INPUT', `action field ${key} is not supported`, { field: key });
    }
  }
  const viewId = body.viewId;
  if (typeof viewId !== 'string' || viewId.length === 0) {
    throw new NovaError('E_VIEW_BAD_INPUT', 'viewId must be a non-empty string');
  }
  const actionId = body.actionId;
  if (typeof actionId !== 'string' || actionId.length === 0) {
    throw new NovaError('E_VIEW_BAD_INPUT', 'actionId must be a non-empty string');
  }
  let payload: JsonValue = {};
  if (body.payload !== undefined) {
    if (!isPlainObject(body.payload)) {
      throw new NovaError('E_VIEW_BAD_INPUT', 'action payload must be an object');
    }
    payload = body.payload as unknown as JsonValue;
  }
  return { viewId, actionId, payload };
}

/** Build the single `CUSTOM` event a view action emits. */
export function buildActionEvent(viewId: string, actionId: string, payload: JsonValue): ActionDispatchEvent {
  return { type: 'CUSTOM', name: 'workbench.action', value: { viewId, actionId, payload } };
}

/** Derive the control-plane endpoint for the whitelisted ontology actions, when identifiable. */
export function forwardTarget(
  actionId: string,
  payload: JsonValue,
): { readonly endpoint: string; readonly method: 'POST' } | undefined {
  if (ONTOLOGY_REVIEW_ACTIONS.includes(actionId)) {
    const candidateId = isPlainObject(payload) ? payload.candidateId : undefined;
    if (typeof candidateId !== 'string' || candidateId.length === 0) return undefined;
    return {
      endpoint: `/ontology/candidates/${encodeURIComponent(candidateId)}/review`,
      method: 'POST',
    };
  }
  if (actionId === 'rebind') {
    const model = isPlainObject(payload) ? payload.model : undefined;
    if (typeof model !== 'string' || model.length === 0) return undefined;
    return {
      endpoint: `/ontology/grounding/${encodeURIComponent(model)}/rebind`,
      method: 'POST',
    };
  }
  return undefined;
}

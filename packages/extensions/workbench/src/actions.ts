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

/** Control-plane endpoint a whitelisted view action forwards to. */
export interface ActionTarget {
  readonly endpoint: string;
  readonly method: 'POST';
}

/** Derive the control-plane endpoint for the whitelisted ontology actions, when identifiable. */
export function forwardTarget(actionId: string, payload: JsonValue): ActionTarget | undefined {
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

/** Forwarded control-plane target plus the request body with addressing fields removed. */
export interface ForwardRequest {
  readonly target: ActionTarget;
  readonly body: JsonValue;
}

/**
 * Derive the control-plane target and its request body for a whitelisted view
 * action. Addressing fields consumed by the path (`candidateId`, `model`) are
 * removed from the body so the target handler receives only its payload. For
 * review actions the action id is authoritative and written into the body as
 * `decision`, so a forwarded review always carries a decision.
 */
export function forwardRequest(actionId: string, payload: JsonValue): ForwardRequest | undefined {
  const target = forwardTarget(actionId, payload);
  if (target === undefined) return undefined;
  const isReview = ONTOLOGY_REVIEW_ACTIONS.includes(actionId);
  const addressing = isReview ? 'candidateId' : 'model';
  const source = isPlainObject(payload) ? (payload as Record<string, JsonValue>) : {};
  const body: Record<string, JsonValue> = {};
  for (const key of Object.keys(source)) {
    if (key !== addressing) body[key] = source[key]!;
  }
  if (isReview) body['decision'] = actionId;
  return { target, body };
}

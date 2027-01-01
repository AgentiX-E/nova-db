import type { ProblemBody } from '@agentix-e/novadb-specs';

interface ErrorSpec {
  readonly status: number;
  readonly title: string;
  readonly retryable: boolean;
}

const CATALOG: Readonly<Record<string, ErrorSpec>> = {
  E_ACL_BAD_SHAPE: { status: 409, title: 'ACL shape is malformed', retryable: false },
  E_ACL_UNKNOWN_FIELD: { status: 409, title: 'ACL references a field absent from the payload', retryable: false },
  E_ACTION_FORWARDING_DISABLED: { status: 403, title: 'View action forwarding is disabled', retryable: false },
  E_ACTION_TARGET_UNAVAILABLE: { status: 404, title: 'View action control-plane target is not registered', retryable: false },
  E_ADAPTER_UNSUPPORTED: { status: 409, title: 'Presentation adapter does not support this view', retryable: false },
  E_AUDIT_CHAIN_BROKEN: { status: 409, title: 'Session audit chain is broken', retryable: false },
  E_AUDIT_UNKNOWN_OP: { status: 409, title: 'Replay has no handler for this audit op', retryable: false },
  E_BAD_DESCRIPTOR: { status: 409, title: 'View descriptor is malformed', retryable: false },
  E_BAD_KIND: { status: 409, title: 'View kind is malformed', retryable: false },
  E_BUILTIN_RENDERER_IMMUTABLE: { status: 409, title: 'Built-in renderer cannot be removed without force', retryable: false },
  E_CONTRACT_MAJOR_MALFORMED: { status: 409, title: 'Contract major set is malformed', retryable: false },
  E_CONTRACT_MAJOR_UNHOSTED: { status: 409, title: 'No renderer accepts this contract major', retryable: false },
  E_CONTRACT_MISMATCH: { status: 409, title: 'Contract major is not served by this deployment', retryable: false },
  E_COPY_BAD_CATALOG: { status: 409, title: 'Copy catalogue structure or key shape is malformed', retryable: false },
  E_COPY_BAD_LOCALE: { status: 409, title: 'Locale tag or formatting options are malformed', retryable: false },
  E_COPY_LOCALE_REQUIRED: { status: 409, title: 'Formatting requires an explicit locale', retryable: false },
  E_DATA_SORT_MALFORMED: { status: 409, title: 'Result sort request is malformed', retryable: false },
  E_DATA_SORT_UNKNOWN_COLUMN: { status: 409, title: 'Result sort column is not present in the result set', retryable: false },
  E_DESCRIPTOR_SCHEMA_MISMATCH: { status: 409, title: 'Renderer cannot accept this payload shape', retryable: false },
  E_EVENT_TYPE_MALFORMED: { status: 409, title: 'AG-UI event type is malformed', retryable: false },
  E_EVENT_TYPE_UNKNOWN: { status: 409, title: 'Unknown core-shaped AG-UI event type', retryable: false },
  E_EXTENSION_APPROVAL_DENIED: {
    status: 403,
    title: 'Extension lifecycle action was denied by the approval gate',
    retryable: false,
  },
  E_EXTENSION_APPROVAL_GATE_FAILED: {
    status: 502,
    title: 'Extension approval gate did not return a usable decision',
    retryable: true,
  },
  E_EXTENSION_APPROVAL_LIMIT: {
    status: 429,
    title: 'Extension approval queue is full of pending requests',
    retryable: true,
  },
  E_EXTENSION_APPROVAL_FORBIDDEN: {
    status: 403,
    title: 'Extension approval actor is not permitted to decide',
    retryable: false,
  },
  E_EXTENSION_APPROVAL_DUPLICATE: {
    status: 409,
    title: 'Extension approval was already signed by this actor',
    retryable: false,
  },
  E_EXTENSION_APPROVAL_STATE: {
    status: 409,
    title: 'Extension approval is not pending',
    retryable: false,
  },
  E_EXTENSION_APPROVAL_STORE_CORRUPT: {
    status: 500,
    title: 'Persisted extension approval ledger is invalid',
    retryable: false,
  },
  E_EXTENSION_APPROVAL_STORE_FAILED: {
    status: 500,
    title: 'Persisted extension approval ledger could not be read or written',
    retryable: true,
  },
  E_EXTENSION_LIFECYCLE_UNAVAILABLE: {
    status: 503,
    title: 'Extension lifecycle control is not configured on this node',
    retryable: false,
  },
  E_INTERNAL: { status: 500, title: 'Internal error', retryable: true },
  E_LAYOUT_BAD_PANEL: { status: 409, title: 'Layout panel is malformed', retryable: false },
  E_LAYOUT_EMPTY: { status: 409, title: 'Layout has no panels', retryable: false },
  E_LAYOUT_NESTED: { status: 409, title: 'Layouts cannot nest layouts', retryable: false },
  E_LINK_BAD_INPUT: { status: 409, title: 'Link declaration or publish input is malformed', retryable: false },
  E_LINK_CHANNEL_CONFLICT: { status: 409, title: 'Link channel is already declared with another type', retryable: false },
  E_LINK_EPOCH_AHEAD: { status: 409, title: 'Link epoch is ahead of the session', retryable: false },
  E_LINK_STALE_EPOCH: { status: 409, title: 'Link epoch is stale', retryable: false },
  E_LINK_TYPE_MISMATCH: { status: 409, title: 'Link value does not match the declared channel type', retryable: false },
  E_LINK_UNKNOWN_CHANNEL: { status: 409, title: 'Link channel is not declared', retryable: false },
  E_LOCALE_UNAVAILABLE: { status: 409, title: 'Requested locale is not served by this deployment', retryable: false },
  E_METHOD_NOT_ALLOWED: { status: 405, title: 'Method not allowed', retryable: false },
  E_NOT_A_LAYOUT: { status: 409, title: 'View is not a layout', retryable: false },
  E_NOT_FOUND: { status: 404, title: 'Resource not found', retryable: false },
  E_NO_RENDERER: { status: 409, title: 'No renderer matches the view', retryable: false },
  E_RENDERER_DUPLICATE: { status: 409, title: 'Renderer name is already registered', retryable: false },
  E_RENDER_CAPABILITY_MALFORMED: { status: 409, title: 'Render capability or mode is malformed', retryable: false },
  E_RENDER_CAPABILITY_UNSATISFIED: { status: 409, title: 'No renderer satisfies the required capabilities', retryable: false },
  E_REPLAY_DIVERGED: { status: 409, title: 'Replay result digest diverged from the audit log', retryable: false },
  E_RESUME_UNAVAILABLE: { status: 409, title: 'Resume marker is not present in this stream', retryable: false },
  E_THIRD_PARTY_RENDERER_DISABLED: { status: 403, title: 'Third-party renderer registration is disabled', retryable: false },
  E_TRANSPORT_CAPABILITY_UNSATISFIED: { status: 409, title: 'No transport declares the required capabilities', retryable: false },
  E_TRANSPORT_MALFORMED: { status: 409, title: 'Transport requirements are malformed', retryable: false },
  E_TRANSPORT_NOT_ACCEPTABLE: { status: 409, title: 'No acceptable transport intersects client and deployment', retryable: false },
  E_TRANSPORT_UNKNOWN: { status: 409, title: 'Transport is not offered by this deployment', retryable: false },
  E_UI_BAD_EXPORT: { status: 409, title: 'Renderer export must be an identifier', retryable: false },
  E_UI_BAD_MODULE: { status: 409, title: 'Renderer module must be a same-origin absolute path', retryable: false },
  E_UI_NO_RENDERER: { status: 409, title: 'No browser renderer covers this kind', retryable: false },
  E_UI_UNDECLARED_SHARED_DEP: { status: 409, title: 'Renderer requires an undeclared shared dependency', retryable: false },
  E_UI_UNKNOWN_ACTION: { status: 409, title: 'View has no such action', retryable: false },
  E_UNAUTHORIZED: { status: 401, title: 'Unauthorized', retryable: false },
  E_UNSUPPORTED_ACTION: { status: 409, title: 'View action is unsupported', retryable: false },
  E_VALIDATION_FAILED: { status: 400, title: 'Validation failed', retryable: false },
  E_VIEW_BACKEND_UNAVAILABLE: { status: 503, title: 'View backend is unavailable', retryable: true },
  E_VIEW_BAD_INPUT: { status: 422, title: 'View request input is malformed', retryable: false },
  E_VIEW_CONTRACT_DRIFT: { status: 409, title: 'Pinned presentation contract digest drifted', retryable: false },
  E_VIEW_CONFLICT: { status: 409, title: 'View state conflicts with the requested change', retryable: false },
  E_VIEW_EMPTY_RESULT: { status: 422, title: 'Result set is empty', retryable: false },
  E_VIEW_FORBIDDEN: { status: 403, title: 'Caller roles are not permitted for this view operation', retryable: false },
  E_VIEW_GUARD_REJECTED: { status: 422, title: 'View request was refused by the presentation guard', retryable: false },
  E_VIEW_LIMIT_EXCEEDED: { status: 413, title: 'View result exceeds the configured row limit', retryable: false },
  E_VIEW_NOT_FOUND: { status: 404, title: 'View not found', retryable: false },
  E_VIEW_NOT_SUPPORTED: { status: 422, title: 'No mark can draw this result set', retryable: false },
  E_VIEW_PRESENTATION_FAILED: { status: 502, title: 'Presentation adapter returned an invalid result', retryable: true },
  E_VIEW_TIMEOUT: { status: 504, title: 'View compilation timed out', retryable: true },
  E_VIEW_UNMAPPED: { status: 500, title: 'Presentation error has no NovaDB mapping', retryable: true },
  E_WINDOW_FIELD_MISSING: { status: 409, title: 'Window field is absent from the payload', retryable: false },
  E_WINDOW_LIMIT_INVALID: { status: 409, title: 'Window limit must be a positive integer', retryable: false },
  E_WINDOW_NOT_ARRAY: { status: 409, title: 'Window field is not an array', retryable: false },
  E_WINDOW_OUT_OF_RANGE: { status: 409, title: 'Window cursor is beyond the collection', retryable: false },
  E_WORKBENCH_STATE_CORRUPT: { status: 500, title: 'Persisted workbench session state is invalid', retryable: false },
  E_WORKBENCH_STATE_LOCKED: { status: 409, title: 'Workbench state file is locked by another process', retryable: true },
  E_WORKBENCH_STATE_PERSIST_FAILED: { status: 500, title: 'Persisted workbench session state could not be written', retryable: true },
};

const FALLBACK: ErrorSpec = { status: 500, title: 'Internal error', retryable: true };

export type WorkbenchErrorCode = keyof typeof CATALOG & string;

export function isExtensionErrorCode(value: string): boolean {
  return Object.prototype.hasOwnProperty.call(CATALOG, value);
}

export class NovaError extends Error {
  readonly code: string;
  readonly status: number;
  readonly title: string;
  readonly retryable: boolean;
  readonly detail: string | undefined;
  readonly context: Readonly<Record<string, unknown>> | undefined;

  constructor(code: string, detail?: string, context?: Readonly<Record<string, unknown>>) {
    const spec = CATALOG[code] ?? FALLBACK;
    super(detail ?? spec.title);
    this.name = 'NovaError';
    this.code = code;
    this.status = spec.status;
    this.title = spec.title;
    this.retryable = spec.retryable;
    this.detail = detail;
    this.context = context;
  }

  /**
   * The node package owns its own NovaError class; recognise the structured
   * problem shape so errors keep their catalogue status across package
   * boundaries without importing the node package.
   */
  static override [Symbol.hasInstance](value: unknown): boolean {
    if (!(value instanceof Error)) return false;
    const candidate = value as {
      code?: unknown;
      status?: unknown;
      title?: unknown;
      retryable?: unknown;
      toProblem?: unknown;
    };
    return (
      typeof candidate.code === 'string' &&
      isExtensionErrorCode(candidate.code) &&
      typeof candidate.status === 'number' &&
      typeof candidate.title === 'string' &&
      typeof candidate.retryable === 'boolean' &&
      typeof candidate.toProblem === 'function'
    );
  }

  toProblem(): ProblemBody {
    return {
      type: `urn:novadb:error:${this.code}`,
      title: this.title,
      status: this.status,
      code: this.code,
      ...(this.detail === undefined ? {} : { detail: this.detail }),
      retryable: this.retryable,
      engineWriteDelta: 0,
      ...(this.context === undefined ? {} : { context: this.context }),
    };
  }
}

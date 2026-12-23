import type { ProblemBody } from '@agentix-e/novadb-specs';

interface ErrorSpec {
  readonly status: number;
  readonly title: string;
  readonly retryable: boolean;
}

const CATALOG: Readonly<Record<string, ErrorSpec>> = {
  E_AI_BAD_REQUEST: { status: 422, title: 'AI request or provider descriptor is malformed', retryable: false },
  E_AI_BATCH_LIMIT: { status: 422, title: 'Embedding batch exceeds the configured pending limit', retryable: false },
  E_AI_BUDGET_EXCEEDED: { status: 429, title: 'AI token budget is exhausted', retryable: false },
  E_AI_DIMENSION_MISMATCH: { status: 422, title: 'Embedding dimensions differ from the configured width', retryable: false },
  E_AI_EMBEDDING_BAD_RESPONSE: { status: 502, title: 'Embedding response is malformed', retryable: true },
  E_AI_EMBEDDING_HTTP_STATUS: { status: 502, title: 'Embedding provider returned an error status', retryable: true },
  E_AI_EMBEDDING_NOT_CONFIGURED: { status: 503, title: 'Embedding provider is not configured', retryable: false },
  E_AI_EMBEDDING_QUOTA_EXHAUSTED: { status: 429, title: 'Embedding provider quota or rate limit exhausted', retryable: true },
  E_AI_EMBEDDING_TIMEOUT: { status: 504, title: 'Embedding request timed out', retryable: true },
  E_AI_EMBEDDING_TRANSPORT: { status: 502, title: 'Embedding provider transport failed', retryable: true },
  E_AI_LLM_BAD_RESPONSE: { status: 502, title: 'LLM response is malformed', retryable: true },
  E_AI_LLM_HTTP_STATUS: { status: 502, title: 'LLM provider returned an error status', retryable: true },
  E_AI_LLM_NOT_CONFIGURED: { status: 503, title: 'LLM provider is not configured', retryable: false },
  E_AI_LLM_QUOTA_EXHAUSTED: { status: 429, title: 'LLM provider quota or rate limit exhausted', retryable: true },
  E_AI_LLM_TIMEOUT: { status: 504, title: 'LLM request timed out', retryable: true },
  E_AI_LLM_TRANSPORT: { status: 502, title: 'LLM provider transport failed', retryable: true },
  E_AI_PROVIDER_DUPLICATE: { status: 409, title: 'Provider id is already registered for the token', retryable: false },
  E_AI_PROVIDER_NOT_FOUND: { status: 404, title: 'No provider is registered for the token', retryable: false },
  E_AI_PROVIDER_TIE: { status: 409, title: 'Provider priority tie requires explicit selection', retryable: true },
  E_AI_STATE_CORRUPT: { status: 500, title: 'Persisted AI state is invalid', retryable: false },
  E_AI_STATE_LOCKED: { status: 409, title: 'AI state file is locked by another process', retryable: true },
  E_AI_STATE_PERSIST_FAILED: { status: 500, title: 'Persisted AI state could not be written', retryable: true },
  E_INTERNAL: { status: 500, title: 'Internal error', retryable: true },
  E_METHOD_NOT_ALLOWED: { status: 405, title: 'Method not allowed', retryable: false },
  E_NOT_FOUND: { status: 404, title: 'Resource not found', retryable: false },
  E_VALIDATION_FAILED: { status: 400, title: 'Validation failed', retryable: false },
};

const FALLBACK: ErrorSpec = { status: 500, title: 'Internal error', retryable: true };

export type AiErrorCode = keyof typeof CATALOG & string;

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

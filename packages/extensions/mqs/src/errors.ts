import type { ProblemBody } from '@agentix-e/novadb-specs';

interface ErrorSpec {
  readonly status: number;
  readonly title: string;
  readonly retryable: boolean;
}

const CATALOG: Readonly<Record<string, ErrorSpec>> = {
  E_MQS_BAD_REQUEST: { status: 422, title: 'MQS request is malformed', retryable: false },
  E_RESOURCE_NOT_FOUND: { status: 404, title: 'MQS resource not found', retryable: false },
  E_RESOURCE_CONFLICT: { status: 409, title: 'MQS resource already exists', retryable: false },
  E_INVALID_POLICY: { status: 422, title: 'MQS policy is invalid', retryable: false },
  E_MQS_SEEK_BEYOND_RETENTION: { status: 422, title: 'MQS seek target is outside retention', retryable: false },
  E_MQS_SNAPSHOT_NOT_FOUND: { status: 404, title: 'MQS snapshot not found', retryable: false },
};

const FALLBACK: ErrorSpec = { status: 500, title: 'Internal error', retryable: true };

export type MqsErrorCode = keyof typeof CATALOG & string;

export function isMqsErrorCode(value: string): boolean {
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

import type { ProblemBody } from '@agentix-e/novadb-specs';

interface ErrorSpec {
  readonly status: number;
  readonly title: string;
  readonly retryable: boolean;
}

const CATALOG: Readonly<Record<string, ErrorSpec>> = {
  E_AWS_BAD_CREDENTIALS: { status: 422, title: 'AWS credential descriptor is malformed', retryable: false },
  E_AWS_BAD_CONNECTORS: { status: 422, title: 'AWS connector registration is malformed', retryable: false },
  E_AWS_CONNECTOR_CONFLICT: { status: 409, title: 'AWS connector is already registered', retryable: false },
  E_AWS_CONNECTOR_NOT_FOUND: { status: 404, title: 'AWS connector is not registered', retryable: false },
  E_AWS_CONNECTORS_LIMIT: { status: 409, title: 'AWS connector registry is full', retryable: false },
  E_AWS_BAD_QUERY: { status: 422, title: 'AWS connector request is malformed', retryable: false },
  E_AWS_CONNECTOR_FAILED: { status: 502, title: 'AWS connector call failed', retryable: true },
  E_AWS_BAD_APPROVAL: { status: 422, title: 'AWS push approval request is malformed', retryable: false },
  E_AWS_APPROVAL_NOT_FOUND: { status: 404, title: 'AWS push approval is not recorded', retryable: false },
  E_AWS_APPROVAL_CONFLICT: { status: 409, title: 'AWS push approval is not pending', retryable: false },
  E_AWS_APPROVAL_FORBIDDEN: { status: 403, title: 'AWS push approval requires a different approver', retryable: false },
  E_AWS_APPROVAL_LIMIT: { status: 409, title: 'AWS push approval ledger is full', retryable: false },
  E_AWS_APPROVAL_EXPIRED: { status: 410, title: 'AWS push approval has expired', retryable: false },
  E_CAPABILITY_UNSUPPORTED: { status: 403, title: 'Connector capability is not supported', retryable: false },
  E_INTERNAL: { status: 500, title: 'Internal error', retryable: true },
};

const FALLBACK: ErrorSpec = { status: 500, title: 'Internal error', retryable: true };

export type AWSErrorCode = keyof typeof CATALOG & string;

export function isAWSErrorCode(value: string): boolean {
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

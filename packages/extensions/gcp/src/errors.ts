import type { ProblemBody } from '@agentix-e/novadb-specs';

interface ErrorSpec {
  readonly status: number;
  readonly title: string;
  readonly retryable: boolean;
}

const CATALOG: Readonly<Record<string, ErrorSpec>> = {
  E_GCP_BAD_CREDENTIALS: { status: 422, title: 'GCP credential descriptor is malformed', retryable: false },
  E_GCP_BAD_CONNECTORS: { status: 422, title: 'GCP connector registration is malformed', retryable: false },
  E_GCP_CONNECTOR_CONFLICT: { status: 409, title: 'GCP connector is already registered', retryable: false },
  E_GCP_CONNECTOR_NOT_FOUND: { status: 404, title: 'GCP connector is not registered', retryable: false },
  E_GCP_CONNECTORS_LIMIT: { status: 409, title: 'GCP connector registry is full', retryable: false },
  E_GCP_BAD_QUERY: { status: 422, title: 'GCP connector request is malformed', retryable: false },
  E_GCP_CONNECTOR_FAILED: { status: 502, title: 'GCP connector call failed', retryable: true },
  E_CONNECTOR_KIND_UNKNOWN: { status: 404, title: 'Connector kind is unknown', retryable: false },
  E_TIE_BROKEN: { status: 409, title: 'GCP connector priority is tied', retryable: false },
  E_CAPABILITY_UNSUPPORTED: { status: 403, title: 'Connector capability is not supported', retryable: false },
  E_INTERNAL: { status: 500, title: 'Internal error', retryable: true },
};

const FALLBACK: ErrorSpec = { status: 500, title: 'Internal error', retryable: true };

export type GCPErrorCode = keyof typeof CATALOG & string;

export function isGCPErrorCode(value: string): boolean {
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

import type { ProblemBody } from '@agentix-e/novadb-specs';

interface ErrorSpec {
  readonly status: number;
  readonly title: string;
  readonly retryable: boolean;
}

const CATALOG: Readonly<Record<string, ErrorSpec>> = {
  E_MONITOR_BAD_PAYLOAD: { status: 422, title: 'Monitor ingestion payload is malformed', retryable: false },
  E_MONITOR_BAD_PROMETHEUS: { status: 400, title: 'Prometheus ingestion payload is malformed', retryable: false },
  E_MONITOR_BAD_PROMQL: { status: 400, title: 'Prometheus query is malformed', retryable: false },
  E_MONITOR_UNSUPPORTED_MEDIA: { status: 415, title: 'Prometheus ingestion media type is unsupported', retryable: false },
  E_MONITOR_COLUMNAR_CORRUPT: { status: 500, title: 'Monitor columnar segment is corrupt', retryable: true },
  E_INTERNAL: { status: 500, title: 'Internal error', retryable: true },
  E_NOT_FOUND: { status: 404, title: 'Resource not found', retryable: false },
};

const FALLBACK: ErrorSpec = { status: 500, title: 'Internal error', retryable: true };

export type MonitorErrorCode = keyof typeof CATALOG & string;

export function isMonitorErrorCode(value: string): boolean {
  return Object.prototype.hasOwnProperty.call(CATALOG, value);
}

export class NovaError extends Error {
  readonly code: string;
  readonly status: number;
  readonly title: string;
  readonly retryable: boolean;
  readonly detail: string | undefined;
  readonly context: Readonly<Record<string, unknown>> | undefined;
  readonly headers: Readonly<Record<string, string>> | undefined;

  constructor(
    code: string,
    detail?: string,
    context?: Readonly<Record<string, unknown>>,
    headers?: Readonly<Record<string, string>>,
  ) {
    const spec = CATALOG[code] ?? FALLBACK;
    super(detail ?? spec.title);
    this.name = 'NovaError';
    this.code = code;
    this.status = spec.status;
    this.title = spec.title;
    this.retryable = spec.retryable;
    this.detail = detail;
    this.context = context;
    this.headers = headers;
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

import type { ProblemBody } from '@agentix-e/novadb-specs';

interface ErrorSpec {
  readonly status: number;
  readonly title: string;
  readonly retryable: boolean;
}

const CATALOG: Readonly<Record<string, ErrorSpec>> = {
  E_VIRTUALIZATION_BAD_REQUEST: { status: 422, title: 'Virtualization request is malformed', retryable: false },
  E_CONNECTOR_KIND_UNKNOWN: { status: 404, title: 'Connector kind is unknown', retryable: false },
  E_CONNECTOR_CONFLICT: { status: 409, title: 'Connector id is already registered', retryable: false },
  E_TIE_BROKEN: { status: 409, title: 'Connector priority is tied', retryable: false },
  E_REGISTRY_FROZEN: { status: 409, title: 'Connector registry is frozen', retryable: false },
  E_CONNECTOR_UNKNOWN: { status: 404, title: 'Connector is not registered', retryable: false },
  E_CAPABILITY_UNSUPPORTED: { status: 409, title: 'Connector capability is not supported', retryable: false },
  E_CONNECTOR_UNREACHABLE: { status: 502, title: 'Connector backend is unreachable', retryable: true },
  E_PEER_REFUSED: { status: 502, title: 'Federation peer refused the request', retryable: true },
  E_PEER_PROTOCOL: { status: 502, title: 'Federation peer protocol error', retryable: true },
  E_DECISION_UNKNOWN: { status: 404, title: 'Pull decision is not recorded', retryable: false },
  E_DVS_BAD_APPROVAL: { status: 422, title: 'DVS pull approval request is malformed', retryable: false },
  E_DVS_PULL_APPROVAL_NOT_FOUND: { status: 404, title: 'DVS pull approval is not recorded', retryable: false },
  E_DVS_PULL_APPROVAL_CONFLICT: { status: 409, title: 'DVS pull approval is not in the required state', retryable: false },
  E_DVS_PULL_APPROVAL_FORBIDDEN: { status: 403, title: 'DVS pull approval cannot be decided by this principal', retryable: false },
  E_DVS_PULL_APPROVAL_LIMIT: { status: 409, title: 'DVS pull approval ledger is full', retryable: false },
  E_DVS_PULL_APPROVAL_EXPIRED: { status: 410, title: 'DVS pull approval has expired', retryable: false },
  E_DVS_POLICY_CONFLICT: { status: 409, title: 'DVS pull policy layers conflict', retryable: false },
  E_DVS_TENANT_FORBIDDEN: { status: 403, title: 'Connector is outside the requesting tenant scope', retryable: false },
};

const FALLBACK: ErrorSpec = { status: 500, title: 'Internal error', retryable: true };

export type VirtualizationErrorCode = keyof typeof CATALOG & string;

export function isVirtualizationErrorCode(value: string): boolean {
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

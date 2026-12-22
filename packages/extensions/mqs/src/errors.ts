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
  E_SUPERADMIN_REQUIRED: { status: 403, title: 'Super admin required', retryable: false },
  E_ACCESS_DENIED: { status: 403, title: 'MQS access denied', retryable: false },
  E_ALREADY_REGISTERED: { status: 409, title: 'MQS resource already registered', retryable: false },
  E_INVALID_EFFECT: { status: 422, title: 'MQS policy effect is invalid', retryable: false },
  E_UNKNOWN_UNIT: { status: 422, title: 'MQS operation unit is unknown', retryable: false },
  E_MISSING_UNITS: { status: 422, title: 'MQS operation set is empty', retryable: false },
  E_DUPLICATE_UNITS: { status: 422, title: 'MQS operation unit is duplicated', retryable: false },
  E_RANGE_HOLE: { status: 422, title: 'MQS operation set has a range hole', retryable: false },
  E_PARTIAL_FAILURE: { status: 422, title: 'MQS batch assignment failed', retryable: false },
  E_RESOURCE_TYPE_UNKNOWN: { status: 422, title: 'MQS resource type is unknown', retryable: false },
  E_ATTRIBUTE_UNKNOWN: { status: 422, title: 'MQS resource attribute is unknown', retryable: false },
  E_ATTRIBUTE_ENUM: { status: 422, title: 'MQS resource attribute is outside its enum', retryable: false },
  E_INVALID_RESOURCE_ID: { status: 422, title: 'MQS resource identifier is malformed', retryable: false },
  E_UNKNOWN_SOURCE: { status: 422, title: 'MQS resource source is unknown', retryable: false },
  E_MISSING_INTEGRITY: { status: 422, title: 'MQS resource integrity digest is missing', retryable: false },
  E_CONDITION_INVALID: { status: 422, title: 'MQS binding condition is invalid', retryable: false },
  E_ESCALATION_REFUSED: { status: 422, title: 'MQS operation set escalates beyond the grantor', retryable: false },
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

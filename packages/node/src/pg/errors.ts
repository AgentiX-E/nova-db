import { NovaError, type NovaErrorCode } from '../errors.ts';

export interface PgErrorFields {
  readonly severity: string;
  readonly code: string;
  readonly message: string;
  readonly detail?: string;
  readonly hint?: string;
}

export interface PgProblem {
  readonly status: number;
  readonly code: NovaErrorCode;
  readonly retryable: boolean;
  readonly sqlstate: string;
}

interface StateSpec {
  readonly condition: string;
  readonly status: number;
  readonly code: NovaErrorCode;
  readonly retryable: boolean;
}

/**
 * SQLSTATE dictionary. One SQLSTATE may fold several HTTP codes (for example
 * every 401 and 403 outcome is 42501); the dictionary keeps the canonical
 * HTTP projection for the reverse direction.
 */
const STATES: Readonly<Record<string, StateSpec>> = {
  '25001': { condition: 'active_sql_transaction', status: 400, code: 'E_BAD_REQUEST', retryable: false },
  '25006': { condition: 'read_only_sql_transaction', status: 403, code: 'WRITE_STATEMENT_REJECTED', retryable: false },
  '25P01': { condition: 'no_active_sql_transaction', status: 400, code: 'E_BAD_REQUEST', retryable: false },
  '25P02': { condition: 'in_failed_sql_transaction', status: 400, code: 'E_BAD_REQUEST', retryable: false },
  '3B001': { condition: 'invalid_savepoint_specification', status: 400, code: 'E_BAD_REQUEST', retryable: false },
  '42601': { condition: 'syntax_error', status: 400, code: 'E_VALIDATION_FAILED', retryable: false },
  '42501': { condition: 'insufficient_privilege', status: 401, code: 'E_UNAUTHORIZED', retryable: false },
  '22023': { condition: 'invalid_parameter_value', status: 400, code: 'E_VALIDATION_FAILED', retryable: false },
  '0A000': { condition: 'feature_not_supported', status: 501, code: 'E_SEMANTIC_UNSUPPORTED', retryable: false },
  '40001': { condition: 'serialization_failure', status: 409, code: 'E_EPOCH_FENCED', retryable: true },
  '42P01': { condition: 'undefined_table', status: 404, code: 'E_NOT_FOUND', retryable: false },
  '53300': { condition: 'too_many_connections', status: 429, code: 'E_RATE_LIMITED', retryable: true },
  '57P01': { condition: 'admin_shutdown', status: 503, code: 'E_NO_QUORUM', retryable: true },
  '57014': { condition: 'query_canceled', status: 400, code: 'E_BAD_REQUEST', retryable: false },
  '08P01': { condition: 'protocol_violation', status: 400, code: 'E_BAD_REQUEST', retryable: false },
  '3D000': { condition: 'invalid_catalog_name', status: 404, code: 'E_NOT_FOUND', retryable: false },
  '26000': { condition: 'invalid_sql_statement_name', status: 404, code: 'E_NOT_FOUND', retryable: false },
  '34000': { condition: 'invalid_cursor_name', status: 404, code: 'E_NOT_FOUND', retryable: false },
  XX000: { condition: 'internal_error', status: 500, code: 'E_INTERNAL', retryable: true },
};

const CODE_STATES: Readonly<Partial<Record<NovaErrorCode, string>>> = {
  WRITE_STATEMENT_REJECTED: '25006',
  E_SEMANTIC_UNSUPPORTED: '0A000',
  E_TABLE_NOT_FOUND: '42P01',
  E_NOT_FOUND: '42P01',
  E_MANIFEST_NOT_FOUND: '42P01',
  E_VIEW_NOT_FOUND: '42P01',
  E_JOB_NOT_FOUND: '42P01',
  E_ITEM_NOT_FOUND: '42P01',
  E_TENANT_NOT_FOUND: '42P01',
  E_EPOCH_FENCED: '40001',
  E_STALE_RULESET: '40001',
  E_IDEMPOTENCY_CONFLICT: '40001',
  E_CONDITIONAL_CHECK_FAILED: '40001',
  E_FOLLOWER_BEHIND: '40001',
  E_RATE_LIMITED: '53300',
  E_QUOTA_EXCEEDED: '53300',
  E_NO_QUORUM: '57P01',
  E_QUORUM_UNCONFIRMED: '57P01',
  E_NOT_LEADER: '57P01',
  E_FEDERATION_UNAVAILABLE: '57P01',
  DL_CLASSIFICATION_PENDING: '57P01',
  E_UNAUTHORIZED: '42501',
  E_AUTHZ_FORBIDDEN: '42501',
  E_TENANT_MISMATCH: '42501',
  E_TENANT_SUSPENDED: '42501',
};

const STATUS_STATES: Readonly<Record<number, string>> = {
  400: '22023',
  401: '42501',
  403: '42501',
  404: '42P01',
  409: '40001',
  422: '0A000',
  429: '53300',
  500: 'XX000',
  503: '57P01',
};

export interface PgErrorInit {
  readonly severity?: 'ERROR' | 'FATAL';
  readonly sqlstate: string;
  readonly message: string;
  readonly detail?: string;
  readonly hint?: string;
  readonly problem?: PgProblem;
}

/** A protocol-level error carrying the fields of a PostgreSQL ErrorResponse. */
export class PgError extends Error {
  readonly severity: 'ERROR' | 'FATAL';
  readonly sqlstate: string;
  readonly condition: string;
  readonly retryable: boolean;
  readonly detail: string | undefined;
  readonly hint: string | undefined;
  readonly problem: PgProblem;

  constructor(init: PgErrorInit) {
    super(init.message);
    this.name = 'PgError';
    this.severity = init.severity ?? 'ERROR';
    this.sqlstate = init.sqlstate;
    const spec = STATES[init.sqlstate] ?? STATES.XX000!;
    this.condition = spec.condition;
    this.retryable = init.problem?.retryable ?? spec.retryable;
    this.detail = init.detail;
    this.hint = init.hint;
    this.problem = init.problem ?? {
      status: spec.status,
      code: spec.code,
      retryable: spec.retryable,
      sqlstate: init.sqlstate,
    };
  }

  fields(): PgErrorFields {
    return {
      severity: this.severity,
      code: this.sqlstate,
      message: this.message,
      ...(this.detail === undefined ? {} : { detail: this.detail }),
      ...(this.hint === undefined ? {} : { hint: this.hint }),
    };
  }
}

/** Construct a PG-originated error; state facts come from the dictionary. */
export function pgError(
  sqlstate: string,
  message: string,
  options: { readonly detail?: string; readonly hint?: string; readonly severity?: 'ERROR' | 'FATAL' } = {},
): PgError {
  return new PgError({
    sqlstate,
    message,
    ...(options.detail === undefined ? {} : { detail: options.detail }),
    ...(options.hint === undefined ? {} : { hint: options.hint }),
    ...(options.severity === undefined ? {} : { severity: options.severity }),
  });
}

function sqlstateFor(error: NovaError): string {
  const mapped = CODE_STATES[error.code];
  if (mapped !== undefined) return mapped;
  return STATUS_STATES[error.status] ?? 'XX000';
}

/** Map an HTTP problem to the single PG ErrorResponse shape. */
export function problemToPgError(error: NovaError): PgError {
  const sqlstate = sqlstateFor(error);
  const problem: PgProblem = {
    status: error.status,
    code: error.code,
    retryable: error.retryable,
    sqlstate,
  };
  return new PgError({
    sqlstate,
    message: error.detail ?? error.title,
    ...(error.detail === undefined ? {} : { detail: `${error.code}: ${error.detail}` }),
    ...(error.retryable ? { hint: 'retry with the same idempotency key' } : {}),
    problem,
  });
}

/** Normalize any thrown value into the single PG error shape. */
export function asPgError(error: unknown): PgError {
  if (error instanceof PgError) return error;
  if (error instanceof NovaError) return problemToPgError(error);
  return new PgError({ sqlstate: 'XX000', message: 'internal error' });
}

/** Restore the canonical HTTP projection from a PG error. */
export function pgErrorToProblem(error: PgError): PgProblem {
  const spec = STATES[error.sqlstate];
  if (spec === undefined) {
    return {
      status: 500,
      code: 'E_INTERNAL',
      retryable: true,
      sqlstate: 'XX000',
    };
  }
  return {
    status: spec.status,
    code: spec.code,
    retryable: spec.retryable,
    sqlstate: error.sqlstate,
  };
}

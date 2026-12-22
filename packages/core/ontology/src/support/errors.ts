import type { ProblemBody } from '@agentix-e/novadb-specs';

/** Error codes raised by the kernel ontology projection. */
export type OntologyErrorCode =
  | 'BAD_FEDERATED_RESPONSE'
  | 'DL_CLASSIFICATION_PENDING'
  | 'E_FEDERATION_UNAVAILABLE'
  | 'E_NOT_FOUND'
  | 'E_SEMANTIC_UNSUPPORTED'
  | 'E_VALIDATION_FAILED'
  | 'FANOUT_SUM_REJECTED'
  | 'FEDERATED_REMOTE_FAILED'
  | 'FEDERATED_SILENT_REJECTED'
  | 'FEDERATED_SNAPSHOT_UNANCHORED'
  | 'ONTOLOGY_CLOSURE_BUDGET_EXCEEDED'
  | 'ONTOLOGY_INCONSISTENT'
  | 'ONTOLOGY_POISON_GRAPH'
  | 'OWL_DL_FULL_REASONING_UNSUPPORTED'
  | 'SERVICE_IRI_NOT_ALLOWED'
  | 'SERVICE_QUOTA_EXCEEDED'
  | 'SERVICE_TIMEOUT'
  | 'SERVICE_UNAUTHORIZED'
  | 'SPARQL_PARSE_ERROR'
  | 'SPARQL_PATH_BUDGET_EXCEEDED'
  | 'SPARQL_POISON_GRAPH'
  | 'WRITE_STATEMENT_REJECTED';

/** Alias kept so moved modules keep their existing type import name. */
export type NovaErrorCode = OntologyErrorCode;

/** Status metadata for one ontology projection error code. */
export interface OntologyErrorSpec {
  readonly status: number;
  readonly title: string;
  readonly retryable: boolean;
}

/**
 * Error metadata owned by the kernel ontology projection. The core package
 * keeps this subset so it can be built and executed without depending on the
 * single-node package; a parity test pins every entry to the product catalog.
 */
export const ONTOLOGY_ERROR_SPECS: Readonly<Record<OntologyErrorCode, OntologyErrorSpec>> = {
  BAD_FEDERATED_RESPONSE: { status: 422, title: "BAD_FEDERATED_RESPONSE", retryable: false },
  DL_CLASSIFICATION_PENDING: { status: 503, title: "DL_CLASSIFICATION_PENDING", retryable: true },
  E_FEDERATION_UNAVAILABLE: { status: 503, title: "Federation peer is unavailable", retryable: true },
  E_NOT_FOUND: { status: 404, title: "Resource not found", retryable: false },
  E_SEMANTIC_UNSUPPORTED: { status: 422, title: "Semantics unavailable in this profile", retryable: false },
  E_VALIDATION_FAILED: { status: 400, title: "Validation failed", retryable: false },
  FANOUT_SUM_REJECTED: { status: 422, title: "Cross-DC fan-out SUM is rejected", retryable: false },
  FEDERATED_REMOTE_FAILED: { status: 503, title: "FEDERATED_REMOTE_FAILED", retryable: true },
  FEDERATED_SILENT_REJECTED: { status: 503, title: "FEDERATED_SILENT_REJECTED", retryable: true },
  FEDERATED_SNAPSHOT_UNANCHORED: { status: 422, title: "FEDERATED_SNAPSHOT_UNANCHORED", retryable: false },
  ONTOLOGY_CLOSURE_BUDGET_EXCEEDED: { status: 422, title: "ONTOLOGY_CLOSURE_BUDGET_EXCEEDED", retryable: false },
  ONTOLOGY_INCONSISTENT: { status: 422, title: "ONTOLOGY_INCONSISTENT", retryable: false },
  ONTOLOGY_POISON_GRAPH: { status: 422, title: "ONTOLOGY_POISON_GRAPH", retryable: false },
  OWL_DL_FULL_REASONING_UNSUPPORTED: { status: 422, title: "OWL_DL_FULL_REASONING_UNSUPPORTED", retryable: false },
  SERVICE_IRI_NOT_ALLOWED: { status: 422, title: "SERVICE_IRI_NOT_ALLOWED", retryable: false },
  SERVICE_QUOTA_EXCEEDED: { status: 429, title: "SERVICE_QUOTA_EXCEEDED", retryable: true },
  SERVICE_TIMEOUT: { status: 503, title: "SERVICE_TIMEOUT", retryable: true },
  SERVICE_UNAUTHORIZED: { status: 400, title: "SERVICE_UNAUTHORIZED", retryable: false },
  SPARQL_PARSE_ERROR: { status: 422, title: "SPARQL_PARSE_ERROR", retryable: false },
  SPARQL_PATH_BUDGET_EXCEEDED: { status: 422, title: "SPARQL_PATH_BUDGET_EXCEEDED", retryable: false },
  SPARQL_POISON_GRAPH: { status: 422, title: "SPARQL_POISON_GRAPH", retryable: false },
  WRITE_STATEMENT_REJECTED: { status: 422, title: "WRITE_STATEMENT_REJECTED", retryable: false },
};

/** Error shape shared with the product error catalog in `@agentix-e/novadb-node`. */
export class NovaError extends Error {
  readonly code: OntologyErrorCode;
  readonly status: number;
  readonly title: string;
  readonly retryable: boolean;
  readonly detail: string | undefined;
  readonly context: Readonly<Record<string, unknown>> | undefined;

  constructor(
    code: OntologyErrorCode,
    detail?: string,
    context?: Readonly<Record<string, unknown>>,
  ) {
    const spec = ONTOLOGY_ERROR_SPECS[code];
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

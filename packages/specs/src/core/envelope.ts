/**
 * The five-key thin envelope carried by every successful NovaDB response.
 * The key set is closed: results, applied, degraded, checks, explain.
 */
export interface EnvelopeChecks {
  readonly readBarrier: string;
  readonly engineWriteDelta: number;
  readonly idempotentDuplicate: boolean;
  readonly capabilities: readonly string[];
  /** Tenancy-governed responses name the tenant, governance epoch and actor. */
  readonly tenant?: string;
  readonly epoch?: number;
  readonly authorizedBy?: string;
  readonly chain?: Readonly<Record<string, unknown>>;
}

export interface EnvelopeExplain {
  readonly projection: string;
  readonly via: string;
  readonly watermark: number;
  readonly face?: string;
  readonly operators?: readonly string[];
  readonly regime?: string;
  readonly [key: string]: unknown;
}

export interface Envelope<T = unknown> {
  readonly results: T;
  readonly applied: number;
  readonly degraded: boolean;
  readonly checks: EnvelopeChecks;
  readonly explain: EnvelopeExplain;
}

/** Stable problem+json body. Every rejected request reports engineWriteDelta=0. */
export interface ProblemBody {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly code: string;
  readonly detail?: string;
  readonly retryable: boolean;
  readonly engineWriteDelta: 0;
  readonly context?: Readonly<Record<string, unknown>>;
}

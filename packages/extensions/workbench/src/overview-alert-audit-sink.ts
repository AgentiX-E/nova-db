/**
 * External append-only sink for the Workbench overview alert audit trail.
 *
 * Operators configure one HTTP endpoint that receives the sanitized audit
 * events (receiver mutations, secret rotations, delivery replays, inbound
 * receipts and silence lifecycle changes) in ascending sequence order. Events
 * are never retracted or edited: each request carries one bounded batch with a
 * stable batch identifier so an append-only collector can deduplicate retries,
 * an optional bearer token and an optional HMAC-SHA256 signature over the
 * exact JSON body.
 *
 * Everything in this module is pure and shared by the node sink dispatcher
 * and the HTTP routes.
 */
import { createHmac } from 'node:crypto';
import { NovaError } from './errors.ts';
import {
  parseWorkbenchOverviewAlertAuditEvent,
  type WorkbenchOverviewAlertAuditEvent,
} from './overview-alert-audit.ts';

/** Schema version of the sink batch document. */
export const WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_SCHEMA = 1;

/** Header carrying the idempotency key of one audit sink batch. */
export const WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_HEADER = 'x-novadb-audit-batch';

/** Header carrying the `sha256=<hex>` signature of the audit sink batch body. */
export const WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_SIGNATURE_HEADER = 'x-novadb-audit-signature';

/** Largest accepted audit sink endpoint URL length. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_URL_LENGTH = 2048;

/** Largest accepted audit sink credential length. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_CREDENTIAL_LENGTH = 512;

/** Smallest accepted audit sink request timeout in ms. */
export const MIN_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_TIMEOUT_MS = 100;

/** Largest accepted audit sink request timeout in ms. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_TIMEOUT_MS = 30_000;

/** Default audit sink request timeout in ms. */
export const DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_TIMEOUT_MS = 5_000;

/** Smallest accepted audit sink batch size. */
export const MIN_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_SIZE = 1;

/** Largest accepted audit sink batch size. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_SIZE = 100;

/** Default audit sink batch size. */
export const DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_SIZE = 32;

/** Smallest accepted audit sink flush interval in ms. */
export const MIN_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_INTERVAL_MS = 10;

/** Largest accepted audit sink flush interval in ms. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_INTERVAL_MS = 3_600_000;

/** Default audit sink flush interval in ms. */
export const DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_INTERVAL_MS = 5_000;

/** Smallest accepted audit sink retry delay in ms. */
export const MIN_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_DELAY_MS = 10;

/** Largest accepted audit sink retry delay in ms. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_DELAY_MS = 600_000;

/** Default audit sink first retry delay in ms. */
export const DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BASE_DELAY_MS = 1_000;

/** Default audit sink retry delay ceiling in ms. */
export const DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_MAX_DELAY_MS = 60_000;

/** Largest accepted audit sink retry jitter ceiling in ms. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_JITTER_MS = 60_000;

/** Largest number of pending audit events buffered for one sink. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_PENDING = 500;

/** Largest stored sink error excerpt length. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_ERROR_LENGTH = 200;

const SINK_INPUT_KEYS: ReadonlySet<string> = new Set([
  'url',
  'token',
  'secret',
  'timeoutMs',
  'batchSize',
  'intervalMs',
  'baseDelayMs',
  'maxDelayMs',
  'jitterMs',
]);
const BATCH_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const CREDENTIAL_PATTERN = /^[^\s\u0000-\u001f\u007f]+$/;

/** Configuration shape accepted by the `overviewAlertAuditSink` server option. */
export interface WorkbenchOverviewAlertAuditSinkInput {
  /** HTTP or HTTPS endpoint receiving audit batches. */
  readonly url: string;
  /** Optional bearer token sent as `Authorization: Bearer <token>`. */
  readonly token?: string | null;
  /** Optional HMAC-SHA256 signing secret for the batch body. */
  readonly secret?: string | null;
  readonly timeoutMs?: number;
  readonly batchSize?: number;
  readonly intervalMs?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly jitterMs?: number;
}

/** Validated, frozen audit sink configuration. */
export interface WorkbenchOverviewAlertAuditSinkConfig {
  readonly url: string;
  readonly token: string | null;
  readonly secret: string | null;
  readonly timeoutMs: number;
  readonly batchSize: number;
  readonly intervalMs: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly jitterMs: number;
}

/** Observable state of the external audit sink on one node. */
export interface WorkbenchOverviewAlertAuditSinkView {
  /** Configured endpoint, without credentials, query or fragment. */
  readonly url: string;
  /** Whether a bearer token authenticates batches. */
  readonly authenticated: boolean;
  /** Whether an HMAC secret signs batch bodies. */
  readonly signed: boolean;
  /** Audit events waiting for delivery, oldest first. */
  readonly pending: number;
  /** Audit events acknowledged by the endpoint with a 2xx response. */
  readonly deliveredEvents: number;
  /** Oldest pending events evicted because the buffer bound was reached. */
  readonly droppedEvents: number;
  /** Failed delivery attempts since the sink started. */
  readonly failedAttempts: number;
  /** ISO 8601 UTC time of the last acknowledged batch, or `null`. */
  readonly lastDeliveredAt: string | null;
  /** ISO 8601 UTC time of the last delivery attempt, or `null`. */
  readonly lastAttemptAt: string | null;
  /** HTTP status of the last attempt, or `null` on transport failure. */
  readonly lastStatus: number | null;
  /** Failure detail of the last failed attempt, or `null` after success. */
  readonly lastError: string | null;
}

/** One formatted batch posted to the audit sink. */
export interface WorkbenchOverviewAlertAuditSinkBatch {
  readonly schema: typeof WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_SCHEMA;
  readonly batchId: string;
  readonly events: readonly WorkbenchOverviewAlertAuditEvent[];
}

function reject(detail: string): never {
  throw new NovaError('E_VIEW_BAD_INPUT', detail);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseSinkUrl(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_URL_LENGTH
  ) {
    reject(
      `audit sink.url must be a non-empty string of at most ${MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_URL_LENGTH} characters`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    reject('audit sink.url must be an absolute URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    reject('audit sink.url must use http or https');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    reject('audit sink.url must not carry credentials');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    reject('audit sink.url must not carry a query or fragment');
  }
  return value;
}

function parseSinkCredential(value: unknown, name: string): string | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_CREDENTIAL_LENGTH ||
    !CREDENTIAL_PATTERN.test(value)
  ) {
    reject(
      `audit sink.${name} must be a non-empty string without whitespace or control characters of at most ${MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_CREDENTIAL_LENGTH} characters`,
    );
  }
  return value;
}

function parseBoundedInteger(
  value: unknown,
  name: string,
  min: number,
  max: number,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    reject(`audit sink.${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

/**
 * Validate the optional `overviewAlertAuditSink` input: the endpoint URL,
 * optional bearer token and HMAC secret and the retry, batching and interval
 * budgets. Anything malformed is rejected with 422 `E_VIEW_BAD_INPUT`.
 */
export function parseWorkbenchOverviewAlertAuditSinkInput(
  value: unknown,
): WorkbenchOverviewAlertAuditSinkConfig {
  if (!isRecord(value)) reject('audit sink configuration must be an object');
  for (const key of Object.keys(value)) {
    if (!SINK_INPUT_KEYS.has(key)) reject(`audit sink.${key} is not a supported field`);
  }
  const url = parseSinkUrl(value['url']);
  const token = parseSinkCredential(value['token'], 'token');
  const secret = parseSinkCredential(value['secret'], 'secret');
  const timeoutMs = parseBoundedInteger(
    value['timeoutMs'],
    'timeoutMs',
    MIN_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_TIMEOUT_MS,
    MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_TIMEOUT_MS,
    DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_TIMEOUT_MS,
  );
  const batchSize = parseBoundedInteger(
    value['batchSize'],
    'batchSize',
    MIN_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_SIZE,
    MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_SIZE,
    DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_SIZE,
  );
  const intervalMs = parseBoundedInteger(
    value['intervalMs'],
    'intervalMs',
    MIN_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_INTERVAL_MS,
    MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_INTERVAL_MS,
    DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_INTERVAL_MS,
  );
  const baseDelayMs = parseBoundedInteger(
    value['baseDelayMs'],
    'baseDelayMs',
    MIN_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_DELAY_MS,
    MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_DELAY_MS,
    DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BASE_DELAY_MS,
  );
  const maxDelayMs = parseBoundedInteger(
    value['maxDelayMs'],
    'maxDelayMs',
    MIN_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_DELAY_MS,
    MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_DELAY_MS,
    DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_MAX_DELAY_MS,
  );
  if (maxDelayMs < baseDelayMs) {
    reject('audit sink.maxDelayMs must be no smaller than baseDelayMs');
  }
  const jitterMs = parseBoundedInteger(
    value['jitterMs'],
    'jitterMs',
    0,
    MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_JITTER_MS,
    0,
  );
  return Object.freeze({
    url,
    token,
    secret,
    timeoutMs,
    batchSize,
    intervalMs,
    baseDelayMs,
    maxDelayMs,
    jitterMs,
  });
}

/** Whether `value` is an acceptable audit sink batch identifier. */
export function isWorkbenchOverviewAlertAuditSinkBatchId(value: unknown): value is string {
  return typeof value === 'string' && BATCH_ID_PATTERN.test(value);
}

/**
 * Format one sink batch body. The identifier must be 8..64 letters, digits,
 * hyphens or underscores; events must hold 1..100 entries ordered by strictly
 * increasing sequence. The JSON object keys are emitted in a fixed order so
 * signatures stay reproducible.
 */
export function formatWorkbenchOverviewAlertAuditSinkBatch(
  batchId: string,
  events: readonly WorkbenchOverviewAlertAuditEvent[],
): string {
  if (!isWorkbenchOverviewAlertAuditSinkBatchId(batchId)) {
    reject('audit sink batchId must be 8 to 64 letters, digits, hyphens or underscores');
  }
  if (
    !Array.isArray(events) ||
    events.length < 1 ||
    events.length > MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_SIZE
  ) {
    reject(
      `audit sink batch must contain between 1 and ${MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_SIZE} events`,
    );
  }
  let previous = 0;
  const validated: WorkbenchOverviewAlertAuditEvent[] = [];
  for (const event of events) {
    const parsed = parseWorkbenchOverviewAlertAuditEvent(event);
    if (parsed.sequence <= previous) {
      reject('audit sink batch events must be ordered by strictly increasing sequence');
    }
    previous = parsed.sequence;
    validated.push(parsed);
  }
  const batch: WorkbenchOverviewAlertAuditSinkBatch = {
    schema: WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_SCHEMA,
    batchId,
    events: validated,
  };
  return JSON.stringify(batch);
}

/** Compute the `sha256=<hex>` HMAC-SHA256 signature of a sink batch body. */
export function workbenchOverviewAlertAuditSinkSignature(secret: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

/**
 * Durable dispatcher for the external append-only Workbench overview alert
 * audit sink.
 *
 * Every audit event recorded on the node is enqueued here and shipped to the
 * configured HTTP endpoint in bounded batches ordered by ascending sequence.
 * Each batch id is derived from the batch content, so retries and restarts
 * replay the identical body and idempotency key for an append-only collector
 * to deduplicate. Pending events, counters and the retry schedule persist in one atomically
 * replaced schema 1 document (`0600`) so a restart resumes the backlog. Failed
 * attempts keep the batch at the head of the queue and schedule a jittered
 * exponential retry; a successful 2xx response removes exactly the delivered
 * batch so concurrently enqueued events stay pending. The buffer is bounded:
 * when it overflows the oldest events are evicted and counted as dropped.
 * Delivery state is best effort from the audit trail's point of view: a failed
 * write or delivery never blocks the mutation that produced the event.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_ERROR_LENGTH,
  MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_PENDING,
  WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_HEADER,
  WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_SCHEMA,
  WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_SIGNATURE_HEADER,
  formatWorkbenchOverviewAlertAuditSinkBatch,
  parseWorkbenchOverviewAlertAuditEvent,
  parseWorkbenchOverviewAlertAuditSinkInput,
  workbenchOverviewAlertAuditSinkSignature,
  workbenchOverviewAlertRetryDelayMs,
  type WorkbenchOverviewAlertAuditEvent,
  type WorkbenchOverviewAlertAuditSinkConfig,
  type WorkbenchOverviewAlertAuditSinkView,
} from '@agentix-e/novadb-extension-workbench';
import { isPlainObject } from '../envelope.ts';
import { ConfigError } from '../errors.ts';

/** File inside `dataDir` holding the persisted audit sink backlog and counters. */
export const WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_FILE = 'workbench-overview-alert-audit-sink.json';

const DOCUMENT_KEYS: ReadonlySet<string> = new Set([
  'schema',
  'pending',
  'deliveredEvents',
  'deliveredBatches',
  'failedAttempts',
  'consecutiveFailures',
  'droppedEvents',
  'lastDeliveredAt',
  'lastAttemptAt',
  'lastStatus',
  'lastError',
  'nextAttemptAt',
]);

interface SinkDocument {
  readonly pending: readonly WorkbenchOverviewAlertAuditEvent[];
  readonly deliveredEvents: number;
  readonly deliveredBatches: number;
  readonly failedAttempts: number;
  readonly consecutiveFailures: number;
  readonly droppedEvents: number;
  readonly lastDeliveredAt: string | null;
  readonly lastAttemptAt: string | null;
  readonly lastStatus: number | null;
  readonly lastError: string | null;
  readonly nextAttemptAt: number | null;
}

function isCounter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isNullableStatus(value: unknown): value is number | null {
  return (
    value === null ||
    (typeof value === 'number' && Number.isSafeInteger(value) && value >= 100 && value <= 599)
  );
}

function isNullableError(value: unknown): value is string | null {
  return (
    value === null ||
    (typeof value === 'string' && value.length <= MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_ERROR_LENGTH)
  );
}

function isNullableAttempt(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
}

function decodeDocument(value: unknown): SinkDocument | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!DOCUMENT_KEYS.has(key)) return null;
  }
  if (value['schema'] !== WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_SCHEMA) return null;
  const deliveredEvents = value['deliveredEvents'];
  const deliveredBatches = value['deliveredBatches'];
  const failedAttempts = value['failedAttempts'];
  const consecutiveFailures = value['consecutiveFailures'];
  const droppedEvents = value['droppedEvents'];
  if (
    !isCounter(deliveredEvents) ||
    !isCounter(deliveredBatches) ||
    !isCounter(failedAttempts) ||
    !isCounter(consecutiveFailures) ||
    !isCounter(droppedEvents)
  ) {
    return null;
  }
  let pending: WorkbenchOverviewAlertAuditEvent[];
  try {
    const rawPending = value['pending'];
    if (!Array.isArray(rawPending)) return null;
    if (rawPending.length > MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_PENDING) return null;
    pending = rawPending.map((entry) => parseWorkbenchOverviewAlertAuditEvent(entry));
  } catch {
    return null;
  }
  for (let index = 1; index < pending.length; index += 1) {
    if (pending[index]!.sequence <= pending[index - 1]!.sequence) return null;
  }
  const lastDeliveredAt = value['lastDeliveredAt'];
  const lastAttemptAt = value['lastAttemptAt'];
  const lastStatus = value['lastStatus'];
  const lastError = value['lastError'];
  const nextAttemptAt = value['nextAttemptAt'];
  if (
    !isNullableString(lastDeliveredAt) ||
    !isNullableString(lastAttemptAt) ||
    !isNullableStatus(lastStatus) ||
    !isNullableError(lastError) ||
    !isNullableAttempt(nextAttemptAt)
  ) {
    return null;
  }
  return {
    pending,
    deliveredEvents,
    deliveredBatches,
    failedAttempts,
    consecutiveFailures,
    droppedEvents,
    lastDeliveredAt,
    lastAttemptAt,
    lastStatus,
    lastError,
    nextAttemptAt,
  };
}

/**
 * Validate the optional `overviewAlertAuditSink` server option at startup.
 * Malformed input raises `ConfigError` naming the option.
 */
export function parseWorkbenchOverviewAlertAuditSinkOptions(
  value: unknown,
): WorkbenchOverviewAlertAuditSinkConfig {
  try {
    return parseWorkbenchOverviewAlertAuditSinkInput(value);
  } catch (error) {
    throw new ConfigError('overviewAlertAuditSink', (error as Error).message);
  }
}

/** Options accepted by {@link WorkbenchOverviewAlertAuditSink}. */
export interface WorkbenchOverviewAlertAuditSinkOptions {
  /** Validated sink configuration. */
  readonly config: WorkbenchOverviewAlertAuditSinkConfig;
  /** Optional document path; when set, backlog and counters persist there. */
  readonly filePath?: string;
  /** Injectable clock returning epoch milliseconds. */
  readonly now?: () => number;
  /** Injectable transport; defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
}

/** Bounded persisted backlog of audit events shipped to one external endpoint. */
export class WorkbenchOverviewAlertAuditSink {
  readonly #config: WorkbenchOverviewAlertAuditSinkConfig;
  readonly #filePath: string | null;
  readonly #now: () => number;
  readonly #fetch: typeof fetch;
  #pending: WorkbenchOverviewAlertAuditEvent[] = [];
  #deliveredEvents = 0;
  #deliveredBatches = 0;
  #failedAttempts = 0;
  #consecutiveFailures = 0;
  #droppedEvents = 0;
  #lastDeliveredAt: string | null = null;
  #lastAttemptAt: string | null = null;
  #lastStatus: number | null = null;
  #lastError: string | null = null;
  #nextAttemptAt: number | null = null;
  #flushing: Promise<void> | null = null;
  #queued = false;

  constructor(options: WorkbenchOverviewAlertAuditSinkOptions) {
    this.#config = options.config;
    this.#filePath = options.filePath ?? null;
    this.#now = options.now ?? (() => Date.now());
    this.#fetch = options.fetch ?? fetch;
    this.#restore();
  }

  #restore(): void {
    if (this.#filePath === null) return;
    let text: string;
    try {
      text = readFileSync(this.#filePath, 'utf8');
    } catch {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    const document = decodeDocument(parsed);
    if (document === null) return;
    this.#pending = [...document.pending];
    this.#deliveredEvents = document.deliveredEvents;
    this.#deliveredBatches = document.deliveredBatches;
    this.#failedAttempts = document.failedAttempts;
    this.#consecutiveFailures = document.consecutiveFailures;
    this.#droppedEvents = document.droppedEvents;
    this.#lastDeliveredAt = document.lastDeliveredAt;
    this.#lastAttemptAt = document.lastAttemptAt;
    this.#lastStatus = document.lastStatus;
    this.#lastError = document.lastError;
    this.#nextAttemptAt = document.nextAttemptAt;
  }

  #save(): void {
    if (this.#filePath === null) return;
    const payload = `${JSON.stringify({
      schema: WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_SCHEMA,
      pending: this.#pending,
      deliveredEvents: this.#deliveredEvents,
      deliveredBatches: this.#deliveredBatches,
      failedAttempts: this.#failedAttempts,
      consecutiveFailures: this.#consecutiveFailures,
      droppedEvents: this.#droppedEvents,
      lastDeliveredAt: this.#lastDeliveredAt,
      lastAttemptAt: this.#lastAttemptAt,
      lastStatus: this.#lastStatus,
      lastError: this.#lastError,
      nextAttemptAt: this.#nextAttemptAt,
    })}\n`;
    const temporary = `${this.#filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dirname(this.#filePath), { recursive: true });
      writeFileSync(temporary, payload, { encoding: 'utf8', mode: 0o600 });
      renameSync(temporary, this.#filePath);
    } catch {
      try {
        unlinkSync(temporary);
      } catch {
        // A write that failed before creating the temporary file leaves nothing to remove.
      }
    }
  }

  /**
   * Append one audit event to the backlog. When the backlog exceeds the
   * bound, the oldest events are evicted and counted as dropped.
   */
  enqueue(event: WorkbenchOverviewAlertAuditEvent): void {
    this.#pending.push(event);
    if (this.#pending.length > MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_PENDING) {
      const overflow = this.#pending.length - MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_PENDING;
      this.#pending.splice(0, overflow);
      this.#droppedEvents += overflow;
    }
    this.#save();
  }

  /**
   * Ship pending batches oldest first until the backlog is empty or an
   * attempt fails. Concurrent calls coalesce into one drain pass that reruns
   * when new events arrived during delivery. Never throws.
   */
  async flush(): Promise<void> {
    this.#queued = true;
    if (this.#flushing === null) {
      this.#flushing = this.#drainQueue();
    }
    await this.#flushing;
  }

  async #drainQueue(): Promise<void> {
    try {
      while (this.#queued) {
        this.#queued = false;
        await this.#drain();
      }
    } finally {
      this.#flushing = null;
    }
  }

  async #drain(): Promise<void> {
    while (this.#pending.length > 0) {
      const now = this.#now();
      if (this.#nextAttemptAt !== null && now < this.#nextAttemptAt) return;
      const batch = this.#pending.slice(0, this.#config.batchSize);
      const batchId = `batch-${createHash('sha256')
        .update(JSON.stringify(batch))
        .digest('hex')
        .slice(0, 24)}`;
      const body = formatWorkbenchOverviewAlertAuditSinkBatch(batchId, batch);
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        [WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_HEADER]: batchId,
      };
      if (this.#config.token !== null) {
        headers['authorization'] = `Bearer ${this.#config.token}`;
      }
      if (this.#config.secret !== null) {
        headers[WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_SIGNATURE_HEADER] =
          workbenchOverviewAlertAuditSinkSignature(this.#config.secret, body);
      }
      let status: number | null = null;
      let error = '';
      try {
        const response = await this.#fetch(this.#config.url, {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(this.#config.timeoutMs),
        });
        const text = await response.text();
        if (response.ok) {
          const sent = new Set(batch);
          this.#pending = this.#pending.filter((event) => !sent.has(event));
          this.#deliveredEvents += batch.length;
          this.#deliveredBatches += 1;
          this.#consecutiveFailures = 0;
          this.#nextAttemptAt = null;
          this.#lastDeliveredAt = new Date(now).toISOString();
          this.#lastAttemptAt = this.#lastDeliveredAt;
          this.#lastStatus = response.status;
          this.#lastError = null;
          this.#save();
          continue;
        }
        status = response.status;
        const detail = text.slice(0, MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_ERROR_LENGTH);
        error =
          detail.length === 0
            ? `audit sink responded ${response.status}`
            : `audit sink responded ${response.status}: ${detail}`;
      } catch (cause) {
        error =
          cause instanceof Error && cause.message.length > 0
            ? cause.message
            : 'audit sink delivery failed';
      }
      this.#failedAttempts += 1;
      this.#consecutiveFailures += 1;
      this.#lastAttemptAt = new Date(now).toISOString();
      this.#lastStatus = status;
      this.#lastError = error.slice(0, MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_ERROR_LENGTH);
      const delay = workbenchOverviewAlertRetryDelayMs({
        attempts: this.#consecutiveFailures,
        baseDelayMs: this.#config.baseDelayMs,
        maxDelayMs: this.#config.maxDelayMs,
        jitterMs: this.#config.jitterMs,
        key: batchId,
      });
      this.#nextAttemptAt = now + delay;
      this.#save();
      return;
    }
  }

  /** Observable, secret-free sink state for the Workbench route. */
  view(): WorkbenchOverviewAlertAuditSinkView {
    return {
      url: this.#config.url,
      authenticated: this.#config.token !== null,
      signed: this.#config.secret !== null,
      pending: this.#pending.length,
      deliveredEvents: this.#deliveredEvents,
      droppedEvents: this.#droppedEvents,
      failedAttempts: this.#failedAttempts,
      lastDeliveredAt: this.#lastDeliveredAt,
      lastAttemptAt: this.#lastAttemptAt,
      lastStatus: this.#lastStatus,
      lastError: this.#lastError,
    };
  }
}

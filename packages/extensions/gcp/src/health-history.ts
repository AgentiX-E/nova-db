import { GCP_CONNECTOR_ID_PATTERN } from './connectors.ts';
import { GCP_CONNECTOR_KINDS, type GcpConnectorKind } from './credentials.ts';

/** Schema version of the persisted health probe history snapshot. */
export const GCP_HEALTH_PROBES_SCHEMA = 1;

/** Most health probe records retained before the oldest are dropped. */
export const MAX_GCP_HEALTH_PROBES = 64;

/** Default number of probe records a history read returns. */
export const DEFAULT_GCP_HEALTH_PROBE_LIMIT = 20;

/** Largest number of probe records a history read returns. */
export const MAX_GCP_HEALTH_PROBE_LIMIT = 200;

/** Longest failure message retained on one probe record. */
export const MAX_GCP_HEALTH_MESSAGE_LENGTH = 512;

/** Longest latency recorded for one probe (one hour in milliseconds). */
export const MAX_GCP_HEALTH_LATENCY_MS = 3600000;

/** One recorded GCP connector health probe. */
export interface GcpHealthProbeRecord {
  readonly at: number;
  readonly connectorId: string;
  readonly connectorKind: GcpConnectorKind;
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly message: string | null;
}

/** Persisted, bounded health probe history. */
export interface GcpHealthProbeSnapshot {
  readonly schema: 1;
  readonly probes: readonly GcpHealthProbeRecord[];
}

/** Durable storage port for the health probe history. */
export interface GcpHealthHistoryPersistence {
  /** Stored snapshot, or null when nothing was persisted yet. */
  load(): unknown;
  /** Persist the full snapshot after a probe was recorded. */
  save(snapshot: GcpHealthProbeSnapshot): void;
}

/** Input of one recorded probe; `at` is the completion timestamp. */
export interface GcpHealthProbeInput {
  readonly at: number;
  readonly connectorId: string;
  readonly connectorKind: GcpConnectorKind;
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly message: string | null;
}

/** Validated query for the health probe history. */
export interface GcpHealthProbeQuery {
  readonly connectorId?: string;
  readonly limit?: number;
}

/** One page of health probe history, newest first. */
export interface GcpHealthProbePage {
  readonly probes: readonly GcpHealthProbeRecord[];
  /** Number of retained probes matching the connector filter. */
  readonly matched: number;
}

/** Bounded in-memory health probe history with an optional persistence hook. */
export interface GcpHealthHistory {
  record(input: GcpHealthProbeInput): GcpHealthProbeRecord;
  list(query?: GcpHealthProbeQuery): GcpHealthProbePage;
  snapshot(): GcpHealthProbeSnapshot;
  size(): number;
}

export interface GcpHealthHistoryOptions {
  /** Persisted snapshot restored before any probe is recorded. */
  readonly snapshot?: unknown;
  /** Called with the full snapshot after every recorded probe. */
  readonly onChange?: (snapshot: GcpHealthProbeSnapshot) => void;
  /** Retained probes before the oldest are dropped. */
  readonly capacity?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLatency(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_GCP_HEALTH_LATENCY_MS
  );
}

/** Clamp a failure message to the stored length bound; null stays null. */
export function clampGcpHealthMessage(message: string | null): string | null {
  if (message === null) return null;
  return message.length > MAX_GCP_HEALTH_MESSAGE_LENGTH
    ? message.slice(0, MAX_GCP_HEALTH_MESSAGE_LENGTH)
    : message;
}

function parseRecord(raw: unknown): GcpHealthProbeRecord | null {
  if (!isRecord(raw)) return null;
  if (typeof raw['at'] !== 'number' || !Number.isSafeInteger(raw['at']) || raw['at'] < 0) {
    return null;
  }
  const connectorId = raw['connectorId'];
  if (typeof connectorId !== 'string' || !GCP_CONNECTOR_ID_PATTERN.test(connectorId)) return null;
  const connectorKind = raw['connectorKind'];
  if (
    typeof connectorKind !== 'string' ||
    !(GCP_CONNECTOR_KINDS as readonly string[]).includes(connectorKind)
  ) {
    return null;
  }
  if (typeof raw['ok'] !== 'boolean') return null;
  if (!isLatency(raw['latencyMs'])) return null;
  const message = raw['message'];
  if (message !== null && typeof message !== 'string') return null;
  if (typeof message === 'string' && message.length > MAX_GCP_HEALTH_MESSAGE_LENGTH) return null;
  return Object.freeze({
    at: raw['at'],
    connectorId,
    connectorKind: connectorKind as GcpConnectorKind,
    ok: raw['ok'],
    latencyMs: raw['latencyMs'],
    message,
  });
}

/**
 * Restore a persisted probe history. Storage is untrusted input: entries that
 * are not a complete probe record are skipped, and anything that is not a
 * schema 1 `{schema, probes}` document restores an empty history.
 */
export function parseGcpHealthProbeSnapshot(
  snapshot: unknown,
): readonly GcpHealthProbeRecord[] {
  if (!isRecord(snapshot)) return Object.freeze([]);
  if (snapshot['schema'] !== GCP_HEALTH_PROBES_SCHEMA) return Object.freeze([]);
  if (!Array.isArray(snapshot['probes'])) return Object.freeze([]);
  const probes: GcpHealthProbeRecord[] = [];
  for (const raw of snapshot['probes']) {
    if (probes.length >= MAX_GCP_HEALTH_PROBES) break;
    const record = parseRecord(raw);
    if (record !== null) probes.push(record);
  }
  return Object.freeze(probes);
}

function capacityOf(value: number | undefined): number {
  if (
    value === undefined ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_GCP_HEALTH_PROBES
  ) {
    return MAX_GCP_HEALTH_PROBES;
  }
  return value;
}

export function createGcpHealthHistory(
  options: GcpHealthHistoryOptions = {},
): GcpHealthHistory {
  const capacity = capacityOf(options.capacity);
  const onChange = options.onChange;
  const probes: GcpHealthProbeRecord[] = [...parseGcpHealthProbeSnapshot(options.snapshot)].slice(-capacity);

  const takeSnapshot = (): GcpHealthProbeSnapshot =>
    Object.freeze({ schema: GCP_HEALTH_PROBES_SCHEMA, probes: Object.freeze([...probes]) });

  return {
    record(input) {
      const record = Object.freeze({
        at: input.at,
        connectorId: input.connectorId,
        connectorKind: input.connectorKind,
        ok: input.ok,
        latencyMs: input.latencyMs,
        message: clampGcpHealthMessage(input.message),
      });
      probes.push(record);
      while (probes.length > capacity) probes.shift();
      if (onChange !== undefined) onChange(takeSnapshot());
      return record;
    },
    list(query = {}) {
      const filtered = query.connectorId === undefined
        ? probes
        : probes.filter((probe) => probe.connectorId === query.connectorId);
      const limit = query.limit ?? DEFAULT_GCP_HEALTH_PROBE_LIMIT;
      const page = filtered.slice(-limit).reverse();
      return Object.freeze({
        probes: Object.freeze(page),
        matched: filtered.length,
      });
    },
    snapshot() {
      return takeSnapshot();
    },
    size() {
      return probes.length;
    },
  };
}

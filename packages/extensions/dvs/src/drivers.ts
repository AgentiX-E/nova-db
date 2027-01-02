import { createHash } from 'node:crypto';
import { NovaError } from './errors.ts';
import { parseNovadbEndpoint } from './registry.ts';
import type { ConnectorRegistration } from './registry.ts';

export const DEFAULT_DVS_REQUEST_TIMEOUT_MS = 5000;
export const MAX_DVS_PULL_PAGES = 100;
export const DVS_TABLE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,127}$/;

export interface DvsColumn {
  readonly name: string;
  readonly type: string;
}

export interface DvsWatermark {
  readonly groupId: string;
  readonly lsn: number;
}

export interface DvsSnapshot {
  readonly table: string;
  readonly columns: readonly DvsColumn[];
  readonly rows: readonly (readonly unknown[])[];
  readonly watermark: DvsWatermark;
  readonly replayDigest: string;
}

export interface DvsConnectorHealth {
  readonly state: 'up' | 'down';
  readonly ok: boolean;
  readonly reason?: string;
}

export interface DvsTokenSource {
  getAccessToken(registration: ConnectorRegistration): string | Promise<string>;
}

export interface DvsDriverContext {
  readonly requestTimeoutMs: number;
  readonly tokenSource: DvsTokenSource | null;
}

export interface DvsPushResult {
  readonly applied: number;
}

export interface DvsConnectorDriver {
  readonly kind: string;
  health(registration: ConnectorRegistration, context: DvsDriverContext): Promise<DvsConnectorHealth>;
  pull?(registration: ConnectorRegistration, table: string, context: DvsDriverContext): Promise<DvsSnapshot>;
  push?(
    registration: ConnectorRegistration,
    items: readonly unknown[],
    context: DvsDriverContext,
  ): Promise<DvsPushResult>;
}

export type DvsConnectorDrivers = ReadonlyMap<string, DvsConnectorDriver>;

const NOVADB_COLUMNS: readonly DvsColumn[] = Object.freeze([
  Object.freeze({ name: 'key', type: 'string' }),
  Object.freeze({ name: 'value', type: 'json' }),
  Object.freeze({ name: 'version', type: 'bigint' }),
  Object.freeze({ name: 'lsn', type: 'bigint' }),
]);

const NOVADB_WATERMARK_GROUP = 'novadb';
const NOVADB_PAGE_LIMIT = '1000';

export function isValidDvsTableName(table: string): boolean {
  return DVS_TABLE_NAME_PATTERN.test(table);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) sorted[key] = canonicalize(value[key]);
    return sorted;
  }
  return value;
}

/**
 * Digest over `{columns:[name], rows}` canonical JSON. Object keys inside row
 * values are sorted so equal snapshots always hash identically.
 */
export function replayDigest(
  columns: readonly DvsColumn[],
  rows: readonly (readonly unknown[])[],
): string {
  const canonical = JSON.stringify({
    columns: columns.map((column) => column.name),
    rows: rows.map((row) => row.map(canonicalize)),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function peerProtocolError(connectorId: string, failure: string): NovaError {
  return new NovaError('E_PEER_PROTOCOL', `novadb peer violated the connector protocol: ${failure}`, {
    connectorId,
  });
}

async function authorizationHeader(
  registration: ConnectorRegistration,
  context: DvsDriverContext,
): Promise<Record<string, string>> {
  if (context.tokenSource === null) return {};
  let token: string;
  try {
    token = await context.tokenSource.getAccessToken(registration);
  } catch (error) {
    throw new NovaError('E_CONNECTOR_UNREACHABLE', `token source failed: ${String(error)}`, {
      connectorId: registration.id,
    });
  }
  return { authorization: `Bearer ${token}` };
}

async function requestJson(
  url: string,
  init: RequestInit,
  registration: ConnectorRegistration,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw new NovaError('E_CONNECTOR_UNREACHABLE', `novadb peer request failed: ${String(error)}`, {
      connectorId: registration.id,
    });
  }
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 200);
    throw new NovaError(
      'E_PEER_REFUSED',
      `novadb peer answered ${response.status}${detail.length === 0 ? '' : `: ${detail}`}`,
      { connectorId: registration.id, status: response.status },
    );
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw peerProtocolError(registration.id, 'response is not valid JSON');
  }
  if (!isRecord(body)) throw peerProtocolError(registration.id, 'response is not an object');
  return body;
}

function mapStoredRow(value: unknown, connectorId: string): readonly unknown[] {
  if (!isRecord(value)) throw peerProtocolError(connectorId, 'row is not an object');
  const version = value['version'];
  const lsn = value['lsn'];
  if (typeof version !== 'number') throw peerProtocolError(connectorId, 'row version is not a number');
  if (typeof lsn !== 'number') throw peerProtocolError(connectorId, 'row lsn is not a number');
  if (!Object.prototype.hasOwnProperty.call(value, 'key')) {
    throw peerProtocolError(connectorId, 'row key is missing');
  }
  if (!Object.prototype.hasOwnProperty.call(value, 'value')) {
    throw peerProtocolError(connectorId, 'row value is missing');
  }
  return [value['key'], value['value'], version, lsn];
}

async function novadbHealth(
  registration: ConnectorRegistration,
  context: DvsDriverContext,
): Promise<DvsConnectorHealth> {
  const base = parseNovadbEndpoint(registration.location);
  try {
    const headers = await authorizationHeader(registration, context);
    const response = await fetch(`${base}/capabilities`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(context.requestTimeoutMs),
    });
    if (!response.ok) {
      return { state: 'down', ok: false, reason: `peer answered ${response.status}` };
    }
    const body: unknown = await response.json();
    const results = isRecord(body) ? body['results'] : null;
    if (!isRecord(results) || !Array.isArray(results['capabilities'])) {
      return { state: 'down', ok: false, reason: 'peer capabilities response is malformed' };
    }
    return { state: 'up', ok: true };
  } catch (error) {
    return { state: 'down', ok: false, reason: String(error) };
  }
}

async function novadbPull(
  registration: ConnectorRegistration,
  table: string,
  context: DvsDriverContext,
): Promise<DvsSnapshot> {
  const base = parseNovadbEndpoint(registration.location);
  const headers = await authorizationHeader(registration, context);
  const rows: (readonly unknown[])[] = [];
  let cursor: string | null = null;
  let lsn = 0;
  let pages = 0;
  do {
    pages += 1;
    if (pages > MAX_DVS_PULL_PAGES) {
      throw peerProtocolError(registration.id, `pagination exceeded ${MAX_DVS_PULL_PAGES} pages`);
    }
    const url = new URL(`${base}/tables/${encodeURIComponent(table)}/items`);
    url.searchParams.set('limit', NOVADB_PAGE_LIMIT);
    url.searchParams.set('order', 'asc');
    if (cursor !== null) url.searchParams.set('cursor', cursor);
    const body = await requestJson(
      url.toString(),
      { method: 'GET', headers },
      registration,
      context.requestTimeoutMs,
    );
    const results = body['results'];
    if (!isRecord(results)) throw peerProtocolError(registration.id, 'results is not an object');
    const pageRows = results['rows'];
    if (!Array.isArray(pageRows)) throw peerProtocolError(registration.id, 'results.rows is not an array');
    const nextCursor = results['nextCursor'];
    if (nextCursor !== null && typeof nextCursor !== 'string') {
      throw peerProtocolError(registration.id, 'nextCursor is neither a string nor null');
    }
    const applied = body['applied'];
    if (typeof applied !== 'number' || !Number.isFinite(applied)) {
      throw peerProtocolError(registration.id, 'applied is not a finite number');
    }
    lsn = applied;
    for (const row of pageRows) rows.push(mapStoredRow(row, registration.id));
    cursor = nextCursor;
  } while (cursor !== null);
  const columns = NOVADB_COLUMNS;
  return {
    table,
    columns,
    rows,
    watermark: { groupId: NOVADB_WATERMARK_GROUP, lsn },
    replayDigest: replayDigest(columns, rows),
  };
}

function createNovadbDriver(): DvsConnectorDriver {
  return {
    kind: 'novadb',
    health: novadbHealth,
    pull: novadbPull,
  };
}

/**
 * Built-in driver table. Cloud extensions and embedders can override a kind
 * or contribute a new one without touching the gateway.
 */
export function createDvsDrivers(overrides?: ReadonlyMap<string, DvsConnectorDriver>): DvsConnectorDrivers {
  const drivers = new Map<string, DvsConnectorDriver>([['novadb', createNovadbDriver()]]);
  if (overrides !== undefined) {
    for (const [kind, driver] of overrides) drivers.set(kind, driver);
  }
  return drivers;
}

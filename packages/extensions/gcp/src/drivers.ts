import { GCP_CONNECTOR_KINDS, type GcpConnectorKind } from './credentials.ts';
import type { GcpConnectorTarget } from './connectors.ts';
import { NovaError } from './errors.ts';

export const DEFAULT_GCP_REQUEST_TIMEOUT_MS = 5000;
export const MAX_GCP_CONNECTOR_ITEMS = 100;
export const DEFAULT_GCP_ENDPOINTS: Readonly<Record<GcpConnectorKind, string>> = Object.freeze({
  bigquery: 'https://bigquery.googleapis.com',
  gcs: 'https://storage.googleapis.com',
  pubsub: 'https://pubsub.googleapis.com',
});

/**
 * OAuth bearer token source for upstream GCP REST calls. The extension never
 * stores or persists tokens: hosts inject whichever chain they trust
 * (application default credentials, workload identity or a sealed vault).
 */
export interface GcpTokenSource {
  getAccessToken(): Promise<string>;
}

export interface GcpDriverContext {
  /** Custom REST base URL (emulators and tests); null uses the official GCP hosts. */
  readonly endpoint: string | null;
  readonly requestTimeoutMs: number;
  readonly tokenSource: GcpTokenSource | null;
  readonly target: GcpConnectorTarget;
}

export interface GcpConnectorPullResult {
  readonly rows: readonly unknown[];
  readonly nextCursor: string | null;
  readonly degraded: boolean;
}

export interface GcpConnectorPushResult {
  readonly applied: number;
  readonly degraded: boolean;
}

export interface GcpConnectorHealth {
  readonly ok: boolean;
  readonly message: string | null;
}

/**
 * A connector driver is the executable half of a GCP connector kind. Pull and
 * push are optional so an overridden kind can refuse a direction explicitly
 * instead of faking it.
 */
export interface GcpConnectorDriver {
  readonly kind: GcpConnectorKind;
  pull?(
    query: unknown,
    cursor: string | null,
    context: GcpDriverContext,
  ): Promise<GcpConnectorPullResult>;
  push?(items: unknown, context: GcpDriverContext): Promise<GcpConnectorPushResult>;
  health(context: GcpDriverContext): Promise<GcpConnectorHealth>;
}

type GcpRequestBody =
  | { readonly kind: 'json'; readonly value: unknown }
  | { readonly kind: 'text'; readonly value: string; readonly contentType: string };

interface GcpFetchOptions {
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly body?: GcpRequestBody;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Resolve the REST base URL for one GCP service, trimming trailing slashes. */
export function resolveGcpEndpoint(service: GcpConnectorKind, endpoint: string | null): string {
  return (endpoint ?? DEFAULT_GCP_ENDPOINTS[service]).replace(/\/+$/u, '');
}

function requireQueryObject(query: unknown): Record<string, unknown> {
  if (!isRecord(query)) {
    throw new NovaError('E_GCP_BAD_QUERY', 'query must be an object');
  }
  return query;
}

function requireString(source: Record<string, unknown>, field: string): string {
  const value = source[field];
  if (typeof value !== 'string' || value.length === 0) {
    throw new NovaError('E_GCP_BAD_QUERY', `${field} must be a non-empty string`, { field });
  }
  return value;
}

function optionalString(source: Record<string, unknown>, field: string): string | undefined {
  const value = source[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0) {
    throw new NovaError('E_GCP_BAD_QUERY', `${field} must be a non-empty string`, { field });
  }
  return value;
}

function optionalInteger(
  source: Record<string, unknown>,
  field: string,
  min: number,
  max: number,
): number | undefined {
  const value = source[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new NovaError('E_GCP_BAD_QUERY', `${field} must be an integer in [${min}, ${max}]`, {
      field,
    });
  }
  return value;
}

function itemObjects(items: unknown): Record<string, unknown>[] {
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_GCP_CONNECTOR_ITEMS) {
    throw new NovaError(
      'E_GCP_BAD_QUERY',
      `items must be an array of 1..${MAX_GCP_CONNECTOR_ITEMS} objects`,
    );
  }
  return items.map((item, index) => {
    if (!isRecord(item)) {
      throw new NovaError('E_GCP_BAD_QUERY', `items[${index}] must be an object`, {
        field: 'items',
      });
    }
    return item;
  });
}

function parseAttributes(value: unknown): Readonly<Record<string, string>> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new NovaError('E_GCP_BAD_QUERY', 'attributes must be an object', {
      field: 'attributes',
    });
  }
  const attributes: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw !== 'string') {
      throw new NovaError('E_GCP_BAD_QUERY', `attributes.${key} must be a string`, {
        field: 'attributes',
      });
    }
    attributes[key] = raw;
  }
  return Object.freeze(attributes);
}

async function gcpFetch(
  context: GcpDriverContext,
  service: GcpConnectorKind,
  options: GcpFetchOptions,
): Promise<Response> {
  const base = resolveGcpEndpoint(service, context.endpoint);
  const headers: Record<string, string> = { accept: 'application/json' };
  if (context.tokenSource !== null) {
    headers['authorization'] = `Bearer ${await context.tokenSource.getAccessToken()}`;
  }
  let body: string | undefined;
  if (options.body !== undefined) {
    if (options.body.kind === 'json') {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.body.value);
    } else {
      headers['content-type'] = options.body.contentType;
      body = options.body.value;
    }
  }
  let response: Response;
  try {
    response = await fetch(`${base}${options.path}`, {
      method: options.method,
      headers,
      ...(body === undefined ? {} : { body }),
      signal: AbortSignal.timeout(context.requestTimeoutMs),
    });
  } catch (error) {
    throw new NovaError(
      'E_GCP_CONNECTOR_FAILED',
      `GCP ${service} request failed: ${String(error)}`,
      { service },
    );
  }
  if (!response.ok) {
    let detail = '';
    try {
      detail = (await response.text()).slice(0, 200);
    } catch {
      detail = '';
    }
    throw new NovaError(
      'E_GCP_CONNECTOR_FAILED',
      `GCP ${service} responded with ${response.status}: ${detail}`,
      { service, status: response.status },
    );
  }
  return response;
}

async function readJsonRecord(
  response: Response,
  service: GcpConnectorKind,
): Promise<Record<string, unknown>> {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    throw new NovaError(
      'E_GCP_CONNECTOR_FAILED',
      `GCP ${service} returned malformed JSON: ${String(error)}`,
      { service },
    );
  }
  if (!isRecord(payload)) {
    throw new NovaError('E_GCP_CONNECTOR_FAILED', `GCP ${service} response must be a JSON object`, {
      service,
    });
  }
  return payload;
}

function optionalCursorToken(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

const gcsDriver: GcpConnectorDriver = {
  kind: 'gcs',
  async pull(query, cursor, context) {
    const target = context.target as Extract<GcpConnectorTarget, { kind: 'gcs' }>;
    const request = requireQueryObject(query);
    const name = optionalString(request, 'name');
    const bucket = encodeURIComponent(target.bucket);
    if (name !== undefined) {
      const response = await gcpFetch(context, 'gcs', {
        method: 'GET',
        path: `/storage/v1/b/${bucket}/o/${encodeURIComponent(name)}?alt=media`,
      });
      return {
        rows: [
          { name, content: await response.text(), contentType: response.headers.get('content-type') },
        ],
        nextCursor: null,
        degraded: false,
      };
    }
    const prefix = optionalString(request, 'prefix') ?? target.prefix;
    const maxResults = optionalInteger(request, 'maxResults', 1, 1000);
    const params = new URLSearchParams();
    if (prefix !== null) params.set('prefix', prefix);
    if (maxResults !== undefined) params.set('maxResults', String(maxResults));
    if (cursor !== null) params.set('pageToken', cursor);
    const search = params.toString();
    const payload = await readJsonRecord(
      await gcpFetch(context, 'gcs', {
        method: 'GET',
        path: `/storage/v1/b/${bucket}/o${search.length === 0 ? '' : `?${search}`}`,
      }),
      'gcs',
    );
    const rawItems = Array.isArray(payload['items']) ? payload['items'] : [];
    const rows: Record<string, unknown>[] = [];
    for (const raw of rawItems) {
      if (!isRecord(raw) || typeof raw['name'] !== 'string') continue;
      const size = Number(raw['size']);
      rows.push({
        name: raw['name'],
        size: Number.isFinite(size) ? size : 0,
        updated: typeof raw['updated'] === 'string' ? raw['updated'] : null,
      });
    }
    return { rows, nextCursor: optionalCursorToken(payload['nextPageToken']), degraded: false };
  },
  async push(items, context) {
    const target = context.target as Extract<GcpConnectorTarget, { kind: 'gcs' }>;
    const entries = itemObjects(items).map((item) => ({
      name: requireString(item, 'name'),
      content: requireString(item, 'content'),
      contentType: optionalString(item, 'contentType'),
    }));
    const bucket = encodeURIComponent(target.bucket);
    for (const entry of entries) {
      const params = new URLSearchParams({ uploadType: 'media', name: entry.name });
      await gcpFetch(context, 'gcs', {
        method: 'POST',
        path: `/upload/storage/v1/b/${bucket}/o?${params.toString()}`,
        body: {
          kind: 'text',
          value: entry.content,
          contentType: entry.contentType ?? 'application/octet-stream',
        },
      });
    }
    return { applied: entries.length, degraded: false };
  },
  async health(context) {
    const target = context.target as Extract<GcpConnectorTarget, { kind: 'gcs' }>;
    await gcpFetch(context, 'gcs', {
      method: 'GET',
      path: `/storage/v1/b/${encodeURIComponent(target.bucket)}`,
    });
    return { ok: true, message: null };
  },
};

const bigqueryDriver: GcpConnectorDriver = {
  kind: 'bigquery',
  async pull(query, cursor, context) {
    const target = context.target as Extract<GcpConnectorTarget, { kind: 'bigquery' }>;
    const request = requireQueryObject(query);
    const sql = requireString(request, 'sql');
    const maxResults = optionalInteger(request, 'maxResults', 1, 1000);
    const payload = await readJsonRecord(
      await gcpFetch(context, 'bigquery', {
        method: 'POST',
        path: `/bigquery/v2/projects/${encodeURIComponent(target.project)}/queries`,
        body: {
          kind: 'json',
          value: {
            query: sql,
            useLegacySql: false,
            ...(maxResults === undefined ? {} : { maxResults }),
            ...(cursor === null ? {} : { pageToken: cursor }),
          },
        },
      }),
      'bigquery',
    );
    if (payload['jobComplete'] === false) {
      throw new NovaError('E_GCP_CONNECTOR_FAILED', 'BigQuery query did not complete synchronously', {
        service: 'bigquery',
      });
    }
    const schema = isRecord(payload['schema']) ? payload['schema'] : {};
    const fields = Array.isArray(schema['fields']) ? schema['fields'] : [];
    const names = fields.map((field, index) =>
      isRecord(field) && typeof field['name'] === 'string' ? field['name'] : `column_${index}`,
    );
    const rawRows = Array.isArray(payload['rows']) ? payload['rows'] : [];
    const rows: Record<string, unknown>[] = [];
    for (const raw of rawRows) {
      if (!isRecord(raw) || !Array.isArray(raw['f'])) continue;
      const row: Record<string, unknown> = {};
      const cells = raw['f'] as unknown[];
      for (let index = 0; index < cells.length; index += 1) {
        const cell = cells[index];
        const name = names[index] ?? `column_${index}`;
        row[name] = isRecord(cell) && cell['v'] !== undefined ? cell['v'] : null;
      }
      rows.push(row);
    }
    return { rows, nextCursor: optionalCursorToken(payload['pageToken']), degraded: false };
  },
  async push(items, context) {
    const target = context.target as Extract<GcpConnectorTarget, { kind: 'bigquery' }>;
    const entries = itemObjects(items);
    const payload = await readJsonRecord(
      await gcpFetch(context, 'bigquery', {
        method: 'POST',
        path: `/bigquery/v2/projects/${encodeURIComponent(target.project)}/datasets/${encodeURIComponent(target.dataset)}/tables/${encodeURIComponent(target.table)}/insertAll`,
        body: { kind: 'json', value: { rows: entries.map((entry) => ({ json: entry })) } },
      }),
      'bigquery',
    );
    const insertErrors = payload['insertErrors'];
    if (Array.isArray(insertErrors) && insertErrors.length > 0) {
      throw new NovaError('E_GCP_CONNECTOR_FAILED', 'BigQuery insertAll reported row errors', {
        service: 'bigquery',
        insertErrors: insertErrors.length,
      });
    }
    return { applied: entries.length, degraded: false };
  },
  async health(context) {
    const target = context.target as Extract<GcpConnectorTarget, { kind: 'bigquery' }>;
    await gcpFetch(context, 'bigquery', {
      method: 'GET',
      path: `/bigquery/v2/projects/${encodeURIComponent(target.project)}/datasets/${encodeURIComponent(target.dataset)}/tables/${encodeURIComponent(target.table)}`,
    });
    return { ok: true, message: null };
  },
};

const pubsubDriver: GcpConnectorDriver = {
  kind: 'pubsub',
  async pull(query, _cursor, context) {
    const target = context.target as Extract<GcpConnectorTarget, { kind: 'pubsub' }>;
    const request = requireQueryObject(query);
    const subscription = requireString(request, 'subscription');
    const maxMessages = optionalInteger(request, 'maxMessages', 1, 1000);
    const payload = await readJsonRecord(
      await gcpFetch(context, 'pubsub', {
        method: 'POST',
        path: `/v1/projects/${encodeURIComponent(target.project)}/subscriptions/${encodeURIComponent(subscription)}:pull`,
        body: { kind: 'json', value: maxMessages === undefined ? {} : { maxMessages } },
      }),
      'pubsub',
    );
    const received = Array.isArray(payload['receivedMessages']) ? payload['receivedMessages'] : [];
    const rows = received.map((entry) => {
      const record = isRecord(entry) ? entry : {};
      const message = isRecord(record['message']) ? record['message'] : {};
      const data =
        typeof message['data'] === 'string'
          ? Buffer.from(message['data'], 'base64').toString('utf8')
          : '';
      return {
        ackId: typeof record['ackId'] === 'string' ? record['ackId'] : '',
        messageId: typeof message['messageId'] === 'string' ? message['messageId'] : '',
        data,
        attributes: isRecord(message['attributes']) ? message['attributes'] : {},
        publishTime: typeof message['publishTime'] === 'string' ? message['publishTime'] : null,
      };
    });
    return { rows, nextCursor: null, degraded: false };
  },
  async push(items, context) {
    const target = context.target as Extract<GcpConnectorTarget, { kind: 'pubsub' }>;
    const entries = itemObjects(items).map((item) => ({
      data: requireString(item, 'data'),
      attributes: parseAttributes(item['attributes']),
    }));
    const payload = await readJsonRecord(
      await gcpFetch(context, 'pubsub', {
        method: 'POST',
        path: `/v1/projects/${encodeURIComponent(target.project)}/topics/${encodeURIComponent(target.topic)}:publish`,
        body: {
          kind: 'json',
          value: {
            messages: entries.map((entry) => ({
              data: Buffer.from(entry.data, 'utf8').toString('base64'),
              ...(entry.attributes === undefined ? {} : { attributes: entry.attributes }),
            })),
          },
        },
      }),
      'pubsub',
    );
    const messageIds = payload['messageIds'];
    if (!Array.isArray(messageIds) || messageIds.length !== entries.length) {
      throw new NovaError(
        'E_GCP_CONNECTOR_FAILED',
        'Pub/Sub publish returned an unexpected message id count',
        { service: 'pubsub' },
      );
    }
    return { applied: messageIds.length, degraded: false };
  },
  async health(context) {
    const target = context.target as Extract<GcpConnectorTarget, { kind: 'pubsub' }>;
    await gcpFetch(context, 'pubsub', {
      method: 'GET',
      path: `/v1/projects/${encodeURIComponent(target.project)}/topics/${encodeURIComponent(target.topic)}`,
    });
    return { ok: true, message: null };
  },
};

const DEFAULT_DRIVERS: Readonly<Record<GcpConnectorKind, GcpConnectorDriver>> = Object.freeze({
  bigquery: bigqueryDriver,
  gcs: gcsDriver,
  pubsub: pubsubDriver,
});

/**
 * Build the per-kind driver table. Second-party extensions may override any
 * kind with a driver that implements the same closed interface.
 */
export function createGcpDrivers(
  overrides?: Partial<Record<GcpConnectorKind, GcpConnectorDriver>>,
): ReadonlyMap<GcpConnectorKind, GcpConnectorDriver> {
  const drivers = new Map<GcpConnectorKind, GcpConnectorDriver>();
  for (const kind of GCP_CONNECTOR_KINDS) {
    drivers.set(kind, overrides?.[kind] ?? DEFAULT_DRIVERS[kind]);
  }
  return drivers;
}

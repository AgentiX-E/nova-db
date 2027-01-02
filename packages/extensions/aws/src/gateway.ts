import {
  AWS_CONNECTOR_KINDS,
  DEFAULT_AWS_CREDENTIALS,
  awsCredentialDescriptor,
  parseAwsCredentialsUpdate,
  type AwsConnectorKind,
  type AwsCredentialsConfig,
} from './credentials.ts';
import {
  AWS_CONNECTOR_ID_PATTERN,
  createAwsConnectorRegistry,
  parseAwsConnectorLocation,
  type AwsConnectorRegistration,
  type AwsConnectorRegistry,
  type AwsConnectorSnapshot,
} from './connectors.ts';
import {
  AWS_CONNECTOR_AUDIT_ACTIONS,
  AWS_CONNECTOR_AUDIT_FORMATS,
  MAX_AWS_CONNECTOR_AUDIT_LIMIT,
  formatAwsConnectorAuditJsonl,
  type AwsConnectorAuditAction,
  type AwsConnectorAuditFormat,
  type AwsConnectorAuditQuery,
} from './connector-audit.ts';
import {
  AWS_PUSH_APPROVAL_AUDIT_FORMATS,
  AWS_PUSH_APPROVAL_EVENTS,
  AWS_PUSH_APPROVAL_ID_PATTERN,
  AWS_PUSH_APPROVAL_STATES,
  MAX_AWS_PUSH_APPROVAL_AUDIT_LIMIT,
  MAX_AWS_PUSH_APPROVAL_ITEMS,
  MAX_AWS_PUSH_APPROVALS,
  createAwsPushApprovals,
  formatAwsPushApproval,
  formatAwsPushApprovalAuditCsv,
  formatAwsPushApprovalAuditJsonl,
  parseAwsPushApprovalReason,
  type AwsPushApprovalAuditFormat,
  type AwsPushApprovalAuditQuery,
  type AwsPushApprovalEvent,
  type AwsPushApprovalLedger,
  type AwsPushApprovalQuery,
  type AwsPushApprovalState,
  type AwsPushApprovalView,
} from './approvals.ts';
import { createAwsDrivers, type AwsConnectorDriver, type AwsDriverContext } from './drivers.ts';
import { NovaError } from './errors.ts';
import { createAwsCredentialSource, type AwsCredentialSourceHook } from './providers.ts';

export const DEFAULT_AWS_REGION = 'us-east-1';
export const DEFAULT_AWS_REQUEST_TIMEOUT_MS = 5000;
export const MIN_AWS_REQUEST_TIMEOUT_MS = 100;
export const MAX_AWS_REQUEST_TIMEOUT_MS = 60000;

export interface AwsHttpContext {
  readonly tenant: string;
  readonly body: unknown;
  readonly params: Readonly<Record<string, string>>;
  readonly principal: string;
  readonly url: URL;
}

export interface AwsHttpRawReply {
  readonly status: number;
  readonly contentType: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface AwsHttpReply {
  readonly status: number;
  readonly results: unknown;
  readonly applied: number;
  readonly raw?: AwsHttpRawReply;
}

export interface AwsGatewayHost {
  add(method: string, pattern: string, handler: (ctx: AwsHttpContext) => Promise<AwsHttpReply> | AwsHttpReply): void;
  lsn(): number;
}

/** Second-party extension hooks: wrap the credential chain and override connector drivers. */
export interface AwsExtensionOptions {
  readonly credentials?: AwsCredentialSourceHook;
  readonly overrides?: Partial<Record<AwsConnectorKind, AwsConnectorDriver>>;
}

export function defineAwsExtension(options: AwsExtensionOptions): AwsExtensionOptions {
  return Object.freeze({ ...options });
}

/** Durable connector registry supplied by the host (for example a file in the data directory). */
export interface AwsConnectorPersistence {
  /** Stored snapshot, or null when nothing was persisted yet. */
  load(): unknown;
  /** Persist the full snapshot after an accepted registration. */
  save(snapshot: AwsConnectorSnapshot): void;
}

export interface AwsGatewayOptions {
  readonly region?: string;
  readonly endpoint?: string | null;
  readonly requestTimeoutMs?: number;
  readonly extension?: AwsExtensionOptions;
  /** Durable push-approval ledger supplied by the host; omitted keeps approvals in memory. */
  readonly approvals?: AwsPushApprovalLedger;
  /** Durable connector registry supplied by the host; omitted keeps connectors in memory. */
  readonly connectorPersistence?: AwsConnectorPersistence;
}

export interface AwsGateway {
  readonly capability: 'aws';
  readonly connectors: readonly string[];
  readonly registry: AwsConnectorRegistry;
  /**
   * Approve one pending push and execute it once through the connector driver.
   * Reused by the gateway route and by host surfaces such as the Workbench.
   */
  approvePush(
    approvalId: string,
    actor: string,
    decisionReason: string | null,
  ): Promise<AwsPushApprovalView>;
  /** Reject one pending push without touching its connector driver. */
  rejectPush(
    approvalId: string,
    actor: string,
    decisionReason: string | null,
  ): AwsPushApprovalView;
  register(host: AwsGatewayHost): void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function connectorFailure(id: string, kind: string, error: unknown): NovaError {
  if (error instanceof NovaError) return error;
  return new NovaError('E_AWS_CONNECTOR_FAILED', `AWS connector ${id} (${kind}) call failed: ${errorMessage(error)}`, {
    id,
    kind,
  });
}

function parsePullBody(body: unknown): { readonly query: unknown; readonly cursor: string | null } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new NovaError('E_AWS_BAD_QUERY', 'pull request body must be an object');
  }
  const record = body as Record<string, unknown>;
  const query = record['query'] === undefined ? {} : record['query'];
  const cursorRaw = record['cursor'];
  if (cursorRaw !== undefined && (typeof cursorRaw !== 'string' || cursorRaw.length === 0)) {
    throw new NovaError('E_AWS_BAD_QUERY', 'cursor must be a non-empty string', { field: 'cursor' });
  }
  return { query, cursor: cursorRaw === undefined ? null : (cursorRaw as string) };
}

function parsePushBody(body: unknown): { readonly items: unknown; readonly reason: string | null } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new NovaError('E_AWS_BAD_QUERY', 'push request body must be an object');
  }
  const record = body as Record<string, unknown>;
  return { items: record['items'], reason: parseAwsPushApprovalReason(record['reason'], 'reason') };
}

const CONNECTOR_AUDIT_QUERY_KEYS = new Set(['action', 'connectorId', 'after', 'limit', 'format']);

interface ParsedConnectorAuditQuery {
  readonly query: AwsConnectorAuditQuery;
  readonly format: AwsConnectorAuditFormat;
}

function badConnectorAuditQuery(detail: string, field: string): NovaError {
  return new NovaError('E_AWS_BAD_CONNECTORS', detail, { field });
}

function parseConnectorAuditQuery(url: URL): ParsedConnectorAuditQuery {
  for (const key of url.searchParams.keys()) {
    if (!CONNECTOR_AUDIT_QUERY_KEYS.has(key)) {
      throw badConnectorAuditQuery(`audit query parameter ${key} is not declared`, key);
    }
  }
  const actionRaw = url.searchParams.get('action');
  let action: AwsConnectorAuditAction | undefined;
  if (actionRaw !== null) {
    if (!(AWS_CONNECTOR_AUDIT_ACTIONS as readonly string[]).includes(actionRaw)) {
      throw badConnectorAuditQuery(
        `action must be one of ${AWS_CONNECTOR_AUDIT_ACTIONS.join(', ')}`,
        'action',
      );
    }
    action = actionRaw as AwsConnectorAuditAction;
  }
  const connectorIdRaw = url.searchParams.get('connectorId');
  let connectorId: string | undefined;
  if (connectorIdRaw !== null) {
    if (connectorIdRaw.length === 0 || connectorIdRaw.length > 64) {
      throw badConnectorAuditQuery('connectorId must be a non-empty string of at most 64 characters', 'connectorId');
    }
    connectorId = connectorIdRaw;
  }
  const afterRaw = url.searchParams.get('after');
  let after: number | undefined;
  if (afterRaw !== null) {
    if (!/^\d{1,10}$/.test(afterRaw)) {
      throw badConnectorAuditQuery('after must be a non-negative integer of at most 10 digits', 'after');
    }
    after = Number(afterRaw);
  }
  const limitRaw = url.searchParams.get('limit');
  let limit: number | undefined;
  if (limitRaw !== null) {
    if (!/^\d{1,3}$/.test(limitRaw)) {
      throw badConnectorAuditQuery('limit must be an integer between 1 and 200', 'limit');
    }
    const parsed = Number(limitRaw);
    if (parsed < 1 || parsed > MAX_AWS_CONNECTOR_AUDIT_LIMIT) {
      throw badConnectorAuditQuery('limit must be an integer between 1 and 200', 'limit');
    }
    limit = parsed;
  }
  const formatRaw = url.searchParams.get('format');
  let format: AwsConnectorAuditFormat = 'json';
  if (formatRaw !== null) {
    if (!(AWS_CONNECTOR_AUDIT_FORMATS as readonly string[]).includes(formatRaw)) {
      throw badConnectorAuditQuery(
        `format must be one of ${AWS_CONNECTOR_AUDIT_FORMATS.join(', ')}`,
        'format',
      );
    }
    format = formatRaw as AwsConnectorAuditFormat;
  }
  return {
    query: {
      ...(action === undefined ? {} : { action }),
      ...(connectorId === undefined ? {} : { connectorId }),
      ...(after === undefined ? {} : { after }),
      ...(limit === undefined ? {} : { limit }),
    },
    format,
  };
}

function parseDecisionBody(body: unknown): string | null {
  if (body === undefined || body === null) return null;
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw new NovaError('E_AWS_BAD_APPROVAL', 'approval decision body must be an object');
  }
  const record = body as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'reason') {
      throw new NovaError('E_AWS_BAD_APPROVAL', `approval decision field ${key} is not declared`, { field: key });
    }
  }
  return parseAwsPushApprovalReason(record['reason'], 'reason');
}

function parseApprovalQuery(url: URL): AwsPushApprovalQuery {
  for (const key of url.searchParams.keys()) {
    if (key !== 'state' && key !== 'connectorId' && key !== 'limit') {
      throw new NovaError('E_AWS_BAD_APPROVAL', `approval query parameter ${key} is not declared`, {
        field: key,
      });
    }
  }
  const stateRaw = url.searchParams.get('state');
  if (stateRaw !== null && !(AWS_PUSH_APPROVAL_STATES as readonly string[]).includes(stateRaw)) {
    throw new NovaError(
      'E_AWS_BAD_APPROVAL',
      `state must be one of ${AWS_PUSH_APPROVAL_STATES.join(', ')}`,
      { field: 'state' },
    );
  }
  const connectorId = url.searchParams.get('connectorId');
  if (connectorId !== null && !AWS_CONNECTOR_ID_PATTERN.test(connectorId)) {
    throw new NovaError('E_AWS_BAD_APPROVAL', 'connectorId must match a connector identifier', {
      field: 'connectorId',
    });
  }
  const limitRaw = url.searchParams.get('limit');
  let limit: number | undefined;
  if (limitRaw !== null) {
    if (!/^[1-9][0-9]{0,2}$/.test(limitRaw) || Number(limitRaw) > MAX_AWS_PUSH_APPROVALS) {
      throw new NovaError(
        'E_AWS_BAD_APPROVAL',
        `limit must be an integer between 1 and ${MAX_AWS_PUSH_APPROVALS}`,
        { field: 'limit' },
      );
    }
    limit = Number(limitRaw);
  }
  return {
    ...(stateRaw === null ? {} : { state: stateRaw as AwsPushApprovalState }),
    ...(connectorId === null ? {} : { connectorId }),
    ...(limit === undefined ? {} : { limit }),
  };
}

function parseAuditQuery(url: URL): {
  readonly query: AwsPushApprovalAuditQuery;
  readonly format: AwsPushApprovalAuditFormat;
} {
  for (const key of url.searchParams.keys()) {
    if (
      key !== 'approvalId' &&
      key !== 'event' &&
      key !== 'after' &&
      key !== 'limit' &&
      key !== 'format'
    ) {
      throw new NovaError('E_AWS_BAD_APPROVAL', `audit query parameter ${key} is not declared`, {
        field: key,
      });
    }
  }
  const approvalId = url.searchParams.get('approvalId');
  if (approvalId !== null && !AWS_PUSH_APPROVAL_ID_PATTERN.test(approvalId)) {
    throw new NovaError('E_AWS_BAD_APPROVAL', 'approvalId must match an approval identifier', {
      field: 'approvalId',
    });
  }
  const event = url.searchParams.get('event');
  if (event !== null && !(AWS_PUSH_APPROVAL_EVENTS as readonly string[]).includes(event)) {
    throw new NovaError(
      'E_AWS_BAD_APPROVAL',
      `event must be one of ${AWS_PUSH_APPROVAL_EVENTS.join(', ')}`,
      { field: 'event' },
    );
  }
  const afterRaw = url.searchParams.get('after');
  let after: number | undefined;
  if (afterRaw !== null) {
    if (!/^(0|[1-9][0-9]{0,9})$/.test(afterRaw)) {
      throw new NovaError('E_AWS_BAD_APPROVAL', 'after must be a non-negative integer cursor', {
        field: 'after',
      });
    }
    after = Number(afterRaw);
  }
  const limitRaw = url.searchParams.get('limit');
  let limit: number | undefined;
  if (limitRaw !== null) {
    if (
      !/^[1-9][0-9]{0,2}$/.test(limitRaw) ||
      Number(limitRaw) > MAX_AWS_PUSH_APPROVAL_AUDIT_LIMIT
    ) {
      throw new NovaError(
        'E_AWS_BAD_APPROVAL',
        `limit must be an integer between 1 and ${MAX_AWS_PUSH_APPROVAL_AUDIT_LIMIT}`,
        { field: 'limit' },
      );
    }
    limit = Number(limitRaw);
  }
  const formatRaw = url.searchParams.get('format');
  let format: AwsPushApprovalAuditFormat = 'json';
  if (formatRaw !== null) {
    if (!(AWS_PUSH_APPROVAL_AUDIT_FORMATS as readonly string[]).includes(formatRaw)) {
      throw new NovaError(
        'E_AWS_BAD_APPROVAL',
        `format must be one of ${AWS_PUSH_APPROVAL_AUDIT_FORMATS.join(', ')}`,
        { field: 'format' },
      );
    }
    format = formatRaw as AwsPushApprovalAuditFormat;
  }
  return {
    query: {
      ...(approvalId === null ? {} : { approvalId }),
      ...(event === null ? {} : { event: event as AwsPushApprovalEvent }),
      ...(after === undefined ? {} : { after }),
      ...(limit === undefined ? {} : { limit }),
    },
    format,
  };
}

function validatePushItems(items: unknown): readonly unknown[] {
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_AWS_PUSH_APPROVAL_ITEMS) {
    throw new NovaError(
      'E_AWS_BAD_QUERY',
      `items must be an array of between 1 and ${MAX_AWS_PUSH_APPROVAL_ITEMS} objects`,
      { field: 'items' },
    );
  }
  return items.map((item, index) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new NovaError('E_AWS_BAD_QUERY', `items[${index}] must be an object`, { index });
    }
    return item;
  });
}

/**
 * AWS extension gateway: credential descriptor routes, connector registry routes
 * and the capability-gated connector data plane (pull, push, health).
 */
export function createAwsGateway(options: AwsGatewayOptions = {}): AwsGateway {
  const region = options.region ?? DEFAULT_AWS_REGION;
  const endpoint = options.endpoint ?? null;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_AWS_REQUEST_TIMEOUT_MS;
  const extension = options.extension;
  let credentials: AwsCredentialsConfig = DEFAULT_AWS_CREDENTIALS;
  let credentialSource = createAwsCredentialSource(credentials, extension?.credentials);
  const drivers = createAwsDrivers(extension?.overrides);
  const persistence = options.connectorPersistence;
  const registry = createAwsConnectorRegistry(
    persistence === undefined
      ? {}
      : {
          snapshot: persistence.load(),
          onChange: (snapshot) => persistence.save(snapshot),
        },
  );
  const approvals = options.approvals ?? createAwsPushApprovals();

  const contextFor = (registration: AwsConnectorRegistration): AwsDriverContext => {
    return {
      region,
      endpoint,
      requestTimeoutMs,
      credentials: credentialSource,
      target: parseAwsConnectorLocation(registration.kind, registration.location),
    };
  };

  const approvePush = async (
    approvalId: string,
    actor: string,
    decisionReason: string | null,
  ): Promise<AwsPushApprovalView> => {
    const record = approvals.claim(approvalId, actor, decisionReason);
    if (record.state !== 'approved') return formatAwsPushApproval(record);
    let entry: ReturnType<typeof registry.get>;
    try {
      entry = registry.get(record.connectorId);
    } catch (error) {
      const failure = connectorFailure(record.connectorId, record.connectorKind, error);
      approvals.fail(record.approvalId, {
        code: failure.code,
        detail: failure.message,
      });
      throw failure;
    }
    const driver = drivers.get(entry.kind)!;
    if (driver.push === undefined || !entry.capabilities.includes('batch-write')) {
      const failure = new NovaError(
        'E_CAPABILITY_UNSUPPORTED',
        `AWS connector ${entry.id} (${entry.kind}) does not support push`,
        { id: entry.id, kind: entry.kind },
      );
      approvals.fail(record.approvalId, { code: failure.code, detail: failure.message });
      throw failure;
    }
    try {
      const result = await driver.push(record.items, contextFor(entry));
      return approvals.complete(record.approvalId, {
        applied: result.applied,
        degraded: result.degraded,
      });
    } catch (error) {
      const failure = connectorFailure(entry.id, entry.kind, error);
      approvals.fail(record.approvalId, {
        code: failure.code,
        detail: failure.message,
      });
      throw failure;
    }
  };

  const rejectPush = (
    approvalId: string,
    actor: string,
    decisionReason: string | null,
  ): AwsPushApprovalView => approvals.reject(approvalId, actor, decisionReason);

  const validatePushBatch = (
    driver: AwsConnectorDriver,
    items: readonly unknown[],
    context: AwsDriverContext,
    entry: AwsConnectorRegistration,
  ): void => {
    if (driver.validatePush === undefined) return;
    try {
      driver.validatePush(items, context);
    } catch (error) {
      throw connectorFailure(entry.id, entry.kind, error);
    }
  };

  return {
    capability: 'aws',
    connectors: AWS_CONNECTOR_KINDS,
    registry,
    approvePush,
    rejectPush,
    register(host: AwsGatewayHost): void {
      host.add('GET', '/admin/aws/credentials', () => ({
        status: 200,
        results: awsCredentialDescriptor(credentials),
        applied: host.lsn(),
      }));
      host.add('POST', '/admin/aws/credentials', (ctx) => {
        credentials = parseAwsCredentialsUpdate(ctx.body);
        credentialSource = createAwsCredentialSource(credentials, extension?.credentials);
        return { status: 200, results: awsCredentialDescriptor(credentials), applied: host.lsn() };
      });
      host.add('GET', '/admin/connectors', () => ({
        status: 200,
        results: { connectors: registry.list() },
        applied: host.lsn(),
      }));
      host.add('POST', '/admin/connectors', (ctx) => {
        const connector = registry.register(ctx.body);
        return { status: 200, results: { connector }, applied: host.lsn() };
      });
      host.add('PUT', '/admin/connectors/:id', (ctx) => {
        const id = String(ctx.params['id']);
        const connector = registry.update(id, ctx.body);
        return { status: 200, results: { connector }, applied: host.lsn() };
      });
      host.add('DELETE', '/admin/connectors/:id', (ctx) => {
        const id = String(ctx.params['id']);
        registry.remove(id);
        return { status: 200, results: { id, removed: true }, applied: host.lsn() };
      });
      host.add('GET', '/admin/connectors/audit', (ctx) => {
        const { query, format } = parseConnectorAuditQuery(ctx.url);
        const page = registry.audit(query);
        if (format === 'json') {
          return { status: 200, results: { audit: page }, applied: host.lsn() };
        }
        return {
          status: 200,
          results: null,
          applied: host.lsn(),
          raw: {
            status: 200,
            contentType: 'application/x-ndjson; charset=utf-8',
            headers: {
              'content-disposition': 'attachment; filename="aws-connector-audit.jsonl"',
              'x-nova-applied': String(host.lsn()),
            },
            body: formatAwsConnectorAuditJsonl(page.entries),
          },
        };
      });
      host.add('GET', '/admin/connectors/audit/verify', (ctx) => {
        for (const key of ctx.url.searchParams.keys()) {
          throw badConnectorAuditQuery(`audit verification does not take query parameter ${key}`, key);
        }
        return {
          status: 200,
          results: { verification: registry.verifyAudit() },
          applied: host.lsn(),
        };
      });
      host.add('POST', '/connectors/:id/pull', async (ctx) => {
        const entry = registry.get(String(ctx.params['id']));
        const driver = drivers.get(entry.kind)!;
        if (driver.pull === undefined || !entry.capabilities.includes('batch-read')) {
          throw new NovaError(
            'E_CAPABILITY_UNSUPPORTED',
            `AWS connector ${entry.id} (${entry.kind}) does not support pull`,
            { id: entry.id, kind: entry.kind },
          );
        }
        const body = parsePullBody(ctx.body);
        try {
          const result = await driver.pull(body.query, body.cursor, contextFor(entry));
          return {
            status: 200,
            results: { rows: result.rows, nextCursor: result.nextCursor, degraded: result.degraded },
            applied: host.lsn(),
          };
        } catch (error) {
          throw connectorFailure(entry.id, entry.kind, error);
        }
      });
      host.add('POST', '/connectors/:id/push', async (ctx) => {
        const entry = registry.get(String(ctx.params['id']));
        const driver = drivers.get(entry.kind)!;
        if (driver.push === undefined || !entry.capabilities.includes('batch-write')) {
          throw new NovaError(
            'E_CAPABILITY_UNSUPPORTED',
            `AWS connector ${entry.id} (${entry.kind}) does not support push`,
            { id: entry.id, kind: entry.kind },
          );
        }
        const body = parsePushBody(ctx.body);
        const items = validatePushItems(body.items);
        validatePushBatch(driver, items, contextFor(entry), entry);
        if (entry.approval === 'required') {
          const approval = approvals.request({
            connectorId: entry.id,
            connectorKind: entry.kind,
            requestedBy: ctx.principal,
            reason: body.reason,
            items,
            ...(entry.approvalQuorum === null ? {} : { quorum: entry.approvalQuorum }),
            ...(entry.approvalApprovers === null
              ? {}
              : { approvers: entry.approvalApprovers }),
            ...(entry.approvalGroups === null ? {} : { groups: entry.approvalGroups }),
            ...(entry.approvalTtlMs === null ? {} : { ttlMs: entry.approvalTtlMs }),
          });
          return {
            status: 202,
            results: { approval: formatAwsPushApproval(approval) },
            applied: host.lsn(),
          };
        }
        try {
          const result = await driver.push(items, contextFor(entry));
          return {
            status: 200,
            results: { applied: result.applied, degraded: result.degraded },
            applied: host.lsn(),
          };
        } catch (error) {
          throw connectorFailure(entry.id, entry.kind, error);
        }
      });
      host.add('GET', '/aws/push-approvals', (ctx) => {
        return {
          status: 200,
          results: { approvals: approvals.list(parseApprovalQuery(ctx.url)) },
          applied: host.lsn(),
        };
      });
      host.add('GET', '/aws/push-approvals/audit', (ctx) => {
        const { query, format } = parseAuditQuery(ctx.url);
        const page = approvals.audit(query);
        if (format === 'json') {
          return { status: 200, results: { audit: page }, applied: host.lsn() };
        }
        const extension = format === 'jsonl' ? 'jsonl' : 'csv';
        const body =
          format === 'jsonl'
            ? formatAwsPushApprovalAuditJsonl(page.entries)
            : formatAwsPushApprovalAuditCsv(page.entries);
        const contentType =
          format === 'jsonl' ? 'application/x-ndjson; charset=utf-8' : 'text/csv; charset=utf-8';
        return {
          status: 200,
          results: null,
          applied: host.lsn(),
          raw: {
            status: 200,
            contentType,
            headers: {
              'content-disposition': `attachment; filename="aws-push-approval-audit.${extension}"`,
              'x-nova-applied': String(host.lsn()),
            },
            body,
          },
        };
      });
      host.add('GET', '/aws/push-approvals/audit/verify', (ctx) => {
        for (const key of ctx.url.searchParams.keys()) {
          throw new NovaError(
            'E_AWS_BAD_APPROVAL',
            `audit verification does not take query parameter ${key}`,
            { field: key },
          );
        }
        return {
          status: 200,
          results: { verification: approvals.verifyAudit() },
          applied: host.lsn(),
        };
      });
      host.add('POST', '/aws/push-approvals/:approvalId/approve', async (ctx) => {
        const decisionReason = parseDecisionBody(ctx.body);
        const completed = await approvePush(
          String(ctx.params['approvalId']),
          ctx.principal,
          decisionReason,
        );
        return { status: 200, results: { approval: completed }, applied: host.lsn() };
      });
      host.add('POST', '/aws/push-approvals/:approvalId/reject', (ctx) => {
        const decisionReason = parseDecisionBody(ctx.body);
        const rejected = rejectPush(
          String(ctx.params['approvalId']),
          ctx.principal,
          decisionReason,
        );
        return { status: 200, results: { approval: rejected }, applied: host.lsn() };
      });
      host.add('GET', '/connectors/:id/health', async (ctx) => {
        const entry = registry.get(String(ctx.params['id']));
        const driver = drivers.get(entry.kind)!;
        try {
          const health = await driver.health(contextFor(entry));
          return { status: 200, results: { ok: health.ok, message: health.message }, applied: host.lsn() };
        } catch (error) {
          return { status: 200, results: { ok: false, message: errorMessage(error) }, applied: host.lsn() };
        }
      });
    },
  };
}

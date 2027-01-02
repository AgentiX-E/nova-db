import {
  DVS_CONNECTOR_AUDIT_ACTIONS,
  DVS_CONNECTOR_AUDIT_FORMATS,
  MAX_DVS_CONNECTOR_AUDIT_LIMIT,
  formatDvsConnectorAuditJsonl,
  type DvsConnectorAuditAction,
  type DvsConnectorAuditFormat,
  type DvsConnectorAuditQuery,
} from './connector-audit.ts';
import {
  createConnectorDataPlane,
  type DvsDataPlanePersistence,
  type DvsDataPlaneSnapshot,
} from './data-plane.ts';
import { createDvsDrivers, isValidDvsTableName } from './drivers.ts';
import type { DvsConnectorDriver, DvsTokenSource } from './drivers.ts';
import { NovaError } from './errors.ts';
import {
  DVS_PULL_APPROVAL_AUDIT_FORMATS,
  DVS_PULL_APPROVAL_EVENTS,
  DVS_PULL_APPROVAL_HEADER,
  DVS_PULL_APPROVAL_ID_PATTERN,
  DVS_PULL_APPROVAL_STATES,
  MAX_DVS_PULL_APPROVAL_AUDIT_LIMIT,
  MAX_DVS_PULL_APPROVAL_LIST_LIMIT,
  MAX_DVS_PULL_APPROVAL_REASON,
  createDvsPullApprovals,
  formatDvsPullApprovalAuditJsonl,
  type DvsPullApprovalAuditFormat,
  type DvsPullApprovalAuditQuery,
  type DvsPullApprovalLedger,
  type DvsPullApprovalQuery,
} from './pull-approvals.ts';
import { createDvsPolicyMatrix, type DvsPolicyMatrix } from './policy.ts';
import { createConnectorRegistry, isConnectorVisibleTo } from './registry.ts';
import type { ConnectorRegistration, ConnectorRegistry, ConnectorSnapshot } from './registry.ts';

export const MAX_DVS_PUSH_ITEMS = 100;

export interface VirtualizationHttpContext {
  readonly tenant: string;
  readonly body: unknown;
  readonly url: URL;
  readonly params: Readonly<Record<string, string>>;
  /** Resolved request principal; the node host supplies it for approval gates. */
  readonly principal?: string;
  /** Request headers exposed for approval redemption tokens. */
  readonly headers?: Readonly<Record<string, string | string[] | undefined>>;
}

export interface VirtualizationHttpRawReply {
  readonly status: number;
  readonly contentType: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface VirtualizationHttpReply {
  readonly status: number;
  readonly results: unknown;
  readonly applied: number;
  readonly raw?: VirtualizationHttpRawReply;
}

export type VirtualizationHttpHandler = (
  ctx: VirtualizationHttpContext,
) => VirtualizationHttpReply | Promise<VirtualizationHttpReply>;

export interface VirtualizationGatewayHost {
  add(method: string, pattern: string, handler: VirtualizationHttpHandler): void;
  lsn(): number;
}

/** Durable connector registry supplied by the host (for example a file in the data directory). */
export interface DvsConnectorPersistence {
  /** Stored snapshot, or null when nothing was persisted yet. */
  load(): unknown;
  /** Persist the full snapshot after an accepted mutation or freeze. */
  save(snapshot: ConnectorSnapshot): void;
}

export interface VirtualizationGatewayOptions {
  readonly registry?: ConnectorRegistry;
  /** Durable connector registry used when `registry` is omitted. */
  readonly connectorPersistence?: DvsConnectorPersistence;
  /** Durable pull approval ledger supplied by the host; omitted keeps approvals in memory. */
  readonly pullApprovals?: DvsPullApprovalLedger;
  /** Default pull approval lifetime used when the ledger is created in memory. */
  readonly pullApprovalTtlMs?: number;
  /** Default distinct pull approvals required when the ledger is created in memory. */
  readonly pullApprovalQuorum?: number;
  /** Default pull approver allowlist when the ledger is created in memory. */
  readonly pullApprovalApprovers?: readonly string[];
  /** Durable data-plane usage and decision state supplied by the host; omitted keeps it in memory. */
  readonly dataPlanePersistence?: DvsDataPlanePersistence;
  readonly drivers?: ReadonlyMap<string, DvsConnectorDriver>;
  readonly tokenSource?: DvsTokenSource | null;
  readonly requestTimeoutMs?: number;
  /** Node-level pull approval policy matrix rules, validated at gateway creation. */
  readonly policyMatrix?: unknown;
  /** Clock used by the in-memory registry and pull approval ledger defaults. */
  readonly now?: () => number;
}

export interface VirtualizationGateway {
  readonly capability: 'virtualization';
  readonly registry: ConnectorRegistry;
  /** Human-in-the-loop pull approval ledger backing the approval routes. */
  readonly pullApprovals: DvsPullApprovalLedger;
  /** Node-level pull approval policy matrix keyed by tenant and kind. */
  readonly policyMatrix: DvsPolicyMatrix;
  register(host: VirtualizationGatewayHost): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePullBody(body: unknown): { readonly table: string; readonly reason: string | null } {
  if (!isRecord(body)) {
    throw new NovaError('E_VIRTUALIZATION_BAD_REQUEST', 'pull body must be an object');
  }
  for (const key of Object.keys(body)) {
    if (key !== 'table' && key !== 'reason') {
      throw new NovaError('E_VIRTUALIZATION_BAD_REQUEST', `pull body field ${key} is not declared`, { field: key });
    }
  }
  const table = body['table'];
  if (typeof table !== 'string' || !isValidDvsTableName(table)) {
    throw new NovaError('E_VIRTUALIZATION_BAD_REQUEST', 'table must be a simple identifier');
  }
  const reasonRaw = body['reason'];
  let reason: string | null = null;
  if (reasonRaw !== undefined && reasonRaw !== null) {
    if (
      typeof reasonRaw !== 'string' ||
      reasonRaw.trim().length === 0 ||
      reasonRaw.length > MAX_DVS_PULL_APPROVAL_REASON
    ) {
      throw new NovaError(
        'E_VIRTUALIZATION_BAD_REQUEST',
        `reason must be a non-empty string of at most ${MAX_DVS_PULL_APPROVAL_REASON} characters`,
        { field: 'reason' },
      );
    }
    reason = reasonRaw;
  }
  return { table, reason };
}

function parsePushBody(body: unknown): readonly unknown[] {
  if (!isRecord(body)) {
    throw new NovaError('E_VIRTUALIZATION_BAD_REQUEST', 'push body must be an object');
  }
  for (const key of Object.keys(body)) {
    if (key !== 'items') {
      throw new NovaError('E_VIRTUALIZATION_BAD_REQUEST', `push body field ${key} is not declared`, { field: key });
    }
  }
  const items = body['items'];
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_DVS_PUSH_ITEMS) {
    throw new NovaError(
      'E_VIRTUALIZATION_BAD_REQUEST',
      `items must be an array of 1 to ${MAX_DVS_PUSH_ITEMS} entries`,
    );
  }
  return items;
}

const AUDIT_QUERY_KEYS = new Set(['action', 'connectorId', 'after', 'limit', 'format']);

interface ParsedAuditQuery {
  readonly query: DvsConnectorAuditQuery;
  readonly format: DvsConnectorAuditFormat;
}

function badAuditQuery(detail: string, field: string): NovaError {
  return new NovaError('E_VIRTUALIZATION_BAD_REQUEST', detail, { field });
}

function parseAuditQuery(url: URL): ParsedAuditQuery {
  for (const key of url.searchParams.keys()) {
    if (!AUDIT_QUERY_KEYS.has(key)) {
      throw badAuditQuery(`audit query parameter ${key} is not declared`, key);
    }
  }
  const actionRaw = url.searchParams.get('action');
  let action: DvsConnectorAuditAction | undefined;
  if (actionRaw !== null) {
    if (!(DVS_CONNECTOR_AUDIT_ACTIONS as readonly string[]).includes(actionRaw)) {
      throw badAuditQuery(`action must be one of ${DVS_CONNECTOR_AUDIT_ACTIONS.join(', ')}`, 'action');
    }
    action = actionRaw as DvsConnectorAuditAction;
  }
  const connectorIdRaw = url.searchParams.get('connectorId');
  let connectorId: string | undefined;
  if (connectorIdRaw !== null) {
    if (connectorIdRaw.length === 0 || connectorIdRaw.length > 128) {
      throw badAuditQuery('connectorId must be a non-empty string of at most 128 characters', 'connectorId');
    }
    connectorId = connectorIdRaw;
  }
  const afterRaw = url.searchParams.get('after');
  let after: number | undefined;
  if (afterRaw !== null) {
    if (!/^\d{1,10}$/.test(afterRaw)) {
      throw badAuditQuery('after must be a non-negative integer of at most 10 digits', 'after');
    }
    after = Number(afterRaw);
  }
  const limitRaw = url.searchParams.get('limit');
  let limit: number | undefined;
  if (limitRaw !== null) {
    if (!/^\d{1,3}$/.test(limitRaw)) {
      throw badAuditQuery('limit must be an integer between 1 and 200', 'limit');
    }
    const parsed = Number(limitRaw);
    if (parsed < 1 || parsed > MAX_DVS_CONNECTOR_AUDIT_LIMIT) {
      throw badAuditQuery('limit must be an integer between 1 and 200', 'limit');
    }
    limit = parsed;
  }
  const formatRaw = url.searchParams.get('format');
  let format: DvsConnectorAuditFormat = 'json';
  if (formatRaw !== null) {
    if (!(DVS_CONNECTOR_AUDIT_FORMATS as readonly string[]).includes(formatRaw)) {
      throw badAuditQuery(`format must be one of ${DVS_CONNECTOR_AUDIT_FORMATS.join(', ')}`, 'format');
    }
    format = formatRaw as DvsConnectorAuditFormat;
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

const PULL_APPROVAL_LIST_QUERY_KEYS = new Set(['state', 'connectorId', 'table', 'limit', 'offset']);
const PULL_APPROVAL_AUDIT_QUERY_KEYS = new Set([
  'approvalId',
  'event',
  'connectorId',
  'after',
  'limit',
  'format',
]);

function parsePullApprovalListQuery(url: URL): DvsPullApprovalQuery {
  for (const key of url.searchParams.keys()) {
    if (!PULL_APPROVAL_LIST_QUERY_KEYS.has(key)) {
      throw badAuditQuery(`pull approval query parameter ${key} is not declared`, key);
    }
  }
  const stateRaw = url.searchParams.get('state');
  let state: DvsPullApprovalQuery['state'];
  if (stateRaw !== null) {
    if (!(DVS_PULL_APPROVAL_STATES as readonly string[]).includes(stateRaw)) {
      throw badAuditQuery(`state must be one of ${DVS_PULL_APPROVAL_STATES.join(', ')}`, 'state');
    }
    state = stateRaw as DvsPullApprovalQuery['state'];
  }
  const connectorIdRaw = url.searchParams.get('connectorId');
  let connectorId: string | undefined;
  if (connectorIdRaw !== null) {
    if (connectorIdRaw.length === 0 || connectorIdRaw.length > 256) {
      throw badAuditQuery('connectorId must be a non-empty string of at most 256 characters', 'connectorId');
    }
    connectorId = connectorIdRaw;
  }
  const tableRaw = url.searchParams.get('table');
  let table: string | undefined;
  if (tableRaw !== null) {
    if (!isValidDvsTableName(tableRaw)) {
      throw badAuditQuery('table must be a simple identifier', 'table');
    }
    table = tableRaw;
  }
  const limitRaw = url.searchParams.get('limit');
  let limit: number | undefined;
  if (limitRaw !== null) {
    if (!/^\d{1,3}$/.test(limitRaw)) {
      throw badAuditQuery(
        `limit must be an integer between 1 and ${MAX_DVS_PULL_APPROVAL_LIST_LIMIT}`,
        'limit',
      );
    }
    const parsed = Number(limitRaw);
    if (parsed < 1 || parsed > MAX_DVS_PULL_APPROVAL_LIST_LIMIT) {
      throw badAuditQuery(
        `limit must be an integer between 1 and ${MAX_DVS_PULL_APPROVAL_LIST_LIMIT}`,
        'limit',
      );
    }
    limit = parsed;
  }
  const offsetRaw = url.searchParams.get('offset');
  let offset: number | undefined;
  if (offsetRaw !== null) {
    if (!/^\d{1,10}$/.test(offsetRaw)) {
      throw badAuditQuery('offset must be a non-negative integer of at most 10 digits', 'offset');
    }
    offset = Number(offsetRaw);
  }
  return {
    ...(state === undefined ? {} : { state }),
    ...(connectorId === undefined ? {} : { connectorId }),
    ...(table === undefined ? {} : { table }),
    ...(limit === undefined ? {} : { limit }),
    ...(offset === undefined ? {} : { offset }),
  };
}

function parsePullApprovalAuditQuery(url: URL): {
  readonly query: DvsPullApprovalAuditQuery;
  readonly format: DvsPullApprovalAuditFormat;
} {
  for (const key of url.searchParams.keys()) {
    if (!PULL_APPROVAL_AUDIT_QUERY_KEYS.has(key)) {
      throw badAuditQuery(`pull approval audit query parameter ${key} is not declared`, key);
    }
  }
  const approvalIdRaw = url.searchParams.get('approvalId');
  let approvalId: string | undefined;
  if (approvalIdRaw !== null) {
    if (!DVS_PULL_APPROVAL_ID_PATTERN.test(approvalIdRaw)) {
      throw badAuditQuery('approvalId must be a pull approval identifier', 'approvalId');
    }
    approvalId = approvalIdRaw;
  }
  const eventRaw = url.searchParams.get('event');
  let event: DvsPullApprovalAuditQuery['event'];
  if (eventRaw !== null) {
    if (!(DVS_PULL_APPROVAL_EVENTS as readonly string[]).includes(eventRaw)) {
      throw badAuditQuery(`event must be one of ${DVS_PULL_APPROVAL_EVENTS.join(', ')}`, 'event');
    }
    event = eventRaw as DvsPullApprovalAuditQuery['event'];
  }
  const connectorIdRaw = url.searchParams.get('connectorId');
  let connectorId: string | undefined;
  if (connectorIdRaw !== null) {
    if (connectorIdRaw.length === 0 || connectorIdRaw.length > 256) {
      throw badAuditQuery('connectorId must be a non-empty string of at most 256 characters', 'connectorId');
    }
    connectorId = connectorIdRaw;
  }
  const afterRaw = url.searchParams.get('after');
  let after: number | undefined;
  if (afterRaw !== null) {
    if (!/^\d{1,10}$/.test(afterRaw)) {
      throw badAuditQuery('after must be a non-negative integer of at most 10 digits', 'after');
    }
    after = Number(afterRaw);
  }
  const limitRaw = url.searchParams.get('limit');
  let limit: number | undefined;
  if (limitRaw !== null) {
    if (!/^\d{1,3}$/.test(limitRaw)) {
      throw badAuditQuery(
        `limit must be an integer between 1 and ${MAX_DVS_PULL_APPROVAL_AUDIT_LIMIT}`,
        'limit',
      );
    }
    const parsed = Number(limitRaw);
    if (parsed < 1 || parsed > MAX_DVS_PULL_APPROVAL_AUDIT_LIMIT) {
      throw badAuditQuery(
        `limit must be an integer between 1 and ${MAX_DVS_PULL_APPROVAL_AUDIT_LIMIT}`,
        'limit',
      );
    }
    limit = parsed;
  }
  const formatRaw = url.searchParams.get('format');
  let format: DvsPullApprovalAuditFormat = 'json';
  if (formatRaw !== null) {
    if (!(DVS_PULL_APPROVAL_AUDIT_FORMATS as readonly string[]).includes(formatRaw)) {
      throw badAuditQuery(
        `format must be one of ${DVS_PULL_APPROVAL_AUDIT_FORMATS.join(', ')}`,
        'format',
      );
    }
    format = formatRaw as DvsPullApprovalAuditFormat;
  }
  return {
    query: {
      ...(approvalId === undefined ? {} : { approvalId }),
      ...(event === undefined ? {} : { event }),
      ...(connectorId === undefined ? {} : { connectorId }),
      ...(after === undefined ? {} : { after }),
      ...(limit === undefined ? {} : { limit }),
    },
    format,
  };
}

function parseApprovalDecisionBody(body: unknown): string | null {
  if (body === undefined || body === null) return null;
  if (!isRecord(body)) {
    throw new NovaError('E_DVS_BAD_APPROVAL', 'approval decision body must be an object');
  }
  for (const key of Object.keys(body)) {
    if (key !== 'reason') {
      throw new NovaError('E_DVS_BAD_APPROVAL', `approval decision field ${key} is not declared`, { field: key });
    }
  }
  const reason = body['reason'];
  if (reason === undefined || reason === null) return null;
  if (
    typeof reason !== 'string' ||
    reason.trim().length === 0 ||
    reason.length > MAX_DVS_PULL_APPROVAL_REASON
  ) {
    throw new NovaError(
      'E_DVS_BAD_APPROVAL',
      `reason must be a non-empty string of at most ${MAX_DVS_PULL_APPROVAL_REASON} characters`,
      { field: 'reason' },
    );
  }
  return reason;
}

function contextHeader(ctx: VirtualizationHttpContext, name: string): string | undefined {
  const headers = ctx.headers;
  if (headers === undefined) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue;
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value[0];
    return undefined;
  }
  return undefined;
}

function principalOf(ctx: VirtualizationHttpContext): string {
  return typeof ctx.principal === 'string' ? ctx.principal : '';
}

function rejectQueryParameters(url: URL, action: string): void {
  for (const key of url.searchParams.keys()) {
    throw badAuditQuery(`${action} does not take query parameter ${key}`, key);
  }
}

export function createVirtualizationGateway(options: VirtualizationGatewayOptions = {}): VirtualizationGateway {
  const persistence = options.connectorPersistence;
  const registry =
    options.registry ??
    createConnectorRegistry({
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(persistence === undefined
        ? {}
        : {
            snapshot: persistence.load(),
            onChange: (snapshot: ConnectorSnapshot) => persistence.save(snapshot),
          }),
    });
  const pullApprovals =
    options.pullApprovals ??
    createDvsPullApprovals({
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.pullApprovalTtlMs === undefined ? {} : { ttlMs: options.pullApprovalTtlMs }),
      ...(options.pullApprovalQuorum === undefined ? {} : { quorum: options.pullApprovalQuorum }),
      ...(options.pullApprovalApprovers === undefined
        ? {}
        : { approvers: options.pullApprovalApprovers }),
    });
  const drivers = createDvsDrivers(options.drivers);
  const dataPlanePersistence = options.dataPlanePersistence;
  const policyMatrix = createDvsPolicyMatrix(options.policyMatrix);
  const plane = createConnectorDataPlane({
    registry,
    drivers,
    tokenSource: options.tokenSource ?? null,
    ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
    ...(dataPlanePersistence === undefined
      ? {}
      : {
          snapshot: dataPlanePersistence.load(),
          onChange: (snapshot: DvsDataPlaneSnapshot) => dataPlanePersistence.save(snapshot),
        }),
  });

  const requireConnector = (id: string, tenant: string): ConnectorRegistration => {
    const connector = registry.get(id);
    if (connector === undefined) {
      throw new NovaError('E_CONNECTOR_UNKNOWN', `connector ${id} is not registered`, { id });
    }
    if (!isConnectorVisibleTo(connector, tenant)) {
      throw new NovaError(
        'E_DVS_TENANT_FORBIDDEN',
        `connector ${id} is scoped to another tenant`,
        { id, tenant },
      );
    }
    return connector;
  };

  return {
    capability: 'virtualization',
    registry,
    pullApprovals,
    policyMatrix,
    register(host: VirtualizationGatewayHost): void {
      host.add('GET', '/control/connectors', (ctx) => {
        const kindParam = ctx.url.searchParams.get('kind');
        const kind = kindParam === null ? undefined : kindParam;
        const connectors = registry.list(kind, ctx.tenant).map((entry) => ({
          ...entry,
          location: '[redacted]',
          credentialsRef: entry.credentialsRef === null ? null : '[redacted]',
        }));
        return { status: 200, results: { connectors }, applied: host.lsn() };
      });
      host.add('GET', '/control/policy-matrix', (ctx) => {
        rejectQueryParameters(ctx.url, 'policy matrix lookup');
        const rules = policyMatrix.rules.map((rule) => ({
          ...rule,
          pullApprovalApprovers:
            rule.pullApprovalApprovers === null ? null : [...rule.pullApprovalApprovers],
        }));
        return { status: 200, results: { rules }, applied: host.lsn() };
      });
      host.add('GET', '/control/connectors/:id/policy', (ctx) => {
        rejectQueryParameters(ctx.url, 'connector policy lookup');
        const tenant = ctx.tenant;
        const connector = requireConnector(String(ctx.params['id']), tenant);
        const effective = policyMatrix.resolve(connector, tenant);
        return {
          status: 200,
          results: {
            connectorId: connector.id,
            kind: connector.kind,
            tenant,
            connectorTenant: connector.tenant,
            pullApproval: effective.pullApproval,
            pullApprovalQuorum: effective.pullApprovalQuorum,
            pullApprovalApprovers:
              effective.pullApprovalApprovers === null ? null : [...effective.pullApprovalApprovers],
            pullApprovalTtlMs: effective.pullApprovalTtlMs,
            matchedRule:
              effective.rule === null
                ? null
                : { tenant: effective.rule.tenant, kind: effective.rule.kind },
          },
          applied: host.lsn(),
        };
      });
      host.add('POST', '/control/connectors', (ctx) => {
        const registration = registry.register(ctx.body, ctx.tenant);
        return { status: 200, results: { connector: registration }, applied: host.lsn() };
      });
      host.add('PUT', '/control/connectors/:id', (ctx) => {
        const id = String(ctx.params['id']);
        requireConnector(id, ctx.tenant);
        const connector = registry.update(id, ctx.body, ctx.tenant);
        return { status: 200, results: { connector }, applied: host.lsn() };
      });
      host.add('DELETE', '/control/connectors/:id', (ctx) => {
        const id = String(ctx.params['id']);
        requireConnector(id, ctx.tenant);
        registry.remove(id);
        return { status: 200, results: { id, removed: true }, applied: host.lsn() };
      });
      host.add('POST', '/control/connectors/resolve', (ctx) => {
        const body = ctx.body as { kind?: unknown } | null;
        const kind = typeof body === 'object' && body !== null ? body.kind : undefined;
        return {
          status: 200,
          results: registry.resolve(String(kind ?? ''), ctx.tenant),
          applied: host.lsn(),
        };
      });
      host.add('POST', '/control/connectors/:id/health', async (ctx) => {
        const id = String(ctx.params['id']);
        requireConnector(id, ctx.tenant);
        return { status: 200, results: await plane.health(id), applied: host.lsn() };
      });
      host.add('POST', '/control/connectors/:id/pull', async (ctx) => {
        const { table, reason } = parsePullBody(ctx.body);
        const id = String(ctx.params['id']);
        const tenant = ctx.tenant;
        requireConnector(id, tenant);
        const connector = plane.assertPull(id);
        const effective = policyMatrix.resolve(connector, tenant);
        let approvalId: string | undefined;
        if (effective.pullApproval === 'required') {
          const rawApproval = contextHeader(ctx, DVS_PULL_APPROVAL_HEADER);
          if (rawApproval === undefined) {
            const approval = pullApprovals.request({
              connectorId: connector.id,
              connectorKind: connector.kind,
              table,
              requestedBy: principalOf(ctx),
              reason,
              ...(effective.pullApprovalQuorum === null
                ? {}
                : { quorum: effective.pullApprovalQuorum }),
              ...(effective.pullApprovalApprovers === null
                ? {}
                : { approvers: effective.pullApprovalApprovers }),
              ...(effective.pullApprovalTtlMs === null
                ? {}
                : { ttlMs: effective.pullApprovalTtlMs }),
            });
            return {
              status: 202,
              results: { approval },
              applied: host.lsn(),
            };
          }
          approvalId = rawApproval.trim();
          if (!DVS_PULL_APPROVAL_ID_PATTERN.test(approvalId)) {
            throw new NovaError(
              'E_DVS_BAD_APPROVAL',
              `${DVS_PULL_APPROVAL_HEADER} must carry a pull approval identifier`,
              { field: DVS_PULL_APPROVAL_HEADER },
            );
          }
          pullApprovals.authorize(approvalId, id, table, principalOf(ctx));
        }
        const { snapshot, decision } = await plane.pull(id, table);
        return {
          status: 200,
          results: {
            connectorId: decision.connectorId,
            decisionId: decision.decisionId,
            table: snapshot.table,
            columns: snapshot.columns,
            rows: snapshot.rows,
            watermark: snapshot.watermark,
            replayDigest: snapshot.replayDigest,
            ...(approvalId === undefined ? {} : { approvalId }),
          },
          applied: host.lsn(),
        };
      });
      host.add('POST', '/control/connectors/:id/push', async (ctx) => {
        const items = parsePushBody(ctx.body);
        const id = String(ctx.params['id']);
        requireConnector(id, ctx.tenant);
        const result = await plane.push(id, items);
        return {
          status: 200,
          results: { connectorId: id, applied: result.applied },
          applied: host.lsn(),
        };
      });
      host.add('GET', '/control/connectors/audit', (ctx) => {
        const { query, format } = parseAuditQuery(ctx.url);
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
              'content-disposition': 'attachment; filename="dvs-connector-audit.jsonl"',
              'x-nova-applied': String(host.lsn()),
            },
            body: formatDvsConnectorAuditJsonl(page.entries),
          },
        };
      });
      host.add('GET', '/control/connectors/audit/verify', (ctx) => {
        for (const key of ctx.url.searchParams.keys()) {
          throw badAuditQuery(`audit verification does not take query parameter ${key}`, key);
        }
        return {
          status: 200,
          results: { verification: registry.verifyAudit() },
          applied: host.lsn(),
        };
      });
      host.add('GET', '/control/pull-approvals', (ctx) => {
        const query = parsePullApprovalListQuery(ctx.url);
        return {
          status: 200,
          results: pullApprovals.list(query),
          applied: host.lsn(),
        };
      });
      host.add('GET', '/control/pull-approvals/audit', (ctx) => {
        const { query, format } = parsePullApprovalAuditQuery(ctx.url);
        const page = pullApprovals.audit(query);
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
              'content-disposition': 'attachment; filename="dvs-pull-approval-audit.jsonl"',
              'x-nova-applied': String(host.lsn()),
            },
            body: formatDvsPullApprovalAuditJsonl(page.entries),
          },
        };
      });
      host.add('GET', '/control/pull-approvals/audit/verify', (ctx) => {
        rejectQueryParameters(ctx.url, 'pull approval audit verification');
        return {
          status: 200,
          results: { verification: pullApprovals.verifyAudit() },
          applied: host.lsn(),
        };
      });
      host.add('POST', '/control/pull-approvals/:approvalId/approve', (ctx) => {
        const reason = parseApprovalDecisionBody(ctx.body);
        const approval = pullApprovals.approve(
          String(ctx.params['approvalId']),
          principalOf(ctx),
          reason,
        );
        return { status: 200, results: { approval }, applied: host.lsn() };
      });
      host.add('POST', '/control/pull-approvals/:approvalId/reject', (ctx) => {
        const reason = parseApprovalDecisionBody(ctx.body);
        const approval = pullApprovals.reject(
          String(ctx.params['approvalId']),
          principalOf(ctx),
          reason,
        );
        return { status: 200, results: { approval }, applied: host.lsn() };
      });
      host.add('POST', '/control/pull-approvals/:approvalId/withdraw', (ctx) => {
        const reason = parseApprovalDecisionBody(ctx.body);
        const approval = pullApprovals.withdraw(
          String(ctx.params['approvalId']),
          principalOf(ctx),
          reason,
        );
        return { status: 200, results: { approval }, applied: host.lsn() };
      });
      host.add('GET', '/control/pull-approvals/:approvalId', (ctx) => {
        rejectQueryParameters(ctx.url, 'pull approval lookup');
        const approvalId = String(ctx.params['approvalId']);
        const approval = pullApprovals.get(approvalId);
        if (approval === null) {
          throw new NovaError(
            'E_DVS_PULL_APPROVAL_NOT_FOUND',
            `DVS pull approval ${approvalId} is not recorded`,
            { approvalId },
          );
        }
        return { status: 200, results: { approval }, applied: host.lsn() };
      });
      host.add('GET', '/control/usage', () => ({
        status: 200,
        results: plane.usage(),
        applied: host.lsn(),
      }));
      host.add('GET', '/control/decisions', () => ({
        status: 200,
        results: plane.decisions(),
        applied: host.lsn(),
      }));
      host.add('GET', '/control/decisions/:id', (ctx) => ({
        status: 200,
        results: plane.decision(String(ctx.params['id'])),
        applied: host.lsn(),
      }));
    },
  };
}

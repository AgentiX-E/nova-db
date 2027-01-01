import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkbenchConfig } from '@agentix-e/novadb-specs';
import { NovaError } from '../src/errors.ts';
import {
  createWorkbenchGateway,
  type WorkbenchDownloadApprovalGatewayOptions,
  type WorkbenchGatewayHost,
  type WorkbenchHttpContext,
  type WorkbenchHttpReply,
} from '../src/gateway.ts';
import {
  WORKBENCH_DOWNLOAD_APPROVAL_HEADER,
  workbenchDownloadApprovalFingerprint,
  workbenchDownloadApprovalSubject,
  type WorkbenchDownloadApproval,
  type WorkbenchDownloadApprovalDecision,
  type WorkbenchDownloadApprovalKind,
} from '../src/download-approvals.ts';

function workbenchConfig(): WorkbenchConfig {
  return {
    link: { maxHops: 4, channels: [] },
    transports: { offered: [], accept: [], require: [], mode: 'strict' },
    audit: { enabled: true },
    persistence: { enabled: false },
    overview: { sampleIntervalMs: 0, maxSamples: 120, persistence: false },
    copy: { availableLocales: ['en'], defaultLocale: 'en', fallbackLocale: null, catalogs: {} },
    supportedMajors: [1],
    allowThirdPartyRenderers: false,
    rendererDefaultPriority: 100,
    actionForwarding: false,
  };
}

const APPROVAL_ID = 'dlv-0123456789abcdef';

function approvalRecord(overrides: Partial<WorkbenchDownloadApproval> = {}): WorkbenchDownloadApproval {
  return {
    approvalId: APPROVAL_ID,
    kind: 'overview-history-export',
    fingerprint: workbenchDownloadApprovalFingerprint('overview-history-export', ''),
    subject: 'overview-history-export',
    requestedBy: 'alice@ops',
    requestedAt: 1_000,
    expiresAt: 2_000,
    requiredApprovals: 1,
    state: 'pending',
    decidedBy: null,
    decidedAt: null,
    reason: null,
    decisions: [],
    consumedAt: null,
    ...overrides,
  };
}

interface HookCalls {
  readonly requests: Array<{
    kind: WorkbenchDownloadApprovalKind;
    fingerprint: string;
    subject: string;
    actor: string;
  }>;
  readonly decides: Array<{
    approvalId: string;
    decision: WorkbenchDownloadApprovalDecision;
    reason: string | null;
    actor: string;
  }>;
  readonly authorizes: Array<{
    approvalId: string;
    kind: WorkbenchDownloadApprovalKind;
    fingerprint: string;
  }>;
}

function hooks(
  overrides: Partial<WorkbenchDownloadApprovalGatewayOptions> = {},
): { hooks: WorkbenchDownloadApprovalGatewayOptions; calls: HookCalls } {
  const calls: HookCalls = { requests: [], decides: [], authorizes: [] };
  const base: WorkbenchDownloadApprovalGatewayOptions = {
    bypassRoles: [],
    approverRoles: [],
    readRoles: [],
    list: () => Object.freeze([approvalRecord()]),
    request: (kind, fingerprint, subject, actor) => {
      calls.requests.push({ kind, fingerprint, subject, actor });
      return approvalRecord({ kind, fingerprint, subject, requestedBy: actor });
    },
    decide: (approvalId, decision, reason, actor) => {
      calls.decides.push({ approvalId, decision, reason, actor });
      return approvalRecord({
        approvalId,
        state: decision === 'approve' ? 'approved' : 'rejected',
        decidedBy: actor,
        decidedAt: 1_500,
        reason,
      });
    },
    authorize: (approvalId, kind, fingerprint) => {
      calls.authorizes.push({ approvalId, kind, fingerprint });
      return approvalRecord({ approvalId, kind, fingerprint, state: 'consumed', consumedAt: 1_600 });
    },
  };
  return { hooks: { ...base, ...overrides }, calls };
}

interface CallContext {
  readonly principal?: string;
  readonly headers?: Record<string, string>;
  readonly tenant?: string;
}

interface GatewaySession {
  call(
    method: string,
    url: string,
    body?: unknown,
    context?: CallContext,
  ): Promise<WorkbenchHttpReply>;
  gateway: ReturnType<typeof createWorkbenchGateway>;
}

function session(options: Record<string, unknown>): GatewaySession {
  const routes = new Map<
    string,
    (
      params: Record<string, string>,
      ctx: WorkbenchHttpContext,
    ) => WorkbenchHttpReply | Promise<WorkbenchHttpReply>
  >();
  const host: WorkbenchGatewayHost = {
    add(methodPattern, pattern, handler) {
      routes.set(`${methodPattern} ${pattern}`, handler);
    },
    addStaticAsset() {
      // Download approval routes do not serve static assets.
    },
    engine: {
      execute: () => {
        throw new Error('engine is not used by download approval routes');
      },
    } as unknown as WorkbenchGatewayHost['engine'],
    lsn: () => 9,
  };
  const gateway = createWorkbenchGateway({
    workbench: workbenchConfig(),
    dataDir: '/tmp/novadb-download-approval-gateway-test',
    ...options,
  } as Parameters<typeof createWorkbenchGateway>[0]);
  gateway.register(host);
  return {
    gateway,
    async call(method, url, body, context = {}) {
      const parsed = new URL(url, 'http://localhost');
      const pathname = parsed.pathname;
      for (const [key, handler] of routes) {
        const [routeMethod, pattern = ''] = key.split(' ');
        if (routeMethod !== method) continue;
        const patternParts = pattern.split('/');
        const pathParts = pathname.split('/');
        if (patternParts.length !== pathParts.length) continue;
        const params: Record<string, string> = {};
        let matched = true;
        for (let index = 0; index < patternParts.length; index += 1) {
          const segment = patternParts[index]!;
          const actual = pathParts[index]!;
          if (segment.startsWith(':')) params[segment.slice(1)] = decodeURIComponent(actual);
          else if (segment !== actual) {
            matched = false;
            break;
          }
        }
        if (!matched) continue;
        return await handler(params, {
          url: parsed,
          body,
          principal: context.principal ?? 'alice@ops',
          tenant: context.tenant ?? 'default',
          headers: context.headers ?? {},
        } as never);
      }
      throw new Error(`route ${method} ${pathname} not found`);
    },
  };
}

async function callRoute(
  options: Record<string, unknown>,
  method: string,
  url: string,
  body?: unknown,
  context: CallContext = {},
): Promise<WorkbenchHttpReply> {
  return session(options).call(method, url, body, context);
}

function hasError(error: unknown, code: string, status: number, pattern: RegExp): boolean {
  return (
    error instanceof NovaError &&
    error.code === code &&
    error.status === status &&
    pattern.test(error.detail ?? '')
  );
}

async function expectRouteError(
  promise: Promise<unknown>,
  code: string,
  status: number,
  pattern: RegExp,
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => hasError(error, code, status, pattern));
}

test('downloads behave exactly as before when no approval hooks are configured', async () => {
  const exportReply = await callRoute(
    {
      overviewHistoryExport: () => '{"schema":1,"samples":[]}',
    },
    'GET',
    '/workbench/overview/history/export',
  );
  assert.equal(exportReply.status, 200);
  assert.equal(exportReply.raw?.status, 200);

  const listReply = await callRoute({}, 'GET', '/workbench/download-approvals');
  assert.deepEqual(listReply, { status: 200, results: null, applied: 9 });

  await expectRouteError(
    callRoute({}, 'POST', `/workbench/download-approvals/${APPROVAL_ID}/approve`, {
      decision: 'approve',
    }),
    'E_VIEW_BAD_INPUT',
    422,
    /download approvals are not configured/,
  );
  await expectRouteError(
    callRoute({}, 'POST', `/workbench/download-approvals/${APPROVAL_ID}/reject`, {
      decision: 'reject',
    }),
    'E_VIEW_BAD_INPUT',
    422,
    /download approvals are not configured/,
  );
});

test('history export opens a pending approval and redeems it once with the matching fingerprint', async () => {
  const { hooks: approvalHooks, calls } = hooks();
  const options = {
    overviewHistoryExport: () => '{"schema":1,"samples":[]}',
    downloadApproval: approvalHooks,
  };
  const pending = await callRoute(
    options,
    'GET',
    '/workbench/overview/history/export?since=10&until=20',
    undefined,
    { principal: 'alice@ops' },
  );
  assert.equal(pending.status, 202);
  assert.equal(pending.applied, 9);
  assert.equal(pending.raw, undefined);
  const approval = (pending.results as { approval: WorkbenchDownloadApproval }).approval;
  assert.equal(approval.state, 'pending');
  assert.equal(calls.requests.length, 1);
  assert.deepEqual(calls.requests[0], {
    kind: 'overview-history-export',
    fingerprint: workbenchDownloadApprovalFingerprint('overview-history-export', 'since=10&until=20'),
    subject: workbenchDownloadApprovalSubject('overview-history-export', 'since=10&until=20'),
    actor: 'alice@ops',
  });
  assert.equal(calls.authorizes.length, 0);

  const redeemed = await callRoute(
    options,
    'GET',
    '/workbench/overview/history/export?until=20&since=10',
    undefined,
    {
      headers: { [WORKBENCH_DOWNLOAD_APPROVAL_HEADER]: ` ${APPROVAL_ID} ` },
    },
  );
  assert.equal(redeemed.status, 200);
  assert.equal(redeemed.raw?.contentType, 'application/json; charset=utf-8');
  assert.equal(calls.authorizes.length, 1);
  assert.deepEqual(calls.authorizes[0], {
    approvalId: APPROVAL_ID,
    kind: 'overview-history-export',
    fingerprint: workbenchDownloadApprovalFingerprint('overview-history-export', 'since=10&until=20'),
  });
});

test('bypass roles skip the interceptor while a malformed identifier is rejected', async () => {
  const { hooks: approvalHooks, calls } = hooks({ bypassRoles: ['workbench-operator'] });
  const options = {
    overviewHistoryExport: () => '{"schema":1,"samples":[]}',
    downloadApproval: approvalHooks,
  };
  const bypassed = await callRoute(options, 'GET', '/workbench/overview/history/export', undefined, {
    headers: { 'x-novadb-roles': 'reader, workbench-operator' },
  });
  assert.equal(bypassed.status, 200);
  assert.equal(calls.requests.length, 0);
  assert.equal(calls.authorizes.length, 0);

  const otherRole = await callRoute(options, 'GET', '/workbench/overview/history/export', undefined, {
    headers: { 'x-novadb-roles': 'reader' },
  });
  assert.equal(otherRole.status, 202);
  assert.equal(calls.requests.length, 1);

  await expectRouteError(
    callRoute(options, 'GET', '/workbench/overview/history/export', undefined, {
      headers: { [WORKBENCH_DOWNLOAD_APPROVAL_HEADER]: 'dlv-not-an-identifier' },
    }),
    'E_VIEW_BAD_INPUT',
    422,
    /must carry a download approval identifier/,
  );
  assert.equal(calls.authorizes.length, 0);
});

test('a missing host exporter answers null before any approval is requested', async () => {
  const { hooks: approvalHooks, calls } = hooks();
  const reply = await callRoute(
    { downloadApproval: approvalHooks },
    'GET',
    '/workbench/overview/history/export',
  );
  assert.deepEqual(reply, { status: 200, results: null, applied: 9 });
  assert.equal(calls.requests.length, 0);
});

test('alarm activity export and transcript export use the same interceptor', async () => {
  const { hooks: approvalHooks, calls } = hooks();
  const options = { downloadApproval: approvalHooks };

  const activity = await callRoute(
    options,
    'GET',
    '/workbench/extensions/alarm-activity/export?format=ndjson&activity=snoozed',
    undefined,
    { principal: 'bob@ops' },
  );
  assert.equal(activity.status, 202);
  assert.equal(calls.requests[0]?.kind, 'alarm-activity-export');
  assert.equal(calls.requests[0]?.actor, 'bob@ops');
  assert.equal(
    calls.requests[0]?.fingerprint,
    workbenchDownloadApprovalFingerprint('alarm-activity-export', 'format=ndjson&activity=snoozed'),
  );

  const activityRedeemed = await callRoute(
    options,
    'GET',
    '/workbench/extensions/alarm-activity/export?format=csv',
    undefined,
    { headers: { [WORKBENCH_DOWNLOAD_APPROVAL_HEADER]: APPROVAL_ID } },
  );
  assert.equal(activityRedeemed.status, 200);
  assert.equal(activityRedeemed.raw?.contentType, 'text/csv; charset=utf-8');
  assert.equal(calls.authorizes[0]?.kind, 'alarm-activity-export');

  await expectRouteError(
    callRoute(options, 'GET', '/workbench/extensions/alarm-activity/export?format=xml'),
    'E_VIEW_BAD_INPUT',
    422,
    /format must be csv or ndjson/,
  );

  const shared = session(options);
  const created = await shared.call('POST', '/workbench/views', {
    viewId: 'view-download',
    kind: 'chart.board',
    payload: { queryRef: 'query:1', alt: 'Revenue', mark: 'bar', decidedBy: 'server' },
  });
  assert.equal(created.status, 201);

  const transcript = await shared.call(
    'GET',
    '/workbench/transcript?viewId=view-download',
    undefined,
    { principal: 'carol@ops' },
  );
  assert.equal(transcript.status, 202);
  assert.equal(calls.requests[1]?.kind, 'transcript-export');
  assert.equal(calls.requests[1]?.subject, 'transcript-export viewId=view-download');
  assert.equal(calls.requests[1]?.actor, 'carol@ops');

  const transcriptRedeemed = await shared.call(
    'GET',
    '/workbench/transcript?viewId=view-download',
    undefined,
    { headers: { [WORKBENCH_DOWNLOAD_APPROVAL_HEADER]: APPROVAL_ID } },
  );
  assert.equal(transcriptRedeemed.status, 200);
  assert.equal(transcriptRedeemed.raw?.contentType, 'text/markdown; charset=utf-8');
  assert.equal(
    transcriptRedeemed.raw?.headers?.['content-disposition'],
    'attachment; filename="workbench-transcript-view-download.md"',
  );
  assert.equal(calls.authorizes[1]?.kind, 'transcript-export');
});

test('transcript export still rejects a missing view identifier before approving', async () => {
  const { hooks: approvalHooks, calls } = hooks();
  await expectRouteError(
    callRoute({ downloadApproval: approvalHooks }, 'GET', '/workbench/transcript'),
    'E_VIEW_BAD_INPUT',
    422,
    /viewId query parameter is required/,
  );
  assert.equal(calls.requests.length, 0);
});

test('approval listing is role gated and reads the host list', async () => {
  const { hooks: approvalHooks } = hooks();
  const open = await callRoute(
    { downloadApproval: approvalHooks },
    'GET',
    '/workbench/download-approvals',
  );
  assert.deepEqual(open, {
    status: 200,
    results: { approvals: [approvalRecord()], total: 1, limit: 50, offset: 0 },
    applied: 9,
  });

  const { hooks: gated } = hooks({ readRoles: ['workbench-approver'] });
  await expectRouteError(
    callRoute({ downloadApproval: gated }, 'GET', '/workbench/download-approvals'),
    'E_VIEW_FORBIDDEN',
    403,
    /reading download approvals requires one of the roles: workbench-approver/,
  );
  const allowed = await callRoute(
    { downloadApproval: gated },
    'GET',
    '/workbench/download-approvals',
    undefined,
    { headers: { 'x-novadb-roles': 'workbench-approver' } },
  );
  assert.equal(allowed.status, 200);

  await expectRouteError(
    callRoute(
      { downloadApproval: approvalHooks },
      'GET',
      '/workbench/download-approvals?scope=all',
    ),
    'E_VALIDATION_FAILED',
    400,
    /query parameter scope is not supported here/,
  );
});

test('approval listing filters by state, kind and requester and pages the result', async () => {
  const records = [
    approvalRecord({
      approvalId: 'dlv-0000000000000003',
      state: 'approved',
      decidedBy: 'bob@ops',
      decidedAt: 1_500,
      decisions: [{ actor: 'bob@ops', decision: 'approve', reason: null, at: 1_500 }],
    }),
    approvalRecord({
      approvalId: 'dlv-0000000000000002',
      kind: 'transcript-export',
      subject: 'transcript-export viewId=v1',
      requestedBy: 'bob@ops',
    }),
    approvalRecord({ approvalId: 'dlv-0000000000000001' }),
  ];
  const { hooks: approvalHooks } = hooks({ list: () => Object.freeze(records) });
  const options = { downloadApproval: approvalHooks };

  const pending = await callRoute(
    options,
    'GET',
    '/workbench/download-approvals?state=pending',
  );
  assert.equal(pending.status, 200);
  assert.deepEqual(pending.results, {
    approvals: [
      records[1],
      records[2],
    ],
    total: 2,
    limit: 50,
    offset: 0,
  });

  const transcript = await callRoute(
    options,
    'GET',
    '/workbench/download-approvals?kind=transcript-export',
  );
  assert.deepEqual(
    (transcript.results as { approvals: WorkbenchDownloadApproval[] }).approvals,
    [records[1]],
  );

  const requester = await callRoute(
    options,
    'GET',
    '/workbench/download-approvals?requestedBy=bob%40ops',
  );
  assert.deepEqual(
    (requester.results as { approvals: WorkbenchDownloadApproval[] }).approvals,
    [records[1]],
  );

  const windowed = await callRoute(
    options,
    'GET',
    '/workbench/download-approvals?limit=1&offset=1',
  );
  assert.deepEqual(windowed.results, {
    approvals: [records[1]],
    total: 3,
    limit: 1,
    offset: 1,
  });

  for (const [url, pattern] of [
    ['/workbench/download-approvals?state=open', /query\.state must be one of/],
    ['/workbench/download-approvals?kind=download', /query\.kind must be one of/],
    ['/workbench/download-approvals?requestedBy=', /query\.requestedBy/],
    ['/workbench/download-approvals?limit=0', /query\.limit must be an integer between 1 and 200/],
    ['/workbench/download-approvals?offset=-1', /query\.offset must be an integer between 0/],
  ] as Array<[string, RegExp]>) {
    await expectRouteError(callRoute(options, 'GET', url), 'E_VIEW_BAD_INPUT', 422, pattern);
  }

  const { hooks: gated } = hooks({ readRoles: ['workbench-approver'], list: () => Object.freeze(records) });
  await expectRouteError(
    callRoute(
      { downloadApproval: gated },
      'GET',
      '/workbench/download-approvals?state=open',
    ),
    'E_VIEW_FORBIDDEN',
    403,
    /reading download approvals requires one of the roles: workbench-approver/,
  );

  const unconfigured = await callRoute({}, 'GET', '/workbench/download-approvals?state=pending');
  assert.deepEqual(unconfigured, { status: 200, results: null, applied: 9 });
});

test('decisions enforce the route role, the body decision and forward the reason', async () => {
  const { hooks: approvalHooks, calls } = hooks({ approverRoles: ['workbench-approver'] });
  const options = { downloadApproval: approvalHooks };

  await expectRouteError(
    callRoute(
      options,
      'POST',
      `/workbench/download-approvals/${APPROVAL_ID}/approve`,
      { decision: 'approve' },
      { headers: { 'x-novadb-roles': 'reader' } },
    ),
    'E_VIEW_FORBIDDEN',
    403,
    /deciding download approvals requires one of the roles: workbench-approver/,
  );
  assert.equal(calls.decides.length, 0);

  const headers = { 'x-novadb-roles': 'workbench-approver' };
  await expectRouteError(
    callRoute(
      options,
      'POST',
      `/workbench/download-approvals/${APPROVAL_ID}/approve`,
      { decision: 'reject' },
      { headers },
    ),
    'E_VIEW_BAD_INPUT',
    422,
    /must be approve for this route/,
  );
  await expectRouteError(
    callRoute(
      options,
      'POST',
      `/workbench/download-approvals/${APPROVAL_ID}/reject`,
      { decision: 'approve' },
      { headers },
    ),
    'E_VIEW_BAD_INPUT',
    422,
    /must be reject for this route/,
  );
  await expectRouteError(
    callRoute(
      options,
      'POST',
      `/workbench/download-approvals/${APPROVAL_ID}/approve?force=1`,
      { decision: 'approve' },
      { headers },
    ),
    'E_VALIDATION_FAILED',
    400,
    /query parameter force is not supported here/,
  );

  const approved = await callRoute(
    options,
    'POST',
    `/workbench/download-approvals/${APPROVAL_ID}/approve`,
    { decision: 'approve', reason: 'audited' },
    { headers, principal: 'bob@ops' },
  );
  assert.equal(approved.status, 200);
  const approvedBody = (approved.results as { approval: WorkbenchDownloadApproval }).approval;
  assert.equal(approvedBody.state, 'approved');
  assert.equal(approvedBody.decidedBy, 'bob@ops');
  assert.equal(approvedBody.reason, 'audited');
  assert.deepEqual(calls.decides[0], {
    approvalId: APPROVAL_ID,
    decision: 'approve',
    reason: 'audited',
    actor: 'bob@ops',
  });

  const rejected = await callRoute(
    options,
    'POST',
    `/workbench/download-approvals/${APPROVAL_ID}/reject`,
    { decision: 'reject' },
    { headers, principal: 'carol@ops' },
  );
  assert.equal(rejected.status, 200);
  const rejectedBody = (rejected.results as { approval: WorkbenchDownloadApproval }).approval;
  assert.equal(rejectedBody.state, 'rejected');
  assert.equal(rejectedBody.reason, null);
  assert.deepEqual(calls.decides[1], {
    approvalId: APPROVAL_ID,
    decision: 'reject',
    reason: null,
    actor: 'carol@ops',
  });
});

test('decisions map every approval and authorization failure to its error code', async () => {
  const failure = new NovaError('E_VIEW_CONFLICT', 'download approval dlv-0123456789abcdef has expired');
  const { hooks: approvalHooks } = hooks({
    authorize: () => {
      throw failure;
    },
    decide: () => {
      throw failure;
    },
  });
  const options = {
    overviewHistoryExport: () => '{"schema":1,"samples":[]}',
    downloadApproval: approvalHooks,
  };
  await expectRouteError(
    callRoute(options, 'GET', '/workbench/overview/history/export', undefined, {
      headers: { [WORKBENCH_DOWNLOAD_APPROVAL_HEADER]: APPROVAL_ID },
    }),
    'E_VIEW_CONFLICT',
    409,
    /has expired/,
  );
  await expectRouteError(
    callRoute(options, 'POST', `/workbench/download-approvals/${APPROVAL_ID}/approve`, {
      decision: 'approve',
    }),
    'E_VIEW_CONFLICT',
    409,
    /has expired/,
  );
});

test('download approval decision routes are data plane writes', () => {
  const gateway = createWorkbenchGateway({
    workbench: workbenchConfig(),
    dataDir: '/tmp/novadb-download-approval-gateway-test',
  } as Parameters<typeof createWorkbenchGateway>[0]);
  assert.equal(
    gateway.dataPlaneOperation('POST', `/workbench/download-approvals/${APPROVAL_ID}/approve`),
    'novadb.table:write',
  );
  assert.equal(
    gateway.dataPlaneOperation('POST', `/workbench/download-approvals/${APPROVAL_ID}/reject`),
    'novadb.table:write',
  );
  assert.equal(gateway.dataPlaneOperation('GET', '/workbench/download-approvals'), 'novadb.view:read');
});

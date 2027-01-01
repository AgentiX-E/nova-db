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
  type WorkbenchDownloadApprovalNotificationEntry,
  type WorkbenchDownloadApprovalNotificationListPage,
  type WorkbenchDownloadApprovalNotificationListQuery,
} from '../src/download-approval-notifications.ts';
import {
  WORKBENCH_DOWNLOAD_APPROVAL_HEADER,
  workbenchDownloadApprovalFingerprint,
  workbenchDownloadApprovalSubject,
  type WorkbenchDownloadApproval,
  type WorkbenchDownloadApprovalDecision,
  type WorkbenchDownloadApprovalKind,
  type WorkbenchDownloadApprovalPolicy,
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
  readonly withdraws: Array<{
    approvalId: string;
    reason: string | null;
    actor: string;
  }>;
}

function hooks(
  overrides: Partial<WorkbenchDownloadApprovalGatewayOptions> = {},
): { hooks: WorkbenchDownloadApprovalGatewayOptions; calls: HookCalls } {
  const calls: HookCalls = { requests: [], decides: [], authorizes: [], withdraws: [] };
  const base: WorkbenchDownloadApprovalGatewayOptions = {
    bypassRoles: [],
    approverRoles: [],
    readRoles: [],
    policies: [],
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
    withdraw: (approvalId, reason, actor) => {
      calls.withdraws.push({ approvalId, reason, actor });
      return approvalRecord({
        approvalId,
        state: 'withdrawn',
        decidedBy: actor,
        decidedAt: 1_500,
        reason,
      });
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

test('per-kind policies gate decisions by the approver roles of each approval kind', async () => {
  const transcriptId = 'dlv-feedfacefeedface';
  const activityId = 'dlv-00000000000000aa';
  const records = [
    approvalRecord(),
    approvalRecord({
      approvalId: transcriptId,
      kind: 'transcript-export',
      fingerprint: workbenchDownloadApprovalFingerprint('transcript-export', ''),
      subject: 'transcript-export',
    }),
    approvalRecord({
      approvalId: activityId,
      kind: 'alarm-activity-export',
      fingerprint: workbenchDownloadApprovalFingerprint('alarm-activity-export', ''),
      subject: 'alarm-activity-export',
    }),
  ];
  const policies: readonly WorkbenchDownloadApprovalPolicy[] = Object.freeze([
    Object.freeze({
      kind: 'overview-history-export',
      ttlMs: 60_000,
      requiredApprovals: 1,
      allowSelfApproval: false,
      approverRoles: Object.freeze(['data-approver']),
    }),
    Object.freeze({
      kind: 'transcript-export',
      ttlMs: 30_000,
      requiredApprovals: 1,
      allowSelfApproval: false,
      approverRoles: Object.freeze([]),
    }),
  ]);
  const { hooks: approvalHooks, calls } = hooks({
    approverRoles: ['workbench-approver'],
    policies,
    list: () => Object.freeze(records),
  });
  const options = { downloadApproval: approvalHooks };

  await expectRouteError(
    callRoute(
      options,
      'POST',
      `/workbench/download-approvals/${APPROVAL_ID}/approve`,
      { decision: 'approve' },
      { headers: { 'x-novadb-roles': 'workbench-approver' } },
    ),
    'E_VIEW_FORBIDDEN',
    403,
    /deciding download approvals requires one of the roles: data-approver/,
  );
  await expectRouteError(
    callRoute(
      options,
      'POST',
      `/workbench/download-approvals/${activityId}/approve`,
      { decision: 'approve' },
      { headers: { 'x-novadb-roles': 'data-approver' } },
    ),
    'E_VIEW_FORBIDDEN',
    403,
    /deciding download approvals requires one of the roles: workbench-approver/,
  );
  await expectRouteError(
    callRoute(
      options,
      'POST',
      '/workbench/download-approvals/dlv-ffffffffffffffff/approve',
      { decision: 'approve' },
      { headers: { 'x-novadb-roles': 'data-approver' } },
    ),
    'E_VIEW_FORBIDDEN',
    403,
    /deciding download approvals requires one of the roles: workbench-approver/,
  );
  assert.equal(calls.decides.length, 0);

  const policyApproved = await callRoute(
    options,
    'POST',
    `/workbench/download-approvals/${APPROVAL_ID}/approve`,
    { decision: 'approve' },
    { headers: { 'x-novadb-roles': 'data-approver' }, principal: 'bob@ops' },
  );
  assert.equal(policyApproved.status, 200);
  assert.equal(
    (policyApproved.results as { approval: WorkbenchDownloadApproval }).approval.state,
    'approved',
  );

  const openDecision = await callRoute(
    options,
    'POST',
    `/workbench/download-approvals/${transcriptId}/reject`,
    { decision: 'reject' },
    { headers: { 'x-novadb-roles': 'reader' }, principal: 'carol@ops' },
  );
  assert.equal(openDecision.status, 200);
  assert.equal(
    (openDecision.results as { approval: WorkbenchDownloadApproval }).approval.state,
    'rejected',
  );

  const globalDecision = await callRoute(
    options,
    'POST',
    `/workbench/download-approvals/${activityId}/approve`,
    { decision: 'approve' },
    { headers: { 'x-novadb-roles': 'workbench-approver' }, principal: 'dave@ops' },
  );
  assert.equal(globalDecision.status, 200);
  assert.deepEqual(
    calls.decides.map((call) => call.approvalId),
    [APPROVAL_ID, transcriptId, activityId],
  );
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

test('withdrawal route validates its body, forwards the reason and maps hook failures', async () => {
  const { hooks: approvalHooks, calls } = hooks();
  const options = { downloadApproval: approvalHooks };

  const bare = await callRoute(
    options,
    'POST',
    `/workbench/download-approvals/${APPROVAL_ID}/withdraw`,
    undefined,
    { principal: 'alice@ops' },
  );
  assert.equal(bare.status, 200);
  assert.equal(bare.applied, 9);
  assert.deepEqual(
    (bare.results as { approval: WorkbenchDownloadApproval }).approval,
    approvalRecord({
      state: 'withdrawn',
      decidedBy: 'alice@ops',
      decidedAt: 1_500,
      reason: null,
    }),
  );
  assert.deepEqual(calls.withdraws, [
    { approvalId: APPROVAL_ID, reason: null, actor: 'alice@ops' },
  ]);

  const reasoned = await callRoute(
    options,
    'POST',
    `/workbench/download-approvals/${APPROVAL_ID}/withdraw`,
    { reason: 'no longer needed' },
    { principal: 'alice@ops' },
  );
  assert.equal(reasoned.status, 200);
  assert.deepEqual(calls.withdraws[1], {
    approvalId: APPROVAL_ID,
    reason: 'no longer needed',
    actor: 'alice@ops',
  });

  const explicitNull = await callRoute(
    options,
    'POST',
    `/workbench/download-approvals/${APPROVAL_ID}/withdraw`,
    { reason: null },
  );
  assert.equal(explicitNull.status, 200);
  assert.equal(calls.withdraws[2]?.reason, null);

  await expectRouteError(
    callRoute(options, 'POST', `/workbench/download-approvals/${APPROVAL_ID}/withdraw?x=1`),
    'E_VALIDATION_FAILED',
    400,
    /query parameter x is not supported here/,
  );
  for (const [body, pattern] of [
    [{ reason: '' }, /download approval withdrawal\.reason/],
    [{ reason: 'r'.repeat(201) }, /download approval withdrawal\.reason/],
    [{ note: 'x' }, /download approval withdrawal\.note is not a supported field/],
    [[], /download approval withdrawal body must be a JSON object/],
    [null, /download approval withdrawal body must be a JSON object/],
  ] as Array<[unknown, RegExp]>) {
    await expectRouteError(
      callRoute(
        options,
        'POST',
        `/workbench/download-approvals/${APPROVAL_ID}/withdraw`,
        body,
      ),
      'E_VIEW_BAD_INPUT',
      422,
      pattern,
    );
  }

  await expectRouteError(
    callRoute({}, 'POST', `/workbench/download-approvals/${APPROVAL_ID}/withdraw`),
    'E_VIEW_BAD_INPUT',
    422,
    /download approvals are not configured on this node/,
  );

  const { hooks: forbiddenHeaders } = hooks({
    withdraw: () => {
      throw new NovaError('E_VIEW_FORBIDDEN', 'only the requester may withdraw');
    },
  });
  await expectRouteError(
    callRoute(
      { downloadApproval: forbiddenHeaders },
      'POST',
      `/workbench/download-approvals/${APPROVAL_ID}/withdraw`,
    ),
    'E_VIEW_FORBIDDEN',
    403,
    /only the requester may withdraw/,
  );

  const { hooks: conflictHeaders } = hooks({
    withdraw: () => {
      throw new NovaError('E_VIEW_CONFLICT', `download approval ${APPROVAL_ID} is already approved`);
    },
  });
  await expectRouteError(
    callRoute(
      { downloadApproval: conflictHeaders },
      'POST',
      `/workbench/download-approvals/${APPROVAL_ID}/withdraw`,
    ),
    'E_VIEW_CONFLICT',
    409,
    /is already approved/,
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
  assert.equal(
    gateway.dataPlaneOperation('POST', `/workbench/download-approvals/${APPROVAL_ID}/withdraw`),
    'novadb.table:write',
  );
  assert.equal(gateway.dataPlaneOperation('GET', '/workbench/download-approvals'), 'novadb.view:read');
  assert.equal(
    gateway.dataPlaneOperation('GET', '/workbench/download-approvals/decisions'),
    'novadb.view:read',
  );
  assert.equal(
    gateway.dataPlaneOperation('GET', '/workbench/download-approvals/decisions/export'),
    'novadb.view:read',
  );
  assert.equal(
    gateway.dataPlaneOperation(
      'POST',
      '/workbench/download-approvals/notifications/dln-0123456789abcdef/replay',
    ),
    'novadb.table:write',
  );
  assert.equal(
    gateway.dataPlaneOperation(
      'POST',
      '/workbench/download-approvals/notifications/dln-0123456789abcdef/cancel',
    ),
    'novadb.table:write',
  );
  assert.equal(
    gateway.dataPlaneOperation('POST', '/workbench/download-approvals/notifications/purge'),
    'novadb.table:write',
  );
  assert.equal(
    gateway.dataPlaneOperation('POST', '/workbench/download-approvals/notifications/replay-dead'),
    'novadb.table:write',
  );
  assert.equal(
    gateway.dataPlaneOperation('GET', '/workbench/download-approvals/notifications'),
    'novadb.view:read',
  );
  assert.equal(
    gateway.dataPlaneOperation(
      'POST',
      '/workbench/download-approvals/notifications/rotate-secret',
    ),
    'novadb.table:write',
  );
  assert.equal(
    gateway.dataPlaneOperation('GET', '/workbench/download-approvals/notifications/rotations'),
    'novadb.view:read',
  );
});

function notificationEntry(
  overrides: Partial<WorkbenchDownloadApprovalNotificationEntry> = {},
): WorkbenchDownloadApprovalNotificationEntry {
  return {
    deliveryId: 'dln-0123456789abcdef',
    targetId: 'default',
    approvalId: APPROVAL_ID,
    kind: 'overview-history-export',
    event: 'requested',
    state: 'pending',
    attempts: 0,
    maxAttempts: 5,
    createdAt: 1_000,
    nextAttemptAt: 1_000,
    lastAttemptAt: null,
    deliveredAt: null,
    lastStatusCode: null,
    lastError: null,
    body: '{}',
    receipt: null,
    ...overrides,
  };
}

test('notification listing answers null without a configured outbox, is role gated and flushes before listing', async () => {
  const withoutApproval = await callRoute(
    {},
    'GET',
    '/workbench/download-approvals/notifications',
  );
  assert.deepEqual(withoutApproval, { status: 200, results: null, applied: 9 });

  const { hooks: withoutOutbox } = hooks();
  const plain = await callRoute(
    { downloadApproval: withoutOutbox },
    'GET',
    '/workbench/download-approvals/notifications',
  );
  assert.deepEqual(plain, { status: 200, results: null, applied: 9 });

  const order: string[] = [];
  const queries: WorkbenchDownloadApprovalNotificationListQuery[] = [];
  const page: WorkbenchDownloadApprovalNotificationListPage = {
    notifications: [notificationEntry()],
    total: 1,
    limit: 50,
    offset: 0,
    targets: ['default', 'security-team'],
  };
  const gated = hooks({
    readRoles: ['workbench-reader'],
    notifications: {
      list: (query) => {
        order.push('list');
        queries.push(query);
        return page;
      },
      replay: () => null,
      cancel: () => null,
      purge: () => 0,
      replayDead: () => 0,
      flush: () => {
        order.push('flush');
      },
    },
  });
  await expectRouteError(
    callRoute(
      { downloadApproval: gated.hooks },
      'GET',
      '/workbench/download-approvals/notifications',
    ),
    'E_VIEW_FORBIDDEN',
    403,
    /reading download approvals requires one of the roles: workbench-reader/,
  );
  const listed = await callRoute(
    { downloadApproval: gated.hooks },
    'GET',
    '/workbench/download-approvals/notifications?state=dead&approvalId=dlv-0123456789abcdef&event=approved&kind=overview-history-export&target=security-team&q=security&limit=10&offset=2',
    undefined,
    { headers: { 'x-novadb-roles': 'workbench-reader' } },
  );
  assert.deepEqual(listed, { status: 200, results: page, applied: 9 });
  assert.deepEqual(order, ['flush', 'list']);
  assert.deepEqual(queries, [
    {
      state: 'dead',
      approvalId: 'dlv-0123456789abcdef',
      event: 'approved',
      kind: 'overview-history-export',
      target: 'security-team',
      q: 'security',
      limit: 10,
      offset: 2,
    },
  ]);

  await expectRouteError(
    callRoute(
      { downloadApproval: gated.hooks },
      'GET',
      '/workbench/download-approvals/notifications?scope=all',
      undefined,
      { headers: { 'x-novadb-roles': 'workbench-reader' } },
    ),
    'E_VALIDATION_FAILED',
    400,
    /query parameter scope is not supported here/,
  );
  await expectRouteError(
    callRoute(
      { downloadApproval: gated.hooks },
      'GET',
      '/workbench/download-approvals/notifications?state=suppressed',
      undefined,
      { headers: { 'x-novadb-roles': 'workbench-reader' } },
    ),
    'E_VIEW_BAD_INPUT',
    422,
    /query\.state must be one of pending, delivered, dead, cancelled/,
  );
  await expectRouteError(
    callRoute(
      { downloadApproval: gated.hooks },
      'GET',
      '/workbench/download-approvals/notifications?kind=overview-export',
      undefined,
      { headers: { 'x-novadb-roles': 'workbench-reader' } },
    ),
    'E_VIEW_BAD_INPUT',
    422,
    /query\.kind must be one of overview-history-export, alarm-activity-export, transcript-export, download-approval-export/,
  );
  await expectRouteError(
    callRoute(
      { downloadApproval: gated.hooks },
      'GET',
      '/workbench/download-approvals/notifications?target=Security',
      undefined,
      { headers: { 'x-novadb-roles': 'workbench-reader' } },
    ),
    'E_VIEW_BAD_INPUT',
    422,
    /query\.target must be a lower-case notification target identifier of 1\.\.32 characters/,
  );
  await expectRouteError(
    callRoute(
      { downloadApproval: gated.hooks },
      'GET',
      '/workbench/download-approvals/notifications?q=',
      undefined,
      { headers: { 'x-novadb-roles': 'workbench-reader' } },
    ),
    'E_VIEW_BAD_INPUT',
    422,
    /query\.q must be a non-empty string of at most 128 characters/,
  );
});

test('notification replay route validates configuration, roles, identifiers and host results', async () => {
  await expectRouteError(
    callRoute(
      {},
      'POST',
      '/workbench/download-approvals/notifications/dln-0123456789abcdef/replay',
    ),
    'E_VIEW_BAD_INPUT',
    422,
    /download approvals are not configured on this node/,
  );
  const { hooks: noOutbox } = hooks();
  await expectRouteError(
    callRoute(
      { downloadApproval: noOutbox },
      'POST',
      '/workbench/download-approvals/notifications/dln-0123456789abcdef/replay',
    ),
    'E_VIEW_BAD_INPUT',
    422,
    /download approval notifications are not configured on this node/,
  );
  const replayedIds: string[] = [];
  const replayed = notificationEntry({ state: 'pending', attempts: 0 });
  const configured = hooks({
    approverRoles: ['workbench-approver'],
    notifications: {
      list: () => ({ notifications: [], total: 0, limit: 50, offset: 0 }),
      replay: (deliveryId) => {
        replayedIds.push(deliveryId);
        return deliveryId === 'dln-0123456789abcdef' ? replayed : null;
      },
      cancel: () => null,
      purge: () => 0,
      replayDead: () => 0,
    },
  });
  await expectRouteError(
    callRoute(
      { downloadApproval: configured.hooks },
      'POST',
      '/workbench/download-approvals/notifications/dln-0123456789abcdef/replay',
    ),
    'E_VIEW_FORBIDDEN',
    403,
    /replaying download approval notifications requires one of the roles: workbench-approver/,
  );
  const approveHeaders = { 'x-novadb-roles': 'workbench-approver' };
  await expectRouteError(
    callRoute(
      { downloadApproval: configured.hooks },
      'POST',
      '/workbench/download-approvals/notifications/dlv-0123456789abcdef/replay',
      undefined,
      { headers: approveHeaders },
    ),
    'E_VIEW_BAD_INPUT',
    422,
    /deliveryId must be a valid download approval notification delivery identifier/,
  );
  const accepted = await callRoute(
    { downloadApproval: configured.hooks },
    'POST',
    '/workbench/download-approvals/notifications/dln-0123456789abcdef/replay',
    undefined,
    { headers: approveHeaders },
  );
  assert.deepEqual(accepted, { status: 200, results: { entry: replayed }, applied: 9 });
  assert.deepEqual(replayedIds, ['dln-0123456789abcdef']);
  await expectRouteError(
    callRoute(
      { downloadApproval: configured.hooks },
      'POST',
      '/workbench/download-approvals/notifications/dln-ffffffffffffffff/replay',
      undefined,
      { headers: approveHeaders },
    ),
    'E_VIEW_NOT_FOUND',
    404,
    /download approval notification dln-ffffffffffffffff does not exist/,
  );
});

test('notification cancel, bulk replay and purge routes validate configuration, roles and host results', async () => {
  await expectRouteError(
    callRoute(
      {},
      'POST',
      '/workbench/download-approvals/notifications/dln-0123456789abcdef/cancel',
    ),
    'E_VIEW_BAD_INPUT',
    422,
    /download approvals are not configured on this node/,
  );
  const { hooks: withoutOutbox } = hooks();
  await expectRouteError(
    callRoute(
      { downloadApproval: withoutOutbox },
      'POST',
      '/workbench/download-approvals/notifications/dln-0123456789abcdef/cancel',
    ),
    'E_VIEW_BAD_INPUT',
    422,
    /download approval notifications are not configured on this node/,
  );
  const cancelledIds: string[] = [];
  const purgedTargets: Array<string | null> = [];
  const replayedTargets: Array<string | null> = [];
  const cancelled = notificationEntry({ state: 'cancelled', nextAttemptAt: null });
  const configured = hooks({
    approverRoles: ['workbench-approver'],
    notifications: {
      list: () => ({ notifications: [], total: 0, limit: 50, offset: 0 }),
      replay: () => null,
      cancel: (deliveryId) => {
        cancelledIds.push(deliveryId);
        return deliveryId === 'dln-0123456789abcdef' ? cancelled : null;
      },
      purge: (target) => {
        purgedTargets.push(target);
        return target === null ? 4 : 2;
      },
      replayDead: (target) => {
        replayedTargets.push(target);
        return target === null ? 3 : 1;
      },
    },
  });
  const approveHeaders = { 'x-novadb-roles': 'workbench-approver' };
  await expectRouteError(
    callRoute(
      { downloadApproval: configured.hooks },
      'POST',
      '/workbench/download-approvals/notifications/dln-0123456789abcdef/cancel',
    ),
    'E_VIEW_FORBIDDEN',
    403,
    /cancelling download approval notifications requires one of the roles: workbench-approver/,
  );
  await expectRouteError(
    callRoute(
      { downloadApproval: configured.hooks },
      'POST',
      '/workbench/download-approvals/notifications/dln-0123456789abcdef/cancel?force=1',
      undefined,
      { headers: approveHeaders },
    ),
    'E_VALIDATION_FAILED',
    400,
    /query parameter force is not supported here/,
  );
  await expectRouteError(
    callRoute(
      { downloadApproval: configured.hooks },
      'POST',
      '/workbench/download-approvals/notifications/dlv-0123456789abcdef/cancel',
      undefined,
      { headers: approveHeaders },
    ),
    'E_VIEW_BAD_INPUT',
    422,
    /deliveryId must be a valid download approval notification delivery identifier/,
  );
  const cancelAccepted = await callRoute(
    { downloadApproval: configured.hooks },
    'POST',
    '/workbench/download-approvals/notifications/dln-0123456789abcdef/cancel',
    undefined,
    { headers: approveHeaders },
  );
  assert.deepEqual(cancelAccepted, { status: 200, results: { entry: cancelled }, applied: 9 });
  assert.deepEqual(cancelledIds, ['dln-0123456789abcdef']);
  await expectRouteError(
    callRoute(
      { downloadApproval: configured.hooks },
      'POST',
      '/workbench/download-approvals/notifications/dln-ffffffffffffffff/cancel',
      undefined,
      { headers: approveHeaders },
    ),
    'E_VIEW_NOT_FOUND',
    404,
    /download approval notification dln-ffffffffffffffff does not exist/,
  );

  await expectRouteError(
    callRoute(
      { downloadApproval: configured.hooks },
      'POST',
      '/workbench/download-approvals/notifications/replay-dead',
    ),
    'E_VIEW_FORBIDDEN',
    403,
    /replaying dead download approval notifications requires one of the roles: workbench-approver/,
  );
  await expectRouteError(
    callRoute(
      { downloadApproval: configured.hooks },
      'POST',
      '/workbench/download-approvals/notifications/replay-dead?state=dead',
      undefined,
      { headers: approveHeaders },
    ),
    'E_VALIDATION_FAILED',
    400,
    /query parameter state is not supported here/,
  );
  await expectRouteError(
    callRoute(
      { downloadApproval: configured.hooks },
      'POST',
      '/workbench/download-approvals/notifications/replay-dead?target=Security',
      undefined,
      { headers: approveHeaders },
    ),
    'E_VIEW_BAD_INPUT',
    422,
    /query\.target must be a lower-case notification target identifier of 1\.\.32 characters/,
  );
  const replayAll = await callRoute(
    { downloadApproval: configured.hooks },
    'POST',
    '/workbench/download-approvals/notifications/replay-dead',
    undefined,
    { headers: approveHeaders },
  );
  assert.deepEqual(replayAll, { status: 200, results: { replayed: 3 }, applied: 9 });
  const replayTarget = await callRoute(
    { downloadApproval: configured.hooks },
    'POST',
    '/workbench/download-approvals/notifications/replay-dead?target=security-team',
    undefined,
    { headers: approveHeaders },
  );
  assert.deepEqual(replayTarget, { status: 200, results: { replayed: 1 }, applied: 9 });
  assert.deepEqual(replayedTargets, [null, 'security-team']);

  await expectRouteError(
    callRoute(
      { downloadApproval: configured.hooks },
      'POST',
      '/workbench/download-approvals/notifications/purge',
    ),
    'E_VIEW_FORBIDDEN',
    403,
    /purging download approval notifications requires one of the roles: workbench-approver/,
  );
  await expectRouteError(
    callRoute(
      { downloadApproval: configured.hooks },
      'POST',
      '/workbench/download-approvals/notifications/purge?state=dead',
      undefined,
      { headers: approveHeaders },
    ),
    'E_VALIDATION_FAILED',
    400,
    /query parameter state is not supported here/,
  );
  await expectRouteError(
    callRoute(
      { downloadApproval: configured.hooks },
      'POST',
      '/workbench/download-approvals/notifications/purge?target=',
      undefined,
      { headers: approveHeaders },
    ),
    'E_VIEW_BAD_INPUT',
    422,
    /query\.target must be a lower-case notification target identifier of 1\.\.32 characters/,
  );
  const purgeAll = await callRoute(
    { downloadApproval: configured.hooks },
    'POST',
    '/workbench/download-approvals/notifications/purge',
    undefined,
    { headers: approveHeaders },
  );
  assert.deepEqual(purgeAll, { status: 200, results: { removed: 4 }, applied: 9 });
  const purgeTarget = await callRoute(
    { downloadApproval: configured.hooks },
    'POST',
    '/workbench/download-approvals/notifications/purge?target=security-team',
    undefined,
    { headers: approveHeaders },
  );
  assert.deepEqual(purgeTarget, { status: 200, results: { removed: 2 }, applied: 9 });
  assert.deepEqual(purgedTargets, [null, 'security-team']);
});

const LEDGER_RECORDS: readonly WorkbenchDownloadApproval[] = Object.freeze([
  approvalRecord({
    approvalId: 'dlv-0000000000000002',
    kind: 'transcript-export',
    fingerprint: workbenchDownloadApprovalFingerprint('transcript-export', 'viewId=v1'),
    subject: 'transcript-export viewId=v1',
    requestedAt: 2_000,
    expiresAt: 62_000,
    state: 'approved',
    decidedBy: 'bob@ops',
    decidedAt: 2_500,
    reason: 'audited',
    decisions: [{ actor: 'bob@ops', decision: 'approve', reason: 'audited', at: 2_500 }],
  }),
  approvalRecord({
    approvalId: 'dlv-0000000000000001',
    requestedAt: 1_000,
    expiresAt: 61_000,
  }),
]);

test('ledger route answers null without approval hooks, is role gated and pages derived events', async () => {
  const unconfigured = await callRoute({}, 'GET', '/workbench/download-approvals/decisions');
  assert.deepEqual(unconfigured, { status: 200, results: null, applied: 9 });

  const { hooks: gated } = hooks({
    readRoles: ['workbench-reader'],
    list: () => LEDGER_RECORDS,
  });
  await expectRouteError(
    callRoute({ downloadApproval: gated }, 'GET', '/workbench/download-approvals/decisions'),
    'E_VIEW_FORBIDDEN',
    403,
    /reading download approvals requires one of the roles: workbench-reader/,
  );
  const allowed = await callRoute(
    { downloadApproval: gated },
    'GET',
    '/workbench/download-approvals/decisions',
    undefined,
    { headers: { 'x-novadb-roles': 'workbench-reader' } },
  );
  assert.equal(allowed.status, 200);

  const { hooks: ledgerHooks } = hooks({ list: () => LEDGER_RECORDS });
  const options = { downloadApproval: ledgerHooks };
  const first = await callRoute(options, 'GET', '/workbench/download-approvals/decisions');
  assert.equal(first.status, 200);
  assert.equal(first.applied, 9);
  const firstPage = first.results as {
    entries: Array<{ sequence: number; action: string; actor: string; approvalId: string }>;
    total: number;
    nextBefore: number | null;
  };
  assert.equal(firstPage.total, 3);
  assert.equal(firstPage.nextBefore, null);
  assert.deepEqual(
    firstPage.entries.map((item) => [item.sequence, item.action, item.actor, item.approvalId]),
    [
      [3, 'approved', 'bob@ops', 'dlv-0000000000000002'],
      [2, 'requested', 'alice@ops', 'dlv-0000000000000002'],
      [1, 'requested', 'alice@ops', 'dlv-0000000000000001'],
    ],
  );

  const pageOne = await callRoute(
    options,
    'GET',
    '/workbench/download-approvals/decisions?limit=1',
  );
  assert.deepEqual(
    (pageOne.results as { entries: Array<{ sequence: number }>; nextBefore: number | null }).entries.map(
      (item) => item.sequence,
    ),
    [3],
  );
  assert.equal(
    (pageOne.results as { nextBefore: number | null }).nextBefore,
    3,
  );
  const pageTwo = await callRoute(
    options,
    'GET',
    '/workbench/download-approvals/decisions?limit=1&before=3',
  );
  assert.equal((pageTwo.results as { nextBefore: number | null }).nextBefore, 2);
  const pageThree = await callRoute(
    options,
    'GET',
    '/workbench/download-approvals/decisions?limit=1&before=2',
  );
  assert.equal((pageThree.results as { nextBefore: number | null }).nextBefore, null);

  const approved = await callRoute(
    options,
    'GET',
    '/workbench/download-approvals/decisions?action=approved',
  );
  assert.equal((approved.results as { total: number }).total, 1);
  const byActor = await callRoute(
    options,
    'GET',
    '/workbench/download-approvals/decisions?actor=alice%40ops',
  );
  assert.equal((byActor.results as { total: number }).total, 2);
  const byKind = await callRoute(
    options,
    'GET',
    '/workbench/download-approvals/decisions?kind=transcript-export',
  );
  assert.equal((byKind.results as { total: number }).total, 2);
  const byApproval = await callRoute(
    options,
    'GET',
    '/workbench/download-approvals/decisions?approvalId=dlv-0000000000000001',
  );
  assert.equal((byApproval.results as { total: number }).total, 1);

  await expectRouteError(
    callRoute(options, 'GET', '/workbench/download-approvals/decisions?page=1'),
    'E_VALIDATION_FAILED',
    400,
    /query parameter page is not supported here/,
  );
  for (const [query, pattern] of [
    ['action=consumed', /query\.action must be one of/],
    ['actor=', /query\.actor must be 1\.\.128 printable characters/],
    ['kind=download', /query\.kind must be one of/],
    ['approvalId=dlv-x', /query\.approvalId must be a download approval identifier/],
    ['limit=0', /query\.limit must be an integer between 1 and 200/],
    ['before=0', /query\.before must be an integer between 1 and/],
  ] as Array<[string, RegExp]>) {
    await expectRouteError(
      callRoute(options, 'GET', `/workbench/download-approvals/decisions?${query}`),
      'E_VIEW_BAD_INPUT',
      422,
      pattern,
    );
  }
  await expectRouteError(
    callRoute(
      { downloadApproval: gated },
      'GET',
      '/workbench/download-approvals/decisions?action=consumed',
    ),
    'E_VIEW_FORBIDDEN',
    403,
    /reading download approvals requires one of the roles: workbench-reader/,
  );
});

test('ledger export opens a download approval and answers a filtered JSON attachment', async () => {
  const unconfigured = await callRoute(
    {},
    'GET',
    '/workbench/download-approvals/decisions/export?action=approved',
  );
  assert.deepEqual(unconfigured, { status: 200, results: null, applied: 9 });

  const { hooks: gated } = hooks({
    readRoles: ['workbench-reader'],
    list: () => LEDGER_RECORDS,
  });
  await expectRouteError(
    callRoute(
      { downloadApproval: gated },
      'GET',
      '/workbench/download-approvals/decisions/export',
    ),
    'E_VIEW_FORBIDDEN',
    403,
    /reading download approvals requires one of the roles: workbench-reader/,
  );

  const { hooks: exportHooks, calls } = hooks({ list: () => LEDGER_RECORDS });
  const options = { downloadApproval: exportHooks };
  await expectRouteError(
    callRoute(options, 'GET', '/workbench/download-approvals/decisions/export?limit=1'),
    'E_VALIDATION_FAILED',
    400,
    /query parameter limit is not supported here/,
  );
  await expectRouteError(
    callRoute(options, 'GET', '/workbench/download-approvals/decisions/export?action=nope'),
    'E_VIEW_BAD_INPUT',
    422,
    /query\.action must be one of requested, approved, rejected/,
  );
  assert.equal(calls.requests.length, 0);

  // Without an approval redemption header the export opens one pending approval.
  const pending = await callRoute(
    options,
    'GET',
    '/workbench/download-approvals/decisions/export?action=approved',
  );
  assert.equal(pending.status, 202);
  assert.equal(calls.requests.length, 1);
  assert.equal(calls.requests[0]?.kind, 'download-approval-export');
  assert.equal(calls.requests[0]?.subject, 'download-approval-export action=approved');
  assert.equal(
    calls.requests[0]?.fingerprint,
    workbenchDownloadApprovalFingerprint('download-approval-export', 'action=approved'),
  );
  assert.equal(calls.requests[0]?.actor, 'alice@ops');
  assert.equal(pending.raw, undefined);

  const redeemed = await callRoute(
    options,
    'GET',
    '/workbench/download-approvals/decisions/export?action=approved',
    undefined,
    { headers: { [WORKBENCH_DOWNLOAD_APPROVAL_HEADER]: APPROVAL_ID } },
  );
  assert.equal(redeemed.status, 200);
  assert.equal(redeemed.results, null);
  assert.equal(redeemed.applied, 9);
  assert.equal(calls.authorizes.length, 1);
  assert.equal(calls.authorizes[0]?.approvalId, APPROVAL_ID);
  assert.equal(calls.authorizes[0]?.kind, 'download-approval-export');
  assert.equal(
    calls.authorizes[0]?.fingerprint,
    workbenchDownloadApprovalFingerprint('download-approval-export', 'action=approved'),
  );
  assert.ok(redeemed.raw !== undefined);
  assert.equal(redeemed.raw.status, 200);
  assert.equal(redeemed.raw.contentType, 'application/json; charset=utf-8');
  assert.equal(redeemed.raw.headers?.['x-workbench-transport'], 'http');
  assert.match(
    redeemed.raw.headers?.['content-disposition'] ?? '',
    /^attachment; filename="download-approval-decisions-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json"$/,
  );
  const exported = JSON.parse(redeemed.raw.body) as {
    schema: number;
    exportedAt: string;
    count: number;
    entries: Array<{ sequence: number; action: string }>;
  };
  assert.equal(exported.schema, 1);
  assert.match(exported.exportedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(exported.count, 1);
  assert.deepEqual(
    exported.entries.map((item) => [item.sequence, item.action]),
    [[3, 'approved']],
  );

  const unfiltered = await callRoute(
    options,
    'GET',
    '/workbench/download-approvals/decisions/export',
    undefined,
    { headers: { [WORKBENCH_DOWNLOAD_APPROVAL_HEADER]: APPROVAL_ID } },
  );
  assert.equal(unfiltered.status, 200);
  const everything = JSON.parse(unfiltered.raw?.body ?? '{}') as {
    count: number;
    entries: Array<{ sequence: number }>;
  };
  assert.equal(everything.count, 3);
  assert.deepEqual(
    everything.entries.map((item) => item.sequence),
    [3, 2, 1],
  );

  // A bypass role downloads the ledger without opening an approval.
  const { hooks: bypassHooks, calls: bypassCalls } = hooks({
    list: () => LEDGER_RECORDS,
    bypassRoles: ['workbench-operator'],
  });
  const bypassed = await callRoute(
    { downloadApproval: bypassHooks },
    'GET',
    '/workbench/download-approvals/decisions/export',
    undefined,
    { headers: { 'x-novadb-roles': 'workbench-operator' } },
  );
  assert.equal(bypassed.status, 200);
  assert.equal(bypassed.raw?.status, 200);
  assert.equal(bypassCalls.requests.length, 0);
  assert.equal(bypassCalls.authorizes.length, 0);
});


test('download approval notification receipt route forwards headers and body and requires a receipt hook', async () => {
  const receipt = {
    deliveryId: 'dln-0123456789abcdef',
    status: 'acknowledged' as const,
    actor: 'ops-bot',
    note: 'handled',
    receivedAt: '2026-01-02T03:04:05.000Z',
  };
  const body = {
    deliveryId: 'dln-0123456789abcdef',
    status: 'acknowledged',
    actor: 'ops-bot',
    note: 'handled',
  };
  await expectRouteError(
    callRoute(
      {},
      'POST',
      '/workbench/download-approvals/notifications/dln-0123456789abcdef/receipt',
      body,
    ),
    'E_VIEW_BAD_INPUT',
    422,
    /download approvals are not configured on this node/,
  );
  const withoutNotifications = hooks({});
  await expectRouteError(
    callRoute(
      { downloadApproval: withoutNotifications.hooks },
      'POST',
      '/workbench/download-approvals/notifications/dln-0123456789abcdef/receipt',
      body,
    ),
    'E_VIEW_BAD_INPUT',
    422,
    /download approval notification receipts are not accepted on this node/,
  );
  await expectRouteError(
    callRoute(
      { downloadApproval: withoutNotifications.hooks },
      'POST',
      '/workbench/download-approvals/notifications/dln-0123456789abcdef/receipt',
      body,
    ),
    'E_VIEW_BAD_INPUT',
    422,
    /download approval notification receipts are not accepted on this node/,
  );
  const withNotificationsNoReceipt = hooks({
    notifications: {
      list: () => ({ notifications: [], total: 0, limit: 50, offset: 0 }),
      replay: () => null,
      cancel: () => null,
      purge: () => 0,
      replayDead: () => 0,
    },
  });
  await expectRouteError(
    callRoute(
      { downloadApproval: withNotificationsNoReceipt.hooks },
      'POST',
      '/workbench/download-approvals/notifications/dln-0123456789abcdef/receipt',
      body,
    ),
    'E_VIEW_BAD_INPUT',
    422,
    /download approval notification receipts are not accepted on this node/,
  );

  const forwarded: Array<{
    deliveryId: string;
    timestamp: string | undefined;
    signature: string | undefined;
    body: unknown;
  }> = [];
  let duplicate = false;
  const configured = hooks({
    notifications: {
      list: () => ({ notifications: [], total: 0, limit: 50, offset: 0 }),
      replay: () => null,
      cancel: () => null,
      purge: () => 0,
      replayDead: () => 0,
      receipt: (deliveryId, headers, receivedBody) => {
        forwarded.push({
          deliveryId,
          timestamp: headers.timestamp,
          signature: headers.signature,
          body: receivedBody,
        });
        return { receipt, duplicate };
      },
    },
  });
  await expectRouteError(
    callRoute(
      { downloadApproval: configured.hooks },
      'POST',
      '/workbench/download-approvals/notifications/dlv-0123456789abcdef/receipt',
      body,
    ),
    'E_VIEW_BAD_INPUT',
    422,
    /deliveryId must be a valid download approval notification delivery identifier/,
  );
  await expectRouteError(
    callRoute(
      { downloadApproval: configured.hooks },
      'POST',
      '/workbench/download-approvals/notifications/dln-0123456789abcdef/receipt?force=1',
      body,
    ),
    'E_VALIDATION_FAILED',
    400,
    /query parameter force is not supported here/,
  );
  const headers = {
    'x-nova-download-approval-receipt-timestamp': '1767323045000',
    'x-nova-download-approval-receipt-signature': `sha256=${'a'.repeat(64)}`,
  };
  const accepted = await callRoute(
    { downloadApproval: configured.hooks },
    'POST',
    '/workbench/download-approvals/notifications/dln-0123456789abcdef/receipt',
    body,
    { headers },
  );
  assert.deepEqual(accepted, {
    status: 201,
    results: { receipt, duplicate: false },
    applied: 9,
  });
  duplicate = true;
  const repeated = await callRoute(
    { downloadApproval: configured.hooks },
    'POST',
    '/workbench/download-approvals/notifications/dln-0123456789abcdef/receipt',
    body,
    { headers },
  );
  assert.deepEqual(repeated, {
    status: 200,
    results: { receipt, duplicate: true },
    applied: 9,
  });
  assert.deepEqual(forwarded, [
    {
      deliveryId: 'dln-0123456789abcdef',
      timestamp: '1767323045000',
      signature: `sha256=${'a'.repeat(64)}`,
      body,
    },
    {
      deliveryId: 'dln-0123456789abcdef',
      timestamp: '1767323045000',
      signature: `sha256=${'a'.repeat(64)}`,
      body,
    },
  ]);

  const rejecting = hooks({
    notifications: {
      list: () => ({ notifications: [], total: 0, limit: 50, offset: 0 }),
      replay: () => null,
      cancel: () => null,
      purge: () => 0,
      replayDead: () => 0,
      receipt: () => {
        throw new NovaError('E_UNAUTHORIZED', 'receipt signature does not match the target secret');
      },
    },
  });
  await expectRouteError(
    callRoute(
      { downloadApproval: rejecting.hooks },
      'POST',
      '/workbench/download-approvals/notifications/dln-0123456789abcdef/receipt',
      body,
    ),
    'E_UNAUTHORIZED',
    401,
    /receipt signature does not match the target secret/,
  );

  // Receipts are authenticated by the target signature rather than by approver
  // roles, so they stay on the read operation like the alert receipt route.
  assert.equal(
    session({ downloadApproval: configured.hooks }).gateway.dataPlaneOperation(
      'POST',
      '/workbench/download-approvals/notifications/dln-0123456789abcdef/receipt',
    ),
    'novadb.view:read',
  );
});

test('notification rotate-secret route validates target, hooks and host results', async () => {
  const basePath = '/workbench/download-approvals/notifications/rotate-secret';
  const approveHeaders = { 'x-novadb-roles': 'workbench-approver' };
  await expectRouteError(
    callRoute({}, 'POST', `${basePath}?target=ops`),
    'E_VIEW_BAD_INPUT',
    422,
    /download approvals are not configured on this node/,
  );
  const { hooks: withoutOutbox } = hooks();
  await expectRouteError(
    callRoute({ downloadApproval: withoutOutbox }, 'POST', `${basePath}?target=ops`),
    'E_VIEW_BAD_INPUT',
    422,
    /download approval notifications are not configured on this node/,
  );
  const withoutHook = hooks({
    approverRoles: ['workbench-approver'],
    notifications: {
      list: () => ({ notifications: [], total: 0, limit: 50, offset: 0 }),
      replay: () => null,
      cancel: () => null,
      purge: () => 0,
      replayDead: () => 0,
    },
  });
  await expectRouteError(
    callRoute({ downloadApproval: withoutHook.hooks }, 'POST', `${basePath}?target=ops`),
    'E_VIEW_FORBIDDEN',
    403,
    /rotating download approval notification secrets requires one of the roles: workbench-approver/,
  );
  await expectRouteError(
    callRoute({ downloadApproval: withoutHook.hooks }, 'POST', basePath, undefined, {
      headers: approveHeaders,
    }),
    'E_VIEW_BAD_INPUT',
    422,
    /query\.target is required to rotate a notification secret/,
  );
  await expectRouteError(
    callRoute({ downloadApproval: withoutHook.hooks }, 'POST', `${basePath}?target=Ops`, undefined, {
      headers: approveHeaders,
    }),
    'E_VIEW_BAD_INPUT',
    422,
    /query\.target must be a lower-case notification target identifier of 1\.\.32 characters/,
  );
  await expectRouteError(
    callRoute(
      { downloadApproval: withoutHook.hooks },
      'POST',
      `${basePath}?target=ops&windowMs=60000`,
      undefined,
      { headers: approveHeaders },
    ),
    'E_VALIDATION_FAILED',
    400,
    /query parameter windowMs is not supported here/,
  );
  await expectRouteError(
    callRoute({ downloadApproval: withoutHook.hooks }, 'POST', `${basePath}?target=ops`, undefined, {
      headers: approveHeaders,
    }),
    'E_VIEW_BAD_INPUT',
    422,
    /download approval notification secrets are not rotatable on this node/,
  );

  const calls: Array<{ target: string; body: unknown; actor: string }> = [];
  const rotation = {
    target: 'ops',
    secret: 'dlsec_next',
    expiresAt: '2027-01-02T00:00:00.000Z',
  };
  const rotatable = hooks({
    approverRoles: ['workbench-approver'],
    notifications: {
      list: () => ({ notifications: [], total: 0, limit: 50, offset: 0 }),
      replay: () => null,
      cancel: () => null,
      purge: () => 0,
      replayDead: () => 0,
      rotateSecret: (target, body, actor) => {
        calls.push({ target, body, actor });
        return target === 'ops' ? rotation : null;
      },
    },
  });
  const rotated = await callRoute(
    { downloadApproval: rotatable.hooks },
    'POST',
    `${basePath}?target=ops`,
    { windowMs: 120_000 },
    { headers: approveHeaders, principal: 'dave@ops' },
  );
  assert.deepEqual(rotated, { status: 200, results: rotation, applied: 9 });
  assert.deepEqual(calls, [
    { target: 'ops', body: { windowMs: 120_000 }, actor: 'dave@ops' },
  ]);
  await expectRouteError(
    callRoute({ downloadApproval: rotatable.hooks }, 'POST', `${basePath}?target=missing`, undefined, {
      headers: approveHeaders,
    }),
    'E_VIEW_NOT_FOUND',
    404,
    /download approval notification target missing is not configured/,
  );
});

test('notification rotation audit route validates roles, query and hooks', async () => {
  const basePath = '/workbench/download-approvals/notifications/rotations';
  const { hooks: configured } = hooks({
    readRoles: ['workbench-reader'],
    approverRoles: ['workbench-approver'],
    notifications: {
      list: () => ({ notifications: [], total: 0, limit: 50, offset: 0 }),
      replay: () => null,
      cancel: () => null,
      purge: () => 0,
      replayDead: () => 0,
    },
  });
  const readerHeaders = { 'x-novadb-roles': 'workbench-reader' };
  const replies = await callRoute(
    { downloadApproval: configured },
    'GET',
    basePath,
    undefined,
    { headers: readerHeaders },
  );
  assert.deepEqual(replies, { status: 200, results: null, applied: 9 });

  const { hooks: withoutNotifications } = hooks({ readRoles: [] });
  assert.deepEqual(
    await callRoute({ downloadApproval: withoutNotifications }, 'GET', basePath),
    { status: 200, results: null, applied: 9 },
  );

  await expectRouteError(
    callRoute(
      { downloadApproval: configured },
      'GET',
      basePath,
      undefined,
      { headers: { 'x-novadb-roles': 'someone-else' } },
    ),
    'E_VIEW_FORBIDDEN',
    403,
    /reading download approval notifications requires one of the roles: workbench-reader/,
  );
  await expectRouteError(
    callRoute(
      { downloadApproval: configured },
      'GET',
      `${basePath}?limit=0`,
      undefined,
      { headers: readerHeaders },
    ),
    'E_VIEW_BAD_INPUT',
    422,
    /limit must be an integer between 1 and 200/,
  );
  await expectRouteError(
    callRoute(
      { downloadApproval: configured },
      'GET',
      `${basePath}?source=imported`,
      undefined,
      { headers: readerHeaders },
    ),
    'E_VIEW_BAD_INPUT',
    422,
    /source must be one of generated, operator/,
  );
  await expectRouteError(
    callRoute(
      { downloadApproval: configured },
      'GET',
      `${basePath}?target=Ops`,
      undefined,
      { headers: readerHeaders },
    ),
    'E_VIEW_BAD_INPUT',
    422,
    /target must be a lower-case notification target identifier/,
  );
  await expectRouteError(
    callRoute(
      { downloadApproval: configured },
      'GET',
      `${basePath}?unknown=1`,
      undefined,
      { headers: readerHeaders },
    ),
    'E_VALIDATION_FAILED',
    400,
    /query parameter unknown is not supported here/,
  );

  const page = {
    events: [],
    matched: 0,
    total: 0,
    nextBefore: null,
  };
  const queries: unknown[] = [];
  const { hooks: audited } = hooks({
    readRoles: [],
    notifications: {
      list: () => ({ notifications: [], total: 0, limit: 50, offset: 0 }),
      replay: () => null,
      cancel: () => null,
      purge: () => 0,
      replayDead: () => 0,
      rotationAudit: (query) => {
        queries.push(query);
        return page;
      },
    },
  });
  const reply = await callRoute(
    { downloadApproval: audited },
    'GET',
    `${basePath}?limit=5&before=9&target=ops&actor=alice%40ops&source=operator`,
  );
  assert.deepEqual(reply, { status: 200, results: page, applied: 9 });
  assert.deepEqual(queries, [
    { limit: 5, before: 9, target: 'ops', actor: 'alice@ops', source: 'operator' },
  ]);
  const { hooks: missingAudit } = hooks({
    readRoles: [],
    notifications: {
      list: () => ({ notifications: [], total: 0, limit: 50, offset: 0 }),
      replay: () => null,
      cancel: () => null,
      purge: () => 0,
      replayDead: () => 0,
    },
  });
  assert.deepEqual(await callRoute({ downloadApproval: missingAudit }, 'GET', basePath), {
    status: 200,
    results: null,
    applied: 9,
  });
  assert.deepEqual(await callRoute({}, 'GET', basePath), {
    status: 200,
    results: null,
    applied: 9,
  });
});

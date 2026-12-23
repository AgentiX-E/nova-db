import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine, type EngineLimits } from '../src/store/engine.ts';
import { NovaError } from '../src/errors.ts';
import type { ActionDispatchResult } from '@agentix-e/novadb-specs';
import {
  WorkbenchService,
  forwardRequest,
  type WorkbenchActionExecutionRequest,
} from '@agentix-e/novadb-extension-workbench';

const LIMITS: EngineLimits = {
  maxItemBytes: 262_144,
  maxBatchItems: 1000,
  defaultPageSize: 100,
  maxPageSize: 1000,
};

function seedActions(service: WorkbenchService): void {
  service.storeDescriptor('default', {
    viewId: 'view-actions',
    kind: 'chart.board',
    payload: { queryRef: 'query:1', alt: 'Revenue', mark: 'bar', decidedBy: 'server' },
    actions: [
      { id: 'approve', label: 'Approve', emits: 'CUSTOM' },
      { id: 'rebind', label: 'Rebind', emits: 'CUSTOM' },
      { id: 'drilldown', label: 'Drill', emits: 'CUSTOM' },
    ],
  });
}

function expectCode(error: unknown, code: string, status?: number): void {
  assert.ok(error instanceof NovaError, `expected NovaError, got ${String(error)}`);
  assert.equal(error.code, code);
  if (status !== undefined) assert.equal(error.status, status);
}

test('forwardRequest addresses whitelisted actions and strips the path-addressing field from the body', () => {
  assert.deepEqual(forwardRequest('approve', { candidateId: 'cand-1', reason: 'ok' }), {
    target: { endpoint: '/ontology/candidates/cand-1/review', method: 'POST' },
    body: { reason: 'ok', decision: 'approve' },
  });
  assert.deepEqual(forwardRequest('reject', { candidateId: 'cand-2' }), {
    target: { endpoint: '/ontology/candidates/cand-2/review', method: 'POST' },
    body: { decision: 'reject' },
  });
  assert.deepEqual(forwardRequest('edit', { candidateId: 'a/b', patch: { x: 1 } }), {
    target: { endpoint: '/ontology/candidates/a%2Fb/review', method: 'POST' },
    body: { patch: { x: 1 }, decision: 'edit' },
  });
  assert.deepEqual(
    forwardRequest('approve', { candidateId: 'cand-3', decision: 'reject', note: 'ok' }),
    {
      target: { endpoint: '/ontology/candidates/cand-3/review', method: 'POST' },
      body: { decision: 'approve', note: 'ok' },
    },
  );
  assert.deepEqual(forwardRequest('rebind', { model: 'm-1', prefixMap: { 'file:///a': 'file:///b' } }), {
    target: { endpoint: '/ontology/grounding/m-1/rebind', method: 'POST' },
    body: { prefixMap: { 'file:///a': 'file:///b' } },
  });
  assert.equal(forwardRequest('drilldown', { anything: true }), undefined);
  assert.equal(forwardRequest('approve', {}), undefined);
  assert.deepEqual(forwardRequest('rebind', 'not-an-object'), undefined);
});

test('executeAction runs whitelisted targets through the control plane and fails closed on errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-action-exec-'));
  const engine = Engine.open({ dataDir: dir, fsync: false, limits: LIMITS });
  try {
    const calls: WorkbenchActionExecutionRequest[] = [];
    const service = new WorkbenchService(engine, {
      auditEnabled: true,
      actionForwarding: true,
      controlPlane: {
        execute(request) {
          calls.push(request);
          if (request.target.endpoint.includes('explode')) {
            throw new NovaError('E_NOT_FOUND', 'target refused');
          }
          return { status: 200, results: { target: request.target.endpoint } };
        },
      },
    });
    seedActions(service);

    const rebound = await service.executeAction(
      'default',
      { viewId: 'view-actions', actionId: 'rebind', payload: { model: 'm-1', prefixMap: { 'file:///a': 'b' } } },
      ['analyst'],
      { principal: 'alice', headers: { 'x-novadb-principal': 'alice' } },
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], {
      tenant: 'default',
      principal: 'alice',
      roles: ['analyst'],
      target: { endpoint: '/ontology/grounding/m-1/rebind', method: 'POST' },
      payload: { prefixMap: { 'file:///a': 'b' } },
      headers: { 'x-novadb-principal': 'alice' },
    });
    assert.deepEqual(rebound.forwarded, { endpoint: '/ontology/grounding/m-1/rebind', method: 'POST' });
    assert.deepEqual(rebound.execution, {
      status: 200,
      results: { target: '/ontology/grounding/m-1/rebind' },
    });
    assert.equal(rebound.audit?.seq, 1);
    assert.match(rebound.audit?.head ?? '', /^[0-9a-f]{64}$/);

    const approved = await service.executeAction(
      'default',
      { viewId: 'view-actions', actionId: 'approve', payload: { candidateId: 'cand-1', reason: 'ok' } },
    );
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1]?.payload, { reason: 'ok', decision: 'approve' });
    assert.equal(calls[1]?.principal, '');
    assert.deepEqual(calls[1]?.headers, {});
    assert.deepEqual(approved.execution, { status: 200, results: { target: '/ontology/candidates/cand-1/review' } });

    // Actions without a forwarding target never reach the control plane.
    const drilled = await service.executeAction('default', { viewId: 'view-actions', actionId: 'drilldown' });
    assert.equal(calls.length, 2);
    assert.equal(drilled.forwarded, undefined);
    assert.equal(drilled.execution, undefined);
    assert.equal(drilled.audit?.seq, 3);

    // A control-plane failure propagates and writes no accepted audit entry.
    await assert.rejects(
      service.executeAction('default', { viewId: 'view-actions', actionId: 'rebind', payload: { model: 'explode' } }),
      (error: unknown) => {
        expectCode(error, 'E_NOT_FOUND', 404);
        return true;
      },
    );
    assert.equal(service.audit('default').length, 3);

    await assert.rejects(
      service.executeAction('default', { viewId: 'view-actions', actionId: 'missing' }),
      (error: unknown) => {
        expectCode(error, 'E_UI_UNKNOWN_ACTION', 409);
        return true;
      },
    );
    assert.equal(service.audit('default').length, 3);

    // A control-plane reply without results omits the results field.
    const minimal = new WorkbenchService(engine, {
      controlPlane: {
        execute() {
          return { status: 204 };
        },
      },
    });
    seedActions(minimal);
    const accepted = await minimal.executeAction('default', {
      viewId: 'view-actions',
      actionId: 'rebind',
      payload: { model: 'm-2' },
    });
    assert.deepEqual(accepted.execution, { status: 204 });
    assert.equal('results' in (accepted.execution as object), false);

    // Without a control plane, executeAction keeps the planning behavior and records audit.
    const planning = new WorkbenchService(engine, { auditEnabled: true });
    seedActions(planning);
    const planned = await planning.executeAction('default', {
      viewId: 'view-actions',
      actionId: 'rebind',
      payload: { model: 'm-3' },
    });
    assert.deepEqual(planned.forwarded, { endpoint: '/ontology/grounding/m-3/rebind', method: 'POST' });
    assert.equal(planned.execution, undefined);
    assert.equal(planned.audit?.seq, 1);

    // Forwarding disabled refuses both planning and execution.
    const blocked = new WorkbenchService(engine, {
      actionForwarding: false,
      controlPlane: {
        execute() {
          return { status: 200 };
        },
      },
    });
    seedActions(blocked);
    await assert.rejects(
      blocked.executeAction('default', { viewId: 'view-actions', actionId: 'rebind', payload: { model: 'm-4' } }),
      (error: unknown) => {
        expectCode(error, 'E_ACTION_FORWARDING_DISABLED', 403);
        return true;
      },
    );

    // Planning remains synchronous, audit-free when auditing is disabled and replayable.
    const quiet = new WorkbenchService(engine);
    seedActions(quiet);
    const plannedSync: ActionDispatchResult = quiet.dispatchAction('default', {
      viewId: 'view-actions',
      actionId: 'drilldown',
    });
    assert.equal(plannedSync.execution, undefined);
    assert.equal(plannedSync.audit, undefined);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

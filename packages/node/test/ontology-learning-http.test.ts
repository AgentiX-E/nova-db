import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import type { UserConfig } from '@agentix-e/novadb-specs';

interface TestServer {
  base: string;
  server: NovaServer;
  dir: string;
  close(): Promise<void>;
}

interface HttpResult {
  status: number;
  headers: Headers;
  json: Record<string, unknown> | null;
  text: string;
}

async function startOn(
  dir: string,
  ontology?: UserConfig['ontology'],
): Promise<TestServer> {
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    ...(ontology === undefined ? {} : { ontology }),
  });
  const server = createNovaServer(config);
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    server,
    dir,
    async close(): Promise<void> {
      await server.close();
    },
  };
}

async function start(
  ontology?: UserConfig['ontology'],
  workbench?: Record<string, unknown>,
): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-learning-http-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    ...(ontology === undefined ? {} : { ontology }),
    ...(workbench === undefined ? {} : { workbench }),
  });
  const server = createNovaServer(config);
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    server,
    dir,
    async close(): Promise<void> {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<HttpResult> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = null;
    }
  }
  return { status: response.status, headers: response.headers, json, text };
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function resultsOf(result: HttpResult): Record<string, unknown> {
  return asRecord(asRecord(result.json).results);
}

function assertProblem(result: HttpResult, status: number, code: string): Record<string, unknown> {
  assert.equal(result.status, status, result.text);
  assert.match(result.headers.get('content-type') ?? '', /^application\/problem\+json/);
  const body = asRecord(result.json);
  assert.equal(body.code, code);
  return body;
}

async function seedOrders(base: string): Promise<void> {
  const created = await call(base, 'POST', '/tables', {
    tableName: 'orders',
    key: { partitionKey: 'id' },
  });
  assert.equal(created.status, 202);
  const first = await call(base, 'PUT', '/tables/orders/items/1', {
    title: 'Credit limit applies',
    amount: 10,
  });
  assert.equal(first.status, 200);
  const second = await call(base, 'PUT', '/tables/orders/items/2', {
    title: 'credit limit review',
    amount: 20,
  });
  assert.equal(second.status, 200);
}

const LEARNING: UserConfig['ontology'] = {
  projection: {
    enabled: true,
    entailment: { default: 'none' },
    epochFence: true,
    closure: { maxIterations: 64 },
  },
  grounding: { maxMentions: 256, caseFold: true },
  mapping: { sync: { enabled: false, intervalMillis: 60_000, autoPublish: false } },
  learning: {
    enabled: true,
    stopwords: ['applies', 'review', 'terms', 'glossary'],
    minCount: 1,
    maxWords: 3,
    minCohesion: 0.5,
    maxRepair: 0,
  },
};

test('ontology learning HTTP surface drives learn, review, stream and idempotency', async () => {
  const ts = await start(LEARNING, { audit: { enabled: true } });
  try {
    await seedOrders(ts.base);
    const learnBody = {
      sourceId: 'site-a',
      tables: ['orders', 'ghost'],
      texts: ['Credit limit glossary'],
    };
    const accepted = await call(ts.base, 'POST', '/ontology/learn', learnBody, {
      'idempotency-key': 'http-key-1',
    });
    assert.equal(accepted.status, 202);
    assert.equal(accepted.headers.get('location'), '/ontology/jobs/job-learn-1');
    const acceptedResults = resultsOf(accepted);
    assert.equal(acceptedResults.jobId, 'job-learn-1');
    assert.equal(acceptedResults.state, 'RUNNING');
    assert.equal(asRecord(asRecord(accepted.json).checks).idempotentDuplicate, false);

    const duplicate = await call(ts.base, 'POST', '/ontology/learn', learnBody, {
      'idempotency-key': 'http-key-1',
    });
    assert.equal(duplicate.status, 202);
    assert.equal(resultsOf(duplicate).jobId, 'job-learn-1');
    assert.equal(asRecord(asRecord(duplicate.json).checks).idempotentDuplicate, true);
    assertProblem(
      await call(
        ts.base,
        'POST',
        '/ontology/learn',
        { sourceId: 'site-a', tables: ['orders'] },
        { 'idempotency-key': 'http-key-1' },
      ),
      409,
      'E_IDEMPOTENCY_CONFLICT',
    );

    const jobResult = await call(ts.base, 'GET', '/ontology/jobs/job-learn-1');
    assert.equal(jobResult.status, 200);
    const job = asRecord(resultsOf(jobResult).job);
    assert.equal(job.state, 'SUCCEEDED');
    assert.equal(job.kind, 'ONTOLOGY_LEARN');
    const candidateId = String(asRecord(job.result).candidateId);
    assert.match(candidateId, /^cand-[0-9a-f]{12}$/);
    assert.equal(asRecord(job.result).coverage, 0.5);
    assertProblem(await call(ts.base, 'GET', '/ontology/jobs/job-missing'), 404, 'E_NOT_FOUND');

    const listed = await call(ts.base, 'GET', '/ontology/candidates?limit=1');
    assert.equal(listed.status, 200);
    assert.equal(resultsOf(listed).nextCursor, null);
    const summaries = resultsOf(listed).candidates as Record<string, unknown>[];
    assert.equal(summaries.length, 1);
    assert.deepEqual(summaries[0], {
      candidateId,
      sourceId: 'site-a',
      state: 'IN_REVIEW',
      coverage: 0.5,
      provisional: true,
      digest: asRecord(job.result).digest,
      axiomCount: asRecord(job.result).axiomCount,
    });
    assertProblem(
      await call(ts.base, 'GET', '/ontology/candidates?cursor=abc'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'GET', '/ontology/candidates?limit=0'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'GET', '/ontology/candidates?limit=x'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'GET', '/ontology/candidates?extra=1'),
      400,
      'E_VALIDATION_FAILED',
    );

    const detail = await call(ts.base, 'GET', `/ontology/candidates/${candidateId}`);
    assert.equal(detail.status, 200);
    const candidate = asRecord(resultsOf(detail).candidate);
    assert.equal(candidate.candidateId, candidateId);
    assert.equal(candidate.state, 'IN_REVIEW');
    assert.deepEqual(candidate.missingTables, ['ghost']);
    assert.deepEqual(candidate.stats, {
      llmCalls: 0,
      repairs: 0,
      judgeRejections: 0,
      fallbackToDirectMapping: 0,
    });
    const axioms = candidate.axioms as Record<string, unknown>[];
    assert.deepEqual(
      axioms.map((axiom) => [axiom.kind, axiom.label]),
      [
        ['class', 'orders'],
        ['property', 'amount'],
        ['property', 'title'],
        ['term', 'credit limit'],
      ],
    );
    assertProblem(
      await call(ts.base, 'GET', '/ontology/candidates/cand-missing'),
      404,
      'E_CANDIDATE_NOT_FOUND',
    );

    const stream = await call(ts.base, 'GET', `/ontology/candidates/${candidateId}/stream`);
    assert.equal(stream.status, 200);
    assert.equal(stream.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    assert.equal(stream.headers.get('cache-control'), 'no-store');
    const frames = stream.text.split('\n\n').filter((frame) => frame.length > 0);
    assert.equal(frames.length, 7);
    const events = frames.map((frame, index) => {
      const lines = frame.split('\n');
      assert.equal(lines.length, 3);
      const parsed = asRecord(JSON.parse(lines[2]!.slice('data: '.length)));
      assert.equal(lines[0], `id: ${index + 1}`);
      assert.equal(lines[1], `event: ${String(parsed.type)}`);
      assert.equal(parsed.seq, index + 1);
      assert.equal(parsed.threadId, candidateId);
      return parsed;
    });
    assert.deepEqual(
      events.map((event) => event.type),
      [
        'RUN_STARTED',
        'STEP_STARTED',
        'TOOL_CALL_START',
        'TOOL_CALL_END',
        'STEP_FINISHED',
        'STATE_SNAPSHOT',
        'CUSTOM',
      ],
    );
    assert.deepEqual(events[2]?.value, { table: 'orders', sourceId: 'site-a' });
    assert.equal(asRecord(events[5]?.snapshot).state, 'IN_REVIEW');
    assert.equal(events[6]?.name, 'on_interrupt');
    assertProblem(
      await call(ts.base, 'GET', '/ontology/candidates/cand-missing/stream'),
      404,
      'E_CANDIDATE_NOT_FOUND',
    );
    assertProblem(
      await call(ts.base, 'GET', `/ontology/candidates/${candidateId}/stream?x=1`),
      400,
      'E_VALIDATION_FAILED',
    );

    const approved = await call(ts.base, 'POST', `/ontology/candidates/${candidateId}/review`, {
      decision: 'approve',
      actor: 'alice',
      note: 'looks good',
    });
    assert.equal(approved.status, 200);
    assert.deepEqual(resultsOf(approved), {
      candidateId,
      state: 'APPROVED',
      epoch: 1,
      digest: asRecord(job.result).digest,
    });
    const approvedDetail = asRecord(
      resultsOf(await call(ts.base, 'GET', `/ontology/candidates/${candidateId}`)).candidate,
    );
    assert.equal(approvedDetail.state, 'APPROVED');
    assert.equal(approvedDetail.provisional, false);
    assertProblem(
      await call(ts.base, 'POST', `/ontology/candidates/${candidateId}/review`, {
        decision: 'approve',
      }),
      409,
      'E_HITL_ILLEGAL_TRANSITION',
    );
    assertProblem(
      await call(ts.base, 'POST', `/ontology/candidates/${candidateId}/review`, {}),
      422,
      'E_ONTOLOGY_BAD_QUERY',
    );
    assertProblem(
      await call(ts.base, 'POST', '/ontology/candidates/cand-missing/review', { decision: 'approve' }),
      404,
      'E_CANDIDATE_NOT_FOUND',
    );
    assertProblem(
      await call(ts.base, 'POST', '/ontology/learn?x=1', { tables: ['orders'] }),
      400,
      'E_VALIDATION_FAILED',
    );

    const secondLearn = await call(ts.base, 'POST', '/ontology/learn', {
      sourceId: 'site-a',
      tables: ['orders'],
    });
    assert.equal(secondLearn.status, 202);
    const secondJob = asRecord(
      resultsOf(await call(ts.base, 'GET', '/ontology/jobs/job-learn-2')).job,
    );
    assert.equal(secondJob.state, 'SUCCEEDED');
    const secondId = String(asRecord(secondJob.result).candidateId);
    const edited = await call(ts.base, 'POST', `/ontology/candidates/${secondId}/review`, {
      decision: 'edit',
      editedAxioms: [
        {
          kind: 'class',
          iri: 'urn:novadb:learn:site-a:class:orders',
          label: 'orders',
          provenance: { sourceId: 'site-a', table: 'orders' },
        },
      ],
    });
    assert.equal(edited.status, 200);
    const editedResults = resultsOf(edited);
    assert.equal(editedResults.state, 'IN_REVIEW');
    assert.equal(editedResults.epoch, 1);
    assert.notEqual(editedResults.candidateId, secondId);
    const oldCandidate = asRecord(
      resultsOf(await call(ts.base, 'GET', `/ontology/candidates/${secondId}`)).candidate,
    );
    assert.equal(oldCandidate.state, 'SUPERSEDED');

    const thirdLearn = await call(ts.base, 'POST', '/ontology/learn', {
      sourceId: 'site-a',
      tables: ['orders'],
    });
    assert.equal(thirdLearn.status, 202);
    const thirdJob = asRecord(
      resultsOf(await call(ts.base, 'GET', '/ontology/jobs/job-learn-3')).job,
    );
    const thirdId = String(asRecord(thirdJob.result).candidateId);
    const view = await call(ts.base, 'POST', '/workbench/views', {
      viewId: 'view-candidate',
      kind: 'chart.board',
      payload: { queryRef: 'query:1', alt: 'Revenue', mark: 'bar', decidedBy: 'server' },
      actions: [{ id: 'approve', label: 'Approve', emits: 'CUSTOM' }],
    });
    assert.equal(view.status, 201);
    const action = await call(ts.base, 'POST', '/workbench/actions', {
      viewId: 'view-candidate',
      actionId: 'approve',
      payload: { candidateId: thirdId, note: 'approved via workbench' },
    });
    assert.equal(action.status, 200, action.text);
    const actionResults = resultsOf(action);
    assert.equal(actionResults.accepted, true);
    assert.deepEqual(actionResults.forwarded, {
      endpoint: `/ontology/candidates/${thirdId}/review`,
      method: 'POST',
    });
    const execution = asRecord(actionResults.execution);
    assert.equal(execution.status, 200);
    const executionResults = asRecord(execution.results);
    assert.equal(executionResults.candidateId, thirdId);
    assert.equal(executionResults.state, 'APPROVED');
    assert.equal(executionResults.epoch, 2);
    const thirdDetail = asRecord(
      resultsOf(await call(ts.base, 'GET', `/ontology/candidates/${thirdId}`)).candidate,
    );
    assert.equal(thirdDetail.state, 'APPROVED');
    const audit = resultsOf(await call(ts.base, 'GET', '/workbench/audit'));
    assert.equal(audit.length, 1);
    const auditEntries = audit.entries as Record<string, unknown>[];
    assert.equal(auditEntries.length, 1);
    assert.equal(auditEntries[0]?.op, 'action.dispatch');
    assert.equal(auditEntries[0]?.subject, 'approve');

    const otherTenant = await call(ts.base, 'GET', '/ontology/candidates', undefined, {
      'x-nova-tenant': 'other',
    });
    assert.equal(otherTenant.status, 200);
    assert.deepEqual(resultsOf(otherTenant), { candidates: [], nextCursor: null });
    assertProblem(
      await call(
        ts.base,
        'POST',
        '/ontology/learn',
        { tables: ['orders'] },
        { 'x-nova-tenant': 'other' },
      ),
      422,
      'E_ONTOLOGY_BAD_QUERY',
    );
  } finally {
    await ts.close();
  }
});

test('ontology learning routes fail closed while the feature is disabled', async () => {
  const ts = await start();
  try {
    assertProblem(
      await call(ts.base, 'POST', '/ontology/learn', { tables: ['orders'] }),
      404,
      'E_ONTOLOGY_LEARNING_DISABLED',
    );
    assertProblem(
      await call(ts.base, 'GET', '/ontology/candidates'),
      404,
      'E_ONTOLOGY_LEARNING_DISABLED',
    );
    assertProblem(
      await call(ts.base, 'GET', '/ontology/candidates/cand-1'),
      404,
      'E_ONTOLOGY_LEARNING_DISABLED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/ontology/candidates/cand-1/review', { decision: 'approve' }),
      404,
      'E_ONTOLOGY_LEARNING_DISABLED',
    );
    assertProblem(
      await call(ts.base, 'GET', '/ontology/candidates/cand-1/stream'),
      404,
      'E_ONTOLOGY_LEARNING_DISABLED',
    );
    assertProblem(
      await call(ts.base, 'GET', '/ontology/jobs/job-learn-1'),
      404,
      'E_ONTOLOGY_LEARNING_DISABLED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/ontology/ground', {
        ontologyRef: 'cand-1',
        connectorId: 'site-a',
      }),
      404,
      'E_ONTOLOGY_LEARNING_DISABLED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/ontology/runs/learn-cand-1/resume', {
        interruptId: 'int-cand-1',
        decision: 'approve',
      }),
      404,
      'E_ONTOLOGY_LEARNING_DISABLED',
    );
  } finally {
    await ts.close();
  }
});

test('ontology learning HTTP surface grounds approved candidates and resumes interrupts', async () => {
  const ts = await start(LEARNING);
  try {
    await seedOrders(ts.base);
    const learn = await call(ts.base, 'POST', '/ontology/learn', {
      sourceId: 'site-a',
      tables: ['orders'],
    });
    assert.equal(learn.status, 202);
    const firstJob = asRecord(resultsOf(await call(ts.base, 'GET', '/ontology/jobs/job-learn-1')).job);
    const candidateId = String(asRecord(firstJob.result).candidateId);
    assertProblem(
      await call(ts.base, 'POST', '/ontology/ground', {
        ontologyRef: candidateId,
        connectorId: 'site-a-csv',
      }),
      409,
      'E_HITL_ILLEGAL_TRANSITION',
    );
    const approved = await call(ts.base, 'POST', `/ontology/candidates/${candidateId}/review`, {
      decision: 'approve',
    });
    assert.equal(approved.status, 200);

    const groundAccepted = await call(ts.base, 'POST', '/ontology/ground', {
      ontologyRef: candidateId,
      connectorId: 'site-a-csv',
      metrics: [{ name: 'revenue', expression: 'SUM(orders.amount)', grain: ['orders'] }],
    });
    assert.equal(groundAccepted.status, 202);
    const groundJobId = String(resultsOf(groundAccepted).jobId);
    assert.equal(groundAccepted.headers.get('location'), `/ontology/jobs/${groundJobId}`);
    assert.equal(resultsOf(groundAccepted).state, 'RUNNING');
    const groundJob = asRecord(
      resultsOf(await call(ts.base, 'GET', `/ontology/jobs/${groundJobId}`)).job,
    );
    assert.equal(groundJob.state, 'SUCCEEDED');
    assert.equal(groundJob.kind, 'ONTOLOGY_GROUND');
    const groundResult = asRecord(groundJob.result);
    assert.equal(groundResult.model, candidateId);
    assert.equal(groundResult.datasets, 1);
    assert.equal(groundResult.rejected, 0);

    const modelResult = await call(ts.base, 'GET', `/ontology/grounding/${candidateId}`);
    assert.equal(modelResult.status, 200);
    const model = asRecord(resultsOf(modelResult).model);
    assert.equal(model.name, candidateId);
    assert.equal(model.sourceId, 'site-a');
    assert.deepEqual(model.datasets, [
      {
        table: 'orders',
        location: 'novadb://site-a-csv/orders',
        primaryKey: ['id'],
        columns: [
          { name: 'amount', type: 'number' },
          { name: 'title', type: 'string' },
        ],
      },
    ]);
    assert.deepEqual(model.metrics, [
      { name: 'revenue', expression: 'SUM(orders.amount)', grain: ['orders'] },
    ]);
    assert.deepEqual(resultsOf(modelResult).rejected, []);

    const rebound = await call(ts.base, 'POST', `/ontology/grounding/${candidateId}/rebind`, {
      prefixMap: { 'novadb://site-a-csv/': 'novadb://site-b-csv/' },
    });
    assert.equal(rebound.status, 200);
    assert.deepEqual(resultsOf(rebound).unbound, []);
    assert.equal(
      asRecord((asRecord(resultsOf(rebound).model).datasets as unknown[])[0]).location,
      'novadb://site-b-csv/orders',
    );

    assertProblem(
      await call(ts.base, 'POST', '/ontology/ground', {
        ontologyRef: candidateId,
        connectorId: 'site-a-csv',
      }),
      409,
      'E_GROUNDING_MODEL_EXISTS',
    );
    assertProblem(
      await call(ts.base, 'POST', '/ontology/ground', {
        ontologyRef: 'cand-missing',
        connectorId: 'site-a-csv',
      }),
      404,
      'E_CANDIDATE_NOT_FOUND',
    );
    assertProblem(
      await call(ts.base, 'POST', '/ontology/ground', { ontologyRef: candidateId }),
      422,
      'E_ONTOLOGY_BAD_QUERY',
    );
    assertProblem(
      await call(ts.base, 'POST', '/ontology/ground?x=1', {
        ontologyRef: candidateId,
        connectorId: 'site-a-csv',
      }),
      400,
      'E_VALIDATION_FAILED',
    );

    const learnSecond = await call(ts.base, 'POST', '/ontology/learn', {
      sourceId: 'site-a',
      tables: ['orders'],
    });
    assert.equal(learnSecond.status, 202);
    const secondJobId = String(resultsOf(learnSecond).jobId);
    const secondJob = asRecord(
      resultsOf(await call(ts.base, 'GET', `/ontology/jobs/${secondJobId}`)).job,
    );
    const secondId = String(asRecord(secondJob.result).candidateId);
    assertProblem(
      await call(ts.base, 'POST', '/ontology/ground', {
        ontologyRef: secondId,
        connectorId: 'site-a-csv',
      }),
      409,
      'E_HITL_ILLEGAL_TRANSITION',
    );

    const candidateStream = await call(ts.base, 'GET', `/ontology/candidates/${secondId}/stream`);
    assert.equal(candidateStream.status, 200);
    const candidateFrames = candidateStream.text
      .split('\n\n')
      .filter((frame) => frame.length > 0)
      .map((frame) => asRecord(JSON.parse(frame.split('\n')[2]!.slice('data: '.length))));
    const runId = `learn-${secondId}`;
    const interruptId = `int-${secondId}`;
    assert.deepEqual(candidateFrames.at(-1)?.value, {
      candidateId: secondId,
      state: 'IN_REVIEW',
      runId,
      interruptId,
      decision: 'review',
    });

    assertProblem(
      await call(ts.base, 'POST', '/ontology/runs/foo/resume', {
        interruptId,
        decision: 'approve',
      }),
      404,
      'E_INTERRUPT_UNKNOWN',
    );
    assertProblem(
      await call(ts.base, 'POST', `/ontology/runs/${runId}/resume`, {
        interruptId: 'int-wrong',
        decision: 'approve',
      }),
      404,
      'E_INTERRUPT_UNKNOWN',
    );
    assertProblem(
      await call(ts.base, 'POST', `/ontology/runs/${runId}/resume`, { interruptId }),
      422,
      'E_ONTOLOGY_BAD_QUERY',
    );
    const resumed = await call(ts.base, 'POST', `/ontology/runs/${runId}/resume`, {
      interruptId,
      decision: 'approve',
      actor: 'alice',
    });
    assert.equal(resumed.status, 200, resumed.text);
    assert.equal(resumed.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    assert.equal(resumed.headers.get('cache-control'), 'no-store');
    assert.equal(resumed.headers.get('x-accel-buffering'), 'no');
    const frames = resumed.text
      .split('\n\n')
      .filter((frame) => frame.length > 0);
    assert.equal(frames.length, 6);
    const events = frames.map((frame, index) => {
      const lines = frame.split('\n');
      assert.equal(lines.length, 3);
      assert.equal(lines[0], `id: ${index + 1}`);
      const parsed = asRecord(JSON.parse(lines[2]!.slice('data: '.length)));
      assert.equal(lines[1], `event: ${String(parsed.type)}`);
      return parsed;
    });
    assert.deepEqual(
      events.map((event) => event.type),
      ['RUN_STARTED', 'CUSTOM', 'STEP_STARTED', 'STATE_DELTA', 'STEP_FINISHED', 'RUN_FINISHED'],
    );
    assert.equal(events[1]?.name, 'on_interrupt_resolved');
    assert.deepEqual(events[1]?.value, { interruptId, decision: 'approve' });
    assert.deepEqual(events[3]?.delta, [
      { op: 'replace', path: '/reviewState', value: 'APPROVED' },
      { op: 'replace', path: '/epoch', value: 2 },
    ]);
    const secondDetail = asRecord(
      resultsOf(await call(ts.base, 'GET', `/ontology/candidates/${secondId}`)).candidate,
    );
    assert.equal(secondDetail.state, 'APPROVED');
    assertProblem(
      await call(ts.base, 'POST', `/ontology/runs/${runId}/resume`, {
        interruptId,
        decision: 'approve',
      }),
      409,
      'E_HITL_ILLEGAL_TRANSITION',
    );
  } finally {
    await ts.close();
  }
});

test('ontology jobs, models and idempotency claims survive server restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-learning-restart-http-'));
  try {
    const first = await startOn(dir, LEARNING);
    const learnBody = {
      sourceId: 'site-a',
      tables: ['orders'],
      texts: ['Credit limit glossary'],
    };
    const groundBody = { ontologyRef: '', connectorId: 'site-a' };
    let candidateId = '';
    let learnJobId = '';
    let groundJobId = '';
    try {
      await seedOrders(first.base);
      const learned = await call(first.base, 'POST', '/ontology/learn', learnBody, {
        'idempotency-key': 'http-restart-learn',
      });
      assert.equal(learned.status, 202);
      learnJobId = String(resultsOf(learned).jobId);
      assert.equal(learnJobId, 'job-learn-1');
      const learnedJob = asRecord(
        resultsOf(await call(first.base, 'GET', `/ontology/jobs/${learnJobId}`)).job,
      );
      assert.equal(learnedJob.state, 'SUCCEEDED');
      candidateId = String(asRecord(learnedJob.result).candidateId);
      groundBody.ontologyRef = candidateId;
      const reviewed = await call(
        first.base,
        'POST',
        `/ontology/candidates/${candidateId}/review`,
        { decision: 'approve' },
      );
      assert.equal(reviewed.status, 200);
      const grounded = await call(first.base, 'POST', '/ontology/ground', groundBody, {
        'idempotency-key': 'http-restart-ground',
      });
      assert.equal(grounded.status, 202);
      groundJobId = String(resultsOf(grounded).jobId);
      assert.equal(groundJobId, 'job-ground-1');
      assert.equal(asRecord(asRecord(grounded.json).checks).idempotentDuplicate, false);
      const duplicate = await call(first.base, 'POST', '/ontology/ground', groundBody, {
        'idempotency-key': 'http-restart-ground',
      });
      assert.equal(duplicate.status, 202);
      assert.equal(resultsOf(duplicate).jobId, groundJobId);
      assert.equal(asRecord(asRecord(duplicate.json).checks).idempotentDuplicate, true);
      assertProblem(
        await call(
          first.base,
          'POST',
          '/ontology/ground',
          { ...groundBody, model: 'other_model' },
          { 'idempotency-key': 'http-restart-ground' },
        ),
        409,
        'E_IDEMPOTENCY_CONFLICT',
      );
      assertProblem(
        await call(first.base, 'POST', '/ontology/ground', groundBody, {
          'idempotency-key': 'k'.repeat(129),
        }),
        400,
        'E_VALIDATION_FAILED',
      );
      const groundJob = asRecord(
        resultsOf(await call(first.base, 'GET', `/ontology/jobs/${groundJobId}`)).job,
      );
      assert.equal(groundJob.state, 'SUCCEEDED');
    } finally {
      await first.close();
    }

    const second = await startOn(dir, LEARNING);
    try {
      const learnedJob = asRecord(
        resultsOf(await call(second.base, 'GET', `/ontology/jobs/${learnJobId}`)).job,
      );
      assert.equal(learnedJob.state, 'SUCCEEDED');
      const groundJob = asRecord(
        resultsOf(await call(second.base, 'GET', `/ontology/jobs/${groundJobId}`)).job,
      );
      assert.equal(groundJob.state, 'SUCCEEDED');
      const replayed = await call(second.base, 'POST', '/ontology/learn', learnBody, {
        'idempotency-key': 'http-restart-learn',
      });
      assert.equal(replayed.status, 202);
      assert.equal(resultsOf(replayed).jobId, learnJobId);
      assert.equal(asRecord(asRecord(replayed.json).checks).idempotentDuplicate, true);
      const candidate = asRecord(
        resultsOf(await call(second.base, 'GET', `/ontology/candidates/${candidateId}`)).candidate,
      );
      assert.equal(candidate.state, 'APPROVED');
      const listed = await call(second.base, 'GET', '/ontology/candidates');
      assert.equal((resultsOf(listed).candidates as unknown[]).length, 1);
      const model = await call(second.base, 'GET', `/ontology/grounding/${candidateId}`);
      assert.equal(model.status, 200);
    } finally {
      await second.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

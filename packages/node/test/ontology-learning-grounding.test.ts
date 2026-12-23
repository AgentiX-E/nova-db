import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine, type EngineLimits } from '../src/store/engine.ts';
import { NovaError } from '../src/errors.ts';
import {
  GROUNDING_MODEL_TABLE,
  compileModel,
} from '../src/ontology/index.ts';
import {
  OntologyLearningService,
  type OntologyLearningOptions,
} from '../src/service/ontology-learning.ts';

const LIMITS: EngineLimits = {
  maxItemBytes: 262_144,
  maxBatchItems: 1000,
  defaultPageSize: 100,
  maxPageSize: 4,
};

interface EngineHook {
  error: Error | null;
  methods: readonly string[];
  match?: (args: readonly unknown[]) => boolean;
  sideEffect?: (method: string, args: readonly unknown[]) => void;
}

interface Fixture {
  readonly dir: string;
  readonly engine: Engine;
  readonly service: OntologyLearningService;
  close(): void;
}

function options(overrides: Partial<OntologyLearningOptions> = {}): OntologyLearningOptions {
  return {
    enabled: true,
    stopwords: [],
    minCount: 1,
    maxWords: 3,
    minCohesion: 0.5,
    maxRepair: 0,
    defaultPageSize: 100,
    maxPageSize: LIMITS.maxPageSize,
    ...overrides,
  };
}

function guardedEngine(real: Engine, hook: EngineHook): Engine {
  return new Proxy(real as unknown as Record<PropertyKey, unknown>, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== 'function') return value;
      if (typeof property === 'string' && hook.methods.includes(property)) {
        return (...args: unknown[]): unknown => {
          if (hook.match === undefined || hook.match(args)) {
            if (hook.sideEffect !== undefined) hook.sideEffect(property, args);
            if (hook.error !== null) throw hook.error;
          }
          return (value as (...inner: unknown[]) => unknown).apply(target, args);
        };
      }
      return (value as (...inner: unknown[]) => unknown).bind(target);
    },
  }) as unknown as Engine;
}

function fixture(overrides: Partial<OntologyLearningOptions> = {}, hook?: EngineHook): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-learning-ground-'));
  const real = Engine.open({ dataDir: dir, fsync: false, limits: LIMITS });
  const engine = hook === undefined ? real : guardedEngine(real, hook);
  return {
    dir,
    engine,
    service: new OntologyLearningService(engine, options(overrides)),
    close(): void {
      real.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function createTable(engine: Engine, name: string, tenant = 'acme', sortKey?: string): void {
  engine.createTable(
    {
      tableName: name,
      key: sortKey === undefined ? { partitionKey: 'id' } : { partitionKey: 'id', sortKey },
      indexes: [],
      analyticsPolicy: {},
    },
    undefined,
    tenant,
  );
}

function seedOrders(engine: Engine, tenant = 'acme'): void {
  createTable(engine, 'orders', tenant);
  engine.putItem('orders', { partitionKey: '1' }, { title: 'Credit limit applies', amount: 10 }, { tenant });
  engine.putItem('orders', { partitionKey: '2' }, { title: 'credit limit review', amount: 20 }, { tenant });
  createTable(engine, 'customers', tenant);
  engine.putItem('customers', { partitionKey: 'c1' }, { name: 'Credit limit terms' }, { tenant });
}

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

function expectCode(error: unknown, code: string, status?: number): void {
  assert.ok(error instanceof NovaError, `expected NovaError, got ${String(error)}`);
  assert.equal(error.code, code);
  if (status !== undefined) assert.equal(error.status, status);
}

function assertThrowsCode(run: () => unknown, code: string, status?: number): void {
  assert.throws(run, (error: unknown) => {
    expectCode(error, code, status);
    return true;
  });
}

function parseStream(stream: string): Record<string, unknown>[] {
  return stream
    .split('\n\n')
    .filter((frame) => frame.length > 0)
    .map((frame, index) => {
      const lines = frame.split('\n');
      assert.equal(lines.length, 3);
      assert.equal(lines[0], `id: ${index + 1}`);
      const parsed = JSON.parse(lines[2]!.slice('data: '.length)) as Record<string, unknown>;
      assert.equal(lines[1], `event: ${String(parsed['type'])}`);
      assert.equal(parsed['seq'], index + 1);
      return parsed;
    });
}

const FOLD_OPTIONS: Partial<OntologyLearningOptions> = {
  stopwords: ['applies', 'review', 'terms', 'glossary'],
};

test('a disabled control plane refuses grounding jobs and HITL resume', () => {
  const fx = fixture({ enabled: false });
  try {
    seedOrders(fx.engine);
    assertThrowsCode(
      () => fx.service.ground('acme', { ontologyRef: 'cand-x', connectorId: 'conn' }),
      'E_ONTOLOGY_LEARNING_DISABLED',
      404,
    );
    assertThrowsCode(
      () =>
        fx.service.resume('acme', 'alice', 'learn-cand-x', {
          interruptId: 'int-cand-x',
          decision: 'approve',
        }),
      'E_ONTOLOGY_LEARNING_DISABLED',
      404,
    );
  } finally {
    fx.close();
  }
});

test('grounding jobs validate the approved candidate and persist a compiled model', async () => {
  const fx = fixture(FOLD_OPTIONS);
  try {
    seedOrders(fx.engine);
    createTable(fx.engine, 'ledger', 'acme', 'seq');
    fx.engine.putItem(
      'ledger',
      { partitionKey: 'a1', sortKey: '1' },
      { code: 'A', posted: true },
      { tenant: 'acme' },
    );
    const learned = fx.service.learn('acme', { sourceId: 'site-a', tables: ['orders', 'ledger', 'ghost'] });
    await settle();
    const learnedJob = fx.service.getJob('acme', learned.job.jobId);
    const candidateId = String(learnedJob.result['candidateId']);
    assertThrowsCode(
      () => fx.service.ground('acme', { ontologyRef: candidateId, connectorId: 'site-a' }),
      'E_HITL_ILLEGAL_TRANSITION',
      409,
    );
    assertThrowsCode(
      () => fx.service.ground('acme', { ontologyRef: 'cand-missing', connectorId: 'site-a' }),
      'E_CANDIDATE_NOT_FOUND',
      404,
    );
    assertThrowsCode(() => fx.service.ground('acme', {}), 'E_ONTOLOGY_BAD_QUERY', 422);
    fx.service.review('acme', 'alice', candidateId, { decision: 'approve' });

    const started = fx.service.ground('acme', {
      ontologyRef: candidateId,
      connectorId: 'site-a',
      metrics: [{ name: 'revenue', expression: 'SUM(orders.amount)', grain: ['orders'] }],
    });
    assert.match(started.job.jobId, /^job-ground-\d+$/);
    assert.equal(started.job.kind, 'ONTOLOGY_GROUND');
    assert.equal(started.job.state, 'RUNNING');
    assert.deepEqual(started.job.params, {
      ontologyRef: candidateId,
      connectorId: 'site-a',
      model: candidateId,
      compiler: 'ossie',
      metricCount: 1,
    });
    await settle();
    const job = fx.service.getJob('acme', started.job.jobId);
    assert.equal(job.state, 'SUCCEEDED');
    assert.equal(job.result['model'], candidateId);
    assert.equal(job.result['datasets'], 2);
    assert.equal(job.result['metrics'], 1);
    assert.equal(job.result['rejected'], 0);
    assert.equal(typeof job.result['fingerprint'], 'string');
    assert.equal(job.result['fields'], 8);

    const stored = fx.engine.getItem(
      GROUNDING_MODEL_TABLE,
      { partitionKey: candidateId },
      'acme',
    );
    assert.ok(stored !== null);
    const compiled = compileModel(stored.value);
    assert.equal(compiled.fingerprint, job.result['fingerprint']);
    assert.deepEqual(
      compiled.datasets.map((dataset) => dataset.name),
      ['ledger', 'orders'],
    );
    const ledger = compiled.datasets[0]!;
    assert.equal(ledger.location, 'novadb://site-a/ledger');
    assert.deepEqual(ledger.primaryKey, ['id', 'seq']);
    assert.deepEqual(ledger.columns, [
      { name: 'code', type: 'string' },
      { name: 'posted', type: 'boolean' },
    ]);
    const orders = compiled.datasets[1]!;
    assert.equal(orders.location, 'novadb://site-a/orders');
    assert.deepEqual(orders.primaryKey, ['id']);
    assert.deepEqual(orders.columns, [
      { name: 'amount', type: 'number' },
      { name: 'title', type: 'string' },
    ]);
    const bound = compiled.fields.find((field) => field.physical !== null);
    assert.deepEqual(bound?.physical, { table: 'ledger', column: 'code', columnType: 'string' });
    assert.deepEqual(compiled.metrics, [
      { name: 'revenue', expression: 'SUM(orders.amount)', grain: ['orders'] },
    ]);
    assert.deepEqual(compiled.rejected, []);

    assertThrowsCode(
      () => fx.service.ground('acme', { ontologyRef: candidateId, connectorId: 'site-a' }),
      'E_GROUNDING_MODEL_EXISTS',
      409,
    );
    assertThrowsCode(
      () => fx.service.ground('acme', { ontologyRef: candidateId, connectorId: 'site-a', compiler: 'dbt' }),
      'E_ONTOLOGY_BAD_QUERY',
      422,
    );
    assertThrowsCode(
      () => fx.service.ground('acme', { ontologyRef: candidateId, connectorId: 'site-a', extra: true }),
      'E_ONTOLOGY_BAD_QUERY',
      422,
    );
    const named = fx.service.ground('acme', {
      ontologyRef: candidateId,
      connectorId: 'site-a',
      model: 'sales_semantic',
    });
    await settle();
    const namedJob = fx.service.getJob('acme', named.job.jobId);
    assert.equal(namedJob.state, 'SUCCEEDED');
    assert.equal(namedJob.result['model'], 'sales_semantic');
    assert.equal(
      fx.engine.getItem(GROUNDING_MODEL_TABLE, { partitionKey: 'sales_semantic' }, 'acme') !== null,
      true,
    );

    const pending = fx.service.learn('acme', { sourceId: 'site-a', tables: ['customers'] });
    await settle();
    const pendingId = String(fx.service.getJob('acme', pending.job.jobId).result['candidateId']);
    const edited = fx.service.review('acme', 'alice', pendingId, {
      decision: 'edit',
      editedAxioms: [
        {
          kind: 'class',
          iri: 'urn:edit:class:customers',
          label: 'customers',
          provenance: { sourceId: 'site-a', table: 'customers' },
        },
        {
          kind: 'property',
          iri: 'urn:edit:property:customers:missing',
          label: 'missing',
          provenance: { sourceId: 'site-a', table: 'customers', field: 'missing' },
        },
        {
          kind: 'class',
          iri: 'urn:edit:class:ghost',
          label: 'ghost',
          provenance: { sourceId: 'site-a', table: 'ghost' },
        },
        {
          kind: 'term',
          iri: 'urn:edit:term:credit',
          label: 'credit',
          provenance: { sourceId: 'site-a', tables: ['customers'] },
        },
      ],
    });
    fx.service.review('acme', 'alice', edited.candidateId, { decision: 'approve' });
    const rejectedRun = fx.service.ground('acme', {
      ontologyRef: edited.candidateId,
      connectorId: 'site-a',
    });
    await settle();
    const rejectedJob = fx.service.getJob('acme', rejectedRun.job.jobId);
    assert.equal(rejectedJob.state, 'SUCCEEDED');
    assert.equal(rejectedJob.result['rejected'], 1);
    assert.equal(rejectedJob.result['datasets'], 1);
    const rejectedModel = compileModel(
      fx.engine.getItem(
        GROUNDING_MODEL_TABLE,
        { partitionKey: edited.candidateId },
        'acme',
      )!.value,
    );
    assert.deepEqual(rejectedModel.rejected, [
      {
        code: 'E_MAPPING_UNKNOWN_TERM',
        subject: 'urn:edit:property:customers:missing',
        detail: 'column customers.missing is not in the catalog',
      },
    ]);
  } finally {
    fx.close();
  }
});

test('HITL resume resolves pending interrupts through the review state machine', async () => {
  const fx = fixture(FOLD_OPTIONS);
  try {
    seedOrders(fx.engine);
    const started = fx.service.learn('acme', { sourceId: 'site-a', tables: ['orders'] });
    await settle();
    const candidateId = String(fx.service.getJob('acme', started.job.jobId).result['candidateId']);
    const runId = `learn-${candidateId}`;
    const interruptId = `int-${candidateId}`;

    assertThrowsCode(
      () => fx.service.resume('acme', 'alice', 'foo', { interruptId, decision: 'approve' }),
      'E_INTERRUPT_UNKNOWN',
      404,
    );
    assertThrowsCode(
      () => fx.service.resume('acme', 'alice', 'learn-', { interruptId, decision: 'approve' }),
      'E_INTERRUPT_UNKNOWN',
      404,
    );
    assertThrowsCode(
      () =>
        fx.service.resume('acme', 'alice', 'learn-cand-missing', {
          interruptId: 'int-cand-missing',
          decision: 'approve',
        }),
      'E_INTERRUPT_UNKNOWN',
      404,
    );
    assertThrowsCode(
      () => fx.service.resume('acme', 'alice', runId, { interruptId: 'int-wrong', decision: 'approve' }),
      'E_INTERRUPT_UNKNOWN',
      404,
    );
    assertThrowsCode(
      () => fx.service.resume('beta', 'alice', runId, { interruptId, decision: 'approve' }),
      'E_INTERRUPT_UNKNOWN',
      404,
    );
    assertThrowsCode(() => fx.service.resume('acme', 'alice', runId, {}), 'E_ONTOLOGY_BAD_QUERY', 422);

    const approved = parseStream(
      fx.service.resume('acme', 'alice', runId, { interruptId, decision: 'approve' }),
    );
    assert.deepEqual(
      approved.map((event) => event['type']),
      ['RUN_STARTED', 'CUSTOM', 'STEP_STARTED', 'STATE_DELTA', 'STEP_FINISHED', 'RUN_FINISHED'],
    );
    for (const event of approved) {
      assert.equal(event['threadId'], candidateId);
      assert.equal(event['runId'], runId);
    }
    assert.equal(approved[1]?.['name'], 'on_interrupt_resolved');
    assert.deepEqual(approved[1]?.['value'], { interruptId, decision: 'approve' });
    assert.equal(approved[2]?.['stepName'], 'hitl');
    assert.deepEqual(approved[3]?.['delta'], [
      { op: 'replace', path: '/reviewState', value: 'APPROVED' },
      { op: 'replace', path: '/epoch', value: 1 },
    ]);
    assert.equal(approved[4]?.['stepName'], 'hitl');
    const afterApprove = fx.service.getCandidate('acme', candidateId);
    assert.equal(afterApprove.state, 'APPROVED');
    assert.equal(afterApprove.provisional, false);
    assertThrowsCode(
      () => fx.service.resume('acme', 'alice', runId, { interruptId, decision: 'approve' }),
      'E_HITL_ILLEGAL_TRANSITION',
      409,
    );

    const second = fx.service.learn('acme', { sourceId: 'site-a', tables: ['customers'] });
    await settle();
    const secondId = String(fx.service.getJob('acme', second.job.jobId).result['candidateId']);
    const rejected = parseStream(
      fx.service.resume('acme', 'bob', `learn-${secondId}`, {
        interruptId: `int-${secondId}`,
        decision: 'reject',
      }),
    );
    assert.deepEqual(rejected[3]?.['delta'], [
      { op: 'replace', path: '/reviewState', value: 'REJECTED' },
      { op: 'replace', path: '/epoch', value: 1 },
    ]);
    assert.equal(fx.service.getCandidate('acme', secondId).state, 'REJECTED');

    const third = fx.service.learn('acme', { sourceId: 'site-a', tables: ['orders'] });
    await settle();
    const thirdId = String(fx.service.getJob('acme', third.job.jobId).result['candidateId']);
    const editedAxiom = {
      kind: 'class' as const,
      iri: 'urn:resume:class:orders',
      label: 'orders',
      provenance: { sourceId: 'site-a', table: 'orders' },
    };
    const edited = parseStream(
      fx.service.resume('acme', 'carol', `learn-${thirdId}`, {
        interruptId: `int-${thirdId}`,
        decision: 'edit',
        editedAxioms: [editedAxiom],
        note: 'narrowed',
      }),
    );
    assert.deepEqual(edited[3]?.['delta'], [
      { op: 'replace', path: '/reviewState', value: 'IN_REVIEW' },
      { op: 'replace', path: '/epoch', value: 1 },
    ]);
    assert.equal(fx.service.getCandidate('acme', thirdId).state, 'SUPERSEDED');
    const created = fx.service.listCandidates('acme').candidates.at(-1)!;
    assert.equal(created.state, 'IN_REVIEW');
    assert.equal(created.sourceId, 'site-a');
    assert.deepEqual(fx.service.getCandidate('acme', created.candidateId).axioms, [editedAxiom]);
    const approvedAgain = parseStream(
      fx.service.resume('acme', 'carol', `learn-${created.candidateId}`, {
        interruptId: `int-${created.candidateId}`,
        decision: 'approve',
      }),
    );
    assert.deepEqual(approvedAgain[3]?.['delta'], [
      { op: 'replace', path: '/reviewState', value: 'APPROVED' },
      { op: 'replace', path: '/epoch', value: 2 },
    ]);
  } finally {
    fx.close();
  }
});

test('grounding paginates table and row scans and fails jobs without wedging', async () => {
  const hook: EngineHook = {
    error: null,
    methods: ['putItem'],
    match: (args) => args[0] === GROUNDING_MODEL_TABLE,
  };
  const fx = fixture({}, hook);
  try {
    seedOrders(fx.engine);
    for (let index = 1; index <= 5; index += 1) createTable(fx.engine, `t${index}`);
    for (let index = 0; index < 5; index += 1) {
      fx.engine.putItem(
        't5',
        { partitionKey: `r${index}` },
        { bucket: index, label: `row ${index}` },
        { tenant: 'acme' },
      );
    }
    const learned = fx.service.learn('acme', { sourceId: 'site-a', tables: ['t5'] });
    await settle();
    const learnedJob = fx.service.getJob('acme', learned.job.jobId);
    assert.equal(learnedJob.state, 'SUCCEEDED');
    const candidateId = String(learnedJob.result['candidateId']);
    const detail = fx.service.getCandidate('acme', candidateId);
    assert.equal(detail.axiomCount, 9);
    assert.equal(detail.axioms.find((axiom) => axiom.label === 'bucket')?.provenance.count, 5);
    fx.service.review('acme', 'alice', candidateId, { decision: 'approve' });

    hook.error = new Error('disk full');
    const started = fx.service.ground('acme', { ontologyRef: candidateId, connectorId: 'site-a' });
    await settle();
    const failed = fx.service.getJob('acme', started.job.jobId);
    assert.equal(failed.state, 'FAILED');
    assert.deepEqual(failed.error, { code: 'E_INTERNAL', detail: 'Internal error' });
    assert.deepEqual(failed.result, {});
    assert.equal(
      fx.engine.getItem(GROUNDING_MODEL_TABLE, { partitionKey: candidateId }, 'acme'),
      null,
    );

    hook.error = null;
    const retried = fx.service.ground('acme', { ontologyRef: candidateId, connectorId: 'site-a' });
    await settle();
    const succeeded = fx.service.getJob('acme', retried.job.jobId);
    assert.equal(succeeded.state, 'SUCCEEDED');
    assert.equal(succeeded.result['datasets'], 1);
    const stored = fx.engine.getItem(GROUNDING_MODEL_TABLE, { partitionKey: candidateId }, 'acme');
    assert.ok(stored !== null);
    const compiled = compileModel(stored.value);
    assert.deepEqual(compiled.datasets[0]?.columns, [
      { name: 'bucket', type: 'number' },
      { name: 'label', type: 'string' },
    ]);
    assert.equal(compiled.fields.find((field) => field.label === 'bucket')?.physical?.column, 'bucket');
  } finally {
    fx.close();
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine, type BatchWriteInput, type EngineLimits } from '../src/store/engine.ts';
import { NovaError } from '../src/errors.ts';
import { GROUNDING_MODEL_TABLE } from '../src/ontology/index.ts';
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

function fixture(
  overrides: Partial<OntologyLearningOptions> = {},
  hook?: EngineHook,
): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-learning-'));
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

function createTable(engine: Engine, name: string, tenant = 'acme'): void {
  engine.createTable(
    { tableName: name, key: { partitionKey: 'id' }, indexes: [], analyticsPolicy: {} },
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

const FOLD_OPTIONS: Partial<OntologyLearningOptions> = {
  stopwords: ['applies', 'review', 'terms', 'glossary'],
};

test('a disabled ontology learning control plane refuses every entry point', () => {
  const fx = fixture({ enabled: false });
  try {
    seedOrders(fx.engine);
    assertThrowsCode(() => fx.service.learn('acme', { tables: ['orders'] }), 'E_ONTOLOGY_LEARNING_DISABLED', 404);
    assertThrowsCode(() => fx.service.getJob('acme', 'job-learn-1'), 'E_ONTOLOGY_LEARNING_DISABLED', 404);
    assertThrowsCode(() => fx.service.listCandidates('acme'), 'E_ONTOLOGY_LEARNING_DISABLED', 404);
    assertThrowsCode(() => fx.service.getCandidate('acme', 'cand-x'), 'E_ONTOLOGY_LEARNING_DISABLED', 404);
    assertThrowsCode(
      () => fx.service.review('acme', 'alice', 'cand-x', { decision: 'approve' }),
      'E_ONTOLOGY_LEARNING_DISABLED',
      404,
    );
    assertThrowsCode(
      () => fx.service.candidateStream('acme', 'cand-x'),
      'E_ONTOLOGY_LEARNING_DISABLED',
      404,
    );
  } finally {
    fx.close();
  }
});

test('learn jobs complete into persisted candidates and honour idempotency keys', async () => {
  const fx = fixture(FOLD_OPTIONS);
  try {
    seedOrders(fx.engine);
    const body = {
      sourceId: 'site-a',
      tables: ['orders', 'customers', 'ghost'],
      texts: ['Credit limit glossary'],
    };
    const started = fx.service.learn('acme', body);
    assert.equal(started.duplicate, false);
    assert.equal(started.job.jobId, 'job-learn-1');
    assert.equal(started.job.kind, 'ONTOLOGY_LEARN');
    assert.equal(started.job.state, 'RUNNING');
    assert.deepEqual(started.job.result, {});
    assert.deepEqual(started.job.params, {
      sourceId: 'site-a',
      tables: ['orders', 'customers', 'ghost'],
      textCount: 1,
      mode: 'propose-and-ground',
      maxRepair: 0,
      maxCandidates: 50,
      reasoning: { enabled: false, effort: null },
    });
    assert.equal(fx.service.getJob('acme', 'job-learn-1').state, 'RUNNING');

    await settle();
    const finished = fx.service.getJob('acme', 'job-learn-1');
    assert.equal(finished.state, 'SUCCEEDED');
    assert.equal('error' in finished, false);
    const candidateId = String(finished.result.candidateId);
    assert.match(candidateId, /^cand-[0-9a-f]{12}$/);
    assert.equal(finished.result.coverage, 0.6667);
    assert.equal(finished.result.axiomCount, 6);
    assert.match(String(finished.result.digest), /^sha256:[0-9a-f]{64}$/);

    const listed = fx.service.listCandidates('acme');
    assert.equal(listed.nextCursor, null);
    assert.equal(listed.candidates.length, 1);
    assert.deepEqual(listed.candidates[0], {
      candidateId,
      sourceId: 'site-a',
      state: 'IN_REVIEW',
      coverage: 0.6667,
      provisional: true,
      digest: finished.result.digest,
      axiomCount: 6,
    });
    const detail = fx.service.getCandidate('acme', candidateId);
    assert.equal(detail.candidateId, candidateId);
    assert.equal(detail.state, 'IN_REVIEW');
    assert.deepEqual(detail.missingTables, ['ghost']);
    assert.deepEqual(detail.stats, {
      llmCalls: 0,
      repairs: 0,
      judgeRejections: 0,
      fallbackToDirectMapping: 0,
    });
    assert.deepEqual(
      detail.axioms.map((axiom) => [axiom.kind, axiom.label]),
      [
        ['class', 'customers'],
        ['class', 'orders'],
        ['property', 'name'],
        ['property', 'amount'],
        ['property', 'title'],
        ['term', 'credit limit'],
      ],
    );

    const repeat = { sourceId: 'site-a', tables: ['orders'] };
    const accepted = fx.service.learn('acme', repeat, 'key-1');
    assert.equal(accepted.duplicate, false);
    assert.equal(accepted.job.jobId, 'job-learn-2');
    const replay = fx.service.learn('acme', repeat, 'key-1');
    assert.equal(replay.duplicate, true);
    assert.equal(replay.job.jobId, 'job-learn-2');
    assert.equal(replay.job.state, 'RUNNING');
    assertThrowsCode(
      () => fx.service.learn('acme', { sourceId: 'site-a', tables: ['customers'] }, 'key-1'),
      'E_IDEMPOTENCY_CONFLICT',
      409,
    );
    assertThrowsCode(
      () => fx.service.learn('acme', repeat, ''),
      'E_VALIDATION_FAILED',
      400,
    );
    assertThrowsCode(
      () => fx.service.learn('acme', repeat, 'k'.repeat(129)),
      'E_VALIDATION_FAILED',
      400,
    );
    assertThrowsCode(
      () => fx.service.learn('acme', { tables: ['orders'], maxRepair: 99 }),
      'E_ONTOLOGY_BAD_QUERY',
      422,
    );
    await settle();
    assert.equal(fx.service.getJob('acme', 'job-learn-2').state, 'SUCCEEDED');
    assert.equal(fx.service.listCandidates('acme').candidates.length, 2);

    assert.deepEqual(fx.service.listCandidates('other'), { candidates: [], nextCursor: null });
    assertThrowsCode(() => fx.service.getJob('other', 'job-learn-1'), 'E_NOT_FOUND', 404);
    assertThrowsCode(() => fx.service.getJob('acme', 'job-missing'), 'E_NOT_FOUND', 404);
    assertThrowsCode(
      () => fx.service.getCandidate('other', candidateId),
      'E_CANDIDATE_NOT_FOUND',
      404,
    );
    assertThrowsCode(
      () => fx.service.learn('other', { tables: ['orders'] }),
      'E_ONTOLOGY_BAD_QUERY',
      422,
    );
    assertThrowsCode(
      () => fx.service.getCandidate('acme', 'cand-missing'),
      'E_CANDIDATE_NOT_FOUND',
      404,
    );
  } finally {
    fx.close();
  }
});

test('candidate listing paginates by ordinal cursor across scan pages', async () => {
  const fx = fixture();
  try {
    seedOrders(fx.engine);
    for (let index = 1; index <= 5; index += 1) {
      fx.service.learn('acme', { sourceId: `s${index}`, tables: ['orders'] });
    }
    await settle();
    const all = fx.service.listCandidates('acme');
    assert.equal(all.nextCursor, null);
    assert.deepEqual(
      all.candidates.map((candidate) => candidate.sourceId),
      ['s1', 's2', 's3', 's4', 's5'],
    );

    const first = fx.service.listCandidates('acme', { limit: 2 });
    assert.deepEqual(
      first.candidates.map((candidate) => candidate.sourceId),
      ['s1', 's2'],
    );
    assert.equal(first.nextCursor, '2');
    const second = fx.service.listCandidates('acme', { limit: 2, cursor: '2' });
    assert.deepEqual(
      second.candidates.map((candidate) => candidate.sourceId),
      ['s3', 's4'],
    );
    assert.equal(second.nextCursor, '4');
    const third = fx.service.listCandidates('acme', { limit: 2, cursor: '4' });
    assert.deepEqual(
      third.candidates.map((candidate) => candidate.sourceId),
      ['s5'],
    );
    assert.equal(third.nextCursor, null);
    assert.deepEqual(fx.service.listCandidates('acme', { cursor: '5' }), {
      candidates: [],
      nextCursor: null,
    });
    assertThrowsCode(
      () => fx.service.listCandidates('acme', { cursor: 'abc' }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertThrowsCode(
      () => fx.service.listCandidates('acme', { limit: 0 }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertThrowsCode(
      () => fx.service.listCandidates('acme', { limit: 5 }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertThrowsCode(
      () => fx.service.listCandidates('acme', { limit: 1.5 }),
      'E_VALIDATION_FAILED',
      400,
    );
  } finally {
    fx.close();
  }
});

test('review transitions approve, reject and edit candidates with epoch accounting', async () => {
  const fx = fixture(FOLD_OPTIONS);
  try {
    seedOrders(fx.engine);
    fx.service.learn('acme', { sourceId: 'site-a', tables: ['orders'] });
    await settle();
    const first = fx.service.listCandidates('acme').candidates[0]!;
    const firstDetail = fx.service.getCandidate('acme', first.candidateId);
    assert.equal(firstDetail.provisional, true);

    const approved = fx.service.review('acme', 'alice', first.candidateId, {
      decision: 'approve',
      actor: 'alice',
      note: 'looks good',
    });
    assert.deepEqual(approved, {
      candidateId: first.candidateId,
      state: 'APPROVED',
      epoch: 1,
      digest: first.digest,
    });
    const afterApprove = fx.service.getCandidate('acme', first.candidateId);
    assert.equal(afterApprove.state, 'APPROVED');
    assert.equal(afterApprove.provisional, false);
    assert.equal(afterApprove.digest, first.digest);
    assert.equal(fx.service.listCandidates('acme').candidates[0]?.provisional, false);

    for (const body of [
      { decision: 'approve' },
      { decision: 'reject' },
      { decision: 'edit', editedAxioms: [firstDetail.axioms[0]] },
    ]) {
      assertThrowsCode(
        () => fx.service.review('acme', 'alice', first.candidateId, body),
        'E_HITL_ILLEGAL_TRANSITION',
        409,
      );
    }

    fx.service.learn('acme', { sourceId: 'site-a', tables: ['customers'] });
    await settle();
    const second = fx.service.listCandidates('acme').candidates[1]!;
    const rejected = fx.service.review('acme', 'bob', second.candidateId, { decision: 'reject' });
    assert.deepEqual(rejected, {
      candidateId: second.candidateId,
      state: 'REJECTED',
      epoch: 1,
      digest: second.digest,
    });
    assert.equal(fx.service.getCandidate('acme', second.candidateId).provisional, true);

    fx.service.learn('acme', { sourceId: 'site-b', tables: ['orders'] });
    await settle();
    const third = fx.service.listCandidates('acme').candidates[2]!;
    const thirdDetail = fx.service.getCandidate('acme', third.candidateId);
    const editedAxom = {
      kind: 'class' as const,
      iri: 'urn:novadb:learn:site-b:class:orders-edited',
      label: 'orders',
      provenance: { sourceId: 'site-b', table: 'orders' },
    };
    const edited = fx.service.review('acme', 'carol', third.candidateId, {
      decision: 'edit',
      editedAxioms: [editedAxom],
      note: 'narrowed',
    });
    assert.equal(edited.state, 'IN_REVIEW');
    assert.equal(edited.epoch, 1);
    assert.notEqual(edited.candidateId, third.candidateId);
    assert.notEqual(edited.digest, third.digest);
    assert.equal(fx.service.getCandidate('acme', third.candidateId).state, 'SUPERSEDED');
    const created = fx.service.getCandidate('acme', edited.candidateId);
    assert.deepEqual(created.axioms, [editedAxom]);
    assert.equal(created.coverage, thirdDetail.coverage);
    assert.equal(created.state, 'IN_REVIEW');
    assert.deepEqual(created.missingTables, thirdDetail.missingTables);
    assert.equal(fx.service.listCandidates('acme').candidates.length, 4);
    assertThrowsCode(
      () => fx.service.review('acme', 'carol', third.candidateId, { decision: 'approve' }),
      'E_HITL_ILLEGAL_TRANSITION',
      409,
    );

    const approvedAgain = fx.service.review('acme', 'carol', edited.candidateId, {
      decision: 'approve',
    });
    assert.equal(approvedAgain.epoch, 2);

    const stream = fx.service.candidateStream('acme', edited.candidateId);
    assert.match(stream, /^id: 1\nevent: RUN_STARTED\ndata: \{/);
    assert.match(stream, /event: TOOL_CALL_START/);
    assert.match(stream, /"name":"on_interrupt"/);
    assertThrowsCode(
      () => fx.service.candidateStream('acme', 'cand-missing'),
      'E_CANDIDATE_NOT_FOUND',
      404,
    );
    assertThrowsCode(
      () => fx.service.review('acme', 'carol', 'cand-missing', { decision: 'approve' }),
      'E_CANDIDATE_NOT_FOUND',
      404,
    );
    assertThrowsCode(
      () => fx.service.review('acme', 'carol', first.candidateId, {}),
      'E_ONTOLOGY_BAD_QUERY',
      422,
    );
  } finally {
    fx.close();
  }
});

test('review maps concurrent write conflicts and propagates unrelated storage failures', async () => {
  const hook: EngineHook = { error: null, methods: ['putItem', 'batchWrite'] };
  const fx = fixture(FOLD_OPTIONS, hook);
  try {
    seedOrders(fx.engine);
    fx.service.learn('acme', { sourceId: 'site-a', tables: ['orders'] });
    await settle();
    const first = fx.service.listCandidates('acme').candidates[0]!;
    const firstDetail = fx.service.getCandidate('acme', first.candidateId);

    hook.error = new NovaError('E_PRECONDITION_FAILED', 'stale version');
    assertThrowsCode(
      () => fx.service.review('acme', 'alice', first.candidateId, { decision: 'approve' }),
      'E_HITL_ILLEGAL_TRANSITION',
      409,
    );
    hook.error = null;
    assert.equal(fx.service.getCandidate('acme', first.candidateId).state, 'IN_REVIEW');

    hook.error = new NovaError('E_CONDITIONAL_CHECK_FAILED', 'condition failed');
    assertThrowsCode(
      () =>
        fx.service.review('acme', 'alice', first.candidateId, {
          decision: 'edit',
          editedAxioms: [firstDetail.axioms[0]!],
        }),
      'E_HITL_ILLEGAL_TRANSITION',
      409,
    );
    hook.error = null;
    assert.equal(fx.service.getCandidate('acme', first.candidateId).state, 'IN_REVIEW');

    hook.error = new NovaError('E_INTERNAL', 'storage down');
    assertThrowsCode(
      () => fx.service.review('acme', 'alice', first.candidateId, { decision: 'approve' }),
      'E_INTERNAL',
      500,
    );
    hook.error = new Error('plain storage failure');
    assert.throws(
      () => fx.service.review('acme', 'alice', first.candidateId, { decision: 'approve' }),
      { message: 'plain storage failure' },
    );
    hook.error = null;
    assert.equal(fx.service.getCandidate('acme', first.candidateId).state, 'IN_REVIEW');
  } finally {
    fx.close();
  }
});

test('a learning completion failure marks the job FAILED and later jobs still succeed', async () => {
  const hook: EngineHook = {
    error: null,
    methods: ['putItem'],
    match: (args) => args[0] === 'novadb_learning_candidates',
  };
  const fx = fixture(FOLD_OPTIONS, hook);
  try {
    seedOrders(fx.engine);
    hook.error = new Error('disk full');
    const started = fx.service.learn('acme', { sourceId: 'site-a', tables: ['orders'] });
    assert.equal(started.job.state, 'RUNNING');
    await settle();
    const failed = fx.service.getJob('acme', started.job.jobId);
    assert.equal(failed.state, 'FAILED');
    assert.deepEqual(failed.error, { code: 'E_INTERNAL', detail: 'Internal error' });
    assert.deepEqual(failed.result, {});

    hook.error = new NovaError('E_PRECONDITION_FAILED', 'candidate collision');
    const retried = fx.service.learn('acme', { sourceId: 'site-a', tables: ['orders'] });
    await settle();
    const named = fx.service.getJob('acme', retried.job.jobId);
    assert.equal(named.state, 'FAILED');
    assert.deepEqual(named.error, { code: 'E_PRECONDITION_FAILED', detail: 'candidate collision' });

    hook.error = null;
    const third = fx.service.learn('acme', { sourceId: 'site-a', tables: ['orders'] });
    await settle();
    const succeeded = fx.service.getJob('acme', third.job.jobId);
    assert.equal(succeeded.state, 'SUCCEEDED');
    assert.equal(fx.service.listCandidates('acme').candidates.length, 1);

    hook.match = () => true;
    hook.error = new Error('storage down');
    const unpersisted = fx.service.learn('acme', { sourceId: 'site-a', tables: ['orders'] });
    await settle();
    const stuck = fx.service.getJob('acme', unpersisted.job.jobId);
    assert.equal(stuck.state, 'RUNNING');
    assert.deepEqual(stuck.result, {});
    hook.error = null;
    delete hook.match;
    const recovered = fx.service.learn('acme', { sourceId: 'site-a', tables: ['orders'] });
    await settle();
    assert.equal(fx.service.getJob('acme', recovered.job.jobId).state, 'SUCCEEDED');
    assert.equal(fx.service.listCandidates('acme').candidates.length, 2);
  } finally {
    fx.close();
  }
});

test('control-plane jobs, models and idempotency claims survive engine restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-learning-restart-'));
  let engine: Engine | null = Engine.open({ dataDir: dir, fsync: false, limits: LIMITS });
  try {
    seedOrders(engine);
    const first = new OntologyLearningService(engine, options(FOLD_OPTIONS));
    const learnBody = { sourceId: 'site-a', tables: ['orders'], texts: ['Credit limit glossary'] };
    const started = first.learn('acme', learnBody, 'restart-learn');
    assert.equal(started.duplicate, false);
    assert.equal(started.job.jobId, 'job-learn-1');
    await settle();
    const finished = first.getJob('acme', 'job-learn-1');
    assert.equal(finished.state, 'SUCCEEDED');
    const candidateId = String(finished.result.candidateId);
    first.review('acme', 'alice', candidateId, { decision: 'approve' });
    const groundBody = { ontologyRef: candidateId, connectorId: 'site-a' };
    const grounded = first.ground('acme', groundBody, 'restart-ground');
    assert.equal(grounded.duplicate, false);
    assert.equal(grounded.job.jobId, 'job-ground-1');
    await settle();
    assert.equal(first.getJob('acme', 'job-ground-1').state, 'SUCCEEDED');
    engine.close();
    engine = Engine.open({ dataDir: dir, fsync: false, limits: LIMITS });

    const second = new OntologyLearningService(engine, options(FOLD_OPTIONS));
    assert.deepEqual(second.getJob('acme', 'job-learn-1'), finished);
    const replayedLearn = second.learn('acme', learnBody, 'restart-learn');
    assert.equal(replayedLearn.duplicate, true);
    assert.equal(replayedLearn.job.jobId, 'job-learn-1');
    assertThrowsCode(
      () => second.learn('acme', { sourceId: 'site-a', tables: ['customers'], texts: ['Credit limit glossary'] }, 'restart-learn'),
      'E_IDEMPOTENCY_CONFLICT',
      409,
    );
    const replayedGround = second.ground('acme', groundBody, 'restart-ground');
    assert.equal(replayedGround.duplicate, true);
    assert.equal(replayedGround.job.jobId, 'job-ground-1');
    assertThrowsCode(
      () => second.ground('acme', { ...groundBody, model: 'other_model' }, 'restart-ground'),
      'E_IDEMPOTENCY_CONFLICT',
      409,
    );
    const next = second.learn('acme', { sourceId: 'site-b', tables: ['customers'] });
    assert.equal(next.job.jobId, 'job-learn-2');
    await settle();
    assert.equal(second.getJob('acme', 'job-learn-2').state, 'SUCCEEDED');
    assert.equal(second.listCandidates('acme').candidates.length, 2);
    assert.equal(second.getCandidate('acme', candidateId).state, 'APPROVED');
    assert.equal(
      engine.getItem(GROUNDING_MODEL_TABLE, { partitionKey: candidateId }, 'acme') !== null,
      true,
    );
    assertThrowsCode(() => second.getJob('beta', 'job-learn-1'), 'E_NOT_FOUND', 404);
  } finally {
    engine?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('control-plane contention is bounded and idempotency races replay or conflict', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-learning-race-'));
  const real = Engine.open({ dataDir: dir, fsync: false, limits: LIMITS });
  try {
    seedOrders(real);
    const hook: EngineHook = { error: null, methods: ['batchWrite'] };
    const service = new OntologyLearningService(guardedEngine(real, hook), options(FOLD_OPTIONS));
    const body = { sourceId: 'site-a', tables: ['orders'] };

    hook.error = new NovaError('E_CONDITIONAL_CHECK_FAILED', 'busy');
    assertThrowsCode(() => service.learn('acme', body), 'E_ONTOLOGY_JOB_CONTENTION', 409);
    assertThrowsCode(() => service.learn('acme', body, 'contended-key'), 'E_ONTOLOGY_JOB_CONTENTION', 409);
    hook.error = new Error('disk down');
    assert.throws(() => service.learn('acme', body), { message: 'disk down' });
    hook.error = null;

    let trips = 0;
    hook.sideEffect = (_method, args) => {
      if (trips > 0) return;
      trips += 1;
      real.batchWrite(args[0] as string, args[1] as BatchWriteInput, undefined, 'acme');
    };
    hook.error = new NovaError('E_CONDITIONAL_CHECK_FAILED', 'lost race');
    const claimed = service.learn('acme', body, 'race-key');
    assert.equal(claimed.duplicate, true);
    assert.equal(claimed.job.jobId, 'job-learn-1');
    assert.equal(service.getJob('acme', 'job-learn-1').state, 'RUNNING');

    hook.sideEffect = (_method, args) => {
      const input = args[1] as BatchWriteInput;
      const forged: BatchWriteInput = {
        ...input,
        mutations: input.mutations.map((mutation) =>
          mutation.op === 'PUT' && mutation.key.partitionKey.startsWith('idem:')
            ? {
                ...mutation,
                value: {
                  ...(mutation.value as Record<string, unknown>),
                  digest: 'forged',
                } as never,
              }
            : mutation,
        ),
      };
      real.batchWrite(args[0] as string, forged, undefined, 'acme');
    };
    assertThrowsCode(
      () => service.learn('acme', body, 'race-conflict'),
      'E_IDEMPOTENCY_CONFLICT',
      409,
    );
    hook.error = null;
    delete hook.sideEffect;

    const first = service.learn('acme', body, 'dangling-key');
    await settle();
    assert.equal(service.getJob('acme', first.job.jobId).state, 'SUCCEEDED');
    real.batchWrite(
      'novadb_ontology_control',
      { mutations: [{ op: 'DELETE', key: { partitionKey: `job:${first.job.jobId}` } }] },
      undefined,
      'acme',
    );
    assertThrowsCode(() => service.learn('acme', body, 'dangling-key'), 'E_INTERNAL', 500);
  } finally {
    real.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

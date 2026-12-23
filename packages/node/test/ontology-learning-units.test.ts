import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NovaError } from '../src/errors.ts';
import {
  candidateDetail,
  candidateDigest,
  candidateIdFor,
  candidateInterruptId,
  candidateStreamEvents,
  candidateSummary,
  collectFields,
  collectStrings,
  composeCandidate,
  composeGroundingDocument,
  createCandidateRecord,
  decideReview,
  extractTermAxioms,
  formatAgUiStream,
  formatCandidateStream,
  groundingLocation,
  learningIri,
  learningRunId,
  parseAxioms,
  parseGroundRequest,
  parseLearnRequest,
  parseResumeRequest,
  parseReviewRequest,
  resumeStreamEvents,
  tokeniseSurface,
  type CandidateRecord,
  type LearningAxiom,
  type ReviewRequest,
} from '../src/ontology/learning/index.ts';

function expectCode(error: unknown, code: string, status?: number): void {
  assert.ok(error instanceof NovaError, `expected NovaError, got ${String(error)}`);
  assert.equal(error.code, code);
  if (status !== undefined) assert.equal(error.status, status);
}

function expectBad(run: () => unknown, pattern?: RegExp): void {
  assert.throws(run, (error: unknown) => {
    expectCode(error, 'E_ONTOLOGY_BAD_QUERY', 422);
    if (pattern !== undefined) {
      assert.match((error as NovaError).message, pattern);
    }
    return true;
  });
}

const CLASS_AXIOM: LearningAxiom = {
  kind: 'class',
  iri: 'urn:novadb:learn:s:class:orders',
  label: 'orders',
  provenance: { sourceId: 's', table: 'orders', count: 2 },
};

const PROPERTY_AXIOM: LearningAxiom = {
  kind: 'property',
  iri: 'urn:novadb:learn:s:property:orders:id',
  label: 'id',
  provenance: { sourceId: 's', table: 'orders', field: 'id', count: 2 },
};

const TERM_AXIOM: LearningAxiom = {
  kind: 'term',
  iri: 'urn:novadb:learn:s:term:credit-limit',
  label: 'credit limit',
  provenance: { sourceId: 's', tables: ['orders'], count: 3 },
};

const AI_CHAT_KEYS: readonly string[] = ['kind', 'iri', 'label', 'provenance'];

test('surface tokenisation, JSON string/field collection and learning IRI encoding', () => {
  assert.deepEqual(tokeniseSurface('Credit-LIMIT, 100% ok!'), ['credit', 'limit', '100', 'ok']);
  assert.deepEqual(tokeniseSurface('---'), []);
  assert.deepEqual(
    collectStrings({ b: 'two', a: ['one', { c: 'three' }, 4, null, 'four'] }),
    ['one', 'three', 'four', 'two'],
  );
  assert.deepEqual(collectStrings('direct'), ['direct']);
  assert.deepEqual(collectStrings(42), []);
  assert.deepEqual(collectFields({ b: 1, a: 2 }), ['a', 'b']);
  assert.deepEqual(collectFields('x'), []);
  assert.deepEqual(collectFields(null), []);
  assert.deepEqual(collectFields(['a']), []);
  assert.equal(learningIri('site a', 'class', ['orders']), 'urn:novadb:learn:site%20a:class:orders');
  assert.equal(
    learningIri('site-a', 'property', ['orders', 'a/b']),
    'urn:novadb:learn:site-a:property:orders:a%2Fb',
  );
});

test('parseLearnRequest accepts documented shapes and rejects malformed bodies', () => {
  const defaults = parseLearnRequest({ tables: ['orders'] }, { maxRepair: 1 });
  assert.deepEqual(defaults, {
    sourceId: 'default',
    tables: ['orders'],
    texts: [],
    mode: 'propose-and-ground',
    maxRepair: 1,
    maxCandidates: 50,
    reasoning: { enabled: false, effort: null },
  });
  const full = parseLearnRequest(
    {
      sourceId: 'site-a',
      tables: ['orders', 'customers', 'orders'],
      texts: ['glossary'],
      mode: 'propose-and-ground',
      maxRepair: 2,
      maxCandidates: 10,
      reasoning: { enabled: true, effort: 'high' },
    },
    { maxRepair: 0 },
  );
  assert.deepEqual(full, {
    sourceId: 'site-a',
    tables: ['orders', 'customers'],
    texts: ['glossary'],
    mode: 'propose-and-ground',
    maxRepair: 2,
    maxCandidates: 10,
    reasoning: { enabled: true, effort: 'high' },
  });
  assert.deepEqual(
    parseLearnRequest({ tables: ['orders'], reasoning: { enabled: true } }, { maxRepair: 0 }).reasoning,
    { enabled: true, effort: null },
  );
  assert.deepEqual(
    parseLearnRequest({ tables: ['orders'], reasoning: {} }, { maxRepair: 0 }).reasoning,
    { enabled: false, effort: null },
  );
  expectBad(() => parseLearnRequest(null, { maxRepair: 0 }), /body must be an object/);
  expectBad(() => parseLearnRequest([], { maxRepair: 0 }), /body must be an object/);
  expectBad(() => parseLearnRequest({ tables: ['orders'], extra: true }, { maxRepair: 0 }), /body.extra/);
  expectBad(() => parseLearnRequest({ tables: ['orders'], sourceId: '' }, { maxRepair: 0 }), /body.sourceId/);
  expectBad(() => parseLearnRequest({ tables: ['orders'], sourceId: 3 }, { maxRepair: 0 }), /body.sourceId/);
  expectBad(() => parseLearnRequest({}, { maxRepair: 0 }), /body.tables/);
  expectBad(() => parseLearnRequest({ tables: 'orders' }, { maxRepair: 0 }), /body.tables/);
  expectBad(() => parseLearnRequest({ tables: [] }, { maxRepair: 0 }), /body.tables/);
  expectBad(() => parseLearnRequest({ tables: ['orders', ''] }, { maxRepair: 0 }), /body.tables\[1\]/);
  expectBad(() => parseLearnRequest({ tables: ['orders'], texts: 'x' }, { maxRepair: 0 }), /body.texts/);
  expectBad(() => parseLearnRequest({ tables: ['orders'], texts: ['ok', 2] }, { maxRepair: 0 }), /body.texts\[1\]/);
  expectBad(() => parseLearnRequest({ tables: ['orders'], mode: 'other' }, { maxRepair: 0 }), /body.mode/);
  expectBad(() => parseLearnRequest({ tables: ['orders'], maxRepair: -1 }, { maxRepair: 0 }), /body.maxRepair/);
  expectBad(() => parseLearnRequest({ tables: ['orders'], maxRepair: 1.5 }, { maxRepair: 0 }), /body.maxRepair/);
  expectBad(() => parseLearnRequest({ tables: ['orders'], maxRepair: 17 }, { maxRepair: 0 }), /body.maxRepair/);
  expectBad(() => parseLearnRequest({ tables: ['orders'], maxCandidates: 0 }, { maxRepair: 0 }), /body.maxCandidates/);
  expectBad(() => parseLearnRequest({ tables: ['orders'], maxCandidates: 1001 }, { maxRepair: 0 }), /body.maxCandidates/);
  expectBad(() => parseLearnRequest({ tables: ['orders'], maxCandidates: '5' }, { maxRepair: 0 }), /body.maxCandidates/);
  expectBad(() => parseLearnRequest({ tables: ['orders'], reasoning: 'yes' }, { maxRepair: 0 }), /body.reasoning/);
  expectBad(() => parseLearnRequest({ tables: ['orders'], reasoning: { x: 1 } }, { maxRepair: 0 }), /body.reasoning.x/);
  expectBad(
    () => parseLearnRequest({ tables: ['orders'], reasoning: { enabled: 'yes' } }, { maxRepair: 0 }),
    /body.reasoning.enabled/,
  );
  expectBad(
    () => parseLearnRequest({ tables: ['orders'], reasoning: { effort: '' } }, { maxRepair: 0 }),
    /body.reasoning.effort/,
  );
});

test('parseAxioms and parseReviewRequest validate closed axiom and decision shapes', () => {
  const axioms = parseAxioms([CLASS_AXIOM, PROPERTY_AXIOM, TERM_AXIOM], 'body.editedAxioms');
  assert.equal(axioms.length, 3);
  const fullProvenance = parseAxioms(
    [
      {
        kind: 'term',
        iri: 'urn:x:full',
        label: 'full',
        provenance: { sourceId: 's', table: 't', field: 'f', tables: ['t', 'u'], count: 2 },
      },
    ],
    'body.editedAxioms',
  );
  assert.deepEqual(fullProvenance[0]?.provenance, {
    sourceId: 's',
    table: 't',
    field: 'f',
    tables: ['t', 'u'],
    count: 2,
  });
  expectBad(() => parseAxioms('x', 'list'), /list must be a non-empty array/);
  expectBad(() => parseAxioms([], 'list'), /list must be a non-empty array/);
  expectBad(() => parseAxioms([null], 'list'), /list\[0\] must be an object/);
  expectBad(
    () => parseAxioms([{ ...CLASS_AXIOM, extra: true }], 'list'),
    /list\[0\].extra/,
  );
  expectBad(() => parseAxioms([{ ...CLASS_AXIOM, kind: 'entity' }], 'list'), /list\[0\].kind/);
  expectBad(() => parseAxioms([{ ...CLASS_AXIOM, iri: '' }], 'list'), /list\[0\].iri/);
  expectBad(() => parseAxioms([{ ...CLASS_AXIOM, label: 1 }], 'list'), /list\[0\].label/);
  expectBad(() => parseAxioms([{ ...CLASS_AXIOM, provenance: 'x' }], 'list'), /provenance/);
  expectBad(
    () => parseAxioms([{ ...CLASS_AXIOM, provenance: { sourceId: 's', extra: 1 } }], 'list'),
    /provenance.extra/,
  );
  expectBad(
    () => parseAxioms([{ ...CLASS_AXIOM, provenance: { sourceId: '' } }], 'list'),
    /provenance.sourceId/,
  );
  expectBad(
    () => parseAxioms([{ ...CLASS_AXIOM, provenance: { sourceId: 's', table: '' } }], 'list'),
    /provenance.table/,
  );
  expectBad(
    () => parseAxioms([{ ...CLASS_AXIOM, provenance: { sourceId: 's', field: 'f' } }], 'list'),
    /provenance.field requires/,
  );
  expectBad(
    () => parseAxioms([{ ...CLASS_AXIOM, provenance: { sourceId: 's', tables: 'x' } }], 'list'),
    /provenance.tables/,
  );
  expectBad(
    () => parseAxioms([{ ...CLASS_AXIOM, provenance: { sourceId: 's', tables: [] } }], 'list'),
    /provenance.tables/,
  );
  expectBad(
    () => parseAxioms([{ ...CLASS_AXIOM, provenance: { sourceId: 's', tables: [''] } }], 'list'),
    /provenance.tables\[0\]/,
  );
  expectBad(
    () => parseAxioms([{ ...CLASS_AXIOM, provenance: { sourceId: 's', count: -1 } }], 'list'),
    /provenance.count/,
  );
  expectBad(
    () => parseAxioms([{ ...CLASS_AXIOM, provenance: { sourceId: 's', count: 1.5 } }], 'list'),
    /provenance.count/,
  );
  assert.throws(
    () => parseAxioms([CLASS_AXIOM, { ...CLASS_AXIOM, label: 'again' }], 'list'),
    (error: unknown) => {
      expectCode(error, 'E_LEARNING_DUPLICATE_ENTITY', 409);
      return true;
    },
  );
  assert.deepEqual(Object.keys(CLASS_AXIOM).sort(), [...AI_CHAT_KEYS].sort());

  const approve = parseReviewRequest({ decision: 'approve' }, 'alice');
  assert.deepEqual(approve, { actor: 'alice', decision: 'approve', note: null, editedAxioms: null });
  const reject = parseReviewRequest(
    { decision: 'reject', actor: 'bob', note: 'wrong mapping' },
    'alice',
  );
  assert.deepEqual(reject, { actor: 'bob', decision: 'reject', note: 'wrong mapping', editedAxioms: null });
  const edit = parseReviewRequest(
    { decision: 'edit', editedAxioms: [CLASS_AXIOM], note: 'narrowed' },
    'alice',
  );
  assert.equal(edit.decision, 'edit');
  assert.deepEqual(edit.editedAxioms, [CLASS_AXIOM]);
  expectBad(() => parseReviewRequest('x', 'alice'), /body must be an object/);
  expectBad(() => parseReviewRequest({ decision: 'approve', x: 1 }, 'alice'), /body.x/);
  expectBad(() => parseReviewRequest({}, 'alice'), /body.decision/);
  expectBad(() => parseReviewRequest({ decision: 'approve!' }, 'alice'), /body.decision/);
  expectBad(() => parseReviewRequest({ decision: 'approve', actor: '' }, 'alice'), /body.actor/);
  expectBad(() => parseReviewRequest({ decision: 'approve', actor: 5 }, 'alice'), /body.actor/);
  expectBad(() => parseReviewRequest({ decision: 'approve' }, ''), /body.actor/);
  expectBad(() => parseReviewRequest({ decision: 'approve', note: 5 }, 'alice'), /body.note/);
  expectBad(
    () => parseReviewRequest({ decision: 'edit' }, 'alice'),
    /body.editedAxioms is required/,
  );
  expectBad(
    () => parseReviewRequest({ decision: 'approve', editedAxioms: [CLASS_AXIOM] }, 'alice'),
    /only accepted for decision edit/,
  );
  expectBad(
    () => parseReviewRequest({ decision: 'reject', editedAxioms: [CLASS_AXIOM] }, 'alice'),
    /only accepted for decision edit/,
  );
});

test('composeCandidate folds schema axioms and ranked terms deterministically', () => {
  const input = {
    sourceId: 'site-a',
    requestedTables: ['orders', 'missing', 'orders'],
    tables: [
      {
        name: 'orders',
        rowCount: 2,
        fields: ['id', 'amount', 'id'],
        texts: ['Credit limit applies', 'credit limit review'],
      },
    ],
    literalTexts: ['credit limit terms'],
    options: { stopwords: ['applies'], minCount: 1, maxWords: 3, minCohesion: 0.5, limit: 10 },
  };
  const first = composeCandidate(input);
  const second = composeCandidate(input);
  assert.deepEqual(first, second);
  assert.equal(first.coverage, 0.5);
  assert.deepEqual(first.missingTables, ['missing']);
  const labels = first.axioms.map((axiom) => [axiom.kind, axiom.label]);
  assert.deepEqual(labels, [
    ['class', 'orders'],
    ['property', 'amount'],
    ['property', 'id'],
    ['term', 'credit limit'],
    ['term', 'credit limit review'],
    ['term', 'credit limit terms'],
  ]);
  assert.deepEqual(first.axioms[0]?.provenance, { sourceId: 'site-a', table: 'orders', count: 2 });
  assert.deepEqual(first.axioms[2]?.provenance, {
    sourceId: 'site-a',
    table: 'orders',
    field: 'id',
    count: 2,
  });
  assert.deepEqual(first.axioms[3]?.provenance, {
    sourceId: 'site-a',
    tables: ['orders'],
    count: 3,
  });
  assert.equal(first.axioms[3]?.iri, 'urn:novadb:learn:site-a:term:credit-limit');

  const empty = composeCandidate({
    sourceId: 's',
    requestedTables: [],
    tables: [],
    literalTexts: [],
    options: { stopwords: [], minCount: 1, maxWords: 1, minCohesion: 0, limit: 1 },
  });
  assert.deepEqual(empty, { axioms: [], coverage: 0, missingTables: [] });

  const truncated = composeCandidate({
    ...input,
    options: { ...input.options, maxWords: 2, limit: 2 },
  });
  assert.deepEqual(
    truncated.axioms.filter((axiom) => axiom.kind === 'term').map((axiom) => axiom.label),
    ['credit limit', 'limit review'],
  );

  const withoutText = composeCandidate({
    sourceId: 's',
    requestedTables: ['z', 'a', 't'],
    tables: [
      { name: 'z', rowCount: 0, fields: [], texts: [] },
      { name: 'a', rowCount: 1, fields: ['f'], texts: [] },
      { name: 'stray', rowCount: 9, fields: ['ignored'], texts: ['ignored'] },
    ],
    literalTexts: [],
    options: { stopwords: [], minCount: 1, maxWords: 1, minCohesion: 0.5, limit: 0 },
  });
  assert.equal(withoutText.coverage, 0.6667);
  assert.deepEqual(withoutText.missingTables, ['t']);
  assert.deepEqual(
    withoutText.axioms.map((axiom) => [axiom.kind, axiom.label]),
    [
      ['class', 'a'],
      ['class', 'z'],
      ['property', 'f'],
    ],
  );
});

test('extractTermAxioms enforces stopwords, minCount, cohesion and folding', () => {
  const base = { sourceId: 's', stopwords: [], minCount: 1, maxWords: 2, minCohesion: 0.5, limit: 10 };
  const cohesion = extractTermAxioms(
    [
      { table: 't', text: 'alpha' },
      { table: 't', text: 'alpha' },
      { table: 't', text: 'beta' },
      { table: 't', text: 'alpha beta' },
    ],
    { ...base, minCohesion: 0.6 },
  );
  assert.deepEqual(
    cohesion.map((axiom) => axiom.label),
    ['alpha', 'beta'],
  );
  const boundary = extractTermAxioms(
    [
      { table: 't', text: 'alpha' },
      { table: 't', text: 'alpha' },
      { table: 't', text: 'beta' },
      { table: 't', text: 'alpha beta' },
    ],
    base,
  );
  assert.deepEqual(
    boundary.map((axiom) => axiom.label),
    ['alpha', 'beta', 'alpha beta'],
  );
  const loose = extractTermAxioms(
    [{ table: null, text: 'alpha beta' }, { table: null, text: 'alpha alpha' }],
    { ...base, minCohesion: 0.3 },
  );
  assert.deepEqual(
    loose.map((axiom) => axiom.label),
    ['alpha', 'alpha alpha', 'alpha beta'],
  );
  assert.deepEqual(loose[2]?.provenance, { sourceId: 's', tables: [], count: 1 });
  const stop = extractTermAxioms(
    [{ table: 't', text: 'Alpha beta' }],
    { ...base, stopwords: ['ALPHA'], minCount: 1 },
  );
  assert.deepEqual(stop.map((axiom) => axiom.label), ['beta']);
  const minCount = extractTermAxioms(
    [
      { table: 't', text: 'once' },
      { table: 't', text: 'twice twice' },
    ],
    { ...base, minCount: 2, maxWords: 1 },
  );
  assert.deepEqual(minCount.map((axiom) => axiom.label), ['twice']);
  assert.deepEqual(minCount[0]?.provenance, { sourceId: 's', tables: ['t'], count: 2 });
  const folded = extractTermAxioms(
    [
      { table: 't', text: 'a b c' },
      { table: 't', text: 'x y' },
    ],
    { sourceId: 's', stopwords: [], minCount: 1, maxWords: 3, minCohesion: 0, limit: 10 },
  );
  assert.deepEqual(
    folded.map((axiom) => axiom.label),
    ['a b c', 'x y'],
  );
});

test('candidate records derive digests, ids, summaries and review transitions', () => {
  const record = createCandidateRecord({
    tenant: 'default',
    ordinal: 1,
    sourceId: 'site-a',
    axioms: [CLASS_AXIOM, PROPERTY_AXIOM],
    coverage: 1,
    missingTables: [],
  });
  assert.match(record.candidateId, /^cand-[0-9a-f]{12}$/);
  assert.equal(record.state, 'IN_REVIEW');
  assert.equal(record.provisional, true);
  assert.equal(record.ordinal, 1);
  assert.equal(record.axiomCount, 2);
  assert.equal(record.digest, candidateDigest('site-a', [CLASS_AXIOM, PROPERTY_AXIOM]));
  assert.match(record.digest, /^sha256:[0-9a-f]{64}$/);
  assert.notEqual(record.digest, candidateDigest('site-b', [CLASS_AXIOM, PROPERTY_AXIOM]));
  assert.notEqual(record.digest, candidateDigest('site-a', [PROPERTY_AXIOM]));
  assert.equal(candidateIdFor('default', record.digest, 1), record.candidateId);
  assert.notEqual(candidateIdFor('other', record.digest, 1), record.candidateId);
  assert.notEqual(candidateIdFor('default', record.digest, 2), record.candidateId);
  assert.deepEqual(record.stats, {
    llmCalls: 0,
    repairs: 0,
    judgeRejections: 0,
    fallbackToDirectMapping: 0,
  });
  assert.deepEqual(candidateSummary(record), {
    candidateId: record.candidateId,
    sourceId: 'site-a',
    state: 'IN_REVIEW',
    coverage: 1,
    provisional: true,
    digest: record.digest,
    axiomCount: 2,
  });
  assert.deepEqual(candidateDetail(record), {
    candidateId: record.candidateId,
    sourceId: 'site-a',
    state: 'IN_REVIEW',
    coverage: 1,
    provisional: true,
    digest: record.digest,
    axiomCount: 2,
    axioms: [CLASS_AXIOM, PROPERTY_AXIOM],
    stats: record.stats,
    missingTables: [],
  });

  const approveRequest: ReviewRequest = {
    actor: 'alice',
    decision: 'approve',
    note: null,
    editedAxioms: null,
  };
  const approved = decideReview(record, approveRequest, {
    tenant: 'default',
    approvedCount: 0,
    nextOrdinal: 2,
  });
  assert.deepEqual(approved.result, {
    candidateId: record.candidateId,
    state: 'APPROVED',
    epoch: 1,
    digest: record.digest,
  });
  assert.equal(approved.writes.length, 1);
  assert.equal(approved.writes[0]?.state, 'APPROVED');
  assert.equal(approved.writes[0]?.provisional, false);

  const rejected = decideReview(
    record,
    { actor: 'bob', decision: 'reject', note: 'nope', editedAxioms: null },
    { tenant: 'default', approvedCount: 3, nextOrdinal: 2 },
  );
  assert.deepEqual(rejected.result, {
    candidateId: record.candidateId,
    state: 'REJECTED',
    epoch: 3,
    digest: record.digest,
  });
  assert.equal(rejected.writes[0]?.state, 'REJECTED');
  assert.equal(rejected.writes[0]?.provisional, true);

  const edited = decideReview(
    record,
    { actor: 'carol', decision: 'edit', note: 'split', editedAxioms: [TERM_AXIOM] },
    { tenant: 'default', approvedCount: 2, nextOrdinal: 4 },
  );
  assert.equal(edited.result.state, 'IN_REVIEW');
  assert.equal(edited.result.epoch, 2);
  assert.equal(edited.result.digest, candidateDigest('site-a', [TERM_AXIOM]));
  assert.notEqual(edited.result.candidateId, record.candidateId);
  assert.equal(edited.writes.length, 2);
  const created = edited.writes[0]!;
  const superseded = edited.writes[1]!;
  assert.equal(created.state, 'IN_REVIEW');
  assert.equal(created.ordinal, 4);
  assert.equal(created.candidateId, edited.result.candidateId);
  assert.deepEqual(created.axioms, [TERM_AXIOM]);
  assert.equal(created.coverage, record.coverage);
  assert.deepEqual(created.missingTables, record.missingTables);
  assert.deepEqual(created.stats, record.stats);
  assert.equal(superseded.candidateId, record.candidateId);
  assert.equal(superseded.state, 'SUPERSEDED');

  for (const state of ['APPROVED', 'REJECTED', 'SUPERSEDED'] as const) {
    const terminal: CandidateRecord = { ...record, state };
    for (const decision of ['approve', 'reject', 'edit'] as const) {
      const request: ReviewRequest =
        decision === 'edit'
          ? { actor: 'alice', decision, note: null, editedAxioms: [TERM_AXIOM] }
          : { actor: 'alice', decision, note: null, editedAxioms: null };
      assert.throws(
        () => decideReview(terminal, request, { tenant: 'default', approvedCount: 0, nextOrdinal: 2 }),
        (error: unknown) => {
          expectCode(error, 'E_HITL_ILLEGAL_TRANSITION', 409);
          return true;
        },
      );
    }
  }
});

test('candidateStreamEvents emit the documented AG-UI sequence and SSE frames', () => {
  const record = createCandidateRecord({
    tenant: 'default',
    ordinal: 1,
    sourceId: 'site-a',
    axioms: [
      { ...CLASS_AXIOM, label: 'orders', iri: 'urn:x:class:orders', provenance: { sourceId: 's', table: 'orders' } },
      { ...CLASS_AXIOM, label: 'customers', iri: 'urn:x:class:customers', provenance: { sourceId: 's', table: 'customers' } },
      { ...CLASS_AXIOM, label: 'orders', iri: 'urn:x:class:orders-2', provenance: { sourceId: 's', table: 'orders' } },
    ],
    coverage: 1,
    missingTables: [],
  });
  const events = candidateStreamEvents(record);
  assert.deepEqual(
    events.map((event) => [event.seq, event.type, event.stepName, event.name]),
    [
      [1, 'RUN_STARTED', undefined, undefined],
      [2, 'STEP_STARTED', 'learning', undefined],
      [3, 'TOOL_CALL_START', undefined, 'connector.pull'],
      [4, 'TOOL_CALL_END', undefined, 'connector.pull'],
      [5, 'TOOL_CALL_START', undefined, 'connector.pull'],
      [6, 'TOOL_CALL_END', undefined, 'connector.pull'],
      [7, 'STEP_FINISHED', 'learning', undefined],
      [8, 'STATE_SNAPSHOT', undefined, undefined],
      [9, 'CUSTOM', undefined, 'on_interrupt'],
    ],
  );
  for (const event of events) {
    assert.equal(event.threadId, record.candidateId);
    assert.equal(event.runId, `learn-${record.candidateId}`);
  }
  assert.deepEqual(events[2]?.value, { table: 'customers', sourceId: 'site-a' });
  assert.deepEqual(events[3]?.value, { table: 'customers' });
  assert.deepEqual(events[4]?.value, { table: 'orders', sourceId: 'site-a' });
  assert.deepEqual(events[7]?.snapshot, {
    candidateId: record.candidateId,
    sourceId: 'site-a',
    state: 'IN_REVIEW',
    coverage: 1,
    digest: record.digest,
    axiomCount: 3,
  });
  assert.deepEqual(events[8]?.value, {
    candidateId: record.candidateId,
    state: 'IN_REVIEW',
    runId: `learn-${record.candidateId}`,
    interruptId: `int-${record.candidateId}`,
    decision: 'review',
  });
  const stream = formatCandidateStream(events);
  const frames = stream.split('\n\n').filter((frame) => frame.length > 0);
  assert.equal(frames.length, events.length);
  frames.forEach((frame, index) => {
    const lines = frame.split('\n');
    assert.equal(lines.length, 3);
    const event = events[index]!;
    assert.equal(lines[0], `id: ${event.seq}`);
    assert.equal(lines[1], `event: ${event.type}`);
    assert.equal(lines[2], `data: ${JSON.stringify(event)}`);
  });

  const textOnly = createCandidateRecord({
    tenant: 'default',
    ordinal: 2,
    sourceId: 's',
    axioms: [TERM_AXIOM],
    coverage: 1,
    missingTables: [],
  });
  assert.deepEqual(
    candidateStreamEvents(textOnly).map((event) => event.type),
    ['RUN_STARTED', 'STEP_STARTED', 'STEP_FINISHED', 'STATE_SNAPSHOT', 'CUSTOM'],
  );
});

test('parseGroundRequest validates the closed grounding body and metrics', () => {
  assert.deepEqual(parseGroundRequest({ ontologyRef: 'cand-1', connectorId: 'conn' }), {
    ontologyRef: 'cand-1',
    connectorId: 'conn',
    model: 'cand-1',
    compiler: 'ossie',
    metrics: [],
  });
  assert.deepEqual(
    parseGroundRequest({
      ontologyRef: 'cand-1',
      connectorId: 'site a',
      model: 'sales_semantic',
      compiler: 'ossie',
      metrics: [
        { name: 'revenue', expression: 'SUM(orders.amount)', grain: ['orders'] },
        { name: 'count', expression: 'COUNT(*)' },
      ],
    }),
    {
      ontologyRef: 'cand-1',
      connectorId: 'site a',
      model: 'sales_semantic',
      compiler: 'ossie',
      metrics: [
        { name: 'revenue', expression: 'SUM(orders.amount)', grain: ['orders'] },
        { name: 'count', expression: 'COUNT(*)', grain: [] },
      ],
    },
  );
  expectBad(() => parseGroundRequest(null));
  expectBad(() => parseGroundRequest([]));
  expectBad(() => parseGroundRequest({ connectorId: 'c' }), /ontologyRef/);
  expectBad(() => parseGroundRequest({ ontologyRef: '', connectorId: 'c' }));
  expectBad(() => parseGroundRequest({ ontologyRef: 'cand-1' }), /connectorId/);
  expectBad(() => parseGroundRequest({ ontologyRef: 'cand-1', connectorId: 'c', extra: 1 }), /extra/);
  expectBad(() => parseGroundRequest({ ontologyRef: 'cand-1', connectorId: 'c', model: 5 }));
  expectBad(
    () => parseGroundRequest({ ontologyRef: 'cand-1', connectorId: 'c', compiler: 'dbt' }),
    /compiler/,
  );
  expectBad(() => parseGroundRequest({ ontologyRef: 'cand-1', connectorId: 'c', compiler: 7 }));
  expectBad(() => parseGroundRequest({ ontologyRef: 'cand-1', connectorId: 'c', metrics: {} }), /metrics/);
  expectBad(() => parseGroundRequest({ ontologyRef: 'cand-1', connectorId: 'c', metrics: [null] }));
  expectBad(() =>
    parseGroundRequest({
      ontologyRef: 'cand-1',
      connectorId: 'c',
      metrics: [{ name: 'm', expression: 'e', x: 1 }],
    }),
  );
  expectBad(
    () =>
      parseGroundRequest({
        ontologyRef: 'cand-1',
        connectorId: 'c',
        metrics: [
          { name: 'm', expression: 'e' },
          { name: 'm', expression: 'f' },
        ],
      }),
    /more than once/,
  );
  expectBad(() =>
    parseGroundRequest({
      ontologyRef: 'cand-1',
      connectorId: 'c',
      metrics: [{ name: 'm', expression: '' }],
    }),
  );
  expectBad(() =>
    parseGroundRequest({
      ontologyRef: 'cand-1',
      connectorId: 'c',
      metrics: [{ name: 'm', expression: 'e', grain: 'orders' }],
    }),
  );
  expectBad(() =>
    parseGroundRequest({
      ontologyRef: 'cand-1',
      connectorId: 'c',
      metrics: [{ name: 'm', expression: 'e', grain: [3] }],
    }),
  );
});

test('composeGroundingDocument infers columns, locations and vocabulary terms', () => {
  const axioms: LearningAxiom[] = [
    { kind: 'class', iri: 'urn:c:orders', label: 'orders', provenance: { sourceId: 's', table: 'orders' } },
    { kind: 'class', iri: 'urn:c:empty', label: 'empty', provenance: { sourceId: 's', table: 'empty' } },
    { kind: 'class', iri: 'urn:c:ghost', label: 'ghost', provenance: { sourceId: 's', table: 'ghost' } },
    {
      kind: 'property',
      iri: 'urn:p:amount',
      label: 'amount',
      provenance: { sourceId: 's', table: 'orders', field: 'amount' },
    },
    { kind: 'property', iri: 'urn:p:loose', label: 'loose', provenance: { sourceId: 's', table: 'orders' } },
    { kind: 'term', iri: 'urn:t:credit', label: 'credit limit', provenance: { sourceId: 's', tables: ['orders'] } },
  ];
  const doc = composeGroundingDocument({
    sourceId: 's',
    axioms,
    model: 'sales_semantic',
    connectorId: 'site a',
    tables: [
      {
        name: 'orders',
        primaryKey: ['id'],
        rows: [
          42,
          { id: 1, amount: 10.5, flag: true, tags: ['x'], meta: { a: 1 }, note: null },
          { id: 2, amount: 3, note: 'ok' },
        ],
      },
      { name: 'empty', primaryKey: ['id'], rows: [{}, 7] },
      { name: 'stray', primaryKey: ['id'], rows: [{ id: 9 }] },
    ],
    metrics: [{ name: 'revenue', expression: 'SUM(orders.amount)', grain: ['orders'] }],
  });
  assert.equal(doc.name, 'sales_semantic');
  assert.equal(doc.sourceId, 's');
  assert.deepEqual(doc.tables, [
    {
      name: 'orders',
      location: 'novadb://site%20a/orders',
      primaryKey: ['id'],
      columns: [
        { name: 'amount', type: 'number' },
        { name: 'flag', type: 'boolean' },
        { name: 'id', type: 'number' },
        { name: 'meta', type: 'object' },
        { name: 'note', type: 'null|string' },
        { name: 'tags', type: 'array' },
      ],
      foreignKeys: [],
    },
  ]);
  assert.deepEqual(doc.terms, [
    { iri: 'urn:c:orders', label: 'orders', synonyms: [], kind: 'class', table: null, column: null },
    { iri: 'urn:c:empty', label: 'empty', synonyms: [], kind: 'class', table: null, column: null },
    { iri: 'urn:c:ghost', label: 'ghost', synonyms: [], kind: 'class', table: null, column: null },
    { iri: 'urn:p:amount', label: 'amount', synonyms: [], kind: 'property', table: 'orders', column: 'amount' },
    { iri: 'urn:p:loose', label: 'loose', synonyms: [], kind: 'property', table: null, column: null },
    { iri: 'urn:t:credit', label: 'credit limit', synonyms: [], kind: 'class', table: null, column: null },
  ]);
  assert.deepEqual(doc.metrics, [{ name: 'revenue', expression: 'SUM(orders.amount)', grain: ['orders'] }]);
  assert.deepEqual(doc.entities, []);
  assert.equal(groundingLocation('site a', 'order lines'), 'novadb://site%20a/order%20lines');
});

test('parseResumeRequest layers interruptId over the review contract', () => {
  assert.deepEqual(parseResumeRequest({ interruptId: 'int-1', decision: 'approve' }, 'alice'), {
    interruptId: 'int-1',
    actor: 'alice',
    decision: 'approve',
    note: null,
    editedAxioms: null,
  });
  const edit = parseResumeRequest(
    { interruptId: 'int-1', decision: 'edit', actor: 'bob', note: 'n', editedAxioms: [CLASS_AXIOM] },
    'alice',
  );
  assert.equal(edit.decision, 'edit');
  assert.equal(edit.actor, 'bob');
  assert.equal(edit.note, 'n');
  if (edit.decision === 'edit') {
    assert.deepEqual(edit.editedAxioms, [CLASS_AXIOM]);
  }
  const reject = parseResumeRequest({ interruptId: 'int-1', decision: 'reject' }, 'alice');
  assert.equal(reject.decision, 'reject');
  expectBad(() => parseResumeRequest({ decision: 'approve' }, 'alice'), /interruptId/);
  expectBad(() => parseResumeRequest({ interruptId: 'int-1' }, 'alice'), /decision/);
  expectBad(() => parseResumeRequest({ interruptId: 'int-1', decision: 'edit' }, 'alice'), /editedAxioms/);
  expectBad(
    () => parseResumeRequest({ interruptId: 'int-1', decision: 'reject', editedAxioms: [CLASS_AXIOM] }, 'alice'),
    /editedAxioms/,
  );
  expectBad(
    () => parseResumeRequest({ interruptId: 'int-1', decision: 'approve', extra: true }, 'alice'),
    /extra/,
  );
});

test('resume stream events resolve the interrupt and carry the state delta', () => {
  const events = resumeStreamEvents('learn-cand-1', 'cand-1', 'int-cand-1', 'approve', {
    state: 'APPROVED',
    epoch: 2,
  });
  assert.deepEqual(
    events.map((event) => [event.seq, event.type, event.stepName, event.name]),
    [
      [1, 'RUN_STARTED', undefined, undefined],
      [2, 'CUSTOM', undefined, 'on_interrupt_resolved'],
      [3, 'STEP_STARTED', 'hitl', undefined],
      [4, 'STATE_DELTA', undefined, undefined],
      [5, 'STEP_FINISHED', 'hitl', undefined],
      [6, 'RUN_FINISHED', undefined, undefined],
    ],
  );
  for (const event of events) {
    assert.equal(event.threadId, 'cand-1');
    assert.equal(event.runId, 'learn-cand-1');
  }
  assert.deepEqual(events[1]?.value, { interruptId: 'int-cand-1', decision: 'approve' });
  assert.deepEqual(events[3]?.delta, [
    { op: 'replace', path: '/reviewState', value: 'APPROVED' },
    { op: 'replace', path: '/epoch', value: 2 },
  ]);
  const frames = formatAgUiStream(events)
    .split('\n\n')
    .filter((frame) => frame.length > 0);
  assert.equal(frames.length, 6);
  assert.equal(frames[0], `id: 1\nevent: RUN_STARTED\ndata: ${JSON.stringify(events[0])}`);
  assert.equal(learningRunId('cand-1'), 'learn-cand-1');
  assert.equal(candidateInterruptId('cand-1'), 'int-cand-1');
});

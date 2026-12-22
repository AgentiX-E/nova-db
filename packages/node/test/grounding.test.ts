import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  compileModel,
  declareIds,
  detectDrift,
  enumerateBridges,
  groundMentions,
  modelView,
  normalizeSurface,
  parseGroundingDocument,
  rebindDocument,
  resolveTerm,
  type GroundingDocument,
  type GroundingTableDefinition,
} from '../src/ontology/index.ts';
import { NovaError } from '../src/errors.ts';

function expectCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (error: unknown) => error instanceof NovaError && error.code === code);
}

const COLUMNS = [
  { name: 'id', type: 'text' },
  { name: 'segment', type: 'text' },
  { name: 'tier', type: 'text' },
];

function baseDocument(): Record<string, unknown> {
  return {
    name: 'sales_semantic',
    sourceId: 'site-a',
    tables: [
      {
        name: 'customers',
        location: 'file:///site-a/customers.csv',
        primaryKey: ['id'],
        columns: COLUMNS,
      },
      {
        name: 'orders',
        location: 'file:///site-a/orders.csv',
        primaryKey: ['id'],
        columns: [
          { name: 'id', type: 'text' },
          { name: 'customer_id', type: 'text' },
        ],
        foreignKeys: [{ columns: ['customer_id'], refTable: 'customers', refColumns: ['id'] }],
      },
    ],
    terms: [
      {
        iri: 'urn:novadb:onto:retail#customerSegment',
        label: 'Customer Segment',
        synonyms: ['segment'],
        kind: 'property',
        table: 'customers',
        column: 'segment',
      },
      {
        iri: 'urn:novadb:onto:retail#customerTier',
        label: 'Customer Tier',
        table: 'customers',
        column: 'tier',
      },
      { iri: 'urn:novadb:onto:retail#Customer', label: 'Customer', kind: 'class' },
    ],
    metrics: [{ name: 'revenue', expression: 'SUM(orders.amount)', grain: ['orders'] }],
    entities: [
      { id: 'urn:novadb:instance:customers:1', label: 'Ada Lovelace', aliases: ['ada'] },
      { id: 'urn:novadb:instance:customers:2', label: 'Grace Hopper' },
    ],
  };
}

test('normalizeSurface trims, collapses whitespace and folds case without locale rules', () => {
  assert.equal(normalizeSurface('  Ada   Lovelace  '), 'ada lovelace');
  assert.equal(normalizeSurface('GRACE'), 'grace');
  assert.equal(normalizeSurface('   '), '');
});

test('declareIds validates the closed identifier set and rejects duplicates', () => {
  const identities = declareIds([{ id: 'u:1', label: 'Ada', aliases: ['ada'] }, { id: 'u:2', label: 'Grace' }]);
  assert.equal(identities.length, 2);
  assert.deepEqual(identities[0], { id: 'u:1', label: 'Ada', aliases: ['ada'] });
  assert.deepEqual(identities[1]?.aliases, []);
  expectCode(() => declareIds('not-an-array'), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => declareIds([7]), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => declareIds([{ id: 'u:1', label: 'Ada', extra: true }]), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => declareIds([{ id: '', label: 'Ada' }]), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => declareIds([{ id: 'u:1', label: 7 }]), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => declareIds([{ id: 'u:1', label: 'Ada', aliases: 'ada' }]), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => declareIds([{ id: 'u:1', label: 'Ada', aliases: [7] }]), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(
    () => declareIds([{ id: 'u:1', label: 'Ada' }, { id: 'u:1', label: 'Ada Again' }]),
    'E_ONTOLOGY_BAD_QUERY',
  );
});

test('groundMentions grounds labels, aliases and proposed identifiers', () => {
  const identities = declareIds([
    { id: 'u:1', label: 'Ada Lovelace', aliases: ['ada'] },
    { id: 'u:2', label: 'Grace Hopper', aliases: ['grace'] },
    { id: 'u:3', label: 'Shared' },
    { id: 'u:4', label: 'Shared' },
  ]);
  const report = groundMentions(identities, [
    { surface: '  GRACE   hopper ' },
    { surface: 'grace' },
    { surface: 'Ada Lovelace', proposed: 'u:1' },
    { surface: 'Ada Lovelace', proposed: 'u:2' },
    { surface: 'Ada Lovelace', proposed: 'u:9' },
    { surface: 'shared' },
    { surface: 'Unknown Person' },
    { surface: '   ' },
    7,
    { surface: 9 },
  ]);
  assert.equal(report.fabricated, 0);
  assert.equal(report.total, 10);
  assert.deepEqual(report.grounded, [
    { index: 0, surface: '  GRACE   hopper ', id: 'u:2', label: 'Grace Hopper', via: 'label' },
    { index: 1, surface: 'grace', id: 'u:2', label: 'Grace Hopper', via: 'alias' },
    { index: 2, surface: 'Ada Lovelace', id: 'u:1', label: 'Ada Lovelace', via: 'proposed' },
  ]);
  assert.deepEqual(
    report.held.map((item) => [item.index, item.reason, item.candidates]),
    [
      [3, 'label-mismatch', ['u:2']],
      [4, 'unknown-identifier', []],
      [5, 'ambiguous-label', ['u:3', 'u:4']],
      [6, 'unknown-label', []],
      [7, 'empty-surface', []],
      [8, 'not-a-mention', []],
      [9, 'not-a-mention', []],
    ],
  );
});

test('groundMentions rejects malformed requests and enforces the mention limit', () => {
  const identities = declareIds([{ id: 'u:1', label: 'Ada' }]);
  expectCode(() => groundMentions(identities, 'nope'), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => groundMentions(identities, [{ surface: 'x', extra: 1 }]), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => groundMentions(identities, [{ surface: 'Ada', proposed: 7 }]), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => groundMentions(identities, [{ surface: 'Ada', proposed: '' }]), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(
    () => groundMentions(identities, [{ surface: 'a' }, { surface: 'b' }, { surface: 'c' }], { maxMentions: 2 }),
    'E_ONTOLOGY_BAD_QUERY',
  );
  expectCode(() => groundMentions(identities, [], { maxMentions: 0 }), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => groundMentions(identities, [], { maxMentions: 1.5 }), 'E_ONTOLOGY_BAD_QUERY');
  const blank = declareIds([{ id: 'u:blank', label: '   ' }]);
  const report = groundMentions(blank, [{ surface: 'anything' }]);
  assert.equal(report.held[0]?.reason, 'unknown-label');
});

test('parseGroundingDocument fills defaults and rejects malformed documents', () => {
  const parsed = parseGroundingDocument(baseDocument());
  assert.deepEqual(parseGroundingDocument(parsed), parsed);
  assert.equal(parsed.tables[1]?.location, 'file:///site-a/orders.csv');
  assert.equal(parsed.metrics[0]?.name, 'revenue');
  assert.equal(parsed.entities.length, 2);

  const minimal = parseGroundingDocument({
    name: 'm',
    sourceId: 's',
    tables: [
      {
        name: 't',
        location: 'file:///t',
        primaryKey: [],
        columns: [{ name: 'id', type: 'text' }],
        foreignKeys: [],
      },
    ],
  });
  assert.deepEqual(minimal.terms, []);
  assert.deepEqual(minimal.metrics, []);
  assert.deepEqual(minimal.entities, []);
  assert.deepEqual(minimal.tables[0]?.foreignKeys, []);

  const noPrimaryKey = parseGroundingDocument({
    name: 'm',
    sourceId: 's',
    tables: [{ name: 't', location: 'file:///t', columns: [{ name: 'id', type: 'text' }] }],
  });
  assert.deepEqual(noPrimaryKey.tables[0]?.primaryKey, []);
  const noGrain = parseGroundingDocument({
    ...baseDocument(),
    metrics: [{ name: 'count', expression: 'COUNT(*)' }],
  });
  assert.deepEqual(noGrain.metrics[0]?.grain, []);
  expectCode(() => parseGroundingDocument('nope'), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => parseGroundingDocument({ ...baseDocument(), extra: 1 }), 'E_ONTOLOGY_BAD_QUERY');
  const noName = { ...baseDocument(), name: '' };
  expectCode(() => parseGroundingDocument(noName), 'E_ONTOLOGY_BAD_QUERY');
  const noSource = { ...baseDocument(), sourceId: 7 };
  expectCode(() => parseGroundingDocument(noSource), 'E_ONTOLOGY_BAD_QUERY');
  const badTables = { ...baseDocument(), tables: 'nope' };
  expectCode(() => parseGroundingDocument(badTables), 'E_ONTOLOGY_BAD_QUERY');

  const table = {
    name: 't',
    location: 'file:///t',
    primaryKey: ['id'],
    columns: [{ name: 'id', type: 'text' }],
  };
  const withTable = (value: unknown): Record<string, unknown> => ({
    name: 'm',
    sourceId: 's',
    tables: [value],
  });
  expectCode(() => parseGroundingDocument(withTable('nope')), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => parseGroundingDocument(withTable({ ...table, extra: 1 })), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => parseGroundingDocument(withTable({ ...table, columns: 'nope' })), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => parseGroundingDocument(withTable({ ...table, columns: [] })), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => parseGroundingDocument(withTable({ ...table, columns: ['nope'] })), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(
    () => parseGroundingDocument(withTable({ ...table, columns: [{ name: 'id', type: 'text', extra: 1 }] })),
    'E_ONTOLOGY_BAD_QUERY',
  );
  expectCode(
    () => parseGroundingDocument(withTable({ ...table, columns: [{ name: '', type: 'text' }] })),
    'E_ONTOLOGY_BAD_QUERY',
  );
  expectCode(
    () => parseGroundingDocument(withTable({ ...table, columns: [{ name: 'id', type: '' }] })),
    'E_ONTOLOGY_BAD_QUERY',
  );
  expectCode(
    () => parseGroundingDocument(withTable({ ...table, name: '' })),
    'E_ONTOLOGY_BAD_QUERY',
  );
  expectCode(
    () => parseGroundingDocument(withTable({ ...table, location: '' })),
    'E_ONTOLOGY_BAD_QUERY',
  );
  expectCode(
    () => parseGroundingDocument(withTable({ ...table, primaryKey: 'id' })),
    'E_ONTOLOGY_BAD_QUERY',
  );
  expectCode(
    () => parseGroundingDocument(withTable({ ...table, primaryKey: [7] })),
    'E_ONTOLOGY_BAD_QUERY',
  );
  expectCode(
    () => parseGroundingDocument(withTable({ ...table, foreignKeys: 'nope' })),
    'E_ONTOLOGY_BAD_QUERY',
  );
  const fk = { columns: ['id'], refTable: 't', refColumns: ['id'] };
  expectCode(
    () => parseGroundingDocument(withTable({ ...table, foreignKeys: ['nope'] })),
    'E_ONTOLOGY_BAD_QUERY',
  );
  expectCode(
    () => parseGroundingDocument(withTable({ ...table, foreignKeys: [{ ...fk, extra: 1 }] })),
    'E_ONTOLOGY_BAD_QUERY',
  );
  expectCode(
    () => parseGroundingDocument(withTable({ ...table, foreignKeys: [{ ...fk, columns: [] }] })),
    'E_ONTOLOGY_BAD_QUERY',
  );
  expectCode(
    () => parseGroundingDocument(withTable({ ...table, foreignKeys: [{ ...fk, refColumns: [] }] })),
    'E_ONTOLOGY_BAD_QUERY',
  );
  expectCode(
    () => parseGroundingDocument(withTable({ ...table, foreignKeys: [{ ...fk, refTable: '' }] })),
    'E_ONTOLOGY_BAD_QUERY',
  );
  expectCode(
    () => parseGroundingDocument(withTable({ ...table, foreignKeys: [{ ...fk, columns: 'id' }] })),
    'E_ONTOLOGY_BAD_QUERY',
  );
  expectCode(
    () => parseGroundingDocument({ name: 'm', sourceId: 's', tables: [table, table] }),
    'E_ONTOLOGY_BAD_QUERY',
  );

  const withTerms = (terms: unknown): Record<string, unknown> => ({
    name: 'm',
    sourceId: 's',
    tables: [table],
    terms,
  });
  const term = { iri: 'i:1', label: 'One', table: 't', column: 'id' };
  expectCode(() => parseGroundingDocument(withTerms('nope')), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => parseGroundingDocument(withTerms(['nope'])), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => parseGroundingDocument(withTerms([{ ...term, extra: 1 }])), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => parseGroundingDocument(withTerms([{ ...term, iri: '' }])), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => parseGroundingDocument(withTerms([{ ...term, label: '' }])), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => parseGroundingDocument(withTerms([{ ...term, synonyms: 'x' }])), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => parseGroundingDocument(withTerms([{ ...term, synonyms: [7] }])), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => parseGroundingDocument(withTerms([{ ...term, kind: 'widget' }])), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => parseGroundingDocument(withTerms([{ ...term, kind: 7 }])), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => parseGroundingDocument(withTerms([{ iri: 'i:1', label: 'One', table: 't' }])), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => parseGroundingDocument(withTerms([{ ...term, table: '' }])), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => parseGroundingDocument(withTerms([term, { ...term, label: 'Other' }])), 'E_ONTOLOGY_BAD_QUERY');

  const withMetrics = (metrics: unknown): Record<string, unknown> => ({
    name: 'm',
    sourceId: 's',
    tables: [table],
    metrics,
  });
  const metric = { name: 'm1', expression: 'COUNT(*)', grain: ['t'] };
  expectCode(() => parseGroundingDocument(withMetrics('nope')), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => parseGroundingDocument(withMetrics(['nope'])), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => parseGroundingDocument(withMetrics([{ ...metric, extra: 1 }])), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => parseGroundingDocument(withMetrics([{ ...metric, name: '' }])), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => parseGroundingDocument(withMetrics([{ ...metric, expression: '' }])), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => parseGroundingDocument(withMetrics([{ ...metric, grain: 't' }])), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => parseGroundingDocument(withMetrics([metric, metric])), 'E_ONTOLOGY_BAD_QUERY');

  expectCode(
    () => parseGroundingDocument({ ...baseDocument(), entities: 'nope' }),
    'E_ONTOLOGY_BAD_QUERY',
  );
});

test('compileModel resolves bindings, reports rejections and derives stable digests', () => {
  const input = baseDocument();
  const compiled = compileModel(input);
  assert.equal(compiled.name, 'sales_semantic');
  assert.equal(compiled.sourceId, 'site-a');
  assert.equal(compiled.relationships.length, 1);
  assert.deepEqual(compiled.relationships[0], {
    leftTable: 'orders',
    leftColumns: ['customer_id'],
    rightTable: 'customers',
    rightColumns: ['id'],
  });
  assert.deepEqual(compiled.fields[0]?.physical, {
    table: 'customers',
    column: 'segment',
    columnType: 'text',
  });
  assert.equal(compiled.fields[1]?.physical?.column, 'tier');
  assert.equal(compiled.fields[2]?.physical, null);
  assert.equal(compiled.fields[2]?.bindingError, null);
  assert.deepEqual(compiled.rejected, []);
  assert.match(compiled.catalogDigest, /^[0-9a-f]{16}$/);
  assert.match(compiled.fingerprint, /^[0-9a-f]{16}$/);

  const repeat = compileModel(input);
  assert.equal(repeat.fingerprint, compiled.fingerprint);
  assert.equal(repeat.catalogDigest, compiled.catalogDigest);

  const broken = baseDocument();
  (broken['terms'] as Record<string, unknown>[]).push(
    { iri: 'urn:novadb:onto:retail#unknownTable', label: 'Unknown Table', table: 'nope', column: 'x' },
    { iri: 'urn:novadb:onto:retail#badBinding', label: 'Bad Binding', table: 'customers', column: 'missing' },
  );
  const withBroken = compileModel(broken);
  assert.equal(withBroken.rejected.length, 2);
  assert.deepEqual(withBroken.rejected[0], {
    code: 'E_MAPPING_UNKNOWN_TERM',
    subject: 'urn:novadb:onto:retail#unknownTable',
    detail: 'table nope is not in the catalog',
  });
  assert.deepEqual(withBroken.rejected[1], {
    code: 'E_MAPPING_UNKNOWN_TERM',
    subject: 'urn:novadb:onto:retail#badBinding',
    detail: 'column customers.missing is not in the catalog',
  });
  assert.equal(withBroken.fields[3]?.physical, null);
  assert.equal(withBroken.fields[3]?.bindingError, 'table nope is not in the catalog');
  assert.notEqual(withBroken.fingerprint, compiled.fingerprint);

  const view = modelView(compiled);
  assert.equal(view.datasets[0]?.table, 'customers');
  assert.equal(view.datasets[0]?.location, 'file:///site-a/customers.csv');
  assert.equal(view.datasets[0]?.primaryKey[0], 'id');
  assert.equal(view.fields.length, 3);
  assert.equal(view.fields[0]?.physical?.column, 'segment');
  assert.equal(view.relationships.length, 1);
  assert.equal(view.metrics[0]?.name, 'revenue');
});

test('resolveTerm maps logical IRIs to physical columns and reports missing bindings', () => {
  const compiled = compileModel(baseDocument());
  const resolved = resolveTerm(compiled, 'urn:novadb:onto:retail#customerSegment');
  assert.equal(resolved.label, 'Customer Segment');
  assert.deepEqual(resolved.synonyms, ['segment']);
  assert.equal(resolved.kind, 'property');
  assert.deepEqual(resolved.physical, {
    table: 'customers',
    column: 'segment',
    columnType: 'text',
  });
  assert.equal(resolved.modelFingerprint, compiled.fingerprint);
  const classTerm = resolveTerm(compiled, 'urn:novadb:onto:retail#Customer');
  assert.equal(classTerm.physical, null);
  expectCode(
    () => resolveTerm(compiled, 'urn:novadb:onto:retail#Missing'),
    'E_ONTOLOGY_UNKNOWN_IRI',
  );

  const broken = baseDocument();
  (broken['terms'] as Record<string, unknown>[]).push({
    iri: 'urn:novadb:onto:retail#badBinding',
    label: 'Bad Binding',
    table: 'customers',
    column: 'segment_code',
  });
  expectCode(
    () => resolveTerm(compileModel(broken), 'urn:novadb:onto:retail#badBinding'),
    'E_MAPPING_UNKNOWN_TERM',
  );
});

test('rebindDocument rewrites matching prefixes and reports unbound datasets', () => {
  const document = parseGroundingDocument(baseDocument());
  expectCode(() => rebindDocument(document, 'nope'), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => rebindDocument(document, {}), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => rebindDocument(document, { '': 'x' }), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => rebindDocument(document, { 'file:///site-a/': '' }), 'E_ONTOLOGY_BAD_QUERY');
  expectCode(() => rebindDocument(document, { 'file:///site-a/': 7 }), 'E_ONTOLOGY_BAD_QUERY');

  const forward = rebindDocument(document, {
    'file:///site-a/': 'file:///site-b/',
    'file:///site-a/customers': 'file:///long/customers',
  });
  assert.deepEqual(forward.unbound, []);
  assert.equal(forward.document.tables[0]?.location, 'file:///long/customers.csv');
  assert.equal(forward.document.tables[1]?.location, 'file:///site-b/orders.csv');
  assert.equal(forward.document.terms[0]?.iri, document.terms[0]?.iri);
  assert.equal(forward.document.metrics[0]?.name, 'revenue');

  const reverse = rebindDocument(document, {
    'file:///site-a/customers': 'file:///long/customers',
    'file:///site-a/': 'file:///site-b/',
  });
  assert.equal(reverse.document.tables[0]?.location, 'file:///long/customers.csv');

  const partial = rebindDocument(document, { 'file:///other/': 'file:///moved/' });
  assert.deepEqual(partial.unbound, ['customers', 'orders']);
  assert.equal(partial.document.tables[0]?.location, 'file:///site-a/customers.csv');

  const equalLengths = rebindDocument(document, {
    'file:///site-b/': 'file:///x/',
    'file:///site-a/': 'file:///y/',
  });
  assert.equal(equalLengths.document.tables[0]?.location, 'file:///y/customers.csv');
  const equalLengthsForward = rebindDocument(document, {
    'file:///site-a/': 'file:///y/',
    'file:///site-b/': 'file:///x/',
  });
  assert.equal(equalLengthsForward.document.tables[0]?.location, 'file:///y/customers.csv');
});

test('enumerateBridges classifies every table with a closed reason set', () => {
  const column = (name: string) => ({ name, type: 'text' });
  const fk = (columns: string[], refTable: string) => ({
    columns,
    refTable,
    refColumns: columns,
  });
  const tables: GroundingTableDefinition[] = [
    { name: 'no-fk', location: 'a', primaryKey: ['id'], columns: [column('id')], foreignKeys: [] },
    {
      name: 'single',
      location: 'a',
      primaryKey: ['id'],
      columns: [column('id'), column('c_id')],
      foreignKeys: [fk(['c_id'], 'customers')],
    },
    {
      name: 'three',
      location: 'a',
      primaryKey: ['a', 'b', 'c'],
      columns: [column('a'), column('b'), column('c')],
      foreignKeys: [fk(['a'], 't1'), fk(['b'], 't2'), fk(['c'], 't3')],
    },
    {
      name: 'same-pair',
      location: 'a',
      primaryKey: ['a', 'b'],
      columns: [column('a'), column('b')],
      foreignKeys: [fk(['a'], 't1'), fk(['b'], 't1')],
    },
    {
      name: 'overlap',
      location: 'a',
      primaryKey: ['a', 'b'],
      columns: [column('a'), column('b')],
      foreignKeys: [fk(['a'], 't1'), fk(['a'], 't2')],
    },
    {
      name: 'surrogate',
      location: 'a',
      primaryKey: ['id'],
      columns: [column('id'), column('a'), column('b')],
      foreignKeys: [fk(['a'], 't1'), fk(['b'], 't2')],
    },
    {
      name: 'bridge',
      location: 'a',
      primaryKey: ['a', 'b'],
      columns: [column('a'), column('b')],
      foreignKeys: [fk(['a'], 't1'), fk(['b'], 't2')],
    },
    {
      name: 'not-covered',
      location: 'a',
      primaryKey: ['a', 'b', 'c'],
      columns: [column('a'), column('b'), column('c')],
      foreignKeys: [fk(['a'], 't1'), fk(['b'], 't2')],
    },
  ];
  const verdicts = enumerateBridges(tables);
  assert.deepEqual(
    verdicts.map((entry) => [entry.table, entry.verdict, entry.reason]),
    [
      ['no-fk', 'not-a-bridge', 'no-foreign-key'],
      ['single', 'not-a-bridge', 'single-foreign-key'],
      ['three', 'not-a-bridge', 'three-or-more-foreign-keys'],
      ['same-pair', 'not-a-bridge', 'same-table-pair'],
      ['overlap', 'not-a-bridge', 'foreign-keys-overlap'],
      ['surrogate', 'not-a-bridge', 'surrogate-primary-key'],
      ['bridge', 'bridge', 'composite-key-of-two-foreign-keys'],
      ['not-covered', 'not-a-bridge', 'composite-key-not-covered'],
    ],
  );
  assert.deepEqual(verdicts[0]?.links, []);
  assert.equal(verdicts[0]?.left, null);
  assert.equal(verdicts[0]?.right, null);
  assert.equal(verdicts[1]?.left, 'customers');
  assert.equal(verdicts[1]?.right, null);
  assert.deepEqual(verdicts[2]?.links, ['t1', 't2', 't3']);
  assert.equal(verdicts[2]?.left, 't1');
  assert.equal(verdicts[2]?.right, 't2');
  assert.equal(verdicts[6]?.left, 't1');
  assert.equal(verdicts[6]?.right, 't2');
  assert.equal(verdicts[6]?.provenance, 'foreign-keys');
});

test('detectDrift reports missing, unknown, unbound and extra columns deterministically', () => {
  const catalog: GroundingTableDefinition[] = [
    {
      name: 'customers',
      location: 'file:///customers.csv',
      primaryKey: ['id'],
      columns: [
        { name: 'id', type: 'text' },
        { name: 'segment', type: 'text' },
        { name: 'loyalty', type: 'text' },
      ],
      foreignKeys: [],
    },
  ];
  const clean: GroundingDocument = {
    name: 'm',
    sourceId: 's',
    tables: catalog,
    terms: [
      {
        iri: 'urn:seg',
        label: 'Segment',
        synonyms: [],
        kind: 'property',
        table: 'customers',
        column: 'segment',
      },
      {
        iri: 'urn:id',
        label: 'Id',
        synonyms: [],
        kind: 'property',
        table: 'customers',
        column: 'id',
      },
      {
        iri: 'urn:loyalty',
        label: 'Loyalty',
        synonyms: [],
        kind: 'property',
        table: 'customers',
        column: 'loyalty',
      },
      {
        iri: 'urn:Customer',
        label: 'Customer',
        synonyms: [],
        kind: 'class',
        table: null,
        column: null,
      },
      {
        iri: 'urn:metric',
        label: 'Metric',
        synonyms: [],
        kind: 'metric',
        table: null,
        column: null,
      },
    ],
    metrics: [],
    entities: [],
  };
  assert.deepEqual(detectDrift(clean, catalog), []);

  const drifted: GroundingDocument = {
    ...clean,
    tables: catalog,
    terms: [
      {
        iri: 'urn:missing-col',
        label: 'Missing Column',
        synonyms: [],
        kind: 'property',
        table: 'customers',
        column: 'renamed_segment',
      },
      {
        iri: 'urn:missing-table',
        label: 'Missing Table',
        synonyms: [],
        kind: 'property',
        table: 'gone',
        column: 'id',
      },
      {
        iri: 'urn:unbound',
        label: 'Unbound',
        synonyms: [],
        kind: 'property',
        table: null,
        column: null,
      },
      {
        iri: 'urn:Customer',
        label: 'Customer',
        synonyms: [],
        kind: 'class',
        table: null,
        column: null,
      },
    ],
  };
  const items = detectDrift(drifted, catalog);
  assert.deepEqual(
    items.map((item) => [item.kind, item.subject, item.table, item.column]),
    [
      ['column-missing', 'urn:missing-col', 'customers', 'renamed_segment'],
      ['unknown-table', 'urn:missing-table', 'gone', 'id'],
      ['unbound-property', 'urn:unbound', null, null],
      ['unbound-column', null, 'customers', 'id'],
      ['unbound-column', null, 'customers', 'loyalty'],
      ['unbound-column', null, 'customers', 'segment'],
    ],
  );
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import { NovaError } from '../src/errors.ts';
import {
  RDF_NTRIPLES_MEDIA_TYPE,
  RDF_TURTLE_MEDIA_TYPE,
  RDF_XML_MEDIA_TYPE,
  applySparqlUpdate,
  collectSparqlUpdateLoads,
  parseNTriples,
  serializeTriple,
  type RdfTriple,
  type SparqlUpdateDataset,
} from '../src/ontology/index.ts';
import {
  SPARQL_PROTOCOL_ROUTE,
  SPARQL_PROTOCOL_ROUTE_HEADER,
  resolveSparqlUpdateRequest,
  sparqlProtocolOperation,
} from '../src/http/sparql-protocol.ts';
import { createSparqlGraphLoader } from '../src/http/sparql-loader.ts';

function triples(lines: readonly string[]): RdfTriple[] {
  return lines.length === 0 ? [] : parseNTriples(lines.join('\n'));
}

function dataset(
  defaultLines: readonly string[],
  named: Readonly<Record<string, readonly string[]>> = {},
): SparqlUpdateDataset {
  return {
    defaultGraph: triples(defaultLines),
    namedGraphs: new Map(
      Object.entries(named).map(([iri, lines]) => [iri, triples(lines)] as const),
    ),
  };
}

function serialized(lines: readonly RdfTriple[]): string[] {
  return lines.map((triple) => serializeTriple(triple).join(' '));
}

function expectNovaError(fn: () => unknown, code: string, status: number): NovaError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof NovaError, String(error));
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    return error;
  }
  assert.fail(`expected ${code}`);
}

test('INSERT DATA and DELETE DATA handle graphs, prefixes, blank nodes and missing graphs', () => {
  const initial = dataset(['_:u1 <urn:p> "existing" .'], {
    'urn:g1': ['<urn:a> <urn:p> <urn:o> .'],
  });
  const inserted = applySparqlUpdate(
    `PREFIX ex: <urn:ex#>
     BASE <http://example.org/base/>
     INSERT DATA {
       ex:s ex:p "x" . _:b ex:q <rel> . _:b ex:r ex:o .
       GRAPH <urn:g1> { ex:t ex:p ex:o . } .
       GRAPH <urn:empty> { }
       GRAPH <urn:gnew> { [ ex:p ex:o ] }
     }`,
    initial,
  );
  assert.deepEqual(serialized(inserted.defaultGraph), [
    '<urn:ex#s> <urn:ex#p> "x"',
    '_:u1 <urn:p> "existing"',
    '_:u2 <urn:ex#q> <http://example.org/base/rel>',
    '_:u2 <urn:ex#r> <urn:ex#o>',
  ]);
  assert.deepEqual(serialized(inserted.namedGraphs.get('urn:g1')!), [
    '<urn:a> <urn:p> <urn:o>',
    '<urn:ex#t> <urn:ex#p> <urn:ex#o>',
  ]);
  assert.equal(inserted.namedGraphs.has('urn:empty'), false);
  assert.equal(inserted.namedGraphs.get('urn:gnew')!.length, 1);
  assert.equal(inserted.namedGraphs.get('urn:gnew')![0]!.subject.kind, 'bnode');
  assert.ok(inserted.operators.includes('INSERT_DATA'));

  const standalone = applySparqlUpdate('INSERT DATA { [ <urn:p> <urn:o> ] . ( <urn:a> <urn:b> ) . }', initial);
  assert.ok(standalone.defaultGraph.length >= 5);

  const removed = applySparqlUpdate(
    `DELETE DATA {
       <urn:ex#s> <urn:ex#p> "x" .
       GRAPH <urn:g1> { <urn:ex#t> <urn:ex#p> <urn:ex#o> . }
       GRAPH <urn:missing> { <urn:x> <urn:p> <urn:o> . }
     }`,
    inserted,
  );
  assert.equal(removed.defaultGraph.length, 3);
  assert.deepEqual(serialized(removed.namedGraphs.get('urn:g1')!), ['<urn:a> <urn:p> <urn:o>']);
  // Deleting an absent triple or graph leaves the dataset unchanged.
  const unchanged = applySparqlUpdate(
    `DELETE DATA { <urn:none> <urn:p> <urn:o> . GRAPH <urn:missing> { <urn:x> <urn:p> <urn:o> } }`,
    removed,
  );
  assert.deepEqual(serialized(unchanged.defaultGraph), serialized(removed.defaultGraph));
  // An empty quad block is a legal no-op.
  const emptyDelete = applySparqlUpdate('DELETE DATA { GRAPH <urn:g1> { } }', removed);
  assert.deepEqual(serialized(emptyDelete.namedGraphs.get('urn:g1')!), ['<urn:a> <urn:p> <urn:o>']);
  const empty = applySparqlUpdate('INSERT DATA { }', removed);
  assert.deepEqual(serialized(empty.defaultGraph), serialized(removed.defaultGraph));
  assert.ok(empty.operators.includes('INSERT_DATA'));
  assert.throws(
    () => applySparqlUpdate('INSERT DATA { ?s <urn:p> <urn:o> }', initial),
    (error: unknown) => error instanceof NovaError && error.code === 'SPARQL_PARSE_ERROR',
  );
  const deleteBnode = expectNovaError(
    () => applySparqlUpdate('DELETE DATA { _:b <urn:p> <urn:o> }', initial),
    'SPARQL_PARSE_ERROR',
    422,
  );
  assert.deepEqual(deleteBnode.context, { reason: 'blank-node' });
});

test('modify operations honor WITH, templates, fresh blank nodes and delete-before-insert', () => {
  const initial = dataset(
    ['<urn:b> <urn:name> "Bob" .', '<urn:c> <urn:name> "Carol" .'],
    {
      'urn:g1': [
        '<urn:a> <urn:name> "Alice" .',
        '<urn:a> <urn:tag> "one" .',
        '<urn:d> <urn:tag> "two" .',
      ],
      'urn:g2': ['<urn:a> <urn:name> "Other" .'],
    },
  );
  const result = applySparqlUpdate(
    `WITH <urn:g1>
     DELETE { ?s <urn:tag> ?t . ?s <urn:name> ?missing . <urn:none> <urn:keep> ?unbound }
     INSERT { ?s <urn:label> ?t . _:n <urn:about> ?s }
     WHERE { ?s <urn:tag> ?t }`,
    initial,
  );
  const g1 = serialized(result.namedGraphs.get('urn:g1')!);
  assert.equal(g1.some((line) => line.includes('<urn:tag>')), false);
  assert.ok(g1.includes('<urn:a> <urn:label> "one"'));
  assert.ok(g1.includes('<urn:d> <urn:label> "two"'));
  // Each solution receives its own fresh blank node.
  const bnodeLines = g1.filter((line) => line.startsWith('_:'));
  assert.equal(bnodeLines.length, 2);
  assert.equal(new Set(bnodeLines.map((line) => line.split(' ')[0])).size, 2);
  assert.deepEqual(serialized(result.defaultGraph), [
    '<urn:b> <urn:name> "Bob"',
    '<urn:c> <urn:name> "Carol"',
  ]);

  const insertedOnly = applySparqlUpdate(
    `INSERT { GRAPH <urn:g2> { ?s <urn:copied> ?n } } WHERE { GRAPH <urn:g2> { ?s <urn:name> ?n } }`,
    initial,
  );
  assert.ok(serialized(insertedOnly.namedGraphs.get('urn:g2')!).includes('<urn:a> <urn:copied> "Other"'));
  const insertedDefault = applySparqlUpdate(
    `INSERT { GRAPH <urn:g3> { ?s <urn:copied> ?n } } WHERE { ?s <urn:name> ?n }`,
    initial,
  );
  assert.ok(serialized(insertedDefault.namedGraphs.get('urn:g3')!).includes('<urn:b> <urn:copied> "Bob"'));

  const deleteWhere = applySparqlUpdate(
    `DELETE WHERE { GRAPH ?g { ?s <urn:tag> ?t } }`,
    initial,
  );
  assert.equal(
    serialized(deleteWhere.namedGraphs.get('urn:g1')!).some((line) => line.includes('<urn:tag>')),
    false,
  );
  assert.ok(serialized(deleteWhere.defaultGraph).includes('<urn:b> <urn:name> "Bob"'));

  // A bound graph variable deletes from the matched graph; unbound graph variables skip.
  const graphVarInsert = applySparqlUpdate(
    `INSERT { GRAPH ?g { ?s <urn:seen> ?n } } WHERE { GRAPH ?g { ?s <urn:name> ?n } }`,
    initial,
  );
  assert.ok(serialized(graphVarInsert.namedGraphs.get('urn:g2')!).includes('<urn:a> <urn:seen> "Other"'));
  const graphVarUnbound = applySparqlUpdate(
    `INSERT { GRAPH ?g { ?s <urn:seen> <urn:o> } } WHERE { ?s <urn:name> ?n }`,
    initial,
  );
  assert.deepEqual(serialized(graphVarUnbound.defaultGraph), serialized(initial.defaultGraph));
  // Empty graph template does not create the graph.
  const emptyGraphTemplate = applySparqlUpdate(
    'INSERT { GRAPH <urn:created> { } } WHERE { ?s <urn:name> "Bob" }',
    initial,
  );
  assert.equal(emptyGraphTemplate.namedGraphs.has('urn:created'), false);
  // A delete template targeting an existing-free graph is a no-op.
  const deleteOther = applySparqlUpdate(
    'DELETE { GRAPH <urn:absent> { ?s <urn:name> ?n } } WHERE { ?s <urn:name> ?n }',
    initial,
  );
  assert.deepEqual(serialized(deleteOther.defaultGraph), serialized(initial.defaultGraph));
  const literalGraphVar = applySparqlUpdate(
    'INSERT { GRAPH ?g { <urn:s> <urn:p> <urn:o> } } WHERE { VALUES ?g { "not-iri" } }',
    initial,
  );
  assert.deepEqual(serialized(literalGraphVar.defaultGraph), serialized(initial.defaultGraph));
  // DELETE-only modifies, WHERE-less modifies and default-graph DELETE WHERE all apply.
  const deleteDefault = applySparqlUpdate(
    'DELETE { ?s <urn:name> ?n } WHERE { ?s <urn:name> ?n }',
    initial,
  );
  assert.deepEqual(deleteDefault.defaultGraph, []);
  const whereless = applySparqlUpdate('INSERT { <urn:copy> <urn:of> ?n } { <urn:b> <urn:name> ?n }', initial);
  assert.ok(serialized(whereless.defaultGraph).includes('<urn:copy> <urn:of> "Bob"'));
  const deleteWhereDefault = applySparqlUpdate('DELETE WHERE { <urn:b> <urn:name> ?n }', initial);
  assert.equal(serialized(deleteWhereDefault.defaultGraph).includes('<urn:b> <urn:name> "Bob"'), false);
});

test('modify operations resolve USING, USING NAMED and protocol dataset overrides', () => {
  const initial = dataset(['<urn:d> <urn:p> "default" .'], {
    'urn:g1': ['<urn:a> <urn:p> "one" .'],
    'urn:g2': ['<urn:b> <urn:p> "two" .'],
  });
  const using = applySparqlUpdate(
    `INSERT { <urn:usage> <urn:saw> ?s } USING <urn:g1> USING <urn:missing> WHERE { ?s <urn:p> ?o }`,
    initial,
  );
  assert.ok(serialized(using.defaultGraph).includes('<urn:usage> <urn:saw> <urn:a>'));

  const usingNamed = applySparqlUpdate(
    `INSERT { <urn:usage> <urn:saw> ?s } USING NAMED <urn:g2> WHERE { GRAPH ?g { ?s <urn:p> ?o } }`,
    initial,
  );
  assert.ok(serialized(usingNamed.defaultGraph).includes('<urn:usage> <urn:saw> <urn:b>'));

  const protocolUsing = applySparqlUpdate(
    `INSERT { <urn:usage> <urn:saw> ?s } WHERE { ?s <urn:p> ?o }`,
    initial,
    {
      using: { defaultGraphUris: ['urn:g2'], namedGraphUris: ['urn:g1'] },
    },
  );
  assert.ok(serialized(protocolUsing.defaultGraph).includes('<urn:usage> <urn:saw> <urn:b>'));

  const protocolNamed = applySparqlUpdate(
    `INSERT { <urn:usage> <urn:saw> ?s } WHERE { GRAPH ?g { ?s <urn:p> ?o } }`,
    initial,
    { using: { defaultGraphUris: [], namedGraphUris: ['urn:g1'] } },
  );
  assert.ok(serialized(protocolNamed.defaultGraph).includes('<urn:usage> <urn:saw> <urn:a>'));

  expectNovaError(
    () =>
      applySparqlUpdate('INSERT { <urn:u> <urn:p> <urn:o> } WHERE { ?s ?p ?o }', initial, {
        using: { defaultGraphUris: ['urn:missing'], namedGraphUris: [] },
      }),
    'E_NOT_FOUND',
    404,
  );
  expectNovaError(
    () =>
      applySparqlUpdate('INSERT { <urn:u> <urn:p> <urn:o> } WHERE { ?s ?p ?o }', initial, {
        using: { defaultGraphUris: [], namedGraphUris: ['urn:missing'] },
      }),
    'E_NOT_FOUND',
    404,
  );

  // WITH still selects the template target graph while USING supplies the WHERE dataset.
  const withIgnored = applySparqlUpdate(
    `WITH <urn:template> INSERT { <urn:usage> <urn:saw> ?s } USING <urn:g1> WHERE { ?s <urn:p> ?o }`,
    initial,
  );
  assert.ok(
    serialized(withIgnored.namedGraphs.get('urn:template')!).includes('<urn:usage> <urn:saw> <urn:a>'),
  );
  assert.equal(serialized(withIgnored.defaultGraph).includes('<urn:usage> <urn:saw> <urn:a>'), false);
  // WITH of a missing graph yields an empty WHERE dataset.
  const withMissing = applySparqlUpdate(
    `WITH <urn:missing> INSERT { <urn:usage> <urn:saw> ?s } WHERE { ?s <urn:p> ?o }`,
    initial,
  );
  assert.equal(withMissing.defaultGraph.length, initial.defaultGraph.length);
});

test('CLEAR, CREATE, DROP, COPY, MOVE and ADD follow graph existence semantics', () => {
  const initial = dataset(['<urn:d> <urn:p> <urn:o> .'], {
    'urn:g1': ['<urn:a> <urn:p> <urn:o> .'],
    'urn:g2': ['<urn:b> <urn:p> <urn:o> .'],
  });
  const expected = () => [
    '<urn:d> <urn:p> <urn:o>',
  ];

  const clearDefault = applySparqlUpdate('CLEAR DEFAULT', initial);
  assert.deepEqual(clearDefault.defaultGraph, []);
  assert.equal(clearDefault.namedGraphs.size, 2);

  const clearNamed = applySparqlUpdate('CLEAR NAMED', initial);
  assert.deepEqual(serialized(clearNamed.defaultGraph), expected());
  assert.equal(serialized(clearNamed.namedGraphs.get('urn:g1')!).length, 0);

  const clearAll = applySparqlUpdate('CLEAR ALL', initial);
  assert.deepEqual(clearAll.defaultGraph, []);
  assert.equal(serialized(clearAll.namedGraphs.get('urn:g2')!).length, 0);

  const clearGraph = applySparqlUpdate('CLEAR GRAPH <urn:g1>', initial);
  assert.equal(serialized(clearGraph.namedGraphs.get('urn:g1')!).length, 0);
  const clearMissing = expectNovaError(
    () => applySparqlUpdate('CLEAR GRAPH <urn:missing>', initial),
    'SPARQL_UPDATE_FAILED',
    409,
  );
  assert.deepEqual(clearMissing.context, {
    operation: 'clear',
    graph: 'urn:missing',
    reason: 'missing',
  });
  assert.deepEqual(
    serialized(applySparqlUpdate('CLEAR SILENT GRAPH <urn:missing>', initial).namedGraphs.get('urn:g1')!),
    ['<urn:a> <urn:p> <urn:o>'],
  );

  const created = applySparqlUpdate('CREATE GRAPH <urn:new>', initial);
  assert.equal(serialized(created.namedGraphs.get('urn:new')!).length, 0);
  expectNovaError(
    () => applySparqlUpdate('CREATE GRAPH <urn:g1>', initial),
    'SPARQL_UPDATE_FAILED',
    409,
  );
  const createSilent = applySparqlUpdate('CREATE SILENT GRAPH <urn:g1>', initial);
  assert.deepEqual(serialized(createSilent.namedGraphs.get('urn:g1')!), ['<urn:a> <urn:p> <urn:o>']);

  assert.deepEqual(applySparqlUpdate('DROP DEFAULT', initial).defaultGraph, []);
  assert.equal(applySparqlUpdate('DROP NAMED', initial).namedGraphs.size, 0);
  const dropAll = applySparqlUpdate('DROP ALL', initial);
  assert.deepEqual(dropAll.defaultGraph, []);
  assert.equal(dropAll.namedGraphs.size, 0);
  const dropped = applySparqlUpdate('DROP GRAPH <urn:g1>', initial);
  assert.equal(dropped.namedGraphs.has('urn:g1'), false);
  expectNovaError(
    () => applySparqlUpdate('DROP GRAPH <urn:missing>', initial),
    'SPARQL_UPDATE_FAILED',
    409,
  );
  assert.equal(applySparqlUpdate('DROP SILENT GRAPH <urn:missing>', initial).namedGraphs.size, 2);

  // COPY replaces the target and leaves the source untouched.
  const copy = applySparqlUpdate('COPY GRAPH <urn:g1> TO GRAPH <urn:g2>', initial);
  assert.deepEqual(serialized(copy.namedGraphs.get('urn:g2')!), ['<urn:a> <urn:p> <urn:o>']);
  assert.deepEqual(serialized(copy.namedGraphs.get('urn:g1')!), ['<urn:a> <urn:p> <urn:o>']);
  assert.deepEqual(
    serialized(applySparqlUpdate('COPY DEFAULT TO GRAPH <urn:g2>', initial).namedGraphs.get('urn:g2')!),
    ['<urn:d> <urn:p> <urn:o>'],
  );
  assert.deepEqual(
    serialized(applySparqlUpdate('COPY <urn:g1> TO <urn:g2>', initial).namedGraphs.get('urn:g2')!),
    ['<urn:a> <urn:p> <urn:o>'],
  );
  assert.deepEqual(applySparqlUpdate('COPY GRAPH <urn:g1> TO DEFAULT', initial).defaultGraph, [
    initial.namedGraphs.get('urn:g1')![0]!,
  ]);
  // Same-graph transfers are no-ops.
  const sameDefault = applySparqlUpdate('COPY DEFAULT TO DEFAULT', initial);
  assert.deepEqual(serialized(sameDefault.defaultGraph), expected());
  const sameNamed = applySparqlUpdate('MOVE GRAPH <urn:g1> TO <urn:g1>', initial);
  assert.deepEqual(serialized(sameNamed.namedGraphs.get('urn:g1')!), ['<urn:a> <urn:p> <urn:o>']);
  expectNovaError(
    () => applySparqlUpdate('COPY GRAPH <urn:missing> TO DEFAULT', initial),
    'SPARQL_UPDATE_FAILED',
    409,
  );
  const copySilent = applySparqlUpdate('COPY SILENT GRAPH <urn:missing> TO DEFAULT', initial);
  assert.deepEqual(serialized(copySilent.defaultGraph), expected());

  // ADD merges into the target.
  const add = applySparqlUpdate('ADD GRAPH <urn:g1> TO GRAPH <urn:g2>', initial);
  assert.deepEqual(serialized(add.namedGraphs.get('urn:g2')!), [
    '<urn:a> <urn:p> <urn:o>',
    '<urn:b> <urn:p> <urn:o>',
  ]);
  assert.deepEqual(
    serialized(applySparqlUpdate('ADD DEFAULT TO GRAPH <urn:g3>', initial).namedGraphs.get('urn:g3')!),
    ['<urn:d> <urn:p> <urn:o>'],
  );
  assert.ok(
    serialized(applySparqlUpdate('ADD GRAPH <urn:g1> TO DEFAULT', initial).defaultGraph).includes(
      '<urn:d> <urn:p> <urn:o>',
    ),
  );

  // MOVE replaces the target and empties the source.
  const move = applySparqlUpdate('MOVE GRAPH <urn:g1> TO GRAPH <urn:g2>', initial);
  assert.equal(move.namedGraphs.has('urn:g1'), false);
  assert.deepEqual(serialized(move.namedGraphs.get('urn:g2')!), ['<urn:a> <urn:p> <urn:o>']);
  const moveDefault = applySparqlUpdate('MOVE GRAPH <urn:g1> TO DEFAULT', initial);
  assert.equal(moveDefault.namedGraphs.has('urn:g1'), false);
  assert.deepEqual(serialized(moveDefault.defaultGraph), ['<urn:a> <urn:p> <urn:o>']);
  const moveToNamed = applySparqlUpdate('MOVE DEFAULT TO GRAPH <urn:g2>', initial);
  assert.deepEqual(moveToNamed.defaultGraph, []);
  assert.deepEqual(serialized(moveToNamed.namedGraphs.get('urn:g2')!), ['<urn:d> <urn:p> <urn:o>']);
});

test('LOAD consumes prefetched documents, propagates failures and honors SILENT', () => {
  const initial = dataset(['<urn:d> <urn:p> <urn:o> .']);
  assert.deepEqual(collectSparqlUpdateLoads('LOAD <urn:doc> ; LOAD <urn:doc> ; LOAD <urn:other>'), [
    'urn:doc',
    'urn:other',
  ]);
  const loaded = new Map([
    ['urn:doc', { ok: true as const, triples: triples(['_:b <urn:p> "loaded" .']) }],
    ['urn:fail', { ok: false as const, error: new NovaError('SERVICE_IRI_NOT_ALLOWED', 'denied') }],
    ['urn/plain', { ok: false as const, error: new Error('boom') }],
  ]);
  const intoDefault = applySparqlUpdate('LOAD <urn:doc>', initial, { loaded });
  assert.equal(intoDefault.defaultGraph.length, 2);
  const intoGraph = applySparqlUpdate(
    'LOAD <urn:doc> INTO GRAPH <urn:g1> ; LOAD <urn:doc> INTO GRAPH <urn:g1>',
    initial,
    { loaded },
  );
  assert.ok(serialized(intoGraph.namedGraphs.get('urn:g1')!).some((line) => line.includes('"loaded"')));

  const missingLoader = expectNovaError(
    () => applySparqlUpdate('LOAD <urn:doc>', initial),
    'SPARQL_UPDATE_FAILED',
    409,
  );
  assert.equal(missingLoader.context?.['reason'], 'loader-unavailable');
  assert.equal(
    applySparqlUpdate('LOAD SILENT <urn:doc>', initial).defaultGraph.length,
    initial.defaultGraph.length,
  );
  const entryMissing = expectNovaError(
    () => applySparqlUpdate('LOAD <urn:absent>', initial, { loaded }),
    'SPARQL_UPDATE_FAILED',
    409,
  );
  assert.equal(entryMissing.context?.['reason'], 'loader-unavailable');

  assert.throws(
    () => applySparqlUpdate('LOAD <urn:fail>', initial, { loaded }),
    (error: unknown) => error instanceof NovaError && error.code === 'SERVICE_IRI_NOT_ALLOWED',
  );
  const failedWrap = expectNovaError(
    () => applySparqlUpdate('LOAD <urn/plain>', initial, { loaded }),
    'SPARQL_UPDATE_FAILED',
    409,
  );
  assert.equal(failedWrap.context?.['reason'], 'load-failed');
  assert.deepEqual(serialized(applySparqlUpdate('LOAD SILENT <urn/plain>', initial, { loaded }).defaultGraph), [
    '<urn:d> <urn:p> <urn:o>',
  ]);
});

test('SPARQL Update scopes blank nodes per INSERT DATA operation', () => {
  const existingBnodes = applySparqlUpdate(
    'INSERT DATA { _:b <urn:p> <urn:o> }',
    dataset(['_:old <urn:p> _:oldObject .']),
  );
  assert.equal(existingBnodes.defaultGraph.length, 2);
  const freshLabels = existingBnodes.defaultGraph
    .filter((entry) => entry.predicate === 'urn:p' && entry.subject.kind === 'bnode')
    .map((entry) => (entry.subject.kind === 'bnode' ? entry.subject.label : ''));
  assert.equal(freshLabels.includes('old'), true);
  assert.equal(freshLabels.some((label) => label !== 'old'), true);
  const shared = applySparqlUpdate(
    'PREFIX : <urn:> INSERT DATA { GRAPH :g1 { _:b :p :o } GRAPH :g2 { _:b :p :o } }',
    { defaultGraph: [], namedGraphs: new Map() },
  );
  const g1 = shared.namedGraphs.get('urn:g1') ?? [];
  const g2 = shared.namedGraphs.get('urn:g2') ?? [];
  assert.equal(g1.length, 1);
  assert.equal(g2.length, 1);
  assert.equal(g1[0]?.subject.kind, 'bnode');
  assert.deepEqual(g1[0]?.subject, g2[0]?.subject);

  const separate = applySparqlUpdate(
    'PREFIX : <urn:> INSERT { GRAPH :g1 { _:b :p :o } } WHERE {} ; INSERT { GRAPH :g2 { _:b :p :o } } WHERE {}',
    { defaultGraph: [], namedGraphs: new Map() },
  );
  const s1 = separate.namedGraphs.get('urn:g1') ?? [];
  const s2 = separate.namedGraphs.get('urn:g2') ?? [];
  assert.equal(s1.length, 1);
  assert.equal(s2.length, 1);
  assert.notDeepEqual(s1[0]?.subject, s2[0]?.subject);
  expectNovaError(
    () =>
      applySparqlUpdate(
        'INSERT DATA { _:b <urn:p> <urn:o> } ; INSERT DATA { _:b <urn:p> <urn:o> }',
        { defaultGraph: [], namedGraphs: new Map() },
      ),
    'SPARQL_PARSE_ERROR',
    422,
  );
});

test('SPARQL Update requests abort atomically and reject malformed syntax', () => {
  const initial = dataset(['<urn:d> <urn:p> <urn:o> .']);
  // A failure in a later operation aborts the whole request.
  expectNovaError(
    () =>
      applySparqlUpdate(
        'INSERT DATA { <urn:x> <urn:p> <urn:o> } ; DROP GRAPH <urn:missing>',
        initial,
      ),
    'SPARQL_UPDATE_FAILED',
    409,
  );
  const complex = applySparqlUpdate(
    `PREFIX p: <urn:p#>
     # leading comment
     INSERT DATA { p:s p:p p:o . } ; DELETE WHERE { p:s p:p p:o . } ; CREATE GRAPH <urn:c> ;`,
    initial,
  );
  assert.ok(complex.operators.includes('UPDATE'));
  assert.ok(complex.operators.includes('CREATE'));
  assert.equal(complex.namedGraphs.has('urn:c'), true);

  for (const empty of ['', '   ', '# only a comment', 'PREFIX ex: <urn:ex#>', 'BASE <urn:b#> # empty']) {
    const unchanged = applySparqlUpdate(empty, initial);
    assert.deepEqual(unchanged.defaultGraph, initial.defaultGraph);
    assert.equal(unchanged.namedGraphs.size, 0);
    assert.deepEqual(unchanged.operators, ['UPDATE']);
  }

  const cases: readonly string[] = [
    'INSERT DATA { <urn:s> <urn:p> <urn:o> } trailing',
    'INSERT DATA { <urn:s> <urn:p> <urn:o> } ; ; CLEAR DEFAULT',
    'SELEC WHERE { ?s ?p ?o }',
    'WITH <urn:g> INSERT DATA { <urn:s> <urn:p> <urn:o> }',
    'WITH <urn:g> DELETE WHERE { ?s ?p ?o }',
    'DELETE DATA { GRAPH ?g { ?s <urn:p> <urn:o> } }',
    'INSERT DATA { . }',
    'INSERT DATA { <urn:s> <urn:p> <urn:o> . GLASS <urn:g> { } }',
    'INSERT DATA { GRAPH <urn:g> { <urn:s> <urn:p> } }',
    'INSERT DATA { <urn:s> <urn:p> <urn:o> ',
    'INSERT DATA {',
    '<urn:g> CLEAR DEFAULT',
    'DELETE WHERE { GRAPH "x" { ?s ?p ?o } }',
    'DELETE WHERE { GRAPH <urn:g> { _:b <urn:p> ?o } }',
    'DELETE { _:b <urn:p> ?o } WHERE { ?s ?p ?o }',
    'CLEAR <urn:g>',
    'CREATE <urn:g>',
    'COPY GRAPH <urn:g> <urn:g2>',
    'COPY GRAPH <urn:g> TO',
    'LOAD',
    'LOAD <urn:doc> INTO <urn:g>',
    'WITH <urn:g> CREATE GRAPH <urn:g2>',
    'PREFIX bad <urn:p#> INSERT DATA { <urn:s> <urn:p> <urn:o> }',
    'BASE <urn:b#> PREFIX ex: <urn:e#> DELETE { GRAPH ?g { ?s ex:p ?o } } WHERE { GRAPH ?g { ?s ex:p ?o } }',
    'INSERT DATA { _:b <urn:p> <urn:o> } ; INSERT DATA { _:b <urn:p> <urn:o> }',
  ];
  for (const text of cases) {
    if (text.startsWith('BASE')) {
      assert.doesNotThrow(() => applySparqlUpdate(text, initial));
      continue;
    }
    expectNovaError(() => applySparqlUpdate(text, initial), 'SPARQL_PARSE_ERROR', 422);
  }
});

interface TestServer {
  readonly base: string;
  readonly server: NovaServer;
  readonly dir: string;
  close(): Promise<void>;
}

interface RawResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  readonly json: Record<string, unknown> | null;
}

async function startServer(
  options: { readonly federation?: Record<string, unknown> } = {},
): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-sparql-update-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    ...(options.federation === undefined ? {} : { federation: options.federation }),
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

async function request(
  base: string,
  method: string,
  path: string,
  options: {
    readonly body?: string;
    readonly contentType?: string;
    readonly headers?: Readonly<Record<string, string>>;
  } = {},
): Promise<RawResponse> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.contentType !== undefined) headers['content-type'] = options.contentType;
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) init.body = options.body;
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  const mediaType = response.headers.get('content-type') ?? '';
  let json: Record<string, unknown> | null = null;
  if (text.length > 0 && mediaType.includes('json')) {
    json = JSON.parse(text) as Record<string, unknown>;
  }
  return { status: response.status, headers: response.headers, text, json };
}

async function loadOntology(
  base: string,
  body: Readonly<Record<string, unknown>>,
  headers: Readonly<Record<string, string>> = {},
): Promise<void> {
  const response = await request(base, 'POST', '/jobs', {
    contentType: 'application/json',
    body: JSON.stringify({ kind: 'ONTOLOGY_LOAD', ...body }),
    headers,
  });
  assert.equal(response.status, 202, response.text);
}

test('resolveSparqlUpdateRequest validates channels, media types and using parameters', () => {
  const url = new URL('http://localhost/sparql');
  const buffer = (text: string): Buffer => Buffer.from(text, 'utf8');
  assert.equal(
    sparqlProtocolOperation({ method: 'POST', url, contentType: 'application/sparql-update', body: buffer('CLEAR DEFAULT') }),
    'update',
  );
  assert.equal(
    sparqlProtocolOperation({
      method: 'POST',
      url,
      contentType: 'application/x-www-form-urlencoded',
      body: { update: 'CLEAR DEFAULT' },
    }),
    'update',
  );
  assert.equal(
    sparqlProtocolOperation({
      method: 'POST',
      url,
      contentType: 'application/x-www-form-urlencoded',
      body: { query: 'ASK {}' },
    }),
    'query',
  );
  assert.equal(sparqlProtocolOperation({ method: 'GET', url, contentType: undefined, body: undefined }), 'query');
  assert.equal(sparqlProtocolOperation({ method: 'POST', url, contentType: 'application/sparql-update', body: 'text' }), 'update');

  const resolved = resolveSparqlUpdateRequest({
    method: 'POST',
    url: new URL('http://localhost/sparql?using-graph-uri=urn:g1&using-named-graph-uri=urn:g2'),
    contentType: 'application/sparql-update; charset=utf-8',
    body: buffer('CLEAR DEFAULT'),
  });
  assert.equal(resolved.text, 'CLEAR DEFAULT');
  assert.deepEqual(resolved.using, { defaultGraphUris: ['urn:g1'], namedGraphUris: ['urn:g2'] });

  const form = resolveSparqlUpdateRequest({
    method: 'POST',
    url,
    contentType: 'application/x-www-form-urlencoded',
    body: {
      update: 'INSERT DATA { <urn:s> <urn:p> <urn:o> }',
      'using-graph-uri': ['urn:g1', 'urn:g2'],
      'using-named-graph-uri': 'urn:g3',
    },
  });
  assert.deepEqual(form.using, {
    defaultGraphUris: ['urn:g1', 'urn:g2'],
    namedGraphUris: ['urn:g3'],
  });
  const empty = resolveSparqlUpdateRequest({
    method: 'POST',
    url,
    contentType: 'application/x-www-form-urlencoded',
    body: { update: 'CLEAR DEFAULT' },
  });
  assert.equal(empty.using, null);

  const expectError = (fn: () => unknown, code: string, status: number): NovaError => {
    try {
      fn();
    } catch (error) {
      assert.ok(error instanceof NovaError);
      assert.equal(error.code, code);
      assert.equal(error.status, status);
      return error;
    }
    assert.fail(`expected ${code}`);
  };
  expectError(
    () => resolveSparqlUpdateRequest({ method: 'GET', url, contentType: undefined, body: undefined }),
    'E_METHOD_NOT_ALLOWED',
    405,
  );
  expectError(
    () =>
      resolveSparqlUpdateRequest({
        method: 'POST',
        url: new URL('http://localhost/sparql?query=ASK%20%7B%7D'),
        contentType: 'application/sparql-update',
        body: buffer('CLEAR DEFAULT'),
      }),
    'E_VALIDATION_FAILED',
    400,
  );
  expectError(
    () =>
      resolveSparqlUpdateRequest({
        method: 'POST',
        url,
        contentType: 'application/sparql-update',
        body: 'CLEAR DEFAULT',
      }),
    'E_VALIDATION_FAILED',
    400,
  );
  expectError(
    () =>
      resolveSparqlUpdateRequest({
        method: 'POST',
        url,
        contentType: 'application/sparql-update',
        body: buffer('   '),
      }),
    'E_VALIDATION_FAILED',
    400,
  );
  expectError(
    () =>
      resolveSparqlUpdateRequest({
        method: 'POST',
        url: new URL('http://localhost/sparql?using-graph-uri=urn:g1'),
        contentType: 'application/x-www-form-urlencoded',
        body: { update: 'CLEAR DEFAULT' },
      }),
    'E_VALIDATION_FAILED',
    400,
  );
  expectError(
    () =>
      resolveSparqlUpdateRequest({
        method: 'POST',
        url,
        contentType: 'application/x-www-form-urlencoded',
        body: 'update=CLEAR+DEFAULT',
      }),
    'E_VALIDATION_FAILED',
    400,
  );
  expectError(
    () =>
      resolveSparqlUpdateRequest({
        method: 'POST',
        url,
        contentType: 'application/x-www-form-urlencoded',
        body: { update: 'CLEAR DEFAULT', query: 'ASK {}' },
      }),
    'E_VALIDATION_FAILED',
    400,
  );
  expectError(
    () =>
      resolveSparqlUpdateRequest({
        method: 'POST',
        url,
        contentType: 'application/x-www-form-urlencoded',
        body: { update: 4 },
      }),
    'E_VALIDATION_FAILED',
    400,
  );
  expectError(
    () =>
      resolveSparqlUpdateRequest({
        method: 'POST',
        url: new URL('http://localhost/sparql?using-graph-uri=not-an-iri'),
        contentType: 'application/sparql-update',
        body: buffer('CLEAR DEFAULT'),
      }),
    'E_VALIDATION_FAILED',
    400,
  );
  const unsupported = expectError(
    () =>
      resolveSparqlUpdateRequest({
        method: 'POST',
        url,
        contentType: 'text/turtle',
        body: buffer('<urn:s> <urn:p> <urn:o> .'),
      }),
    'SPARQL_UNSUPPORTED_MEDIA_TYPE',
    415,
  );
  assert.deepEqual(unsupported.context, {
    contentType: 'text/turtle',
    supported: ['application/sparql-update', 'application/x-www-form-urlencoded'],
  });
});

test('SPARQL Update over HTTP mutates datasets with permissions, idempotency and tenant isolation', async () => {
  const ts = await startServer();
  try {
    await loadOntology(ts.base, {
      ruleSetId: 'rs-u',
      encodingTag: 'nt',
      content: '<urn:seed> <urn:p> <urn:o> .',
    });
    const before = ts.server.engine.lsn;
    const update = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-update',
      headers: { 'Idempotency-Key': 'update-1' },
      body: `PREFIX ex: <urn:ex#>
        INSERT DATA { <urn:z> <urn:p> "v" . GRAPH <urn:g1> { ex:a ex:p ex:o . } } ;
        INSERT { GRAPH <urn:g2> { ?s <urn:copy> ?o } } WHERE { GRAPH <urn:g1> { ?s ?p ?o } }`,
    });
    assert.equal(update.status, 204, update.text);
    assert.equal(update.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    assert.equal(Number(update.headers.get('x-nova-applied')), before + 1);

    const graph = await request(ts.base, 'GET', '/sparql/graph?graph=urn:g2');
    assert.equal(graph.text, '<urn:ex#a> <urn:copy> <urn:ex#o> .\n');
    const datasetExport = await request(ts.base, 'GET', '/sparql/dataset');
    assert.ok(datasetExport.text.includes('"v"'));
    assert.ok(datasetExport.text.includes('<urn:ex#a> <urn:copy> <urn:ex#o> <urn:g2>'));

    const replay = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-update',
      headers: { 'Idempotency-Key': 'update-1' },
      body: `PREFIX ex: <urn:ex#>
        INSERT DATA { <urn:z> <urn:p> "v" . GRAPH <urn:g1> { ex:a ex:p ex:o . } } ;
        INSERT { GRAPH <urn:g2> { ?s <urn:copy> ?o } } WHERE { GRAPH <urn:g1> { ?s ?p ?o } }`,
    });
    assert.equal(replay.status, 204);
    assert.equal(replay.headers.get('x-nova-applied'), String(before + 1));
    const conflict = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-update',
      headers: { 'Idempotency-Key': 'update-1' },
      body: 'CLEAR DEFAULT',
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json!['code'], 'E_IDEMPOTENCY_CONFLICT');

    // Failing updates leave the LSN and dataset untouched.
    const afterUpdate = ts.server.engine.lsn;
    const failure = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-update',
      body: 'INSERT DATA { <urn:rolled> <urn:p> <urn:o> } ; DROP GRAPH <urn:missing>',
    });
    assert.equal(failure.status, 409, failure.text);
    assert.equal(failure.json!['code'], 'SPARQL_UPDATE_FAILED');
    assert.equal(ts.server.engine.lsn, afterUpdate);
    const ask = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: 'ASK { <urn:rolled> <urn:p> <urn:o> }',
    });
    assert.equal(ask.json!['boolean'], false);

    const parseError = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-update',
      body: 'INSERT DATA { ?s <urn:p> <urn:o> }',
    });
    assert.equal(parseError.status, 422);
    assert.equal(parseError.json!['code'], 'SPARQL_PARSE_ERROR');

    // Form update with protocol USING dataset selection.
    const form = await request(
      ts.base,
      'POST',
      '/sparql',
      {
        contentType: 'application/x-www-form-urlencoded',
        body: `update=${encodeURIComponent('INSERT { <urn:fromform> <urn:copied> ?o } WHERE { ?s <urn:copy> ?o }')}&using-graph-uri=${encodeURIComponent('urn:g2')}&using-named-graph-uri=${encodeURIComponent('urn:g1')}`,
      },
    );
    assert.equal(form.status, 204, form.text);
    const formAsk = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: 'ASK { <urn:fromform> <urn:copied> <urn:ex#o> }',
    });
    assert.equal(formAsk.json!['boolean'], true);

    // CLEAR, CREATE and DROP reflect in Service Description counts.
    const admin = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-update',
      body: 'CLEAR DEFAULT ; CREATE GRAPH <urn:fresh> ; DROP GRAPH <urn:g1>',
    });
    assert.equal(admin.status, 204, admin.text);
    const counts = ts.server.engine.ontologyGraphCounts();
    assert.equal(counts.defaultTriples, 0);
    assert.equal(counts.namedGraphs.some((entry) => entry.iri === 'urn:fresh' && entry.triples === 0), true);
    assert.equal(counts.namedGraphs.some((entry) => entry.iri === 'urn:g1'), false);

    // Tenant isolation and RBAC.
    const created = await request(ts.base, 'POST', '/tenants', {
      contentType: 'application/json',
      body: JSON.stringify({
        tenantId: 'acme',
        displayName: 'acme',
        quota: { concurrency: 8, rows: 100, bytes: 100000 },
      }),
    });
    assert.equal(created.status, 201, created.text);
    const acme = { 'X-Nova-Tenant': 'acme' };
    const acmeUpdate = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-update',
      headers: acme,
      body: 'INSERT DATA { <urn:acme> <urn:p> <urn:o> }',
    });
    assert.equal(acmeUpdate.status, 204, acmeUpdate.text);
    const acmeAsk = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      headers: acme,
      body: 'ASK { <urn:acme> <urn:p> <urn:o> }',
    });
    assert.equal(acmeAsk.json!['boolean'], true);
    const defaultAsk = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: 'ASK { <urn:acme> <urn:p> <urn:o> }',
    });
    assert.equal(defaultAsk.json!['boolean'], false);

    const adminBind = await request(ts.base, 'PUT', '/tenants/acme/admins/alice');
    assert.equal(adminBind.status, 200, adminBind.text);
    const alice = { 'X-Nova-Principal': 'alice' };
    for (const [name, operations] of [
      ['reader', ['novadb.query:execute']],
      ['writer', ['novadb.table:write']],
      ['both', ['novadb.query:execute', 'novadb.table:write']],
    ] as const) {
      const role = await request(ts.base, 'PUT', `/tenants/acme/roles/${name}`, {
        contentType: 'application/json',
        body: JSON.stringify({ operations }),
        headers: alice,
      });
      assert.equal(role.status, 200, role.text);
    }
    for (const [principal, role] of [
      ['bob', 'reader'],
      ['carol', 'writer'],
      ['dave', 'both'],
    ] as const) {
      const bound = await request(ts.base, 'PUT', `/tenants/acme/bindings/${principal}/${role}`, {
        contentType: 'application/json',
        body: '{}',
        headers: alice,
      });
      assert.equal(bound.status, 200, bound.text);
    }
    const bob = { ...acme, 'X-Nova-Principal': 'bob' };
    const carol = { ...acme, 'X-Nova-Principal': 'carol' };
    const dave = { ...acme, 'X-Nova-Principal': 'dave' };
    const bobUpdate = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-update',
      headers: bob,
      body: 'INSERT DATA { <urn:denied> <urn:p> <urn:o> }',
    });
    assert.equal(bobUpdate.status, 403, bobUpdate.text);
    assert.equal(bobUpdate.json!['code'], 'E_AUTHZ_FORBIDDEN');
    const carolUpdate = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-update',
      headers: carol,
      body: 'INSERT DATA { <urn:allowed> <urn:p> <urn:o> }',
    });
    assert.equal(carolUpdate.status, 204, carolUpdate.text);
    const carolForm = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/x-www-form-urlencoded',
      headers: carol,
      body: 'update=INSERT+DATA+%7B+%3Curn%3Aform%3E+%3Curn%3Ap%3E+%3Curn%3Ao%3E+%7D',
    });
    assert.equal(carolForm.status, 403, carolForm.text);
    const daveForm = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/x-www-form-urlencoded',
      headers: dave,
      body: 'update=INSERT+DATA+%7B+%3Curn%3Aform%3E+%3Curn%3Ap%3E+%3Curn%3Ao%3E+%7D',
    });
    assert.equal(daveForm.status, 204, daveForm.text);
    const daveEmpty = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-update',
      headers: dave,
      body: ' ',
    });
    assert.equal(daveEmpty.status, 400, daveEmpty.text);
    const readerQuery = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      headers: bob,
      body: 'ASK { <urn:allowed> <urn:p> <urn:o> }',
    });
    assert.equal(readerQuery.json!['boolean'], true);
    const updateParam = await request(ts.base, 'GET', `/sparql?update=${encodeURIComponent('DROP ALL')}`);
    assert.equal(updateParam.status, 422);
    assert.equal(updateParam.json!['code'], 'WRITE_STATEMENT_REJECTED');
  } finally {
    await ts.close();
  }
});

interface DocumentServer {
  readonly url: string;
  readonly requests: { readonly authorization: string | null; readonly accept: string | null }[];
  close(): Promise<void>;
}

async function startDocumentServer(): Promise<DocumentServer> {
  const requests: { authorization: string | null; accept: string | null }[] = [];
  const server: Server = createServer((incoming, outgoing) => {
    requests.push({
      authorization: (incoming.headers.authorization as string | undefined) ?? null,
      accept: (incoming.headers.accept as string | undefined) ?? null,
    });
    const path = incoming.url ?? '/';
    if (path === '/data.ttl') {
      outgoing.writeHead(200, { 'content-type': RDF_TURTLE_MEDIA_TYPE });
      outgoing.end('<urn:doc> <urn:label> "turtle" .');
      return;
    }
    if (path === '/data.nt') {
      outgoing.writeHead(200, { 'content-type': `${RDF_NTRIPLES_MEDIA_TYPE}; charset=utf-8` });
      outgoing.end('<urn:doc> <urn:label> "ntriples" .');
      return;
    }
    if (path === '/data.rdf') {
      outgoing.writeHead(200, { 'content-type': RDF_XML_MEDIA_TYPE });
      outgoing.end(
        '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:ex="urn:ex#"><rdf:Description rdf:about="urn:doc"><ex:label>rdfxml</ex:label></rdf:Description></rdf:RDF>',
      );
      return;
    }
    if (path === '/data.html') {
      outgoing.writeHead(200, { 'content-type': 'text/html' });
      outgoing.end('<html></html>');
      return;
    }
    if (path === '/notype') {
      outgoing.writeHead(200, {});
      outgoing.end('<urn:doc> <urn:label> "notype" .');
      return;
    }
    if (path === '/missing') {
      outgoing.writeHead(404, { 'content-type': 'text/plain' });
      outgoing.end('missing');
      return;
    }
    if (path === '/hang') {
      // Deliberately never responds so the loader timeout aborts the request.
      return;
    }
    outgoing.writeHead(500);
    outgoing.end('boom');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close(): Promise<void> {
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

test('SPARQL graph loader fetches RDF over HTTP within the federation allowlist', async () => {
  const docs = await startDocumentServer();
  const allowed = [`${docs.url}/data.ttl`, `${docs.url}/data.nt`, `${docs.url}/data.rdf`];
  const loader = createSparqlGraphLoader({
    allow: [...allowed, `${docs.url}/data.html`, `${docs.url}/notype`, `${docs.url}/missing`, `${docs.url}/hang`],
    authToken: 'secret-token',
    timeoutMs: 300,
    quotaPerMinute: 100,
    maxPathNodes: 1024,
    pushdown: { maxRows: 64, maxChunks: 8 },
    cache: { enabled: true, maxEntries: 128, ttlMs: 0 },
  });
  try {
    const turtle = await loader(`${docs.url}/data.ttl`);
    assert.deepEqual(serialized(turtle.triples), ['<urn:doc> <urn:label> "turtle"']);
    assert.equal(docs.requests[0]!.authorization, 'Bearer secret-token');
    assert.ok(docs.requests[0]!.accept!.includes(RDF_TURTLE_MEDIA_TYPE));

    assert.deepEqual(serialized((await loader(`${docs.url}/data.nt`)).triples), ['<urn:doc> <urn:label> "ntriples"']);
    assert.deepEqual(serialized((await loader(`${docs.url}/data.rdf`)).triples), ['<urn:doc> <urn:ex#label> "rdfxml"']);
    // Missing content type defaults to Turtle.
    assert.deepEqual(serialized((await loader(`${docs.url}/notype`)).triples), ['<urn:doc> <urn:label> "notype"']);

    await assert.rejects(
      () => loader(`${docs.url}/data.html`),
      (error: unknown) => error instanceof NovaError && error.code === 'SPARQL_UNSUPPORTED_MEDIA_TYPE',
    );
    await assert.rejects(
      () => loader(`${docs.url}/missing`),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'SPARQL_UPDATE_FAILED' &&
        error.context?.['status'] === 404,
    );
    await assert.rejects(
      () => loader(`${docs.url}/hang`),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'SPARQL_UPDATE_FAILED' &&
        error.context?.['reason'] === 'timeout',
    );
    await assert.rejects(
      () => loader('http://127.0.0.1:1/denied'),
      (error: unknown) => error instanceof NovaError && error.code === 'SERVICE_IRI_NOT_ALLOWED',
    );
    await assert.rejects(
      () => loader('not-a-url'),
      (error: unknown) => error instanceof NovaError && error.code === 'SERVICE_IRI_NOT_ALLOWED',
    );
    const plain = createSparqlGraphLoader({
      allow: [`${docs.url}/data.ttl`],
      authToken: null,
      timeoutMs: 300,
      quotaPerMinute: 100,
      maxPathNodes: 1024,
      pushdown: { maxRows: 64, maxChunks: 8 },
      cache: { enabled: true, maxEntries: 128, ttlMs: 0 },
    });
    await plain(`${docs.url}/data.ttl`);
    assert.equal(docs.requests.at(-1)!.authorization, null);
    // Connection refused surfaces as a network failure.
    const unreachable = createSparqlGraphLoader({
      allow: ['http://127.0.0.1:1/data.ttl'],
      authToken: null,
      timeoutMs: 300,
      quotaPerMinute: 100,
      maxPathNodes: 1024,
      pushdown: { maxRows: 64, maxChunks: 8 },
      cache: { enabled: true, maxEntries: 128, ttlMs: 0 },
    });
    await assert.rejects(
      () => unreachable('http://127.0.0.1:1/data.ttl'),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'SPARQL_UPDATE_FAILED' &&
        error.context?.['reason'] === 'network',
    );
    // HTTPS sources take the TLS client path and report transport failures the same way.
    const secureUnreachable = createSparqlGraphLoader({
      allow: ['https://127.0.0.1:1/data.ttl'],
      authToken: null,
      timeoutMs: 300,
      quotaPerMinute: 100,
      maxPathNodes: 1024,
      pushdown: { maxRows: 64, maxChunks: 8 },
      cache: { enabled: true, maxEntries: 128, ttlMs: 0 },
    });
    await assert.rejects(
      () => secureUnreachable('https://127.0.0.1:1/data.ttl'),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'SPARQL_UPDATE_FAILED' &&
        error.context?.['reason'] === 'network',
    );
  } finally {
    await docs.close();
  }
});

test('LOAD updates run end-to-end through the HTTP update endpoint', async () => {
  const docs = await startDocumentServer();
  const ts = await startServer({
    federation: {
      allow: [`${docs.url}/data.ttl`, `${docs.url}/missing`],
      timeoutMs: 2000,
      quotaPerMinute: 50,
    },
  });
  try {
    const loaded = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-update',
      body: `LOAD <${docs.url}/data.ttl> INTO GRAPH <urn:loaded> ; INSERT { <urn:summary> <urn:has> ?s } WHERE { GRAPH <urn:loaded> { ?s ?p ?o } }`,
    });
    assert.equal(loaded.status, 204, loaded.text);
    const ask = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: 'ASK { <urn:summary> <urn:has> <urn:doc> }',
    });
    assert.equal(ask.json!['boolean'], true);
    const graph = await request(ts.base, 'GET', '/sparql/graph?graph=urn:loaded');
    assert.equal(graph.text, '<urn:doc> <urn:label> "turtle" .\n');

    const missing = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-update',
      body: `LOAD <${docs.url}/missing>`,
    });
    assert.equal(missing.status, 409, missing.text);
    assert.equal(missing.json!['code'], 'SPARQL_UPDATE_FAILED');
    const silent = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-update',
      body: `LOAD SILENT <${docs.url}/missing>`,
    });
    assert.equal(silent.status, 204, silent.text);
    const disallowed = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-update',
      body: 'LOAD <http://127.0.0.1:1/disallowed>',
    });
    assert.equal(disallowed.status, 422, disallowed.text);
    assert.equal(disallowed.json!['code'], 'SERVICE_IRI_NOT_ALLOWED');
  } finally {
    await ts.close();
    await docs.close();
  }
});

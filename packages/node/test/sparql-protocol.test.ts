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
  RDF_NQUADS_MEDIA_TYPE,
  RDF_NTRIPLES_MEDIA_TYPE,
  RDF_TRIG_MEDIA_TYPE,
  RDF_TURTLE_MEDIA_TYPE,
  RDF_XML_MEDIA_TYPE,
  SPARQL_RESULTS_CSV_MEDIA_TYPE,
  SPARQL_RESULTS_JSON_MEDIA_TYPE,
  SPARQL_RESULTS_TEXT_TSV_MEDIA_TYPE,
  SPARQL_RESULTS_TSV_MEDIA_TYPE,
  SPARQL_RESULTS_XML_MEDIA_TYPE,
  formatNQuadsDataset,
  formatNTriplesGraph,
  formatRdfXmlGraph,
  formatSparqlResultsCsv,
  formatSparqlResultsJson,
  formatSparqlResultsTsv,
  formatSparqlResultsXml,
  formatTrigDataset,
  parseNQuads,
  parseRdfXml,
  parseTrig,
  type RdfTerm,
  type RdfTriple,
  type SparqlAskResult,
  type SparqlSelectResult,
} from '../src/ontology/index.ts';
import {
  SPARQL_PROTOCOL_ROUTE,
  SPARQL_PROTOCOL_ROUTE_HEADER,
  describeSparqlService,
  isGraphStoreMultipart,
  isSparqlProtocolPath,
  renderGraphStoreGraph,
  renderSparqlResult,
  renderSparqlServiceDescription,
  resolveGraphStoreMultipart,
  resolveGraphStoreTarget,
  resolveGraphStoreWrite,
  resolveSparqlQueryRequest,
} from '../src/http/sparql-protocol.ts';

const XSD = 'http://www.w3.org/2001/XMLSchema#';

function iri(value: string): RdfTerm {
  return { kind: 'iri', iri: value };
}

function literal(value: string, options: { datatype?: string; language?: string } = {}): RdfTerm {
  return {
    kind: 'literal',
    value,
    datatype: options.datatype ?? null,
    language: options.language ?? null,
  };
}

function xsd(local: string): string {
  return `${XSD}${local}`;
}

function triple(subject: string, predicate: string, object: RdfTerm): RdfTriple {
  return { subject: { kind: 'iri', iri: subject }, predicate, object };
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

test('formatSparqlResultsJson renders typed terms, omits unbound cells and answers ASK', () => {
  const select: SparqlSelectResult = {
    kind: 'select',
    variables: ['s', 'o', 'n', 'missing'],
    rows: [
      [
        iri('urn:a'),
        literal('plain'),
        literal('hola', { language: 'es' }),
        undefined,
      ],
      [
        { kind: 'bnode', label: 'b1' },
        literal('30', { datatype: xsd('integer') }),
        literal('',
          { language: 'en' }),
        undefined,
      ],
    ],
  };
  const parsed = JSON.parse(formatSparqlResultsJson(select)) as {
    head: { vars: string[] };
    results: { bindings: Record<string, Record<string, string>>[] };
  };
  assert.deepEqual(parsed.head, { vars: ['s', 'o', 'n', 'missing'] });
  assert.deepEqual(parsed.results.bindings[0], {
    s: { type: 'uri', value: 'urn:a' },
    o: { type: 'literal', value: 'plain' },
    n: { type: 'literal', value: 'hola', 'xml:lang': 'es' },
  });
  assert.deepEqual(parsed.results.bindings[1], {
    s: { type: 'bnode', value: 'b1' },
    o: { type: 'literal', value: '30', datatype: xsd('integer') },
    n: { type: 'literal', value: '', 'xml:lang': 'en' },
  });
  assert.equal('missing' in parsed.results.bindings[0]!, false);

  const yes: SparqlAskResult = { kind: 'ask', boolean: true };
  assert.equal(formatSparqlResultsJson(yes), '{"head":{},"boolean":true}');
  assert.equal(formatSparqlResultsJson({ kind: 'ask', boolean: false }), '{"head":{},"boolean":false}');
});

test('formatSparqlResultsTsv writes headers, escapes literals and leaves unbound cells empty', () => {
  const result: SparqlSelectResult = {
    kind: 'select',
    variables: ['s', 'o', 'u'],
    rows: [
      [iri('urn:a'), literal('line\tbreak "q" \\ end'), undefined],
      [
        { kind: 'bnode', label: 'b1' },
        literal('30', { datatype: xsd('integer') }),
        literal('bonjour', { language: 'fr' }),
      ],
    ],
  };
  const expected = [
    '?s\t?o\t?u',
    '<urn:a>\t"line\\tbreak \\"q\\" \\\\ end"\t',
    `_:b1\t"30"^^<${xsd('integer')}>\t"bonjour"@fr`,
    '',
  ].join('\n');
  assert.equal(formatSparqlResultsTsv(result), expected);
});

test('formatSparqlResultsXml renders SELECT and ASK with XML escaping', () => {
  const select: SparqlSelectResult = {
    kind: 'select',
    variables: ['s', 'o', 'n', 'typed', 'missing'],
    rows: [
      [
        iri('urn:a?x=1&y=2'),
        literal('a < b & c > d "q" \r\n\t\u0008'),
        literal('hola', { language: 'es' }),
        literal('30', { datatype: xsd('integer') }),
        undefined,
      ],
      [{ kind: 'bnode', label: 'b1' }, literal('plain'), undefined, undefined, undefined],
    ],
  };
  const xml = formatSparqlResultsXml(select);
  assert.ok(
    xml.startsWith(
      '<?xml version="1.0"?>\n<sparql xmlns="http://www.w3.org/2005/sparql-results#">\n  <head>\n',
    ),
  );
  assert.ok(xml.includes('    <variable name="s"/>\n'));
  assert.ok(xml.includes('    <variable name="missing"/>\n'));
  assert.ok(xml.includes('      <binding name="s"><uri>urn:a?x=1&amp;y=2</uri></binding>'));
  assert.ok(
    xml.includes(
      '      <binding name="o"><literal>a &lt; b &amp; c &gt; d "q" &#13;\n\t&#8;</literal></binding>',
    ),
  );
  assert.ok(xml.includes('      <binding name="n"><literal xml:lang="es">hola</literal></binding>'));
  assert.ok(
    xml.includes(
      `      <binding name="typed"><literal datatype="${xsd('integer')}">30</literal></binding>`,
    ),
  );
  assert.equal(xml.includes('<binding name="missing">'), false);
  assert.ok(xml.includes('      <binding name="s"><bnode>b1</bnode></binding>'));
  assert.ok(xml.includes('      <binding name="o"><literal>plain</literal></binding>'));
  assert.ok(xml.endsWith('  </results>\n</sparql>\n'));

  // Attribute escaping covers ampersand, angle brackets, quotes and control characters.
  const attributes = formatSparqlResultsXml({
    kind: 'select',
    variables: ['v&<>"\t'],
    rows: [],
  });
  assert.ok(attributes.includes('    <variable name="v&amp;&lt;&gt;&quot;&#9;"/>\n'));
  assert.ok(attributes.includes('  <results/>\n'));

  // An empty variable list still emits head and results elements.
  const noVariables = formatSparqlResultsXml({ kind: 'select', variables: [], rows: [[]] });
  assert.ok(noVariables.includes('  <head/>\n'));
  assert.ok(noVariables.includes('    <result>\n    </result>\n'));

  assert.equal(
    formatSparqlResultsXml({ kind: 'ask', boolean: true }),
    '<?xml version="1.0"?>\n<sparql xmlns="http://www.w3.org/2005/sparql-results#">\n  <head/>\n  <boolean>true</boolean>\n</sparql>\n',
  );
  assert.ok(formatSparqlResultsXml({ kind: 'ask', boolean: false }).includes('<boolean>false</boolean>'));
});

test('formatSparqlResultsCsv writes RFC 4180 fields and CRLF rows', () => {
  const result: SparqlSelectResult = {
    kind: 'select',
    variables: ['s', 'label', 'n'],
    rows: [
      [iri('urn:a'), literal('plain'), literal('7', { datatype: xsd('integer') })],
      [{ kind: 'bnode', label: 'b1' }, literal('has, comma'), undefined],
      [iri('urn:b'), literal('say "hi"'), literal('line\nbreak\r\nend')],
    ],
  };
  assert.equal(
    formatSparqlResultsCsv(result),
    [
      's,label,n',
      'urn:a,plain,7',
      '_:b1,"has, comma",',
      'urn:b,"say ""hi""","line\nbreak\r\nend"',
      '',
    ].join('\r\n'),
  );
  assert.equal(formatSparqlResultsCsv({ kind: 'select', variables: ['x'], rows: [] }), 'x\r\n');
});

test('formatNTriplesGraph deduplicates, sorts and emits empty graphs as empty text', () => {
  const triples: RdfTriple[] = [
    triple('urn:b', 'urn:p', literal('two')),
    triple('urn:a', 'urn:p', iri('urn:c')),
    triple('urn:b', 'urn:p', literal('two')),
  ];
  assert.equal(
    formatNTriplesGraph(triples),
    '<urn:a> <urn:p> <urn:c> .\n<urn:b> <urn:p> "two" .\n',
  );
  assert.equal(formatNTriplesGraph([]), '');
});

test('formatRdfXmlGraph groups descriptions, splits QNames and round-trips through the parser', () => {
  const triples: RdfTriple[] = [
    triple('urn:alice', 'http://example.org/ns#name', literal('Alice & <Bob>')),
    {
      subject: { kind: 'iri', iri: 'urn:alice' },
      predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
      object: iri('http://example.org/ns#Person'),
    },
    triple('urn:alice', 'http://example.org/ns#greeting', literal('hola', { language: 'es' })),
    triple('urn:alice', 'http://example.org/ns#age', literal('30', { datatype: xsd('integer') })),
    triple('urn:alice', 'http://example.org/ns#knows', iri('urn:bob')),
    triple('urn:alice', 'http://example.org/ns#name', literal('Alice & <Bob>')),
  ];
  const xml = formatRdfXmlGraph(triples);
  assert.equal(
    xml,
    [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:ns1="http://example.org/ns#">',
      '  <rdf:Description rdf:about="urn:alice">',
      '    <ns1:age rdf:datatype="http://www.w3.org/2001/XMLSchema#integer">30</ns1:age>',
      '    <ns1:greeting xml:lang="es">hola</ns1:greeting>',
      '    <ns1:knows rdf:resource="urn:bob"/>',
      '    <ns1:name>Alice &amp; &lt;Bob&gt;</ns1:name>',
      '    <rdf:type rdf:resource="http://example.org/ns#Person"/>',
      '  </rdf:Description>',
      '</rdf:RDF>',
      '',
    ].join('\n'),
  );
  assert.equal(formatNTriplesGraph(parseRdfXml(xml)), formatNTriplesGraph(triples));

  const controlLiteral = 'line\r\nbreak\ttab & <tag>';
  const escaped = formatRdfXmlGraph([triple('urn:a', 'urn:label', literal(controlLiteral))]);
  assert.ok(escaped.includes('>line&#13;\nbreak\ttab &amp; &lt;tag&gt;</ns1:label>'));
  assert.equal(
    formatNTriplesGraph(parseRdfXml(escaped)),
    formatNTriplesGraph([triple('urn:a', 'urn:label', literal(controlLiteral))]),
  );

  const empty = formatRdfXmlGraph([]);
  assert.equal(
    empty,
    '<?xml version="1.0" encoding="utf-8"?>\n<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">\n</rdf:RDF>\n',
  );
  assert.deepEqual(parseRdfXml(empty), []);
});

test('formatRdfXmlGraph relabels blank nodes and rejects predicates without a QName', () => {
  const invalid = { kind: 'bnode' as const, label: '1bad' };
  const valid = { kind: 'bnode' as const, label: 'nb0' };
  const xml = formatRdfXmlGraph([
    { subject: invalid, predicate: 'urn:p', object: literal('v') },
    { subject: { kind: 'iri', iri: 'urn:a' }, predicate: 'urn:has', object: invalid },
    { subject: valid, predicate: 'urn:p', object: literal('w') },
  ]);
  assert.equal(
    xml,
    [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:ns1="urn:">',
      '  <rdf:Description rdf:about="urn:a">',
      '    <ns1:has rdf:nodeID="nb1"/>',
      '  </rdf:Description>',
      '  <rdf:Description rdf:nodeID="nb1">',
      '    <ns1:p>v</ns1:p>',
      '  </rdf:Description>',
      '  <rdf:Description rdf:nodeID="nb0">',
      '    <ns1:p>w</ns1:p>',
      '  </rdf:Description>',
      '</rdf:RDF>',
      '',
    ].join('\n'),
  );
  const error = expectNovaError(
    () => formatRdfXmlGraph([triple('urn:a', 'urn:trailing/', literal('v'))]),
    'SPARQL_NOT_ACCEPTABLE',
    406,
  );
  assert.deepEqual(error.context, { mediaType: RDF_XML_MEDIA_TYPE, predicate: 'urn:trailing/' });
});

test('formatNQuadsDataset and formatTrigDataset serialize default and named graphs deterministically', () => {
  const dataset = {
    defaultGraph: [
      triple('urn:d', 'urn:p', literal('default')),
      triple('urn:d', 'urn:p', literal('default')),
    ],
    namedGraphs: new Map<string, readonly RdfTriple[]>([
      ['urn:g2', [triple('urn:y', 'urn:p', literal('two'))]],
      [
        'urn:g1',
        [
          triple('urn:x', 'urn:p', iri('urn:o')),
          triple('urn:x', 'urn:p', iri('urn:o')),
        ],
      ],
    ]),
  };
  assert.equal(
    formatNQuadsDataset(dataset),
    [
      '<urn:d> <urn:p> "default" .',
      '<urn:x> <urn:p> <urn:o> <urn:g1> .',
      '<urn:y> <urn:p> "two" <urn:g2> .',
      '',
    ].join('\n'),
  );
  const trig = formatTrigDataset(dataset);
  assert.equal(
    trig,
    [
      '<urn:d> <urn:p> "default" .',
      '<urn:g1> {',
      '  <urn:x> <urn:p> <urn:o> .',
      '}',
      '<urn:g2> {',
      '  <urn:y> <urn:p> "two" .',
      '}',
      '',
    ].join('\n'),
  );
  const reparsed = parseTrig(trig);
  assert.equal(formatNTriplesGraph(reparsed.defaultGraph), '<urn:d> <urn:p> "default" .\n');
  assert.equal(formatNTriplesGraph(reparsed.namedGraphs.get('urn:g1')!), '<urn:x> <urn:p> <urn:o> .\n');
  assert.equal(formatNTriplesGraph(reparsed.namedGraphs.get('urn:g2')!), '<urn:y> <urn:p> "two" .\n');
  assert.equal(formatNQuadsDataset({ defaultGraph: [], namedGraphs: new Map() }), '');
  assert.equal(formatTrigDataset({ defaultGraph: [], namedGraphs: new Map() }), '');
  assert.equal(
    formatTrigDataset({ defaultGraph: [], namedGraphs: new Map([['urn:empty', []]]) }),
    '<urn:empty> {\n}\n',
  );
  assert.equal(
    formatNQuadsDataset({ defaultGraph: [], namedGraphs: new Map([['urn:empty', []]]) }),
    '',
  );
});

test('renderSparqlResult negotiates select, ask and graph representations', () => {
  const select: SparqlSelectResult = {
    kind: 'select',
    variables: ['s'],
    rows: [[iri('urn:a')]],
  };
  const ask: SparqlAskResult = { kind: 'ask', boolean: true };
  const graph = {
    kind: 'graph' as const,
    triples: [triple('urn:a', 'urn:p', literal('x'))],
  };

  const jsonDefault = renderSparqlResult(select, undefined);
  assert.equal(jsonDefault.contentType, `${SPARQL_RESULTS_JSON_MEDIA_TYPE}; charset=utf-8`);
  assert.equal(jsonDefault.headers[SPARQL_PROTOCOL_ROUTE_HEADER], SPARQL_PROTOCOL_ROUTE);
  assert.equal(jsonDefault.headers['vary'], 'accept');
  assert.equal(jsonDefault.body, formatSparqlResultsJson(select));

  assert.equal(renderSparqlResult(select, '   ').contentType, `${SPARQL_RESULTS_JSON_MEDIA_TYPE}; charset=utf-8`);

  const tsv = renderSparqlResult(select, SPARQL_RESULTS_TSV_MEDIA_TYPE);
  assert.equal(tsv.contentType, `${SPARQL_RESULTS_TSV_MEDIA_TYPE}; charset=utf-8`);
  assert.equal(tsv.body, formatSparqlResultsTsv(select));

  const legacyTsv = renderSparqlResult(
    select,
    `${SPARQL_RESULTS_TSV_MEDIA_TYPE};q=0.4, ${SPARQL_RESULTS_TEXT_TSV_MEDIA_TYPE};q=0.9`,
  );
  assert.equal(legacyTsv.contentType, `${SPARQL_RESULTS_TEXT_TSV_MEDIA_TYPE}; charset=utf-8`);

  // An extension parameter without a value and an unknown parameter are ignored.
  const withParams = renderSparqlResult(
    select,
    `${SPARQL_RESULTS_JSON_MEDIA_TYPE};level=1;flag;q=0.3, ${SPARQL_RESULTS_TSV_MEDIA_TYPE};q=0.8`,
  );
  assert.equal(withParams.contentType, `${SPARQL_RESULTS_TSV_MEDIA_TYPE}; charset=utf-8`);

  const xmlChoice = renderSparqlResult(select, SPARQL_RESULTS_XML_MEDIA_TYPE);
  assert.equal(xmlChoice.contentType, `${SPARQL_RESULTS_XML_MEDIA_TYPE}; charset=utf-8`);
  assert.equal(xmlChoice.body, formatSparqlResultsXml(select));

  const csvChoice = renderSparqlResult(select, SPARQL_RESULTS_CSV_MEDIA_TYPE);
  assert.equal(csvChoice.contentType, `${SPARQL_RESULTS_CSV_MEDIA_TYPE}; charset=utf-8`);
  assert.equal(csvChoice.body, formatSparqlResultsCsv(select));

  // More specific ranges decide acceptability: an exact q=0 excludes JSON.
  const exactZero = renderSparqlResult(
    select,
    `${SPARQL_RESULTS_JSON_MEDIA_TYPE};q=0, */*;q=0.5`,
  );
  assert.equal(exactZero.contentType, `${SPARQL_RESULTS_XML_MEDIA_TYPE}; charset=utf-8`);

  // A type wildcard matches JSON before the server tries TSV.
  assert.equal(renderSparqlResult(select, 'application/*').contentType, `${SPARQL_RESULTS_JSON_MEDIA_TYPE}; charset=utf-8`);
  assert.equal(renderSparqlResult(select, 'text/*').contentType, `${SPARQL_RESULTS_TEXT_TSV_MEDIA_TYPE}; charset=utf-8`);
  assert.equal(renderSparqlResult(select, '*/*').contentType, `${SPARQL_RESULTS_JSON_MEDIA_TYPE}; charset=utf-8`);

  // Equal quality and specificity keep the earliest client range.
  const earliest = renderSparqlResult(
    select,
    `${SPARQL_RESULTS_TSV_MEDIA_TYPE};q=0.8, ${SPARQL_RESULTS_JSON_MEDIA_TYPE};q=0.8`,
  );
  assert.equal(earliest.contentType, `${SPARQL_RESULTS_TSV_MEDIA_TYPE}; charset=utf-8`);

  // Duplicate matching ranges of equal specificity pick the higher quality one.
  const duplicateRanges = renderSparqlResult(
    select,
    `${SPARQL_RESULTS_JSON_MEDIA_TYPE};q=0.2, ${SPARQL_RESULTS_JSON_MEDIA_TYPE};q=0.7, ${SPARQL_RESULTS_TSV_MEDIA_TYPE};q=0.5`,
  );
  assert.equal(duplicateRanges.contentType, `${SPARQL_RESULTS_JSON_MEDIA_TYPE}; charset=utf-8`);

  // A later duplicate range with lower quality never overrides a higher one.
  const lowerDuplicate = renderSparqlResult(
    select,
    `${SPARQL_RESULTS_JSON_MEDIA_TYPE};q=0.8, ${SPARQL_RESULTS_JSON_MEDIA_TYPE};q=0.2, ${SPARQL_RESULTS_TSV_MEDIA_TYPE};q=0.5`,
  );
  assert.equal(lowerDuplicate.contentType, `${SPARQL_RESULTS_JSON_MEDIA_TYPE}; charset=utf-8`);

  // Duplicate matching ranges of equal quality pick the earlier range.
  const duplicateEqual = renderSparqlResult(
    select,
    `*/*;q=0.4, ${SPARQL_RESULTS_JSON_MEDIA_TYPE};q=0.4`,
  );
  assert.equal(duplicateEqual.contentType, `${SPARQL_RESULTS_JSON_MEDIA_TYPE}; charset=utf-8`);

  // A later duplicate range with identical quality and specificity does not replace the first.
  const duplicateLater = renderSparqlResult(
    select,
    `${SPARQL_RESULTS_JSON_MEDIA_TYPE};q=0.5, ${SPARQL_RESULTS_JSON_MEDIA_TYPE};q=0.5, ${SPARQL_RESULTS_TSV_MEDIA_TYPE};q=0.5`,
  );
  assert.equal(duplicateLater.contentType, `${SPARQL_RESULTS_JSON_MEDIA_TYPE}; charset=utf-8`);

  for (const accept of [
    'text/html',
    'not-a-range',
    'text/ta b',
    `${SPARQL_RESULTS_JSON_MEDIA_TYPE};q=2`,
    '*/json',
    `${SPARQL_RESULTS_JSON_MEDIA_TYPE};q=0`,
    'application/*;q=0, text/*;q=0',
  ]) {
    expectNovaError(() => renderSparqlResult(select, accept), 'SPARQL_NOT_ACCEPTABLE', 406);
  }

  assert.equal(renderSparqlResult(ask, undefined).body, '{"head":{},"boolean":true}');
  assert.equal(renderSparqlResult(ask, 'application/*').contentType, `${SPARQL_RESULTS_JSON_MEDIA_TYPE}; charset=utf-8`);
  const askXml = renderSparqlResult(ask, SPARQL_RESULTS_XML_MEDIA_TYPE);
  assert.equal(askXml.contentType, `${SPARQL_RESULTS_XML_MEDIA_TYPE}; charset=utf-8`);
  assert.ok(askXml.body.includes('<boolean>true</boolean>'));
  expectNovaError(
    () => renderSparqlResult(ask, SPARQL_RESULTS_TSV_MEDIA_TYPE),
    'SPARQL_NOT_ACCEPTABLE',
    406,
  );
  expectNovaError(
    () => renderSparqlResult(ask, SPARQL_RESULTS_CSV_MEDIA_TYPE),
    'SPARQL_NOT_ACCEPTABLE',
    406,
  );

  const ntriples = renderSparqlResult(graph, undefined);
  assert.equal(ntriples.contentType, `${RDF_NTRIPLES_MEDIA_TYPE}; charset=utf-8`);
  assert.equal(ntriples.body, '<urn:a> <urn:p> "x" .\n');
  const turtle = renderSparqlResult(graph, `${RDF_TURTLE_MEDIA_TYPE};q=0.9`);
  assert.equal(turtle.contentType, `${RDF_TURTLE_MEDIA_TYPE}; charset=utf-8`);
  const rdfXml = renderSparqlResult(graph, RDF_XML_MEDIA_TYPE);
  assert.equal(rdfXml.contentType, `${RDF_XML_MEDIA_TYPE}; charset=utf-8`);
  assert.equal(
    formatNTriplesGraph(parseRdfXml(rdfXml.body)),
    '<urn:a> <urn:p> "x" .\n',
  );
  expectNovaError(
    () => renderSparqlResult(graph, SPARQL_RESULTS_JSON_MEDIA_TYPE),
    'SPARQL_NOT_ACCEPTABLE',
    406,
  );

  const storeDefault = renderGraphStoreGraph(graph.triples, undefined);
  assert.equal(storeDefault.contentType, `${RDF_NTRIPLES_MEDIA_TYPE}; charset=utf-8`);
  assert.equal(storeDefault.headers[SPARQL_PROTOCOL_ROUTE_HEADER], SPARQL_PROTOCOL_ROUTE);
  const storeTurtle = renderGraphStoreGraph(graph.triples, RDF_TURTLE_MEDIA_TYPE);
  assert.equal(storeTurtle.contentType, `${RDF_TURTLE_MEDIA_TYPE}; charset=utf-8`);
  const storeRdfXml = renderGraphStoreGraph(graph.triples, RDF_XML_MEDIA_TYPE);
  assert.equal(storeRdfXml.contentType, `${RDF_XML_MEDIA_TYPE}; charset=utf-8`);
  assert.equal(storeRdfXml.body, rdfXml.body);
  expectNovaError(
    () => renderGraphStoreGraph(graph.triples, 'text/html'),
    'SPARQL_NOT_ACCEPTABLE',
    406,
  );
});

test('resolveSparqlQueryRequest normalizes query channels, datasets and update refusals', () => {
  const select = 'SELECT * WHERE { ?s ?p ?o }';

  assert.deepEqual(
    resolveSparqlQueryRequest({
      method: 'GET',
      url: new URL(`http://h/sparql?query=${encodeURIComponent(select)}`),
      contentType: undefined,
      body: undefined,
    }),
    { text: select, dataset: null },
  );
  assert.deepEqual(
    resolveSparqlQueryRequest({
      method: 'HEAD',
      url: new URL(`http://h/sparql?query=${encodeURIComponent(select)}&named-graph-uri=urn:n1`),
      contentType: undefined,
      body: undefined,
    }),
    { text: select, dataset: { defaultGraphUris: [], namedGraphUris: ['urn:n1'] } },
  );
  assert.deepEqual(
    resolveSparqlQueryRequest({
      method: 'GET',
      url: new URL(
        `http://h/sparql?query=${encodeURIComponent(select)}&default-graph-uri=urn:g1&default-graph-uri=urn:g2&named-graph-uri=urn:n1`,
      ),
      contentType: undefined,
      body: undefined,
    }),
    {
      text: select,
      dataset: { defaultGraphUris: ['urn:g1', 'urn:g2'], namedGraphUris: ['urn:n1'] },
    },
  );
  assert.deepEqual(
    resolveSparqlQueryRequest({
      method: 'GET',
      url: new URL(`http://h/sparql?query=${encodeURIComponent(select)}&named-graph-uri=urn:n1`),
      contentType: undefined,
      body: undefined,
    }),
    { text: select, dataset: { defaultGraphUris: [], namedGraphUris: ['urn:n1'] } },
  );
  for (const url of [
    'http://h/sparql',
    `http://h/sparql?query=${encodeURIComponent('   ')}`,
    'http://h/sparql?limit=1',
  ]) {
    expectNovaError(
      () =>
        resolveSparqlQueryRequest({
          method: 'GET',
          url: new URL(url),
          contentType: undefined,
          body: undefined,
        }),
      'E_VALIDATION_FAILED',
      400,
    );
  }
  for (const parameter of ['default-graph-uri', 'named-graph-uri']) {
    const error = expectNovaError(
      () =>
        resolveSparqlQueryRequest({
          method: 'GET',
          url: new URL(`http://h/sparql?query=x&${parameter}=relative%20graph`),
          contentType: undefined,
          body: undefined,
        }),
      'E_VALIDATION_FAILED',
      400,
    );
    assert.deepEqual(error.context, { parameter });
  }
  const updateParameter = expectNovaError(
    () =>
      resolveSparqlQueryRequest({
        method: 'GET',
        url: new URL('http://h/sparql?update=INSERT%20DATA%20%7B%7D'),
        contentType: undefined,
        body: undefined,
      }),
    'WRITE_STATEMENT_REJECTED',
    422,
  );
  assert.deepEqual(updateParameter.context, {
    protocol: 'sparql',
    channel: 'update-parameter',
    method: 'GET',
  });

  expectNovaError(
    () =>
      resolveSparqlQueryRequest({
        method: 'POST',
        url: new URL('http://h/sparql?query=x'),
        contentType: 'application/sparql-query',
        body: Buffer.from(select),
      }),
    'E_VALIDATION_FAILED',
    400,
  );

  assert.deepEqual(
    resolveSparqlQueryRequest({
      method: 'POST',
      url: new URL('http://h/sparql'),
      contentType: 'application/sparql-query; charset=utf-8',
      body: Buffer.from(select),
    }),
    { text: select, dataset: null },
  );
  assert.deepEqual(
    resolveSparqlQueryRequest({
      method: 'POST',
      url: new URL('http://h/sparql?default-graph-uri=urn:g1&named-graph-uri=urn:n1'),
      contentType: 'application/sparql-query',
      body: Buffer.from(select),
    }),
    { text: select, dataset: { defaultGraphUris: ['urn:g1'], namedGraphUris: ['urn:n1'] } },
  );
  expectNovaError(
    () =>
      resolveSparqlQueryRequest({
        method: 'POST',
        url: new URL('http://h/sparql'),
        contentType: 'application/sparql-query',
        body: undefined,
      }),
    'E_VALIDATION_FAILED',
    400,
  );
  expectNovaError(
    () =>
      resolveSparqlQueryRequest({
        method: 'POST',
        url: new URL('http://h/sparql'),
        contentType: 'application/sparql-query',
        body: Buffer.from(' \n '),
      }),
    'E_VALIDATION_FAILED',
    400,
  );
  const updateBody = expectNovaError(
    () =>
      resolveSparqlQueryRequest({
        method: 'POST',
        url: new URL('http://h/sparql'),
        contentType: 'application/sparql-update',
        body: Buffer.from('CLEAR DEFAULT'),
      }),
    'WRITE_STATEMENT_REJECTED',
    422,
  );
  assert.deepEqual(updateBody.context, {
    protocol: 'sparql',
    channel: 'update-body',
    contentType: 'application/sparql-update',
  });

  assert.deepEqual(
    resolveSparqlQueryRequest({
      method: 'POST',
      url: new URL('http://h/sparql'),
      contentType: 'application/x-www-form-urlencoded',
      body: { query: select },
    }),
    { text: select, dataset: null },
  );
  assert.deepEqual(
    resolveSparqlQueryRequest({
      method: 'POST',
      url: new URL('http://h/sparql'),
      contentType: 'application/x-www-form-urlencoded',
      body: {
        query: select,
        'default-graph-uri': 'urn:g1',
        'named-graph-uri': ['urn:n1', 'urn:n2'],
      },
    }),
    {
      text: select,
      dataset: { defaultGraphUris: ['urn:g1'], namedGraphUris: ['urn:n1', 'urn:n2'] },
    },
  );
  const badFormIri = expectNovaError(
    () =>
      resolveSparqlQueryRequest({
        method: 'POST',
        url: new URL('http://h/sparql'),
        contentType: 'application/x-www-form-urlencoded',
        body: { query: select, 'named-graph-uri': 'relative' },
      }),
    'E_VALIDATION_FAILED',
    400,
  );
  assert.deepEqual(badFormIri.context, { parameter: 'named-graph-uri' });
  expectNovaError(
    () =>
      resolveSparqlQueryRequest({
        method: 'POST',
        url: new URL('http://h/sparql'),
        contentType: 'application/x-www-form-urlencoded',
        body: { query: select, 'default-graph-uri': 1 },
      }),
    'E_VALIDATION_FAILED',
    400,
  );
  expectNovaError(
    () =>
      resolveSparqlQueryRequest({
        method: 'POST',
        url: new URL('http://h/sparql?default-graph-uri=urn:g1'),
        contentType: 'application/x-www-form-urlencoded',
        body: { query: select },
      }),
    'E_VALIDATION_FAILED',
    400,
  );
  const updateForm = expectNovaError(
    () =>
      resolveSparqlQueryRequest({
        method: 'POST',
        url: new URL('http://h/sparql'),
        contentType: 'application/x-www-form-urlencoded',
        body: { update: 'DROP ALL' },
      }),
    'WRITE_STATEMENT_REJECTED',
    422,
  );
  assert.deepEqual(updateForm.context, { protocol: 'sparql', channel: 'update-form' });
  for (const body of [undefined, {}, { query: '   ' }, { query: select, extra: 'x' }]) {
    expectNovaError(
      () =>
        resolveSparqlQueryRequest({
          method: 'POST',
          url: new URL('http://h/sparql'),
          contentType: 'application/x-www-form-urlencoded',
          body,
        }),
      'E_VALIDATION_FAILED',
      400,
    );
  }

  for (const contentType of [undefined, 'text/plain']) {
    const error = expectNovaError(
      () =>
        resolveSparqlQueryRequest({
          method: 'POST',
          url: new URL('http://h/sparql'),
          contentType,
          body: Buffer.from('x'),
        }),
      'SPARQL_UNSUPPORTED_MEDIA_TYPE',
      415,
    );
    assert.equal(error.context?.['contentType'], contentType ?? null);
  }
});

test('resolveGraphStoreTarget validates targets and resolveGraphStoreWrite parses write bodies', () => {
  assert.equal(resolveGraphStoreTarget(new URL('http://h/sparql/graph?default')), null);
  assert.equal(resolveGraphStoreTarget(new URL('http://h/sparql/graph?graph=urn:g')), 'urn:g');
  assert.equal(
    resolveGraphStoreTarget(new URL('http://h/sparql/graph?graph=https%3A%2F%2Fexample.org%2Fg')),
    'https://example.org/g',
  );
  for (const search of [
    '',
    '?default&graph=urn:g',
    '?graph=',
    '?graph=relative',
    '?graph=%3Curn%3Ag%3E',
    '?graph=urn%3Ag%20x',
    '?graph=urn:g&extra=1',
  ]) {
    expectNovaError(
      () => resolveGraphStoreTarget(new URL(`http://h/sparql/graph${search}`)),
      'E_VALIDATION_FAILED',
      400,
    );
  }
  assert.equal(isSparqlProtocolPath('/sparql'), true);
  assert.equal(isSparqlProtocolPath('/sparql/graph'), true);
  assert.equal(isSparqlProtocolPath('/sparqlx'), false);
  assert.equal(isSparqlProtocolPath('/v1/ontology/query'), false);

  const write = (
    method: string,
    contentType: string | undefined,
    body: string | undefined,
    search = '?graph=urn:g',
  ) => {
    const url = new URL(`http://h/sparql/graph${search}`);
    return resolveGraphStoreWrite({
      method,
      url,
      contentType,
      body: body === undefined ? undefined : Buffer.from(body),
    });
  };
  assert.deepEqual(write('PUT', RDF_TURTLE_MEDIA_TYPE, '<urn:s> <urn:p> <urn:o> .'), {
    target: 'urn:g',
    mode: 'replace',
    triples: [triple('urn:s', 'urn:p', iri('urn:o'))],
  });
  assert.deepEqual(write('POST', RDF_NTRIPLES_MEDIA_TYPE, '<urn:s> <urn:p> "x" .', '?default'), {
    target: null,
    mode: 'merge',
    triples: [triple('urn:s', 'urn:p', literal('x'))],
  });
  assert.deepEqual(write('PUT', RDF_XML_MEDIA_TYPE, '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:ex="urn:ex#"><rdf:Description rdf:about="urn:a"><ex:p>v</ex:p></rdf:Description></rdf:RDF>', '?default').triples, [
    triple('urn:a', 'urn:ex#p', literal('v')),
  ]);
  assert.deepEqual(write('DELETE', undefined, undefined).mode, 'delete');
  assert.deepEqual(write('PUT', RDF_TURTLE_MEDIA_TYPE, undefined), {
    target: 'urn:g',
    mode: 'replace',
    triples: [],
  });
  assert.deepEqual(write('PUT', RDF_TRIG_MEDIA_TYPE, '<urn:d> <urn:p> <urn:o> .', '?default'), {
    target: null,
    mode: 'replace',
    triples: [triple('urn:d', 'urn:p', iri('urn:o'))],
  });
  assert.deepEqual(write('PUT', RDF_TRIG_MEDIA_TYPE, '<urn:g> { <urn:s> <urn:p> <urn:o> . }').triples, [
    triple('urn:s', 'urn:p', iri('urn:o')),
  ]);
  assert.deepEqual(write('PUT', RDF_NQUADS_MEDIA_TYPE, '<urn:s> <urn:p> <urn:o> <urn:g> .').triples, [
    triple('urn:s', 'urn:p', iri('urn:o')),
  ]);
  assert.deepEqual(write('PUT', RDF_NQUADS_MEDIA_TYPE, '', '?graph=urn:absent'), {
    target: 'urn:absent',
    mode: 'replace',
    triples: [],
  });
  assert.deepEqual(write('PATCH', 'application/sparql-update', 'INSERT DATA { <urn:s> <urn:p> <urn:o> . }', '?default'), {
    target: null,
    mode: 'insert',
    triples: [triple('urn:s', 'urn:p', iri('urn:o'))],
  });
  assert.deepEqual(write('PATCH', 'application/sparql-update', 'DELETE DATA { <urn:s> <urn:p> <urn:o> . }').mode, 'remove');
  assert.deepEqual(
    write(
      'PATCH',
      'application/sparql-update',
      '# lead\nPREFIX ex: <urn:ex#>\nBASE <urn:base/>\nINSERT DATA { ex:s ex:p ex:o . }',
      '?default',
    ).triples,
    [triple('urn:ex#s', 'urn:ex#p', iri('urn:ex#o'))],
  );
  assert.deepEqual(
    write('PATCH', 'application/sparql-update', 'INSERT DATA { <urn:a> <urn:p> "brace } inside" . }', '?default').triples,
    [triple('urn:a', 'urn:p', literal('brace } inside'))],
  );
  assert.deepEqual(
    write('PATCH', 'application/sparql-update', 'DELETE DATA { <urn:a> <urn:p> <urn:o> . } # {}, done', '?default').mode,
    'remove',
  );
  assert.deepEqual(write('PATCH', 'application/sparql-update', 'INSERT DATA { }', '?default').triples, []);
  assert.deepEqual(
    write('PATCH', 'application/sparql-update', 'PREFIX : <urn:def#>\nINSERT DATA { :s :p :o . }', '?default').triples,
    [triple('urn:def#s', 'urn:def#p', iri('urn:def#o'))],
  );
  const noMediaPair = expectNovaError(
    () => write('PUT', undefined, '<urn:s> <urn:p> <urn:o> .'),
    'SPARQL_UNSUPPORTED_MEDIA_TYPE',
    415,
  );
  assert.deepEqual(noMediaPair.context, {
    contentType: null,
    supported: [
      RDF_NTRIPLES_MEDIA_TYPE,
      RDF_TURTLE_MEDIA_TYPE,
      RDF_XML_MEDIA_TYPE,
      RDF_NQUADS_MEDIA_TYPE,
      RDF_TRIG_MEDIA_TYPE,
    ],
  });
  assert.deepEqual(
    write('PATCH', 'application/sparql-update', 'INSERT DATA { <urn:a> <urn:p> \'brace } single\' . }', '?default').triples,
    [triple('urn:a', 'urn:p', literal('brace } single'))],
  );
  assert.deepEqual(
    write('PATCH', 'application/sparql-update', 'INSERT DATA { <urn:a> <urn:p> """brace } triple""" . }', '?default').triples,
    [triple('urn:a', 'urn:p', literal('brace } triple'))],
  );
  assert.deepEqual(
    write('PATCH', 'application/sparql-update', 'INSERT DATA { <urn:a> <urn:p> "quote \\" }" . }', '?default').triples,
    [triple('urn:a', 'urn:p', literal('quote " }'))],
  );
  assert.deepEqual(
    write('PATCH', 'application/sparql-update', 'INSERT DATA { # }\n <urn:a> <urn:p> <urn:o> . }', '?default').triples,
    [triple('urn:a', 'urn:p', iri('urn:o'))],
  );

  for (const [method, contentType, body, search, code, status] of [
    ['GET', undefined, undefined, '?graph=urn:g', 'E_METHOD_NOT_ALLOWED', 405],
    ['PUT', 'text/plain', '<urn:s> <urn:p> <urn:o> .', '?graph=urn:g', 'SPARQL_UNSUPPORTED_MEDIA_TYPE', 415],
    ['PATCH', RDF_TURTLE_MEDIA_TYPE, '<urn:s> <urn:p> <urn:o> .', '?graph=urn:g', 'SPARQL_UNSUPPORTED_MEDIA_TYPE', 415],
    ['PUT', RDF_TRIG_MEDIA_TYPE, '<urn:g> { <urn:s> <urn:p> <urn:o> . }', '?default', 'E_VALIDATION_FAILED', 400],
    ['PUT', RDF_TRIG_MEDIA_TYPE, '<urn:other> { <urn:s> <urn:p> <urn:o> . }', '?graph=urn:g', 'E_VALIDATION_FAILED', 400],
    ['PUT', RDF_TRIG_MEDIA_TYPE, '<urn:d> <urn:p> <urn:o> .', '?graph=urn:g', 'E_VALIDATION_FAILED', 400],
  ] as const) {
    const error = expectNovaError(() => write(method, contentType, body, search), code, status);
    if (code === 'E_METHOD_NOT_ALLOWED') {
      assert.deepEqual(error.context, { allowed: ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'] });
    }
    if (code === 'SPARQL_UNSUPPORTED_MEDIA_TYPE' && method === 'PUT') {
      assert.deepEqual(error.context, {
        contentType: 'text/plain',
        supported: [
          RDF_NTRIPLES_MEDIA_TYPE,
          RDF_TURTLE_MEDIA_TYPE,
          RDF_XML_MEDIA_TYPE,
          RDF_NQUADS_MEDIA_TYPE,
          RDF_TRIG_MEDIA_TYPE,
        ],
      });
    }
  }
  for (const [body, code, status, context] of [
    ['CLEAR DEFAULT', 'SPARQL_UPDATE_UNSUPPORTED', 422, undefined],
    ['DELETE WHERE { ?s ?p ?o }', 'SPARQL_UPDATE_UNSUPPORTED', 422, undefined],
    ['INSERTED DATA { <urn:s> <urn:p> <urn:o> . }', 'SPARQL_UPDATE_UNSUPPORTED', 422, undefined],
    ['PREFIX', 'SPARQL_PARSE_ERROR', 422, undefined],
    ['INSERT { <urn:s> <urn:p> <urn:o> . } WHERE { <urn:s> <urn:p> <urn:o> . }', 'SPARQL_UPDATE_UNSUPPORTED', 422, undefined],
    ['INSERT DATA x', 'SPARQL_UPDATE_UNSUPPORTED', 422, undefined],
    ['INSERT DATA { <urn:g> { <urn:s> <urn:p> <urn:o> . } }', 'SPARQL_PARSE_ERROR', 422, undefined],
    ['INSERT DATA { <urn:s> <urn:p> <urn:o> .', 'SPARQL_PARSE_ERROR', 422, undefined],
    ['INSERT DATA { <urn:s> <urn:p> <urn:o> . } trailing', 'SPARQL_PARSE_ERROR', 422, undefined],
    ['PREFIX bad <urn:x> INSERT DATA { <urn:s> <urn:p> <urn:o> . }', 'SPARQL_PARSE_ERROR', 422, undefined],
    ['BASE urn:x INSERT DATA { <urn:s> <urn:p> <urn:o> . }', 'SPARQL_PARSE_ERROR', 422, undefined],
    ['DELETE DATA { _:b <urn:p> <urn:o> . }', 'SPARQL_PARSE_ERROR', 422, { reason: 'blank-node' }],
    ['INVALID', 'SPARQL_UPDATE_UNSUPPORTED', 422, { update: 'INVALID' }],
  ] as const) {
    const error = expectNovaError(
      () => write('PATCH', 'application/sparql-update', body, '?graph=urn:g'),
      code,
      status,
    );
    if (context !== undefined) assert.deepEqual(error.context, context);
  }
  const badNquads = expectNovaError(
    () => write('PUT', RDF_NQUADS_MEDIA_TYPE, '<urn:s> <urn:p> <urn:o> _:g .'),
    'SPARQL_PARSE_ERROR',
    422,
  );
  assert.equal(badNquads.code, 'SPARQL_PARSE_ERROR');
});

test('parseNQuads separates default and named graphs and normalizes duplicates', () => {
  const dataset = parseNQuads(
    [
      '<urn:d> <urn:p> <urn:o> .',
      '<urn:s> <urn:p> <urn:o> <urn:g> .',
      '<urn:t> <urn:p> "x" <urn:g> .',
      '<urn:s> <urn:p> <urn:o> <urn:g> .',
    ].join('\n'),
  );
  assert.deepEqual(dataset.defaultGraph, [triple('urn:d', 'urn:p', iri('urn:o'))]);
  assert.deepEqual([...dataset.namedGraphs.keys()], ['urn:g']);
  assert.deepEqual(dataset.namedGraphs.get('urn:g'), [
    triple('urn:s', 'urn:p', iri('urn:o')),
    triple('urn:t', 'urn:p', literal('x')),
  ]);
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

interface RequestOptions {
  readonly body?: string | Uint8Array;
  readonly contentType?: string;
  readonly accept?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

async function startServer(options: { readonly limits?: Record<string, number>; readonly federation?: Record<string, unknown> } = {}): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-sparql-protocol-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    ...(options.limits === undefined ? {} : { limits: options.limits }),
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
  options: RequestOptions = {},
): Promise<RawResponse> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.contentType !== undefined) headers['content-type'] = options.contentType;
  if (options.accept !== undefined) headers.accept = options.accept;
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

const BASE_DATA = [
  '<urn:alice> <urn:name> "Alice" .',
  `<urn:alice> <urn:age> "30"^^<${XSD}integer> .`,
  '<urn:alice> <urn:greeting> "hola"@es .',
  '<urn:bob> <urn:name> "Bob" .',
].join('\n');

const JOIN_QUERY =
  'SELECT ?s ?name ?age ?greeting WHERE { ?s <urn:name> ?name . OPTIONAL { ?s <urn:age> ?age } OPTIONAL { ?s <urn:greeting> ?greeting } } ORDER BY ?s';

test('POST and GET /sparql return SPARQL Results JSON and TSV with protocol headers', async () => {
  const ts = await startServer();
  try {
    await loadOntology(ts.base, { ruleSetId: 'rs-1', encodingTag: 'nt', content: BASE_DATA });
    const applied = String(ts.server.engine.lsn);

    const posted = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: JOIN_QUERY,
    });
    assert.equal(posted.status, 200, posted.text);
    assert.equal(posted.headers.get('content-type'), `${SPARQL_RESULTS_JSON_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(posted.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    assert.equal(posted.headers.get('vary'), 'accept');
    assert.equal(posted.headers.get('x-nova-applied'), applied);
    assert.deepEqual(posted.json, {
      head: { vars: ['s', 'name', 'age', 'greeting'] },
      results: {
        bindings: [
          {
            s: { type: 'uri', value: 'urn:alice' },
            name: { type: 'literal', value: 'Alice' },
            age: { type: 'literal', value: '30', datatype: xsd('integer') },
            greeting: { type: 'literal', value: 'hola', 'xml:lang': 'es' },
          },
          {
            s: { type: 'uri', value: 'urn:bob' },
            name: { type: 'literal', value: 'Bob' },
          },
        ],
      },
    });

    const tsv = await request(ts.base, 'GET', `/sparql?query=${encodeURIComponent(JOIN_QUERY)}`, {
      accept: SPARQL_RESULTS_TSV_MEDIA_TYPE,
    });
    assert.equal(tsv.status, 200, tsv.text);
    assert.equal(tsv.headers.get('content-type'), `${SPARQL_RESULTS_TSV_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(tsv.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    assert.equal(
      tsv.text,
      [
        '?s\t?name\t?age\t?greeting',
        `<urn:alice>\t"Alice"\t"30"^^<${xsd('integer')}>\t"hola"@es`,
        '<urn:bob>\t"Bob"\t\t',
        '',
      ].join('\n'),
    );

    const legacy = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/x-www-form-urlencoded',
      accept: SPARQL_RESULTS_TEXT_TSV_MEDIA_TYPE,
      body: `query=${encodeURIComponent(JOIN_QUERY)}`,
    });
    assert.equal(legacy.status, 200, legacy.text);
    assert.equal(legacy.headers.get('content-type'), `${SPARQL_RESULTS_TEXT_TSV_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(legacy.text, tsv.text);

    const xmlResponse = await request(ts.base, 'GET', `/sparql?query=${encodeURIComponent(JOIN_QUERY)}`, {
      accept: SPARQL_RESULTS_XML_MEDIA_TYPE,
    });
    assert.equal(xmlResponse.status, 200, xmlResponse.text);
    assert.equal(xmlResponse.headers.get('content-type'), `${SPARQL_RESULTS_XML_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(xmlResponse.headers.get('vary'), 'accept');
    assert.ok(xmlResponse.text.includes('<variable name="name"/>'));
    assert.ok(xmlResponse.text.includes('<literal xml:lang="es">hola</literal>'));

    const csvResponse = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      accept: SPARQL_RESULTS_CSV_MEDIA_TYPE,
      body: JOIN_QUERY,
    });
    assert.equal(csvResponse.status, 200, csvResponse.text);
    assert.equal(csvResponse.headers.get('content-type'), `${SPARQL_RESULTS_CSV_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(csvResponse.text, 's,name,age,greeting\r\nurn:alice,Alice,30,hola\r\nurn:bob,Bob,,\r\n');

    const askXml = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      accept: SPARQL_RESULTS_XML_MEDIA_TYPE,
      body: 'ASK WHERE { <urn:alice> <urn:name> "Alice" }',
    });
    assert.equal(askXml.status, 200, askXml.text);
    assert.equal(askXml.headers.get('content-type'), `${SPARQL_RESULTS_XML_MEDIA_TYPE}; charset=utf-8`);
    assert.ok(askXml.text.includes('<boolean>true</boolean>'));

    const askTrue = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: 'ASK WHERE { <urn:alice> <urn:name> "Alice" }',
    });
    assert.equal(askTrue.status, 200, askTrue.text);
    assert.equal(askTrue.text, '{"head":{},"boolean":true}');
    const askFalse = await request(ts.base, 'GET', `/sparql?query=${encodeURIComponent('ASK WHERE { <urn:none> ?p ?o }')}`);
    assert.equal(askFalse.text, '{"head":{},"boolean":false}');

    const star = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: 'SELECT * WHERE { ?s <urn:name> ?n } ORDER BY ?s',
    });
    assert.equal(star.status, 200, star.text);
    assert.deepEqual((star.json!['head'] as Record<string, unknown>)['vars'], ['n', 's']);

    const duplicate = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: 'SELECT ?s ?s WHERE { ?s <urn:name> ?n } ORDER BY ?s',
    });
    assert.equal(duplicate.status, 200, duplicate.text);
    assert.deepEqual((duplicate.json!['head'] as Record<string, unknown>)['vars'], ['s']);

    const notAcceptable = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      accept: 'text/html',
      body: JOIN_QUERY,
    });
    assert.equal(notAcceptable.status, 406);
    assert.equal(notAcceptable.json!['code'], 'SPARQL_NOT_ACCEPTABLE');
    assert.equal(notAcceptable.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    assert.equal(notAcceptable.headers.get('content-type'), 'application/problem+json; charset=utf-8');

    const askTsv = await request(ts.base, 'GET', `/sparql?query=${encodeURIComponent('ASK WHERE { ?s ?p ?o }')}`, {
      accept: SPARQL_RESULTS_TSV_MEDIA_TYPE,
    });
    assert.equal(askTsv.status, 406);
    assert.equal(askTsv.json!['code'], 'SPARQL_NOT_ACCEPTABLE');
  } finally {
    await ts.close();
  }
});

test('CONSTRUCT and DESCRIBE return deterministic N-Triples or Turtle', async () => {
  const ts = await startServer();
  try {
    await loadOntology(ts.base, { ruleSetId: 'rs-1', encodingTag: 'nt', content: BASE_DATA });
    const construct = 'CONSTRUCT { ?s <urn:label> ?name } WHERE { ?s <urn:name> ?name }';

    const ntriples = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: construct,
    });
    assert.equal(ntriples.status, 200, ntriples.text);
    assert.equal(ntriples.headers.get('content-type'), `${RDF_NTRIPLES_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(ntriples.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    assert.equal(ntriples.text, '<urn:alice> <urn:label> "Alice" .\n<urn:bob> <urn:label> "Bob" .\n');

    const turtle = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      accept: RDF_TURTLE_MEDIA_TYPE,
      body: construct,
    });
    assert.equal(turtle.status, 200, turtle.text);
    assert.equal(turtle.headers.get('content-type'), `${RDF_TURTLE_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(turtle.text, ntriples.text);

    const describe = await request(ts.base, 'GET', `/sparql?query=${encodeURIComponent('DESCRIBE <urn:alice>')}`);
    assert.equal(describe.status, 200, describe.text);
    assert.equal(describe.headers.get('content-type'), `${RDF_NTRIPLES_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(
      describe.text,
      [
        `<urn:alice> <urn:age> "30"^^<${xsd('integer')}> .`,
        '<urn:alice> <urn:greeting> "hola"@es .',
        '<urn:alice> <urn:name> "Alice" .',
        '',
      ].join('\n'),
    );

    const rejected = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      accept: SPARQL_RESULTS_JSON_MEDIA_TYPE,
      body: construct,
    });
    assert.equal(rejected.status, 406);
    assert.equal(rejected.json!['code'], 'SPARQL_NOT_ACCEPTABLE');
  } finally {
    await ts.close();
  }
});

test('SPARQL Update runs on POST update bodies while query-channel write statements stay refused', async () => {
  const ts = await startServer();
  try {
    await loadOntology(ts.base, { ruleSetId: 'rs-1', encodingTag: 'nt', content: BASE_DATA });
    const lsn = ts.server.engine.lsn;

    const updateBody = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-update',
      body: 'INSERT DATA { <urn:z> <urn:p> "v" . }',
    });
    assert.equal(updateBody.status, 204, updateBody.text);
    assert.equal(updateBody.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    assert.equal(updateBody.headers.get('x-nova-applied'), String(lsn + 1));
    const inserted = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: 'SELECT ?o WHERE { <urn:z> <urn:p> ?o }',
    });
    assert.equal(inserted.status, 200, inserted.text);
    assert.deepEqual((inserted.json!['results'] as Record<string, unknown>)['bindings'], [
      { o: { type: 'literal', value: 'v' } },
    ]);

    const updateForm = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/x-www-form-urlencoded',
      body: 'update=CLEAR%20DEFAULT',
    });
    assert.equal(updateForm.status, 204, updateForm.text);
    const cleared = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: 'ASK { <urn:alice> <urn:name> "Alice" }',
    });
    assert.equal(cleared.json!['boolean'], false);

    const updateParam = await request(ts.base, 'GET', '/sparql?update=DROP%20ALL');
    assert.equal(updateParam.status, 422);
    assert.equal(updateParam.json!['code'], 'WRITE_STATEMENT_REJECTED');
    assert.deepEqual(updateParam.json!['context'], {
      protocol: 'sparql',
      channel: 'update-parameter',
      method: 'GET',
    });

    const writes = [
      'INSERT DATA { <urn:z> <urn:p> "v" }',
      'DELETE DATA { <urn:z> <urn:p> "v" }',
      'DELETE WHERE { ?s ?p ?o }',
      'LOAD <urn:z>',
      'CLEAR DEFAULT',
      'CREATE GRAPH <urn:g>',
      'DROP GRAPH <urn:g>',
      'COPY DEFAULT TO <urn:g>',
      'MOVE DEFAULT TO <urn:g>',
      'ADD DEFAULT TO <urn:g>',
      'WITH <urn:g> DELETE { ?s ?p ?o } WHERE { ?s ?p ?o }',
    ];
    const afterUpdateLsn = ts.server.engine.lsn;
    for (const text of writes) {
      const refused = await request(ts.base, 'POST', '/sparql', {
        contentType: 'application/sparql-query',
        body: text,
      });
      assert.equal(refused.status, 422, `${text}: ${refused.text}`);
      assert.equal(refused.json!['code'], 'WRITE_STATEMENT_REJECTED', text);
      assert.deepEqual(refused.json!['context'], { hint: 'mutate items through the item API' });
    }

    assert.equal(ts.server.engine.lsn, afterUpdateLsn);
    const after = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: 'SELECT ?s WHERE { ?s <urn:p> ?o }',
    });
    assert.equal(after.status, 200, after.text);
    assert.deepEqual((after.json!['results'] as Record<string, unknown>)['bindings'], []);
  } finally {
    await ts.close();
  }
});

test('Graph Store GET reads default and named graphs and PUT replaces a graph', async () => {
  const ts = await startServer();
  try {
    const trig = [
      '<urn:a> <urn:label> "one" .',
      '<urn:g1> { <urn:x> <urn:p> <urn:y> . }',
      '<urn:g2> { <urn:m> <urn:q> "two" . }',
    ].join('\n');
    await loadOntology(ts.base, { ruleSetId: 'rs-g', encodingTag: 'trig', content: trig });
    const lsn = ts.server.engine.lsn;

    const defaultGraph = await request(ts.base, 'GET', '/sparql/graph?default');
    assert.equal(defaultGraph.status, 200, defaultGraph.text);
    assert.equal(defaultGraph.headers.get('content-type'), `${RDF_NTRIPLES_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(defaultGraph.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    assert.equal(defaultGraph.headers.get('x-nova-applied'), String(lsn));
    assert.equal(defaultGraph.text, '<urn:a> <urn:label> "one" .\n');

    const named = await request(ts.base, 'GET', '/sparql/graph?graph=urn:g1');
    assert.equal(named.status, 200, named.text);
    assert.equal(named.text, '<urn:x> <urn:p> <urn:y> .\n');

    const namedTurtle = await request(ts.base, 'GET', '/sparql/graph?graph=urn:g2', {
      accept: RDF_TURTLE_MEDIA_TYPE,
    });
    assert.equal(namedTurtle.status, 200, namedTurtle.text);
    assert.equal(namedTurtle.headers.get('content-type'), `${RDF_TURTLE_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(namedTurtle.text, '<urn:m> <urn:q> "two" .\n');

    const missing = await request(ts.base, 'GET', '/sparql/graph?graph=urn:missing');
    assert.equal(missing.status, 404);
    assert.equal(missing.json!['code'], 'E_NOT_FOUND');
    assert.deepEqual(missing.json!['context'], { graph: 'urn:missing' });
    assert.equal(missing.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);

    const malformed = await request(ts.base, 'GET', '/sparql/graph');
    assert.equal(malformed.status, 400);
    assert.equal(malformed.json!['code'], 'E_VALIDATION_FAILED');

    const notAcceptable = await request(ts.base, 'GET', '/sparql/graph?graph=urn:g1', {
      accept: SPARQL_RESULTS_JSON_MEDIA_TYPE,
    });
    assert.equal(notAcceptable.status, 406);
    assert.equal(notAcceptable.json!['code'], 'SPARQL_NOT_ACCEPTABLE');

    const replaced = await request(ts.base, 'PUT', '/sparql/graph?graph=urn:g1', {
      contentType: RDF_TURTLE_MEDIA_TYPE,
      body: '<urn:z> <urn:p> <urn:o> .',
    });
    assert.equal(replaced.status, 204, replaced.text);
    assert.equal(replaced.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    assert.equal(replaced.headers.get('x-nova-applied'), String(lsn + 1));
    const rewritten = await request(ts.base, 'GET', '/sparql/graph?graph=urn:g1');
    assert.equal(rewritten.status, 200, rewritten.text);
    assert.equal(rewritten.text, '<urn:z> <urn:p> <urn:o> .\n');

    const malformedWrite = await request(ts.base, 'PUT', '/sparql/graph', {
      contentType: RDF_TURTLE_MEDIA_TYPE,
      body: '<urn:z> <urn:p> <urn:o> .',
    });
    assert.equal(malformedWrite.status, 400);
    assert.equal(malformedWrite.json!['code'], 'E_VALIDATION_FAILED');
    assert.equal(ts.server.engine.lsn, lsn + 1);
  } finally {
    await ts.close();
  }
});

test('protocol datasets, Service Description and Graph Store HEAD/OPTIONS', async () => {
  const ts = await startServer();
  try {
    const trig = [
      '<urn:d1> <urn:label> "default one" .',
      '<urn:g1> { <urn:x> <urn:label> "g1 one" . <urn:x> <urn:label> "g1 two" . }',
      '<urn:g2> { <urn:y> <urn:label> "g2 one" . }',
    ].join('\n');
    await loadOntology(ts.base, { ruleSetId: 'rs-d', encodingTag: 'trig', content: trig });
    const lsn = String(ts.server.engine.lsn);
    const selectValues = 'SELECT ?s ?l WHERE { ?s <urn:label> ?l } ORDER BY ?s ?l';
    const subjects = (response: RawResponse): string[] =>
      (response.json!['results'] as { bindings: { s: { value: string } }[] }).bindings.map(
        (row) => row.s.value,
      );

    const oneDefault = await request(
      ts.base,
      'GET',
      `/sparql?query=${encodeURIComponent(selectValues)}&default-graph-uri=urn:g1`,
    );
    assert.equal(oneDefault.status, 200, oneDefault.text);
    assert.deepEqual(subjects(oneDefault), ['urn:x', 'urn:x']);
    assert.equal(oneDefault.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);

    const bothDefaults = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/x-www-form-urlencoded',
      body: new URLSearchParams([
        ['query', selectValues],
        ['default-graph-uri', 'urn:g1'],
        ['default-graph-uri', 'urn:g2'],
      ]).toString(),
    });
    assert.equal(bothDefaults.status, 200, bothDefaults.text);
    assert.deepEqual(subjects(bothDefaults), ['urn:x', 'urn:x', 'urn:y']);

    const directPosted = await request(ts.base, 'POST', '/sparql?default-graph-uri=urn:g2', {
      contentType: 'application/sparql-query',
      body: selectValues,
    });
    assert.equal(directPosted.status, 200, directPosted.text);
    assert.deepEqual(subjects(directPosted), ['urn:y']);

    // Only named-graph-uri leaves the default graph empty.
    const namedOnly = await request(
      ts.base,
      'GET',
      `/sparql?query=${encodeURIComponent(selectValues)}&named-graph-uri=urn:g1`,
    );
    assert.equal(namedOnly.status, 200, namedOnly.text);
    assert.deepEqual(subjects(namedOnly), []);

    // The protocol dataset overrides FROM and restricts visible named graphs.
    const fromQuery = 'SELECT ?s FROM <urn:g2> WHERE { ?s <urn:label> ?l }';
    const fromOnly = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: fromQuery,
    });
    assert.equal(fromOnly.status, 200, fromOnly.text);
    assert.deepEqual(subjects(fromOnly), ['urn:y']);
    const fromOverridden = await request(ts.base, 'POST', '/sparql?default-graph-uri=urn:g1', {
      contentType: 'application/sparql-query',
      body: fromQuery,
    });
    assert.equal(fromOverridden.status, 200, fromOverridden.text);
    assert.deepEqual(subjects(fromOverridden), ['urn:x', 'urn:x']);

    const graphQuery = 'SELECT ?s WHERE { GRAPH <urn:g2> { ?s ?p ?o } }';
    const graphDefault = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: graphQuery,
    });
    assert.equal(graphDefault.status, 200, graphDefault.text);
    assert.deepEqual(subjects(graphDefault), ['urn:y']);
    const graphRestricted = await request(ts.base, 'POST', '/sparql?named-graph-uri=urn:g1', {
      contentType: 'application/sparql-query',
      body: graphQuery,
    });
    assert.equal(graphRestricted.status, 200, graphRestricted.text);
    assert.deepEqual(subjects(graphRestricted), []);
    const graphBoth = await request(
      ts.base,
      'POST',
      '/sparql?named-graph-uri=urn:g1&named-graph-uri=urn:g2',
      { contentType: 'application/sparql-query', body: graphQuery },
    );
    assert.equal(graphBoth.status, 200, graphBoth.text);
    assert.deepEqual(subjects(graphBoth), ['urn:y']);

    for (const parameter of ['default-graph-uri', 'named-graph-uri']) {
      const missingGraph = await request(
        ts.base,
        'GET',
        `/sparql?query=${encodeURIComponent(selectValues)}&${parameter}=urn:missing`,
      );
      assert.equal(missingGraph.status, 404, missingGraph.text);
      assert.equal(missingGraph.json!['code'], 'E_NOT_FOUND');
      assert.deepEqual(missingGraph.json!['context'], { graph: 'urn:missing' });
      assert.equal(missingGraph.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    }
    const badIri = await request(
      ts.base,
      'GET',
      `/sparql?query=${encodeURIComponent(selectValues)}&default-graph-uri=relative`,
    );
    assert.equal(badIri.status, 400, badIri.text);
    assert.equal(badIri.json!['code'], 'E_VALIDATION_FAILED');
    assert.deepEqual(badIri.json!['context'], { parameter: 'default-graph-uri' });
    const mixedForm = await request(ts.base, 'POST', '/sparql?default-graph-uri=urn:g1', {
      contentType: 'application/x-www-form-urlencoded',
      body: `query=${encodeURIComponent(selectValues)}`,
    });
    assert.equal(mixedForm.status, 400, mixedForm.text);

    // Service Description is served by bare GET /sparql with RDF negotiation.
    const sd = await request(ts.base, 'GET', '/sparql', { accept: RDF_TURTLE_MEDIA_TYPE });
    assert.equal(sd.status, 200, sd.text);
    assert.equal(sd.headers.get('content-type'), `${RDF_TURTLE_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(sd.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    assert.equal(sd.headers.get('vary'), 'accept');
    assert.equal(sd.headers.get('x-nova-applied'), lsn);
    assert.ok(sd.text.includes(' <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://www.w3.org/ns/sparql-service-description#Service> .'));
    assert.ok(sd.text.includes(`#endpoint> <${ts.base}/sparql> .`));
    assert.ok(sd.text.includes('#supportedLanguage> <http://www.w3.org/ns/sparql-service-description#SPARQL11Query> .'));
    assert.ok(sd.text.includes('#supportedLanguage> <http://www.w3.org/ns/sparql-service-description#SPARQL11Update> .'));
    assert.ok(sd.text.includes('#feature> <http://www.w3.org/ns/sparql-service-description#BasicFederatedQuery> .'));
    for (const feature of [
      'http://www.w3.org/ns/entailment/RDFS',
      'http://www.w3.org/ns/entailment/OWL-Direct',
      'http://www.w3.org/ns/entailment/OWL-RDF-Based',
      'http://www.w3.org/ns/owl-profile/RL',
    ]) {
      assert.ok(sd.text.includes(`#feature> <${feature}> .`), feature);
    }
    assert.equal(sd.text.includes('defaultEntailmentRegime'), false);
    assert.equal(sd.text.includes('DereferencesURIs'), false);
    for (const formatName of [
      'SPARQL_Results_JSON',
      'SPARQL_Results_XML',
      'SPARQL_Results_TSV',
      'SPARQL_Results_CSV',
      'RDF_XML',
      'Turtle',
      'N-Triples',
    ]) {
      assert.ok(
        sd.text.includes(`#resultFormat> <http://www.w3.org/ns/formats/${formatName}> .`),
        formatName,
      );
    }
    for (const formatName of ['Turtle', 'TriG', 'RDF_XML', 'N-Triples', 'N-Quads']) {
      assert.ok(
        sd.text.includes(`#inputFormat> <http://www.w3.org/ns/formats/${formatName}> .`),
        formatName,
      );
    }
    assert.match(sd.text, /#name> <urn:g1> \./);
    assert.match(sd.text, /#name> <urn:g2> \./);
    assert.ok(sd.text.includes('<http://rdfs.org/ns/void#triples> "1"^^<http://www.w3.org/2001/XMLSchema#integer> .'));
    assert.ok(sd.text.includes('<http://rdfs.org/ns/void#triples> "2"^^<http://www.w3.org/2001/XMLSchema#integer> .'));

    const sdDefault = await request(ts.base, 'GET', '/sparql');
    assert.equal(sdDefault.headers.get('content-type'), `${RDF_TURTLE_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(sdDefault.text, sd.text);
    const sdNtriples = await request(ts.base, 'GET', '/sparql', {
      accept: RDF_NTRIPLES_MEDIA_TYPE,
    });
    assert.equal(sdNtriples.headers.get('content-type'), `${RDF_NTRIPLES_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(sdNtriples.text, sd.text);
    const sdRejected = await request(ts.base, 'GET', '/sparql', {
      accept: SPARQL_RESULTS_JSON_MEDIA_TYPE,
    });
    assert.equal(sdRejected.status, 406, sdRejected.text);
    assert.equal(sdRejected.json!['code'], 'SPARQL_NOT_ACCEPTABLE');
    assert.deepEqual(sdRejected.json!['context'], {
      accept: SPARQL_RESULTS_JSON_MEDIA_TYPE,
      supported: [RDF_TURTLE_MEDIA_TYPE, RDF_NTRIPLES_MEDIA_TYPE, RDF_XML_MEDIA_TYPE],
    });
    assert.equal(sdRejected.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);

    const emptyDescription = renderSparqlServiceDescription(
      { endpoint: 'http://h/sparql', defaultTriples: 0, namedGraphs: [] },
      RDF_NTRIPLES_MEDIA_TYPE,
    );
    assert.equal(emptyDescription.contentType, `${RDF_NTRIPLES_MEDIA_TYPE}; charset=utf-8`);
    assert.ok(emptyDescription.body.includes('<http://rdfs.org/ns/void#triples> "0"^^<http://www.w3.org/2001/XMLSchema#integer> .'));
    const emptyTriples = describeSparqlService({
      endpoint: 'http://h/sparql',
      defaultTriples: 0,
      namedGraphs: [],
    });
    assert.equal(emptyTriples.length, 26);
    assert.equal(
      emptyTriples.some((triple) => String(triple.object) === 'DereferencesURIs') ||
        JSON.stringify(emptyTriples).includes('DereferencesURIs'),
      false,
    );
    const dereferencing = describeSparqlService({
      endpoint: 'http://h/sparql',
      defaultTriples: 0,
      namedGraphs: [],
      dereferencesUris: true,
    });
    assert.equal(dereferencing.length, 27);
    assert.ok(
      JSON.stringify(dereferencing).includes(
        'http://www.w3.org/ns/sparql-service-description#DereferencesURIs',
      ),
    );

    // Graph Store HEAD mirrors GET headers without a body; OPTIONS advertises methods.
    const head = await request(ts.base, 'HEAD', '/sparql/graph?graph=urn:g1');
    assert.equal(head.status, 200);
    assert.equal(head.text, '');
    assert.equal(head.headers.get('content-type'), `${RDF_NTRIPLES_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(head.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    assert.equal(head.headers.get('x-nova-applied'), lsn);
    assert.equal(
      head.headers.get('content-length'),
      String(Buffer.byteLength('<urn:x> <urn:label> "g1 one" .\n<urn:x> <urn:label> "g1 two" .\n', 'utf8')),
    );
    const headDefault = await request(ts.base, 'HEAD', '/sparql/graph?default');
    assert.equal(headDefault.status, 200);
    assert.equal(headDefault.text, '');
    assert.equal(
      headDefault.headers.get('content-length'),
      String(Buffer.byteLength('<urn:d1> <urn:label> "default one" .\n', 'utf8')),
    );
    const headMissing = await request(ts.base, 'HEAD', '/sparql/graph?graph=urn:missing');
    assert.equal(headMissing.status, 404);
    assert.equal(headMissing.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);

    const optionsGraph = await request(ts.base, 'OPTIONS', '/sparql/graph?graph=urn:g1');
    assert.equal(optionsGraph.status, 204);
    assert.equal(optionsGraph.headers.get('allow'), 'GET, HEAD, POST, PUT, DELETE, PATCH, OPTIONS');
    assert.equal(optionsGraph.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    const optionsMalformed = await request(ts.base, 'OPTIONS', '/sparql/graph');
    assert.equal(optionsMalformed.status, 400, optionsMalformed.text);
    assert.equal(optionsMalformed.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    const optionsSparql = await request(ts.base, 'OPTIONS', '/sparql');
    assert.equal(optionsSparql.status, 204);
    assert.equal(optionsSparql.headers.get('allow'), 'GET, HEAD, POST, OPTIONS');
  } finally {
    await ts.close();
  }
});

test('protocol queries ignore envelope pagination and honor tenants', async () => {
  const ts = await startServer({ limits: { defaultPageSize: 2 } });
  try {
    const data = [
      ...BASE_DATA.split('\n'),
      '<urn:carol> <urn:name> "Carol" .',
    ].join('\n');
    await loadOntology(ts.base, { ruleSetId: 'rs-p', encodingTag: 'nt', content: data });
    const query = 'SELECT ?s WHERE { ?s <urn:name> ?n } ORDER BY ?s';

    const envelope = await request(ts.base, 'POST', '/queries', {
      contentType: 'application/json',
      body: JSON.stringify({ lang: 'sparql', text: query }),
    });
    assert.equal(envelope.status, 200, envelope.text);
    const envelopeResults = envelope.json!['results'] as Record<string, unknown>;
    assert.equal((envelopeResults['rows'] as unknown[]).length, 2);
    assert.equal(envelopeResults['hasMore'], true);

    const protocol = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: query,
    });
    assert.equal(protocol.status, 200, protocol.text);
    const bindings = (protocol.json!['results'] as { bindings: Record<string, unknown>[] }).bindings;
    assert.deepEqual(
      bindings.map((row) => (row['s'] as { value: string }).value),
      ['urn:alice', 'urn:bob', 'urn:carol'],
    );

    const created = await request(ts.base, 'POST', '/tenants', {
      contentType: 'application/json',
      body: JSON.stringify({
        tenantId: 'alt',
        displayName: 'alt',
        quota: { concurrency: 4, rows: 100, bytes: 100000 },
      }),
    });
    assert.equal(created.status, 201, created.text);
    await loadOntology(
      ts.base,
      { ruleSetId: 'rs-alt', encodingTag: 'nt', content: '<urn:zoe> <urn:name> "Zoe" .' },
      { 'X-Nova-Tenant': 'alt' },
    );

    const defaultTenant = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: 'SELECT ?s WHERE { ?s <urn:name> ?n } ORDER BY ?s',
    });
    assert.equal(defaultTenant.status, 200, defaultTenant.text);
    assert.equal(
      ((defaultTenant.json!['results'] as { bindings: unknown[] }).bindings).length,
      3,
    );
    assert.equal(defaultTenant.text.includes('zoe'), false);

    const altTenant = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: 'SELECT ?s WHERE { ?s <urn:name> ?n } ORDER BY ?s',
      headers: { 'X-Nova-Tenant': 'alt' },
    });
    assert.equal(altTenant.status, 200, altTenant.text);
    assert.deepEqual(
      (altTenant.json!['results'] as { bindings: Record<string, unknown>[] }).bindings,
      [{ s: { type: 'uri', value: 'urn:zoe' } }],
    );
  } finally {
    await ts.close();
  }
});

interface RemoteRecord {
  readonly contentType: string | null;
  readonly federation: string | null;
  readonly body: string;
}

interface RemoteEndpoint {
  readonly url: string;
  readonly requests: RemoteRecord[];
  close(): Promise<void>;
}

async function startRemote(): Promise<RemoteEndpoint> {
  const requests: RemoteRecord[] = [];
  const server: Server = createServer((incoming, outgoing) => {
    const chunks: Buffer[] = [];
    incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
    incoming.on('end', () => {
      requests.push({
        contentType: incoming.headers['content-type'] ?? null,
        federation: (incoming.headers['x-novadb-federation'] as string | undefined) ?? null,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      outgoing.setHeader('etag', '"protocol-remote-1"');
      outgoing.writeHead(200, { 'content-type': SPARQL_RESULTS_JSON_MEDIA_TYPE });
      outgoing.end(
        JSON.stringify({
          head: { vars: ['s', 'rn'] },
          results: {
            bindings: [
              { s: { type: 'uri', value: 'urn:alice' }, rn: { type: 'literal', value: 'Remote Alice' } },
              { s: { type: 'uri', value: 'urn:bob' }, rn: { type: 'literal', value: 'Remote Bob' } },
            ],
          },
        }),
      );
    });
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

test('protocol queries thread SERVICE federation through the captured result', async () => {
  const remote = await startRemote();
  const ts = await startServer({
    federation: { allow: [`${remote.url}/sparql`], timeoutMs: 2000, quotaPerMinute: 50 },
  });
  try {
    await loadOntology(ts.base, { ruleSetId: 'rs-f', encodingTag: 'nt', content: BASE_DATA });
    const text = `SELECT ?s ?rn WHERE { ?s <urn:name> ?name . SERVICE <${remote.url}/sparql> { ?s <urn:remoteName> ?rn } } ORDER BY ?s`;
    const response = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: text,
    });
    assert.equal(response.status, 200, response.text);
    assert.equal(response.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    assert.deepEqual(response.json, {
      head: { vars: ['s', 'rn'] },
      results: {
        bindings: [
          {
            s: { type: 'uri', value: 'urn:alice' },
            rn: { type: 'literal', value: 'Remote Alice' },
          },
          {
            s: { type: 'uri', value: 'urn:bob' },
            rn: { type: 'literal', value: 'Remote Bob' },
          },
        ],
      },
    });
    assert.equal(remote.requests.length, 1);
    assert.equal(remote.requests[0]!.contentType, 'application/sparql-query');
    assert.equal(remote.requests[0]!.federation, '1');
    assert.ok(remote.requests[0]!.body.includes('VALUES (?s)'));
  } finally {
    await ts.close();
    await remote.close();
  }
});

test('RDF/XML output, dataset export and HEAD /sparql', async () => {
  const ts = await startServer();
  try {
    const trig = [
      '<urn:d> <urn:label> "default & one" .',
      '<urn:g1> { <urn:x> <urn:label> "g1 one" . <urn:x> <urn:label> "g1 two" . }',
      '<urn:g2> { <urn:y> <urn:label> "g2 one" . }',
    ].join('\n');
    await loadOntology(ts.base, { ruleSetId: 'rs-v', encodingTag: 'trig', content: trig });
    const lsn = String(ts.server.engine.lsn);

    const nquads = await request(ts.base, 'GET', '/sparql/dataset');
    assert.equal(nquads.status, 200, nquads.text);
    assert.equal(nquads.headers.get('content-type'), `${RDF_NQUADS_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(nquads.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    assert.equal(nquads.headers.get('vary'), 'accept');
    assert.equal(nquads.headers.get('x-nova-applied'), lsn);
    assert.equal(
      nquads.text,
      [
        '<urn:d> <urn:label> "default & one" .',
        '<urn:x> <urn:label> "g1 one" <urn:g1> .',
        '<urn:x> <urn:label> "g1 two" <urn:g1> .',
        '<urn:y> <urn:label> "g2 one" <urn:g2> .',
        '',
      ].join('\n'),
    );

    const trigResponse = await request(ts.base, 'GET', '/sparql/dataset', {
      accept: RDF_TRIG_MEDIA_TYPE,
    });
    assert.equal(trigResponse.status, 200, trigResponse.text);
    assert.equal(trigResponse.headers.get('content-type'), `${RDF_TRIG_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(
      trigResponse.text,
      [
        '<urn:d> <urn:label> "default & one" .',
        '<urn:g1> {',
        '  <urn:x> <urn:label> "g1 one" .',
        '  <urn:x> <urn:label> "g1 two" .',
        '}',
        '<urn:g2> {',
        '  <urn:y> <urn:label> "g2 one" .',
        '}',
        '',
      ].join('\n'),
    );

    const headDataset = await request(ts.base, 'HEAD', '/sparql/dataset', {
      accept: RDF_TRIG_MEDIA_TYPE,
    });
    assert.equal(headDataset.status, 200);
    assert.equal(headDataset.text, '');
    assert.equal(headDataset.headers.get('content-type'), `${RDF_TRIG_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(
      headDataset.headers.get('content-length'),
      String(Buffer.byteLength(trigResponse.text, 'utf8')),
    );
    const datasetRejected = await request(ts.base, 'GET', '/sparql/dataset', {
      accept: SPARQL_RESULTS_JSON_MEDIA_TYPE,
    });
    assert.equal(datasetRejected.status, 406, datasetRejected.text);
    assert.equal(datasetRejected.json!['code'], 'SPARQL_NOT_ACCEPTABLE');
    assert.deepEqual(datasetRejected.json!['context'], {
      accept: SPARQL_RESULTS_JSON_MEDIA_TYPE,
      supported: [RDF_NQUADS_MEDIA_TYPE, RDF_TRIG_MEDIA_TYPE],
    });
    const datasetOptions = await request(ts.base, 'OPTIONS', '/sparql/dataset');
    assert.equal(datasetOptions.status, 204);
    assert.equal(datasetOptions.headers.get('allow'), 'GET, HEAD, OPTIONS');
    assert.equal(datasetOptions.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);

    const g1Xml = await request(ts.base, 'GET', '/sparql/graph?graph=urn:g1', {
      accept: RDF_XML_MEDIA_TYPE,
    });
    assert.equal(g1Xml.status, 200, g1Xml.text);
    assert.equal(g1Xml.headers.get('content-type'), `${RDF_XML_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(g1Xml.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    assert.equal(
      g1Xml.text,
      [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:ns1="urn:">',
        '  <rdf:Description rdf:about="urn:x">',
        '    <ns1:label>g1 one</ns1:label>',
        '    <ns1:label>g1 two</ns1:label>',
        '  </rdf:Description>',
        '</rdf:RDF>',
        '',
      ].join('\n'),
    );
    const headGraphXml = await request(ts.base, 'HEAD', '/sparql/graph?graph=urn:g1', {
      accept: RDF_XML_MEDIA_TYPE,
    });
    assert.equal(headGraphXml.status, 200);
    assert.equal(headGraphXml.text, '');
    assert.equal(headGraphXml.headers.get('content-type'), `${RDF_XML_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(
      headGraphXml.headers.get('content-length'),
      String(Buffer.byteLength(g1Xml.text, 'utf8')),
    );

    const constructXml = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      accept: RDF_XML_MEDIA_TYPE,
      body: 'CONSTRUCT { ?s <urn:tag> ?l } WHERE { GRAPH <urn:g2> { ?s <urn:label> ?l } }',
    });
    assert.equal(constructXml.status, 200, constructXml.text);
    assert.equal(constructXml.headers.get('content-type'), `${RDF_XML_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(
      formatNTriplesGraph(parseRdfXml(constructXml.text)),
      '<urn:y> <urn:tag> "g2 one" .\n',
    );

    const sdGet = await request(ts.base, 'GET', '/sparql');
    const sdXml = await request(ts.base, 'GET', '/sparql', { accept: RDF_XML_MEDIA_TYPE });
    assert.equal(sdXml.status, 200, sdXml.text);
    assert.equal(sdXml.headers.get('content-type'), `${RDF_XML_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(sdXml.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    assert.equal(
      formatNTriplesGraph(parseRdfXml(sdXml.text)),
      formatNTriplesGraph(
        describeSparqlService({
          endpoint: `${ts.base}/sparql`,
          defaultTriples: 1,
          namedGraphs: [
            { iri: 'urn:g1', triples: 2 },
            { iri: 'urn:g2', triples: 1 },
          ],
        }),
      ),
    );

    const headSd = await request(ts.base, 'HEAD', '/sparql');
    assert.equal(headSd.status, 200);
    assert.equal(headSd.text, '');
    assert.equal(headSd.headers.get('content-type'), `${RDF_TURTLE_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(headSd.headers.get('x-nova-applied'), lsn);
    assert.equal(
      headSd.headers.get('content-length'),
      String(Buffer.byteLength(sdGet.text, 'utf8')),
    );

    const query = 'SELECT ?s ?l WHERE { ?s <urn:label> ?l } ORDER BY ?s ?l';
    const queryGet = await request(ts.base, 'GET', `/sparql?query=${encodeURIComponent(query)}`, {
      accept: SPARQL_RESULTS_XML_MEDIA_TYPE,
    });
    assert.equal(queryGet.status, 200, queryGet.text);
    const queryHead = await request(ts.base, 'HEAD', `/sparql?query=${encodeURIComponent(query)}`, {
      accept: SPARQL_RESULTS_XML_MEDIA_TYPE,
    });
    assert.equal(queryHead.status, 200);
    assert.equal(queryHead.text, '');
    assert.equal(queryHead.headers.get('content-type'), `${SPARQL_RESULTS_XML_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(
      queryHead.headers.get('content-length'),
      String(Buffer.byteLength(queryGet.text, 'utf8')),
    );
    const headRejected = await request(ts.base, 'HEAD', '/sparql', { accept: 'text/html' });
    assert.equal(headRejected.status, 406);
    assert.equal(headRejected.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
  } finally {
    await ts.close();
  }
});

test('Graph Store writes shadow rule sets, tombstone named graphs and reflect in queries', async () => {
  const ts = await startServer();
  try {
    const trig = [
      '<urn:a> <urn:label> "one" .',
      '<urn:g1> { <urn:x> <urn:p> <urn:y> . }',
      '<urn:g2> { <urn:m> <urn:q> "two" . }',
    ].join('\n');
    await loadOntology(ts.base, { ruleSetId: 'rs-g', encodingTag: 'trig', content: trig });
    const initial = ts.server.engine.lsn;

    // PUT default replaces the merged default graph and shadows loaded triples.
    const putDefault = await request(ts.base, 'PUT', '/sparql/graph?default', {
      contentType: RDF_TURTLE_MEDIA_TYPE,
      body: '<urn:b> <urn:label> "put" .',
    });
    assert.equal(putDefault.status, 204, putDefault.text);
    assert.equal(putDefault.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    assert.equal(putDefault.headers.get('x-nova-applied'), String(initial + 1));
    const defaults = await request(ts.base, 'GET', '/sparql/graph?default');
    assert.equal(defaults.status, 200);
    assert.equal(defaults.text, '<urn:b> <urn:label> "put" .\n');
    const visible = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: 'SELECT ?s WHERE { ?s <urn:label> ?l } ORDER BY ?s',
    });
    assert.equal(visible.status, 200, visible.text);
    assert.deepEqual(
      ((visible.json!['results'] as Record<string, unknown>)['bindings'] as Record<string, unknown>[])
        .map((row) => (row['s'] as Record<string, unknown>)['value']),
      ['urn:b'],
    );

    // POST default merges into the owned default graph.
    const postDefault = await request(ts.base, 'POST', '/sparql/graph?default', {
      contentType: RDF_NTRIPLES_MEDIA_TYPE,
      body: '<urn:c> <urn:label> "post" .\n<urn:b> <urn:label> "put" .',
    });
    assert.equal(postDefault.status, 204, postDefault.text);
    const mergedDefault = await request(ts.base, 'GET', '/sparql/graph?default');
    assert.equal(
      mergedDefault.text,
      '<urn:b> <urn:label> "put" .\n<urn:c> <urn:label> "post" .\n',
    );

    // POST into a loaded named graph snapshots that graph before appending.
    const postLoaded = await request(ts.base, 'POST', '/sparql/graph?graph=urn:g2', {
      contentType: RDF_TURTLE_MEDIA_TYPE,
      body: '<urn:n> <urn:q> "new" .',
    });
    assert.equal(postLoaded.status, 204, postLoaded.text);
    const g2AfterPost = await request(ts.base, 'GET', '/sparql/graph?graph=urn:g2');
    assert.equal(g2AfterPost.text, '<urn:m> <urn:q> "two" .\n<urn:n> <urn:q> "new" .\n');

    // PUT replaces a loaded named graph entirely; new named graphs are created.
    const putG1 = await request(ts.base, 'PUT', '/sparql/graph?graph=urn:g1', {
      contentType: RDF_TURTLE_MEDIA_TYPE,
      body: '<urn:z> <urn:p> <urn:o> .',
    });
    assert.equal(putG1.status, 204, putG1.text);
    assert.equal(
      (await request(ts.base, 'GET', '/sparql/graph?graph=urn:g1')).text,
      '<urn:z> <urn:p> <urn:o> .\n',
    );
    const putG3 = await request(ts.base, 'PUT', '/sparql/graph?graph=urn:g3', {
      contentType: RDF_TURTLE_MEDIA_TYPE,
      body: '',
    });
    assert.equal(putG3.status, 204, putG3.text);
    const emptyG3 = await request(ts.base, 'GET', '/sparql/graph?graph=urn:g3');
    assert.equal(emptyG3.status, 200);
    assert.equal(emptyG3.text, '');

    // DELETE tombstones a named graph from every rule set and repeats as 404.
    const deleted = await request(ts.base, 'DELETE', '/sparql/graph?graph=urn:g2');
    assert.equal(deleted.status, 204, deleted.text);
    const gone = await request(ts.base, 'GET', '/sparql/graph?graph=urn:g2');
    assert.equal(gone.status, 404);
    assert.equal(gone.json!['code'], 'E_NOT_FOUND');
    assert.deepEqual(gone.json!['context'], { graph: 'urn:g2' });
    const deletedAgain = await request(ts.base, 'DELETE', '/sparql/graph?graph=urn:g2');
    assert.equal(deletedAgain.status, 404);
    assert.equal(deletedAgain.json!['code'], 'E_NOT_FOUND');

    // PUT clears the tombstone and creates a fresh graph.
    const recreateG2 = await request(ts.base, 'PUT', '/sparql/graph?graph=urn:g2', {
      contentType: RDF_TURTLE_MEDIA_TYPE,
      body: '<urn:r> <urn:q> "back" .',
    });
    assert.equal(recreateG2.status, 204, recreateG2.text);
    assert.equal(
      (await request(ts.base, 'GET', '/sparql/graph?graph=urn:g2')).text,
      '<urn:r> <urn:q> "back" .\n',
    );

    // Quad payloads must describe only the target graph.
    const nquads = await request(ts.base, 'PUT', '/sparql/graph?graph=urn:g4', {
      contentType: RDF_NQUADS_MEDIA_TYPE,
      body: '<urn:q> <urn:p> <urn:o> <urn:g4> .',
    });
    assert.equal(nquads.status, 204, nquads.text);
    assert.equal(
      (await request(ts.base, 'GET', '/sparql/graph?graph=urn:g4')).text,
      '<urn:q> <urn:p> <urn:o> .\n',
    );
    const mismatched = await request(ts.base, 'PUT', '/sparql/graph?graph=urn:g4', {
      contentType: RDF_NQUADS_MEDIA_TYPE,
      body: '<urn:q> <urn:p> <urn:o> <urn:other> .',
    });
    assert.equal(mismatched.status, 400);
    assert.equal(mismatched.json!['code'], 'E_VALIDATION_FAILED');
    const datasetOut = await request(ts.base, 'GET', '/sparql/dataset', {
      accept: RDF_NQUADS_MEDIA_TYPE,
    });
    assert.equal(datasetOut.status, 200, datasetOut.text);
    assert.ok(datasetOut.text.includes('<urn:q> <urn:p> <urn:o> <urn:g4> .\n'));
    assert.ok(datasetOut.text.includes('<urn:r> <urn:q> "back" <urn:g2> .\n'));

    // DELETE default empties the owned default graph while GET still succeeds.
    const deleteDefault = await request(ts.base, 'DELETE', '/sparql/graph?default');
    assert.equal(deleteDefault.status, 204, deleteDefault.text);
    const emptyDefault = await request(ts.base, 'GET', '/sparql/graph?default');
    assert.equal(emptyDefault.status, 200);
    assert.equal(emptyDefault.text, '');
    const afterDelete = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: 'SELECT ?s WHERE { ?s <urn:label> ?l }',
    });
    assert.deepEqual((afterDelete.json!['results'] as Record<string, unknown>)['bindings'], []);

    // Quad payloads targeted at the default graph may not carry named graphs.
    const trigTarget = await request(ts.base, 'PUT', '/sparql/graph?graph=urn:g5', {
      contentType: RDF_TRIG_MEDIA_TYPE,
      body: '<urn:g5> { <urn:t> <urn:p> <urn:o> . }',
    });
    assert.equal(trigTarget.status, 204, trigTarget.text);
    assert.equal(
      (await request(ts.base, 'GET', '/sparql/graph?graph=urn:g5')).text,
      '<urn:t> <urn:p> <urn:o> .\n',
    );
    const trigMismatch = await request(ts.base, 'PUT', '/sparql/graph?default', {
      contentType: RDF_TRIG_MEDIA_TYPE,
      body: '<urn:g5> { <urn:t> <urn:p> <urn:o> . }',
    });
    assert.equal(trigMismatch.status, 400);
    assert.equal(trigMismatch.json!['code'], 'E_VALIDATION_FAILED');
    const defaultWithNamed = await request(ts.base, 'PUT', '/sparql/graph?graph=urn:g5', {
      contentType: RDF_TRIG_MEDIA_TYPE,
      body: '<urn:d> <urn:p> <urn:o> .\n<urn:g5> { <urn:t> <urn:p> <urn:o> . }',
    });
    assert.equal(defaultWithNamed.status, 400);

    // The reserved rule set id is refused for ontology loads.
    const reserved = await request(ts.base, 'POST', '/jobs', {
      contentType: 'application/json',
      body: JSON.stringify({
        kind: 'ONTOLOGY_LOAD',
        ruleSetId: 'graphstore',
        encodingTag: 'nt',
        content: '<urn:a> <urn:b> <urn:c> .',
      }),
    });
    assert.equal(reserved.status, 400, reserved.text);
    assert.equal(reserved.json!['code'], 'E_VALIDATION_FAILED');
    assert.deepEqual(reserved.json!['context'], { ruleSetId: 'graphstore' });
  } finally {
    await ts.close();
  }
});

test('Graph Store PATCH edits target graphs and writes honor idempotency and authorization', async () => {
  const ts = await startServer();
  try {
    await loadOntology(ts.base, {
      ruleSetId: 'rs-p',
      encodingTag: 'nt',
      content: '<urn:seed> <urn:p> <urn:o> .',
    });
    const putG = await request(ts.base, 'PUT', '/sparql/graph?graph=urn:gp', {
      contentType: RDF_TURTLE_MEDIA_TYPE,
      body: '<urn:a> <urn:p> <urn:o> .',
    });
    assert.equal(putG.status, 204, putG.text);

    const insert = await request(ts.base, 'PATCH', '/sparql/graph?graph=urn:gp', {
      contentType: 'application/sparql-update',
      body: 'PREFIX ex: <urn:ex#>\nBASE <urn:base/>\n# comment\nINSERT DATA { ex:s ex:p ex:o . }',
    });
    assert.equal(insert.status, 204, insert.text);
    assert.equal(
      (await request(ts.base, 'GET', '/sparql/graph?graph=urn:gp')).text,
      '<urn:a> <urn:p> <urn:o> .\n<urn:ex#s> <urn:ex#p> <urn:ex#o> .\n',
    );
    const remove = await request(ts.base, 'PATCH', '/sparql/graph?graph=urn:gp', {
      contentType: 'application/sparql-update',
      body: 'DELETE DATA { <urn:ex#s> <urn:ex#p> <urn:ex#o> . } # trailing {} comment',
    });
    assert.equal(remove.status, 204, remove.text);
    assert.equal(
      (await request(ts.base, 'GET', '/sparql/graph?graph=urn:gp')).text,
      '<urn:a> <urn:p> <urn:o> .\n',
    );
    const literalBrace = await request(ts.base, 'PATCH', '/sparql/graph?graph=urn:gp', {
      contentType: 'application/sparql-update',
      body: 'INSERT DATA { <urn:a> <urn:p> "brace } inside" . }',
    });
    assert.equal(literalBrace.status, 204, literalBrace.text);
    assert.ok(
      (await request(ts.base, 'GET', '/sparql/graph?graph=urn:gp')).text.includes('"brace } inside"'),
    );
    const patchedDefault = await request(ts.base, 'PATCH', '/sparql/graph?default', {
      contentType: 'application/sparql-update',
      body: 'INSERT DATA { <urn:new> <urn:p> <urn:o> . }',
    });
    assert.equal(patchedDefault.status, 204, patchedDefault.text);
    const defaultGraph = await request(ts.base, 'GET', '/sparql/graph?default');
    assert.equal(
      defaultGraph.text,
      '<urn:new> <urn:p> <urn:o> .\n<urn:seed> <urn:p> <urn:o> .\n',
    );
    const deleteDefaultData = await request(ts.base, 'PATCH', '/sparql/graph?default', {
      contentType: 'application/sparql-update',
      body: 'DELETE DATA { <urn:new> <urn:p> <urn:o> . }',
    });
    assert.equal(deleteDefaultData.status, 204, deleteDefaultData.text);
    assert.equal(
      (await request(ts.base, 'GET', '/sparql/graph?default')).text,
      '<urn:seed> <urn:p> <urn:o> .\n',
    );

    const missingPatch = await request(ts.base, 'PATCH', '/sparql/graph?graph=urn:missing', {
      contentType: 'application/sparql-update',
      body: 'INSERT DATA { <urn:x> <urn:p> <urn:o> . }',
    });
    assert.equal(missingPatch.status, 404);
    assert.equal(missingPatch.json!['code'], 'E_NOT_FOUND');
    const wrongPatchType = await request(ts.base, 'PATCH', '/sparql/graph?graph=urn:gp', {
      contentType: RDF_TURTLE_MEDIA_TYPE,
      body: '<urn:x> <urn:p> <urn:o> .',
    });
    assert.equal(wrongPatchType.status, 415);
    assert.deepEqual(wrongPatchType.json!['context'], {
      contentType: RDF_TURTLE_MEDIA_TYPE,
      supported: ['application/sparql-update'],
    });
    const unsupportedUpdate = await request(ts.base, 'PATCH', '/sparql/graph?graph=urn:gp', {
      contentType: 'application/sparql-update',
      body: 'CLEAR DEFAULT',
    });
    assert.equal(unsupportedUpdate.status, 422);
    assert.equal(unsupportedUpdate.json!['code'], 'SPARQL_UPDATE_UNSUPPORTED');
    const graphBlock = await request(ts.base, 'PATCH', '/sparql/graph?graph=urn:gp', {
      contentType: 'application/sparql-update',
      body: 'INSERT DATA { <urn:gp> { <urn:x> <urn:p> <urn:o> . } }',
    });
    assert.equal(graphBlock.status, 422);
    assert.equal(graphBlock.json!['code'], 'SPARQL_PARSE_ERROR');
    const bnodeDelete = await request(ts.base, 'PATCH', '/sparql/graph?graph=urn:gp', {
      contentType: 'application/sparql-update',
      body: 'DELETE DATA { _:b <urn:p> <urn:o> . }',
    });
    assert.equal(bnodeDelete.status, 422);
    assert.equal(bnodeDelete.json!['code'], 'SPARQL_PARSE_ERROR');

    const idemHeaders = { 'Idempotency-Key': 'graph-1' };
    const first = await request(ts.base, 'PUT', '/sparql/graph?graph=urn:gi', {
      contentType: RDF_TURTLE_MEDIA_TYPE,
      body: '<urn:i> <urn:p> <urn:o> .',
      headers: idemHeaders,
    });
    assert.equal(first.status, 204, first.text);
    const applied = first.headers.get('x-nova-applied');
    const replay = await request(ts.base, 'PUT', '/sparql/graph?graph=urn:gi', {
      contentType: RDF_TURTLE_MEDIA_TYPE,
      body: '<urn:i> <urn:p> <urn:o> .',
      headers: idemHeaders,
    });
    assert.equal(replay.status, 204, replay.text);
    assert.equal(replay.headers.get('x-nova-applied'), applied);
    const conflicted = await request(ts.base, 'PUT', '/sparql/graph?graph=urn:gi', {
      contentType: RDF_TURTLE_MEDIA_TYPE,
      body: '<urn:i> <urn:p> <urn:different> .',
      headers: idemHeaders,
    });
    assert.equal(conflicted.status, 409);
    assert.equal(conflicted.json!['code'], 'E_IDEMPOTENCY_CONFLICT');

    // Tenant isolation and RBAC: reads need query execution, writes need table write.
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
    const acmePut = await request(ts.base, 'PUT', '/sparql/graph?default', {
      contentType: RDF_TURTLE_MEDIA_TYPE,
      body: '<urn:acme> <urn:p> <urn:o> .',
      headers: acme,
    });
    assert.equal(acmePut.status, 204, acmePut.text);
    const acmeDefault = await request(ts.base, 'GET', '/sparql/graph?default', { headers: acme });
    assert.equal(acmeDefault.text, '<urn:acme> <urn:p> <urn:o> .\n');
    const tenantless = await request(ts.base, 'GET', '/sparql/graph?default');
    assert.ok(tenantless.text.includes('urn:seed'));

    const adminBind = await request(ts.base, 'PUT', '/tenants/acme/admins/alice');
    assert.equal(adminBind.status, 200, adminBind.text);
    const alice = { 'X-Nova-Principal': 'alice' };
    const readerRole = await request(ts.base, 'PUT', '/tenants/acme/roles/reader', {
      contentType: 'application/json',
      body: JSON.stringify({ operations: ['novadb.query:execute'] }),
      headers: alice,
    });
    assert.equal(readerRole.status, 200, readerRole.text);
    const writerRole = await request(ts.base, 'PUT', '/tenants/acme/roles/writer', {
      contentType: 'application/json',
      body: JSON.stringify({ operations: ['novadb.query:execute', 'novadb.table:write'] }),
      headers: alice,
    });
    assert.equal(writerRole.status, 200, writerRole.text);
    const bindBob = await request(ts.base, 'PUT', '/tenants/acme/bindings/bob/reader', {
      contentType: 'application/json',
      body: '{}',
      headers: alice,
    });
    assert.equal(bindBob.status, 200, bindBob.text);
    const bindCarol = await request(ts.base, 'PUT', '/tenants/acme/bindings/carol/writer', {
      contentType: 'application/json',
      body: '{}',
      headers: alice,
    });
    assert.equal(bindCarol.status, 200, bindCarol.text);
    const bob = { ...acme, 'X-Nova-Principal': 'bob' };
    const carol = { ...acme, 'X-Nova-Principal': 'carol' };
    const bobRead = await request(ts.base, 'GET', '/sparql/graph?default', { headers: bob });
    assert.equal(bobRead.status, 200, bobRead.text);
    const bobWrite = await request(ts.base, 'PUT', '/sparql/graph?default', {
      contentType: RDF_TURTLE_MEDIA_TYPE,
      body: '<urn:denied> <urn:p> <urn:o> .',
      headers: bob,
    });
    assert.equal(bobWrite.status, 403, bobWrite.text);
    assert.equal(bobWrite.json!['code'], 'E_AUTHZ_FORBIDDEN');
    const carolWrite = await request(ts.base, 'PUT', '/sparql/graph?default', {
      contentType: RDF_TURTLE_MEDIA_TYPE,
      body: '<urn:allowed> <urn:p> <urn:o> .',
      headers: carol,
    });
    assert.equal(carolWrite.status, 204, carolWrite.text);
    const carolRead = await request(ts.base, 'GET', '/sparql/graph?default', { headers: carol });
    assert.equal(carolRead.text, '<urn:allowed> <urn:p> <urn:o> .\n');
  } finally {
    await ts.close();
  }
});

function multipartBody(
  boundary: string,
  parts: readonly { readonly headers: readonly string[]; readonly body: string | Buffer }[],
  closing = true,
): Buffer {
  const chunks = parts.map((part) =>
    Buffer.concat([
      Buffer.from(`--${boundary}\r\n${part.headers.join('\r\n')}\r\n\r\n`, 'latin1'),
      Buffer.isBuffer(part.body) ? part.body : Buffer.from(part.body, 'utf8'),
    ]),
  );
  const joined = Buffer.concat(
    chunks.flatMap((chunk, index) => (index === 0 ? [chunk] : [Buffer.from('\r\n'), chunk])),
  );
  return closing ? Buffer.concat([joined, Buffer.from(`\r\n--${boundary}--\r\n`)]) : joined;
}

test('resolveGraphStoreMultipart validates parts, graph names, media types and blank nodes', () => {
  const url = new URL('http://h/sparql/graph');
  const parse = (
    contentType: string | undefined,
    body: string | Buffer | undefined,
    search = '',
    method = 'POST',
  ) => {
    const request = {
      method,
      url: new URL(`http://h/sparql/graph${search}`),
      contentType,
      body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(body),
    };
    return { request, parts: resolveGraphStoreMultipart(request) };
  };
  assert.equal(isGraphStoreMultipart({ method: 'POST', url, contentType: 'multipart/form-data; boundary=b', body: Buffer.alloc(0) }), true);
  assert.equal(isGraphStoreMultipart({ method: 'GET', url, contentType: 'multipart/form-data; boundary=b', body: Buffer.alloc(0) }), false);
  assert.equal(isGraphStoreMultipart({ method: 'POST', url, contentType: RDF_TURTLE_MEDIA_TYPE, body: Buffer.alloc(0) }), false);
  expectNovaError(() => parse(RDF_TURTLE_MEDIA_TYPE, '').parts, 'E_VALIDATION_FAILED', 400);
  expectNovaError(() => parse('multipart/form-data', '').parts, 'E_VALIDATION_FAILED', 400);
  expectNovaError(() => parse(undefined, '').parts, 'E_VALIDATION_FAILED', 400);
  assert.deepEqual(parse('multipart/form-data; boundary=b', undefined).parts, []);
  expectNovaError(() => parse('multipart/form-data; boundary=b', '', '?graph=urn:g').parts, 'E_VALIDATION_FAILED', 400);
  assert.deepEqual(parse('multipart/form-data; boundary=b', '').parts, []);
  assert.deepEqual(parse('multipart/form-data; boundary=b', '--b--\r\n').parts, []);
  expectNovaError(() => parse('multipart/form-data; boundary=b', 'no boundary').parts, 'E_VALIDATION_FAILED', 400);
  expectNovaError(
    () => parse('multipart/form-data; boundary=b', '--bXX\r\n').parts,
    'E_VALIDATION_FAILED',
    400,
  );
  expectNovaError(
    () => parse('multipart/form-data; boundary=b', '--b\r\nContent-Disposition: form-data; name="urn:g"').parts,
    'E_VALIDATION_FAILED',
    400,
  );
  expectNovaError(
    () => parse('multipart/form-data; boundary=b', '--b\r\nContent-Disposition: form-data; name="urn:g"\r\n\r\n<urn:s> <urn:p> <urn:o> .').parts,
    'E_VALIDATION_FAILED',
    400,
  );

  const defaultAndNamed = parse(
    'multipart/form-data; boundary="b;1"',
    multipartBody('b;1', [
      {
        headers: [
          'Content-Disposition: form-data; name="default"',
          'Content-Type: text/turtle',
          'X-Extra: ignored',
          'ignored-header-line',
        ],
        body: '<urn:d> <urn:p> <urn:o> .',
      },
      {
        headers: [
          'Content-Disposition: form-data; name="urn:g1"',
          'Content-Type: application/n-triples',
        ],
        body: '<urn:s> <urn:p> _:b .',
      },
      {
        headers: [
          'Content-Disposition: form-data; name=urn:g2',
          'Content-Type: application/rdf+xml',
        ],
        body: '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:ex="urn:ex#"><rdf:Description rdf:about="urn:a"><ex:p>_:ignored</ex:p></rdf:Description></rdf:RDF>',
      },
      {
        headers: ['Content-Disposition: form-data', 'Content-Type: text/turtle'],
        body: '<urn:x> <urn:p> <urn:o> .',
      },
      {
        headers: [
          'Content-Disposition: form-data; name="urn:g3"; filename="data.ttl"',
        ],
        body: '<urn:t> <urn:p> <urn:o> .',
      },
      {
        headers: ['Content-Disposition: form-data; name="urn:g4"; filename=data.nt'],
        body: '<urn:t> <urn:p> <urn:o> .',
      },
      {
        headers: ['Content-Disposition: form-data; name="urn:g5"; filename="data.rdf"'],
        body: '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:ex="urn:ex#"><rdf:Description rdf:about="urn:a"><ex:p>v</ex:p></rdf:Description></rdf:RDF>',
      },
      {
        headers: ['Content-Disposition: form-data; name="urn:gb"', 'Content-Type: application/n-triples'],
        body: '_:b <urn:p> <urn:o> .',
      },
      {
        headers: ['Content-Disposition: form-data; name="urn:gb"', 'Content-Type: application/n-triples'],
        body: '_:b <urn:p> <urn:o> .',
      },
      {
        headers: ['Content-Disposition: form-data'],
        body: '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:ex="urn:ex#"><rdf:Description rdf:about="urn:noheaders"><ex:p>v</ex:p></rdf:Description></rdf:RDF>',
      },
      {
        headers: ['Content-Type: text/turtle'],
        body: '<urn:nodisposition> <urn:p> <urn:o> .',
      },
    ]),
  ).parts;
  assert.deepEqual(defaultAndNamed.map((part) => part.target), [
    null,
    'urn:g1',
    'urn:g2',
    null,
    'urn:g3',
    'urn:g4',
    'urn:g5',
    'urn:gb',
    'urn:gb',
    null,
    null,
  ]);
  assert.deepEqual(defaultAndNamed[0]?.triples, [triple('urn:d', 'urn:p', iri('urn:o'))]);
  assert.deepEqual(defaultAndNamed[1]?.triples.map((entry) => entry.object), [{ kind: 'bnode', label: 'mp1_b' }]);
  assert.deepEqual(defaultAndNamed[7]?.triples.map((entry) => entry.subject), [{ kind: 'bnode', label: 'mp7_b' }]);
  assert.deepEqual(defaultAndNamed[8]?.triples.map((entry) => entry.subject), [{ kind: 'bnode', label: 'mp8_b' }]);
  assert.deepEqual(defaultAndNamed[2]?.triples, [triple('urn:a', 'urn:ex#p', literal('_:ignored'))]);
  assert.deepEqual(defaultAndNamed[3]?.triples, [triple('urn:x', 'urn:p', iri('urn:o'))]);
  assert.deepEqual(defaultAndNamed[4]?.triples, [triple('urn:t', 'urn:p', iri('urn:o'))]);
  assert.deepEqual(defaultAndNamed[7]?.triples.length, 1);
  assert.deepEqual(defaultAndNamed[9]?.triples, [triple('urn:noheaders', 'urn:ex#p', literal('v'))]);
  assert.deepEqual(defaultAndNamed[10]?.triples, [triple('urn:nodisposition', 'urn:p', iri('urn:o'))]);

  expectNovaError(
    () =>
      parse(
        'multipart/form-data; boundary=b',
        multipartBody('b', [
          { headers: ['Content-Disposition: attachment; name="urn:g"', 'Content-Type: text/turtle'], body: '' },
        ]),
      ).parts,
    'E_VALIDATION_FAILED',
    400,
  );
  const badName = expectNovaError(
    () =>
      parse(
        'multipart/form-data; boundary=b',
        multipartBody('b', [
          { headers: ['Content-Disposition: form-data; name="relative"', 'Content-Type: text/turtle'], body: '' },
        ]),
      ).parts,
    'E_VALIDATION_FAILED',
    400,
  );
  assert.deepEqual(badName.context, { name: 'relative' });
  const badMedia = expectNovaError(
    () =>
      parse(
        'multipart/form-data; boundary=b',
        multipartBody('b', [
          { headers: ['Content-Disposition: form-data; name="urn:g"', 'Content-Type: text/html'], body: '' },
        ]),
      ).parts,
    'SPARQL_UNSUPPORTED_MEDIA_TYPE',
    415,
  );
  assert.deepEqual(badMedia.context, {
    contentType: 'text/html',
    supported: [
      RDF_NTRIPLES_MEDIA_TYPE,
      RDF_TURTLE_MEDIA_TYPE,
      RDF_XML_MEDIA_TYPE,
      RDF_NQUADS_MEDIA_TYPE,
      RDF_TRIG_MEDIA_TYPE,
    ],
  });
  expectNovaError(
    () =>
      parse(
        'multipart/form-data; boundary=b',
        multipartBody('b', [
          { headers: ['Content-Disposition: form-data; name="urn:g"', 'Content-Type: text/turtle'], body: 'not turtle' },
        ]),
      ).parts,
    'SPARQL_PARSE_ERROR',
    422,
  );
  const unquoted = parse(
    'multipart/form-data; boundary=b',
    multipartBody('b', [
      { headers: ['Content-Disposition: form-data; name="urn:g\\q"', 'Content-Type: text/turtle'], body: '' },
    ]),
  ).parts;
  assert.equal(unquoted[0]?.target, 'urn:gq');
});

test('resolveGraphStoreMultipart decodes transfer encodings, charsets and nested multiparts', () => {
  const parse = (contentType: string, body: string | Buffer) =>
    resolveGraphStoreMultipart({
      method: 'POST',
      url: new URL('http://h/sparql/graph'),
      contentType,
      body: Buffer.isBuffer(body) ? body : Buffer.from(body),
    });

  const b64Source = '<urn:b64> <urn:p> "caf\u00e9" .';
  const b64Wrapped = Buffer.from(b64Source, 'utf8')
    .toString('base64')
    .replace(/(.{8})/g, '$1\r\n');
  const utf16le = Buffer.from('<urn:u16> <urn:p> "h\u00e9llo" .', 'utf16le');
  const latin1 = Buffer.from('<urn:l1> <urn:p> "caf\xe9" .', 'latin1');
  const nested = multipartBody('inner', [
    { headers: ['Content-Type: application/n-triples'], body: '_:b <urn:p> <urn:o> .' },
    {
      headers: ['Content-Disposition: attachment; filename="att.ttl"'],
      body: '<urn:att> <urn:p> <urn:o> .',
    },
    {
      headers: ['Content-Disposition: form-data; name="default"', 'Content-Type: text/turtle'],
      body: '<urn:override> <urn:p> <urn:o> .',
    },
    {
      headers: ['Content-Disposition: form-data; name="urn:inner2"', 'Content-Type: text/turtle'],
      body: '_:c <urn:p> <urn:o> .',
    },
  ]);
  const body = multipartBody('outer', [
    {
      headers: [
        'Content-Disposition: form-data; name="urn:g-b64"',
        'Content-Type: application/n-triples',
        'Content-Transfer-Encoding: base64',
      ],
      body: b64Wrapped,
    },
    {
      headers: [
        'Content-Disposition: form-data; name="urn:g-u16"',
        'Content-Type: application/n-triples; charset="utf-16le"',
        'Content-Transfer-Encoding: base64',
      ],
      body: utf16le.toString('base64'),
    },
    {
      headers: [
        'Content-Disposition: form-data; name="urn:g-l1"',
        'Content-Type: application/n-triples; charset=iso-8859-1',
        'Content-Transfer-Encoding: 8bit',
      ],
      body: latin1,
    },
    {
      headers: [
        'Content-Disposition: form-data; name="urn:g-qp"',
        'Content-Type: application/n-triples',
        'Content-Transfer-Encoding: quoted-printable',
      ],
      body: '<urn:qp> <urn:p> "caf=c3=\r\n=a9" .',
    },
    {
      headers: [
        'Content-Disposition: form-data; name="urn:g-qplf"',
        'Content-Type: application/n-triples',
        'Content-Transfer-Encoding: quoted-printable',
      ],
      body: '<urn:qplf> <urn:p> =\n<urn:o> .',
    },
    {
      headers: [
        'Content-Disposition: form-data; name="urn:nested"',
        'Content-Type: multipart/mixed; boundary=inner',
        'Content-Transfer-Encoding: base64',
      ],
      body: nested.toString('base64'),
    },
  ]);
  const parts = parse('multipart/form-data; boundary=outer', body);
  assert.deepEqual(parts.map((part) => part.target), [
    'urn:g-b64',
    'urn:g-u16',
    'urn:g-l1',
    'urn:g-qp',
    'urn:g-qplf',
    'urn:nested',
    'urn:nested',
    null,
    'urn:inner2',
  ]);
  assert.deepEqual(parts[0]?.triples, [triple('urn:b64', 'urn:p', literal('caf\u00e9'))]);
  assert.deepEqual(parts[1]?.triples, [triple('urn:u16', 'urn:p', literal('h\u00e9llo'))]);
  assert.deepEqual(parts[2]?.triples, [triple('urn:l1', 'urn:p', literal('caf\u00e9'))]);
  assert.deepEqual(parts[3]?.triples, [triple('urn:qp', 'urn:p', literal('caf\u00e9'))]);
  assert.deepEqual(parts[4]?.triples, [triple('urn:qplf', 'urn:p', iri('urn:o'))]);
  assert.deepEqual(parts[5]?.triples.map((entry) => entry.subject), [
    { kind: 'bnode', label: 'mp5_b' },
  ]);
  assert.deepEqual(parts[6]?.triples, [triple('urn:att', 'urn:p', iri('urn:o'))]);
  assert.deepEqual(parts[7]?.triples, [triple('urn:override', 'urn:p', iri('urn:o'))]);
  assert.deepEqual(parts[8]?.triples.map((entry) => entry.subject), [
    { kind: 'bnode', label: 'mp8_c' },
  ]);
  const emptyName = parse(
    'multipart/form-data; boundary=b',
    multipartBody('b', [
      {
        headers: ['Content-Disposition: form-data; name=""', 'Content-Type: text/turtle'],
        body: '',
      },
    ]),
  );
  assert.equal(emptyName[0]?.target, null);

  const malformedPart = (headers: readonly string[], body: string | Buffer) =>
    parse(
      'multipart/form-data; boundary=b',
      multipartBody('b', [{ headers, body }]),
    );
  for (const invalidBase64 of ['!!!', 'dGVzdA']) {
    expectNovaError(
      () =>
        malformedPart(
          [
            'Content-Disposition: form-data; name="urn:g"',
            'Content-Type: application/n-triples',
            'Content-Transfer-Encoding: base64',
          ],
          invalidBase64,
        ),
      'E_VALIDATION_FAILED',
      400,
    );
  }
  for (const invalidQuotedPrintable of ['=ZZ', '=A!', 'trail=', '=A', 'x=\rX']) {
    expectNovaError(
      () =>
        malformedPart(
          [
            'Content-Disposition: form-data; name="urn:g"',
            'Content-Type: application/n-triples',
            'Content-Transfer-Encoding: quoted-printable',
          ],
          invalidQuotedPrintable,
        ),
      'E_VALIDATION_FAILED',
      400,
    );
  }
  const unsupportedEncoding = expectNovaError(
    () =>
      malformedPart(
        [
          'Content-Disposition: form-data; name="urn:g"',
          'Content-Type: application/n-triples',
          'Content-Transfer-Encoding: rot13',
        ],
        '',
      ),
    'SPARQL_UNSUPPORTED_MEDIA_TYPE',
    415,
  );
  assert.deepEqual(unsupportedEncoding.context, {
    transferEncoding: 'rot13',
    supported: ['7bit', '8bit', 'binary', 'base64', 'quoted-printable'],
  });
  expectNovaError(
    () =>
      malformedPart(
        ['Content-Disposition: form-data; name="urn:g"', 'Content-Type: text/turtle; charset=""'],
        '',
      ),
    'E_VALIDATION_FAILED',
    400,
  );
  const unsupportedCharset = expectNovaError(
    () =>
      malformedPart(
        [
          'Content-Disposition: form-data; name="urn:g"',
          'Content-Type: text/turtle; charset=x-unknown',
        ],
        '',
      ),
    'SPARQL_UNSUPPORTED_MEDIA_TYPE',
    415,
  );
  assert.deepEqual(unsupportedCharset.context, {
    charset: 'x-unknown',
    supported: ['utf-8', 'utf-16le', 'utf-16be', 'iso-8859-1', 'windows-1252', 'us-ascii'],
  });
  expectNovaError(
    () =>
      malformedPart(
        [
          'Content-Disposition: form-data; name="urn:g"',
          'Content-Type: text/turtle; charset=utf-8',
        ],
        Buffer.from([0xff, 0xfe]),
      ),
    'E_VALIDATION_FAILED',
    400,
  );
  const unsupportedNested = expectNovaError(
    () =>
      malformedPart(
        [
          'Content-Disposition: form-data; name="urn:g"',
          'Content-Type: multipart/alternative; boundary=x',
        ],
        '--x--\r\n',
      ),
    'SPARQL_UNSUPPORTED_MEDIA_TYPE',
    415,
  );
  assert.deepEqual(unsupportedNested.context, {
    contentType: 'multipart/alternative; boundary=x',
    supported: ['multipart/mixed', 'multipart/form-data', 'multipart/related'],
  });
  expectNovaError(
    () =>
      malformedPart(
        ['Content-Disposition: form-data; name="urn:g"', 'Content-Type: multipart/mixed'],
        '--x--\r\n',
      ),
    'E_VALIDATION_FAILED',
    400,
  );
  const nestedDepth = (depth: number): Buffer => {
    if (depth === 0) {
      return multipartBody('d0', [
        { headers: ['Content-Type: text/turtle'], body: '<urn:deep> <urn:p> <urn:o> .' },
      ]);
    }
    return multipartBody(`d${depth}`, [
      {
        headers: [`Content-Type: multipart/mixed; boundary=d${depth - 1}`],
        body: nestedDepth(depth - 1),
      },
    ]);
  };
  expectNovaError(
    () => parse('multipart/form-data; boundary=d9', nestedDepth(9)),
    'E_VALIDATION_FAILED',
    400,
  );
});

test('multipart Graph Store POST merges graphs atomically with idempotency and blank-node separation', async () => {
  const ts = await startServer();
  try {
    await loadOntology(ts.base, {
      ruleSetId: 'rs-mp',
      encodingTag: 'nt',
      content: '<urn:seed> <urn:p> <urn:o> .',
    });
    const before = ts.server.engine.lsn;
    const body = multipartBody('bound', [
      {
        headers: ['Content-Disposition: form-data; name="default"', 'Content-Type: text/turtle'],
        body: '<urn:d> <urn:p> <urn:o> .',
      },
      {
        headers: ['Content-Disposition: form-data; name="urn:g1"', 'Content-Type: application/n-triples'],
        body: '<urn:a> <urn:p> _:b .',
      },
      {
        headers: ['Content-Disposition: form-data; name="urn:g1"', 'Content-Type: text/turtle'],
        body: '<urn:a2> <urn:p> _:b .',
      },
      {
        headers: ['Content-Disposition: form-data; name="urn:g2"; filename="data.ttl"'],
        body: '<urn:t> <urn:p> <urn:o> .',
      },
    ]);
    const headers = { 'Idempotency-Key': 'mp-1' };
    const created = await request(ts.base, 'POST', '/sparql/graph', {
      contentType: 'multipart/form-data; boundary=bound',
      body,
      headers,
    });
    assert.equal(created.status, 204, created.text);
    assert.equal(created.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    assert.equal(Number(created.headers.get('x-nova-applied')), before + 1);
    const defaultGraph = await request(ts.base, 'GET', '/sparql/graph?default');
    assert.equal(
      defaultGraph.text,
      '<urn:d> <urn:p> <urn:o> .\n<urn:seed> <urn:p> <urn:o> .\n',
    );
    const g1 = await request(ts.base, 'GET', '/sparql/graph?graph=urn:g1');
    assert.ok(g1.text.includes('_:mp1_b <urn:p> _:mp1_b') === false);
    assert.ok(g1.text.includes('_:mp1_b'));
    assert.ok(g1.text.includes('_:mp2_b'));
    assert.ok(g1.text.includes('<urn:a> <urn:p> _:mp1_b .'));
    assert.ok(g1.text.includes('<urn:a2> <urn:p> _:mp2_b .'));
    const g2 = await request(ts.base, 'GET', '/sparql/graph?graph=urn:g2');
    assert.equal(g2.text, '<urn:t> <urn:p> <urn:o> .\n');

    const replay = await request(ts.base, 'POST', '/sparql/graph', {
      contentType: 'multipart/form-data; boundary=bound',
      body,
      headers,
    });
    assert.equal(replay.status, 204, replay.text);
    assert.equal(Number(replay.headers.get('x-nova-applied')), before + 1);
    const conflict = await request(ts.base, 'POST', '/sparql/graph', {
      contentType: 'multipart/form-data; boundary=bound',
      body: multipartBody('bound', [
        {
          headers: ['Content-Disposition: form-data; name="urn:g1"', 'Content-Type: text/turtle'],
          body: '<urn:other> <urn:p> <urn:o> .',
        },
      ]),
      headers,
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json!['code'], 'E_IDEMPOTENCY_CONFLICT');

    // A failing part aborts the whole request without committing.
    const lsnBeforeFailure = ts.server.engine.lsn;
    const invalid = await request(ts.base, 'POST', '/sparql/graph', {
      contentType: 'multipart/form-data; boundary=bound',
      body: multipartBody('bound', [
        {
          headers: ['Content-Disposition: form-data; name="urn:ok"', 'Content-Type: text/turtle'],
          body: '<urn:x> <urn:p> <urn:o> .',
        },
        {
          headers: ['Content-Disposition: form-data; name="urn:bad"', 'Content-Type: text/turtle'],
          body: 'definitely not turtle',
        },
      ]),
    });
    assert.equal(invalid.status, 422, invalid.text);
    assert.equal(invalid.json!['code'], 'SPARQL_PARSE_ERROR');
    assert.equal(ts.server.engine.lsn, lsnBeforeFailure);
    const absentOk = await request(ts.base, 'GET', '/sparql/graph?graph=urn:ok');
    assert.equal(absentOk.status, 404);

    const unsupported = await request(ts.base, 'POST', '/sparql/graph', {
      contentType: 'multipart/form-data; boundary=bound',
      body: multipartBody('bound', [
        {
          headers: ['Content-Disposition: form-data; name="urn:g"', 'Content-Type: text/html'],
          body: '',
        },
      ]),
    });
    assert.equal(unsupported.status, 415, unsupported.text);
    const badParameter = await request(ts.base, 'POST', '/sparql/graph?graph=urn:g', {
      contentType: 'multipart/form-data; boundary=bound',
      body,
    });
    assert.equal(badParameter.status, 400, badParameter.text);
    const missingBoundary = await request(ts.base, 'POST', '/sparql/graph', {
      contentType: 'multipart/form-data',
      body,
    });
    assert.equal(missingBoundary.status, 400, missingBoundary.text);
    const empty = await request(ts.base, 'POST', '/sparql/graph', {
      contentType: 'multipart/form-data; boundary=bound',
      body: '--bound--\r\n',
    });
    assert.equal(empty.status, 204, empty.text);
    assert.equal(ts.server.engine.lsn, lsnBeforeFailure);

    // Blank nodes are standardized apart across parts merged into one graph.
    const bnodeGraph = await request(ts.base, 'POST', '/sparql/graph', {
      contentType: 'multipart/form-data; boundary=b2',
      body: multipartBody('b2', [
        {
          headers: ['Content-Disposition: form-data; name="urn:gb"', 'Content-Type: application/n-triples'],
          body: '_:b <urn:p> <urn:o> .',
        },
        {
          headers: ['Content-Disposition: form-data; name="urn:gb"', 'Content-Type: application/n-triples'],
          body: '_:b <urn:p> <urn:o> .',
        },
      ]),
    });
    assert.equal(bnodeGraph.status, 204, bnodeGraph.text);
    const gb = await request(ts.base, 'GET', '/sparql/graph?graph=urn:gb');
    const gbLines = gb.text.trim().split('\n');
    assert.equal(gbLines.length, 2);
    assert.ok(gbLines.some((line) => line.startsWith('_:mp0_b ')));
    assert.ok(gbLines.some((line) => line.startsWith('_:mp1_b ')));

    // Multi-edit engine state transitions: merge, insert, remove, delete and recreate.
    const engine = ts.server.engine;
    const multi = engine.editOntologyGraphs('default', [
      { graph: null, edit: { kind: 'merge', triples: [triple('urn:m0', 'urn:p', iri('urn:o'))] } },
      { graph: 'urn:m1', edit: { kind: 'merge', triples: [triple('urn:m1', 'urn:p', iri('urn:o'))] } },
      { graph: 'urn:m1', edit: { kind: 'insert', triples: [triple('urn:m2', 'urn:p', iri('urn:o'))] } },
      { graph: 'urn:m1', edit: { kind: 'remove', triples: [triple('urn:m1', 'urn:p', iri('urn:o'))] } },
      { graph: 'urn:m2', edit: { kind: 'replace', triples: [triple('urn:m3', 'urn:p', iri('urn:o'))] } },
      { graph: 'urn:m2', edit: { kind: 'delete' } },
      { graph: 'urn:m2', edit: { kind: 'merge', triples: [triple('urn:m4', 'urn:p', iri('urn:o'))] } },
      { graph: 'urn:m2', edit: { kind: 'insert', triples: [triple('urn:m5', 'urn:p', iri('urn:o'))] } },
    ]);
    assert.deepEqual(multi.result.graphs.map((entry) => entry.graph), [
      null,
      'urn:m1',
      'urn:m1',
      'urn:m1',
      'urn:m2',
      'urn:m2',
      'urn:m2',
      'urn:m2',
    ]);
    assert.deepEqual(multi.result.graphs.map((entry) => entry.tripleCount), [3, 1, 2, 1, 1, 0, 1, 2]);
    expectNovaError(
      () => engine.editOntologyGraphs('default', [{ graph: 'urn:none', edit: { kind: 'delete' } }]),
      'E_NOT_FOUND',
      404,
    );
    expectNovaError(
      () =>
        engine.editOntologyGraphs('default', [
          { graph: 'urn:none', edit: { kind: 'insert', triples: [] } },
        ]),
      'E_NOT_FOUND',
      404,
    );
    expectNovaError(
      () =>
        engine.editOntologyGraphs('default', [
          { graph: 'urn:none', edit: { kind: 'remove', triples: [] } },
        ]),
      'E_NOT_FOUND',
      404,
    );

    // Unauthorized multipart writes are refused before parsing.
    const createdTenant = await request(ts.base, 'POST', '/tenants', {
      contentType: 'application/json',
      body: JSON.stringify({
        tenantId: 'mp',
        displayName: 'mp',
        quota: { concurrency: 8, rows: 100, bytes: 100000 },
      }),
    });
    assert.equal(createdTenant.status, 201, createdTenant.text);
    const adminBind = await request(ts.base, 'PUT', '/tenants/mp/admins/alice');
    assert.equal(adminBind.status, 200, adminBind.text);
    const role = await request(ts.base, 'PUT', '/tenants/mp/roles/reader', {
      contentType: 'application/json',
      body: JSON.stringify({ operations: ['novadb.query:execute'] }),
      headers: { 'X-Nova-Principal': 'alice' },
    });
    assert.equal(role.status, 200, role.text);
    const bind = await request(ts.base, 'PUT', '/tenants/mp/bindings/bob/reader', {
      contentType: 'application/json',
      body: '{}',
      headers: { 'X-Nova-Principal': 'alice' },
    });
    assert.equal(bind.status, 200, bind.text);
    const denied = await request(ts.base, 'POST', '/sparql/graph', {
      contentType: 'multipart/form-data; boundary=bound',
      body,
      headers: { 'X-Nova-Tenant': 'mp', 'X-Nova-Principal': 'bob' },
    });
    assert.equal(denied.status, 403, denied.text);
    assert.equal(denied.json!['code'], 'E_AUTHZ_FORBIDDEN');
  } finally {
    await ts.close();
  }
});

test('multipart Graph Store POST decodes transfer encodings, charsets and nested parts over HTTP', async () => {
  const ts = await startServer();
  try {
    const before = ts.server.engine.lsn;
    const nested = multipartBody('nest', [
      {
        headers: ['Content-Type: application/n-triples'],
        body: '_:b <urn:p> <urn:o> .',
      },
      {
        headers: ['Content-Type: application/n-triples'],
        body: '_:b <urn:p> <urn:o> .',
      },
    ]);
    const body = multipartBody('outer', [
      {
        headers: [
          'Content-Disposition: form-data; name="urn:g-b64"',
          'Content-Type: application/n-triples',
          'Content-Transfer-Encoding: base64',
        ],
        body: Buffer.from('<urn:b64> <urn:p> "caf\u00e9" .', 'utf8').toString('base64'),
      },
      {
        headers: [
          'Content-Disposition: form-data; name="urn:g-u16"',
          'Content-Type: application/n-triples; charset=utf-16le',
          'Content-Transfer-Encoding: base64',
        ],
        body: Buffer.from('<urn:u16> <urn:p> "\u03c0" .', 'utf16le').toString('base64'),
      },
      {
        headers: [
          'Content-Disposition: form-data; name="urn:g-qp"',
          'Content-Type: application/n-triples',
          'Content-Transfer-Encoding: quoted-printable',
        ],
        body: '<urn:qp> <urn:p> "caf=C3=A9" .',
      },
      {
        headers: [
          'Content-Disposition: form-data; name="urn:g-nest"',
          'Content-Type: multipart/mixed; boundary=nest',
        ],
        body: nested,
      },
    ]);
    const posted = await request(ts.base, 'POST', '/sparql/graph', {
      contentType: 'multipart/form-data; boundary=outer',
      body,
    });
    assert.equal(posted.status, 204, posted.text);
    assert.equal(posted.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    assert.equal(Number(posted.headers.get('x-nova-applied')), before + 1);
    const b64 = await request(ts.base, 'GET', '/sparql/graph?graph=urn:g-b64');
    assert.equal(b64.status, 200, b64.text);
    assert.equal(b64.text, '<urn:b64> <urn:p> "caf\u00e9" .\n');
    const u16 = await request(ts.base, 'GET', '/sparql/graph?graph=urn:g-u16');
    assert.equal(u16.status, 200, u16.text);
    assert.equal(u16.text, '<urn:u16> <urn:p> "\u03c0" .\n');
    const qp = await request(ts.base, 'GET', '/sparql/graph?graph=urn:g-qp');
    assert.equal(qp.status, 200, qp.text);
    assert.equal(qp.text, '<urn:qp> <urn:p> "caf\u00e9" .\n');
    const nestedGraph = await request(ts.base, 'GET', '/sparql/graph?graph=urn:g-nest');
    assert.equal(nestedGraph.status, 200, nestedGraph.text);
    const lines = nestedGraph.text.trim().split('\n');
    assert.equal(lines.length, 2);
    assert.ok(lines.some((line) => line.startsWith('_:mp3_b <urn:p> <urn:o> .')));
    assert.ok(lines.some((line) => line.startsWith('_:mp4_b <urn:p> <urn:o> .')));
  } finally {
    await ts.close();
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { NovaError } from '../src/errors.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import {
  createGraphStoreMultipartStream,
  resolveGraphStoreMultipart,
} from '../src/http/sparql-protocol.ts';
import {
  NQuadsStreamParser,
  NTriplesStreamParser,
  TrigStreamParser,
  TurtleStreamParser,
  parseNQuads,
  parseNTriples,
  parseTrig,
  parseTurtle,
} from '../src/ontology/index.ts';

interface TextStream<T> {
  push(text: string): void;
  finish(): T;
}

function chunkPatterns(text: string): readonly (readonly string[])[] {
  const patterns: string[][] = [];
  for (let index = 1; index < text.length; index += 1) {
    patterns.push([text.slice(0, index), text.slice(index)]);
  }
  patterns.push(Array.from(text));
  const sizes = [1, 2, 3, 5, 7, 11];
  const pieces: string[] = [];
  let offset = 0;
  let index = 0;
  while (offset < text.length) {
    const size = sizes[index % sizes.length]!;
    pieces.push(text.slice(offset, offset + size));
    offset += size;
    index += 1;
  }
  patterns.push(pieces);
  patterns.push(['', ...pieces, '']);
  return patterns;
}

function runStream<T>(create: () => TextStream<T>, pieces: readonly string[]): T {
  const parser = create();
  for (const piece of pieces) parser.push(piece);
  return parser.finish();
}

function assertTurtleEquivalent(doc: string, base: string | null = null): void {
  const expected = parseTurtle(doc, base);
  for (const pieces of chunkPatterns(doc)) {
    const actual = runStream(() => new TurtleStreamParser(base), pieces);
    assert.deepEqual(actual, expected, `chunks ${pieces.length}`);
  }
}

function assertTrigEquivalent(doc: string, base: string | null = null): void {
  const expected = parseTrig(doc, base);
  for (const pieces of chunkPatterns(doc)) {
    const actual = runStream(() => new TrigStreamParser(base), pieces);
    assert.deepEqual(actual, expected, `chunks ${pieces.length}`);
  }
}

function assertNTriplesEquivalent(doc: string): void {
  const expected = parseNTriples(doc);
  for (const pieces of chunkPatterns(doc)) {
    const actual = runStream(() => new NTriplesStreamParser(), pieces);
    assert.deepEqual(actual, expected, `chunks ${pieces.length}`);
  }
}

function assertNQuadsEquivalent(doc: string): void {
  const expected = parseNQuads(doc);
  for (const pieces of chunkPatterns(doc)) {
    const actual = runStream(() => new NQuadsStreamParser(), pieces);
    assert.deepEqual(actual, expected, `chunks ${pieces.length}`);
  }
}

function captureError(action: () => unknown): NovaError {
  try {
    action();
  } catch (error) {
    assert.ok(error instanceof NovaError, String(error));
    return error;
  }
  assert.fail('expected a NovaError');
}

function assertStreamingFailureMirrors<T>(
  parseWhole: () => T,
  create: () => TextStream<T>,
  doc: string,
): void {
  const fullError = captureError(parseWhole);
  for (const pieces of chunkPatterns(doc)) {
    const parser = create();
    const streamError = captureError(() => {
      for (const piece of pieces) parser.push(piece);
      parser.finish();
    });
    assert.equal(streamError.code, fullError.code, `chunks ${pieces.length}`);
    assert.equal(
      (streamError.context as { expected?: string } | undefined)?.expected,
      (fullError.context as { expected?: string } | undefined)?.expected,
      `chunks ${pieces.length}`,
    );
  }
}

const TURTLE_DOC = [
  '@prefix ex: <http://example.org/> .',
  'PREFIX p: <http://example.org/p#>',
  '@base <http://example.org/base/> .',
  'BASE <http://example.org/base2/>',
  '# a comment line',
  'ex:alice a ex:Person ;',
  '  ex:name "Alice"@en , "Al\\"ice\\n"@en-US ;',
  '  ex:age 42 ; ex:height 1.5 ; ex:ratio 1.2e-3 ; ex:neg -7 ; ex:plus +2.0 ; ex:exp 1e5 ;',
  '  ex:flag true ; ex:other false ; ex:esc "caf\\u00e9 \\U0001F600" ;',
  '  ex:local ex:a\\-b ; ex:pct ex:a%20b ; ex:dot ex:a.b ;',
  '  ex:list ( 1 ex:two "three" ) ; ex:relative <rel> .',
  'ex:s2 ex:empty () ; ex:under _:b1 . _:b1 ex:next _:b2 .',
  '[ ex:item "one" ; ex:value 2 ] .',
  "p:star ex:label '''long\\ntext''' ; ex:tight <urn:t> ; ex:nospace ex:o.",
  'ex:multi ex:p """line1\\nline2""" ; ex:anchor # comment',
  '  ex:target .',
  '( 1 2 ) ex:p ex:o .',
  'ex:iri ex:p <urn:x\\u00e9> .',
  'ex:dt ex:p "1"^^ex:type .',
  'ex:nums ex:a .5 ; ex:b 1.e5 ; ex:c 1E+2 ; ex:d -0.5 .',
  'ex:blank ex:p _:b3. ',
  'ex:five ex:p 5.',
  'ex:last ex:p ex:o .',
  '',
].join('\n');

const TRIG_DOC = [
  '@prefix ex: <http://example.org/> .',
  'ex:g1 { ex:a ex:p "one" ; ex:q ex:b . ex:a ex:r 1 }',
  'GRAPH ex:g2 { ex:c ex:p ex:d . } .',
  '{ ex:default ex:p "d" . }',
  'ex:g3 { ex:x ex:p ( 1 2 ) . ex:y ex:q _:bl . ex:s3 ex:has [ ex:k ex:v ] . }',
  'ex:bare ex:p ex:o .',
  'GRAPH <http://example.org/g4> { ex:e ex:p ex:f }',
  'ex:g5 { ex:m ex:p ex:n } # comment after block',
  '@prefix p: <urn:p:> . p:g { p:s p:p p:o . }',
  '',
].join('\n');

const NTRIPLES_DOC = [
  '# leading comment',
  '<urn:s1> <urn:p> "literal \\"quote\\" \\u00e9" .',
  '<urn:s2> <urn:p> <urn:o> . # trailing comment',
  '_:b1 <urn:p> _:b2 .',
  '<urn:s0> <urn:p> _:b1.',
  '<urn:s3> <urn:p> "x"@en .',
  '<urn:s4> <urn:p> "1"^^<http://www.w3.org/2001/XMLSchema#integer> .',
  '<urn:s5> <urn:p> # inline comment',
  ' <urn:o5> .',
  '<urn:s\\u0036> <urn:p> <urn:o>.',
  '<urn:dup> <urn:p> <urn:o> .',
  '<urn:dup> <urn:p> <urn:o> .',
  '',
].join('\n');

const NQUADS_DOC = [
  '# leading comment',
  '<urn:s> <urn:p> <urn:o> <urn:g1> .',
  '<urn:s2> <urn:p> "v" <urn:g2> .',
  '<urn:s3> <urn:p> _:b <urn:g1> .',
  '_:b <urn:p> <urn:o> <urn:g1> .',
  '<urn:s5> <urn:p> _:b2.',
  '<urn:s4> <urn:p> "w" <urn:g2> .',
  '',
].join('\n');

test('streaming Turtle matches whole-document parsing for every split point', () => {
  assertTurtleEquivalent(TURTLE_DOC);
  assertTurtleEquivalent(TURTLE_DOC, 'http://example.org/override/');
  assertTurtleEquivalent('');
  assertTurtleEquivalent('@prefix ex: <urn:e/> . ex:s ex:p ex:o.');
  assertTurtleEquivalent('# only a comment');
  assertTurtleEquivalent('@prefix ex: <http://example.org/> .\n');
  const parser = new TurtleStreamParser();
  parser.push('');
  assert.deepEqual(parser.finish(), []);
  // A trailing comment without a newline stays pending until finish.
  const comment = new TurtleStreamParser();
  comment.push('@prefix ex: <http://e/> . ex:s ex:p ex:o . # trailing');
  assert.deepEqual(comment.finish(), parseTurtle('@prefix ex: <http://e/> . ex:s ex:p ex:o .'));
  // A complete invalid statement fails while streaming, before finish is called.
  const invalid = new TurtleStreamParser();
  assert.throws(
    () => invalid.push('ex:s ex:p "broken\nline" .'),
    (error: unknown) => error instanceof NovaError && error.code === 'SPARQL_PARSE_ERROR',
  );
  // Incomplete input is rejected by finish with end-of-input semantics.
  const incomplete = new TurtleStreamParser();
  incomplete.push('@prefix ex: <http://e/> .\nex:s ex:p "idle"');
  const error = captureError(() => incomplete.finish());
  assert.equal(error.code, 'SPARQL_PARSE_ERROR');
  assert.equal((error.context as { expected?: string }).expected, "'.'");
});

test('streaming Turtle reports the same failures as whole-document parsing', () => {
  const malformed = [
    '<urn:s> <urn:p> .',
    '@prefix ex <http://e/> .',
    'ex:s ex:p "unterminated',
    '<urn:s> <urn:p> "a\nb" .',
    'ex:s ex:p 123abc .',
    '<urn:s> <urn:p> ex:unknown .',
    '<urn:s> <urn:p> [ ex:a ex:b .',
    '<urn:s> <urn:p> ( 1 2 .',
    '@prefix ex: <urn:e> . ex:s ex:p ex:o',
    '<urn:s> <urn:p> <urn:o> }',
    '@prefix .bad: <urn:x> .',
    '_: <urn:p> <urn:o> .',
    '@prefix ex: <urn:e/> . ex:s ex:p <urn:x\\',
    '@prefix ex: <urn:e/> . ex:s ex:p ex:a\\',
    '@prefix ex: <urn:e/> . ex:s ex:p _:',
  ];
  for (const doc of malformed) {
    assertStreamingFailureMirrors(
      () => parseTurtle(doc),
      () => new TurtleStreamParser(),
      doc,
    );
  }
});

test('streaming TriG matches whole-document parsing for every split point', () => {
  assertTrigEquivalent(TRIG_DOC);
  assertTrigEquivalent(TRIG_DOC, 'http://example.org/override/');
  assertTrigEquivalent('');
  assertTrigEquivalent('@prefix ex: <http://e/> .\n');
  const parser = new TrigStreamParser();
  parser.push('');
  assert.deepEqual(parser.finish(), parseTrig(''));
  const comment = new TrigStreamParser();
  comment.push('@prefix ex: <http://e/> . ex:g { ex:s ex:p ex:o } # trailing');
  assert.deepEqual(comment.finish(), parseTrig('@prefix ex: <http://e/> . ex:g { ex:s ex:p ex:o }'));
  const commentAfterTriple = new TrigStreamParser();
  commentAfterTriple.push('@prefix ex: <urn:e/> . ex:s ex:p ex:o . # trailing');
  assert.deepEqual(
    commentAfterTriple.finish(),
    parseTrig('@prefix ex: <urn:e/> . ex:s ex:p ex:o .'),
  );
  const incomplete = new TrigStreamParser();
  incomplete.push('@prefix ex: <http://e/> . ex:g { ex:s ex:p ex:o . ');
  const error = captureError(() => incomplete.finish());
  assert.equal(error.code, 'SPARQL_PARSE_ERROR');
  assert.equal((error.context as { expected?: string }).expected, "'}'");
});

test('streaming TriG reports the same failures as whole-document parsing', () => {
  const malformed = [
    'ex:g { ex:s ex:p "bad\n }',
    '@prefix ex: <http://e/> . GRAPH ex:g { ex:s ex:p ex:o . ',
    '@prefix ex: <http://e/> . ex:g { ex:s ex:p . }',
    '5 <urn:p> <urn:o> .',
    'GRAPH { }',
    '@prefix ex: <http://e/> . ex:g ex:p ex:o . {',
    'ex:g { ex:s ex:p "unterminated }',
  ];
  for (const doc of malformed) {
    assertStreamingFailureMirrors(
      () => parseTrig(doc),
      () => new TrigStreamParser(),
      doc,
    );
  }
});

test('streaming N-Triples matches whole-document parsing for every split point', () => {
  assertNTriplesEquivalent(NTRIPLES_DOC);
  assertNTriplesEquivalent('');
  assertNTriplesEquivalent('   \t\n');
  assertNTriplesEquivalent('# only comment');
  const parser = new NTriplesStreamParser();
  parser.push('');
  assert.deepEqual(parser.finish(), []);
  const comment = new NTriplesStreamParser();
  comment.push('<urn:s> <urn:p> <urn:o> . # trailing');
  assert.deepEqual(comment.finish(), parseNTriples('<urn:s> <urn:p> <urn:o> .'));
  // A complete invalid statement fails during push, before finish is called.
  const invalid = new NTriplesStreamParser();
  assert.throws(
    () => invalid.push('<urn:s> <urn:p> <urn:o> .\nbogus .'),
    (error: unknown) => error instanceof NovaError && error.code === 'SPARQL_PARSE_ERROR',
  );
  // An incomplete trailing statement is rejected by finish.
  const incomplete = new NTriplesStreamParser();
  incomplete.push('<urn:s> <urn:p> "unterminated');
  const error = captureError(() => incomplete.finish());
  assert.equal(error.code, 'SPARQL_PARSE_ERROR');
  assert.equal((error.context as { expected?: string }).expected, 'closing quote');
});

test('streaming N-Triples reports the same failures as whole-document parsing', () => {
  const malformed = [
    '<urn:s> <urn:p> .',
    '<urn:s> <urn:p> "unterminated',
    '<urn:s> <urn:p> "bad\nline" .',
    '_: <urn:p> <urn:o> .',
    '<urn:s> <urn:p> <urn:o> <urn:g> .',
    'bogus .',
    '<urn:a <urn:b> <urn:c> .',
    '<urn:s> <urn:p> "x\\',
  ];
  for (const doc of malformed) {
    assertStreamingFailureMirrors(
      () => parseNTriples(doc),
      () => new NTriplesStreamParser(),
      doc,
    );
  }
});

test('streaming N-Quads matches whole-document parsing for every split point', () => {
  assertNQuadsEquivalent(NQUADS_DOC);
  assertNQuadsEquivalent('');
  assertNQuadsEquivalent('# only comment');
  const parser = new NQuadsStreamParser();
  parser.push('');
  assert.deepEqual(parser.finish(), parseNQuads(''));
  const comment = new NQuadsStreamParser();
  comment.push('<urn:s> <urn:p> <urn:o> <urn:g> . # trailing');
  assert.deepEqual(comment.finish(), parseNQuads('<urn:s> <urn:p> <urn:o> <urn:g> .'));
  const invalid = new NQuadsStreamParser();
  assert.throws(
    () => invalid.push('<urn:s> <urn:p> <urn:o> <urn:g> .\n_:b <urn:p> <urn:o> _:g .'),
    (error: unknown) => error instanceof NovaError && error.code === 'SPARQL_PARSE_ERROR',
  );
  const incomplete = new NQuadsStreamParser();
  incomplete.push('<urn:s> <urn:p> <urn:o> <urn:g>');
  const error = captureError(() => incomplete.finish());
  assert.equal(error.code, 'SPARQL_PARSE_ERROR');
  assert.equal((error.context as { expected?: string }).expected, "'.'");
});

test('streaming N-Quads reports the same failures as whole-document parsing', () => {
  const malformed = [
    '<urn:s> <urn:p> .',
    '<urn:s> <urn:p> "bad\nline" <urn:g> .',
    '<urn:s> <urn:p> <urn:o> _:g .',
    '<urn:s> <urn:p> <urn:o> <urn:g> <urn:extra> .',
    'bogus .',
  ];
  for (const doc of malformed) {
    assertStreamingFailureMirrors(
      () => parseNQuads(doc),
      () => new NQuadsStreamParser(),
      doc,
    );
  }
});

function multipartBody(
  boundary: string,
  parts: readonly { readonly headers: readonly string[]; readonly body: string | Buffer }[],
  preamble = '',
  epilogue = '',
): Buffer {
  const chunks = parts.map((part) =>
    Buffer.concat([
      Buffer.from(`\r\n--${boundary}\r\n${part.headers.join('\r\n')}\r\n\r\n`, 'latin1'),
      Buffer.isBuffer(part.body) ? part.body : Buffer.from(part.body, 'utf8'),
    ]),
  );
  return Buffer.concat([
    Buffer.from(preamble, 'latin1'),
    ...chunks,
    Buffer.from(`\r\n--${boundary}--\r\n${epilogue}`, 'latin1'),
  ]);
}

function streamMultipart(
  contentType: string,
  body: Buffer,
  sizes: readonly number[],
  url = 'http://h/sparql/graph',
): ReturnType<ReturnType<typeof createGraphStoreMultipartStream>['finish']> {
  const stream = createGraphStoreMultipartStream(contentType, new URL(url));
  let offset = 0;
  let index = 0;
  while (offset < body.length) {
    const size = sizes[index % sizes.length]!;
    stream.push(body.subarray(offset, Math.min(body.length, offset + size)));
    offset += size;
    index += 1;
  }
  return stream.finish();
}

function bufferedMultipart(
  contentType: string,
  body: Buffer,
  url = 'http://h/sparql/graph',
): ReturnType<typeof resolveGraphStoreMultipart> {
  return resolveGraphStoreMultipart({
    method: 'POST',
    url: new URL(url),
    contentType,
    body,
  });
}

function expectNovaError(fn: () => unknown, code: string, status: number): NovaError {
  const error = captureError(fn);
  assert.equal(error.code, code);
  assert.equal(error.status, status);
  return error;
}

const RDF_XML = [
  '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:ex="urn:ex:">',
  '<rdf:Description rdf:about="urn:x"><ex:p>value</ex:p></rdf:Description>',
  '</rdf:RDF>',
].join('');

test('streaming multipart leaf bodies decode every RDF format incrementally', () => {
  const boundary = 'bodies';
  const b64Source = '<urn:b64> <urn:p> "caf\u00e9" .';
  const b64 = Buffer.from(b64Source, 'utf8').toString('base64').replace(/(.{8})/g, '$1\r\n');
  const u16le = Buffer.from(RDF_XML, 'utf16le');
  const latin1 = Buffer.from('<urn:l1> <urn:p> "caf\xe9" .', 'latin1');
  const body = multipartBody(
    boundary,
    [
      {
        headers: [
          'Content-Disposition: form-data; name="urn:ttl"',
          'Content-Type: text/turtle',
          'Content-Location: http://h/dir/doc.ttl',
        ],
        body: [
          '@prefix ex: <http://e/> .',
          'ex:s ex:p "caf\\u00e9" ; ex:rel <rel> ; ex:blank _:b .',
          '[ ex:item "one" ] .',
        ].join('\n'),
      },
      {
        headers: [
          'Content-Disposition: form-data; name="default"',
          'Content-Type: application/n-triples',
          'Content-Transfer-Encoding: base64',
        ],
        body: b64,
      },
      {
        headers: [
          'Content-Disposition: form-data; name="urn:nq"',
          'Content-Type: application/n-quads',
        ],
        body: '<urn:s> <urn:p> <urn:o> <urn:nq> .\n',
      },
      {
        headers: [
          'Content-Disposition: form-data; name="urn:trig"',
          'Content-Type: application/trig',
        ],
        body: '<urn:trig> { <urn:s> <urn:p> <urn:o> . }\n',
      },
      {
        headers: [
          'Content-Disposition: form-data; name="urn:xml"',
          'Content-Type: application/rdf+xml; charset=utf-16le',
        ],
        body: u16le,
      },
      {
        headers: [
          'Content-Disposition: form-data; name="urn:qp"',
          'Content-Type: application/n-triples',
          'Content-Transfer-Encoding: quoted-printable',
        ],
        body: '<urn:qp> <urn:p> "caf=C3=\r\n=A9" .',
      },
      {
        headers: [
          'Content-Disposition: form-data; name="urn:l1"',
          'Content-Type: application/n-triples; charset=iso-8859-1',
          'Content-Transfer-Encoding: 8bit',
        ],
        body: latin1,
      },
      {
        headers: [
          'Content-Disposition: form-data; name="urn:ascii"',
          'Content-Type: application/n-triples; charset=us-ascii',
          'Content-Transfer-Encoding: 7bit',
        ],
        body: '<urn:ascii> <urn:p> <urn:o> .',
      },
      {
        headers: [
          'Content-Disposition: form-data; name="urn:win"',
          'Content-Type: application/n-triples; charset=windows-1252',
        ],
        body: Buffer.from('<urn:win> <urn:p> "caf\xe9" .', 'latin1'),
      },
      {
        headers: [
          'Content-Disposition: form-data; name="urn:empty"',
          'Content-Type: application/n-triples',
        ],
        body: '',
      },
    ],
  );
  const contentType = `multipart/form-data; boundary=${boundary}`;
  const expected = bufferedMultipart(contentType, body);
  assert.deepEqual(expected.map((part) => part.target), [
    'urn:ttl',
    null,
    'urn:nq',
    'urn:trig',
    'urn:xml',
    'urn:qp',
    'urn:l1',
    'urn:ascii',
    'urn:win',
    'urn:empty',
  ]);
  for (const sizes of [[1], [2, 1, 3], [5, 1, 11], [body.length]]) {
    assert.deepEqual(
      streamMultipart(contentType, body, sizes),
      expected,
      `chunk pattern ${sizes.join(',')}`,
    );
  }
});

test('streaming multipart resolves related roots, nested containers and blank-node separation', () => {
  const boundary = 'outer';
  const inner = multipartBody('inner', [
    {
      headers: ['Content-Type: text/turtle', 'Content-Location: sub/'],
      body: '<urn:inner> <urn:p> <rel> .',
    },
    {
      headers: ['Content-Type: application/n-triples'],
      body: '_:shared <urn:p> <urn:o> .',
    },
  ]);
  const related = multipartBody('rel', [
    {
      headers: [
        'Content-Disposition: attachment; name="urn:other"',
        'Content-Type: application/n-triples',
      ],
      body: '<urn:other> <urn:p> <urn:o> .',
    },
    {
      headers: [
        'Content-ID: <root>',
        'Content-Disposition: attachment; name="default"',
      ],
      body: '_:shared <urn:p> "root" .',
    },
  ]);
  const body = multipartBody(boundary, [
    {
      headers: [
        'Content-Disposition: form-data; name="urn:nested"',
        'Content-Type: multipart/mixed; boundary=inner',
        'Content-Transfer-Encoding: base64',
        'Content-Location: http://h/base/doc.ttl',
      ],
      body: inner.toString('base64'),
    },
    {
      headers: [
        'Content-Disposition: form-data; name="urn:related"',
        'Content-Type: multipart/related; boundary=rel; type="text/turtle"; start="<root>"',
      ],
      body: related,
    },
    {
      headers: ['Content-Type: text/turtle'],
      body: '_:shared <urn:p> "top" .',
    },
  ]);
  const contentType = `multipart/form-data; boundary=${boundary}`;
  const expected = bufferedMultipart(contentType, body);
  assert.deepEqual(streamMultipart(contentType, body, [1]), expected);
  assert.deepEqual(streamMultipart(contentType, body, [7, 2, 13]), expected);
  assert.deepEqual(streamMultipart(contentType, body, [body.length]), expected);
  const rootBoundary = 'reltop';
  const rootContentType = `multipart/related; boundary=${rootBoundary}; type="text/turtle"; start="<root>"`;
  const rootBody = multipartBody(rootBoundary, [
    {
      headers: [
        'Content-Disposition: attachment; name="urn:top"',
        'Content-Type: application/n-triples',
      ],
      body: '<urn:top> <urn:p> <urn:o> .',
    },
    {
      headers: ['Content-ID: <root>', 'Content-Disposition: attachment; name="default"'],
      body: '<urn:root> <urn:p> "r" .',
    },
  ]);
  assert.deepEqual(
    streamMultipart(rootContentType, rootBody, [1]),
    bufferedMultipart(rootContentType, rootBody),
  );
  assert.ok(
    expected.some(
      (part) =>
        part.target === 'urn:nested' &&
        part.triples.some(
          (triple) =>
            triple.object.kind === 'iri' && triple.object.iri === 'http://h/base/sub/rel',
        ),
    ),
  );
});

test('streaming multipart reports malformed leaf content as soon as the bytes arrive', () => {
  const url = new URL('http://h/sparql/graph');
  const contentType = 'multipart/form-data; boundary=b';
  const start = (headers: readonly string[]): ReturnType<typeof createGraphStoreMultipartStream> => {
    const stream = createGraphStoreMultipartStream(contentType, url);
    stream.push(Buffer.from(`--b\r\n${headers.join('\r\n')}\r\n\r\n`, 'latin1'));
    return stream;
  };
  const turtleHeaders = [
    'Content-Disposition: form-data; name="urn:g"',
    'Content-Type: text/turtle',
  ];
  const badTurtle = expectNovaError(
    () => start(turtleHeaders).push(Buffer.from('<urn:s> <urn:p> "bad\nline" .')),
    'SPARQL_PARSE_ERROR',
    422,
  );
  assert.match(badTurtle.message, /single-line string/);

  const base64Headers = [
    'Content-Disposition: form-data; name="urn:g"',
    'Content-Type: application/n-triples',
    'Content-Transfer-Encoding: base64',
  ];
  expectNovaError(
    () => start(base64Headers).push(Buffer.from('!!!!!!!!')),
    'E_VALIDATION_FAILED',
    400,
  );
  expectNovaError(
    () => start(base64Headers).push(Buffer.from('AB=CAB=CA')),
    'E_VALIDATION_FAILED',
    400,
  );
  expectNovaError(
    () => start(base64Headers).push(Buffer.from('QQ==AAAAA')),
    'E_VALIDATION_FAILED',
    400,
  );

  const qpHeaders = [
    'Content-Disposition: form-data; name="urn:g"',
    'Content-Type: application/n-triples',
    'Content-Transfer-Encoding: quoted-printable',
  ];
  expectNovaError(() => start(qpHeaders).push(Buffer.from('=ZZxxxxx')), 'E_VALIDATION_FAILED', 400);
  expectNovaError(
    () => start(qpHeaders).push(Buffer.from('x=\rXxxxx')),
    'E_VALIDATION_FAILED',
    400,
  );

  const utf8Headers = [
    'Content-Disposition: form-data; name="urn:g"',
    'Content-Type: application/n-triples; charset=utf-8',
  ];
  expectNovaError(
    () => start(utf8Headers).push(Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff])),
    'E_VALIDATION_FAILED',
    400,
  );
  const asciiHeaders = [
    'Content-Disposition: form-data; name="urn:g"',
    'Content-Type: application/n-triples; charset=us-ascii',
  ];
  const ascii = expectNovaError(
    () => start(asciiHeaders).push(Buffer.from('<urn:s> <urn:p> "\x80 padding" .', 'latin1')),
    'E_VALIDATION_FAILED',
    400,
  );
  assert.match(ascii.message, /us-ascii/);
  const rdfXmlHeaders = [
    'Content-Disposition: form-data; name="urn:g"',
    'Content-Type: application/rdf+xml',
  ];
  const rdfXmlPrefix =
    '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:ex="urn:ex:">' +
    '<rdf:Description rdf:about="urn:x">';
  const badRdfXml = expectNovaError(
    () =>
      start(rdfXmlHeaders).push(
        Buffer.from(`${rdfXmlPrefix}<ex:p>x</ex:wrong>${' '.repeat(32)}`),
      ),
    'SPARQL_PARSE_ERROR',
    422,
  );
  assert.match(badRdfXml.message, /closing tag for ex:p/);
  expectNovaError(
    () =>
      start(rdfXmlHeaders).push(
        Buffer.from(
          `${rdfXmlPrefix}<ex:p rdf:parseType="Literal">x</ex:p>${' '.repeat(32)}`,
        ),
      ),
    'E_SEMANTIC_UNSUPPORTED',
    422,
  );
  expectNovaError(
    () =>
      start([
        'Content-Disposition: form-data; name="urn:g"',
        'Content-Type: text/turtle; charset=x-unknown',
      ]),
    'SPARQL_UNSUPPORTED_MEDIA_TYPE',
    415,
  );
});

test('streaming multipart rejects incomplete encodings when a part completes', () => {
  const contentType = 'multipart/form-data; boundary=b';
  const bodyWith = (headers: readonly string[], payload: Buffer | string): Buffer =>
    multipartBody('b', [
      {
        headers,
        body: payload,
      },
    ]);
  const streamOne = (body: Buffer) => {
    const stream = createGraphStoreMultipartStream(contentType, new URL('http://h/sparql/graph'));
    stream.push(body);
    return stream.finish();
  };
  const b64Headers = [
    'Content-Disposition: form-data; name="urn:g"',
    'Content-Type: application/n-triples',
    'Content-Transfer-Encoding: base64',
  ];
  expectNovaError(() => streamOne(bodyWith(b64Headers, 'QUJ')), 'E_VALIDATION_FAILED', 400);
  expectNovaError(() => streamOne(bodyWith(b64Headers, 'dGVzdA')), 'E_VALIDATION_FAILED', 400);
  const qpHeaders = [
    'Content-Disposition: form-data; name="urn:g"',
    'Content-Type: application/n-triples',
    'Content-Transfer-Encoding: quoted-printable',
  ];
  for (const invalid of ['trail=', '=A', 'abc=\r']) {
    expectNovaError(() => streamOne(bodyWith(qpHeaders, invalid)), 'E_VALIDATION_FAILED', 400);
  }
  expectNovaError(
    () =>
      streamOne(
        bodyWith(
          [
            'Content-Disposition: form-data; name="urn:g"',
            'Content-Type: application/n-triples; charset=utf-16le',
          ],
          Buffer.from([0x3c]),
        ),
      ),
    'E_VALIDATION_FAILED',
    400,
  );
  // Whitespace-only base64 and soft-break-only quoted-printable decode to empty bodies.
  assert.deepEqual(streamOne(bodyWith(b64Headers, ' \r\n\t ')), [{ target: 'urn:g', triples: [] }]);
  assert.deepEqual(streamOne(bodyWith(qpHeaders, '=\r\n')), [{ target: 'urn:g', triples: [] }]);
});

test('streaming multipart validates start-info and reports nested container errors immediately', () => {
  const url = new URL('http://h/sparql/graph');
  const validStartInfo =
    'multipart/related; boundary=rel; type="text/turtle"; start-info="application/x-root; version=2"';
  const body = multipartBody('rel', [
    {
      headers: ['Content-Disposition: attachment; name="default"'],
      body: '<urn:s> <urn:p> <urn:o> .',
    },
  ]);
  assert.deepEqual(
    streamMultipart(validStartInfo, body, [1]),
    bufferedMultipart(validStartInfo, body),
  );
  for (const contentType of [
    'multipart/mixed; boundary=rel; start-info="text/turtle"',
    'multipart/form-data; boundary=rel; start-info="text/turtle"',
  ]) {
    const error = expectNovaError(
      () => createGraphStoreMultipartStream(contentType, url),
      'E_VALIDATION_FAILED',
      400,
    );
    assert.match(error.message, /start-info is only valid on multipart\/related/);
  }
  const invalidStartInfo = expectNovaError(
    () =>
      createGraphStoreMultipartStream(
        'multipart/related; boundary=rel; type="text/turtle"; start-info="not-a-media-type"',
        url,
      ),
    'E_VALIDATION_FAILED',
    400,
  );
  assert.match(invalidStartInfo.message, /start-info must be a media type/);
  expectNovaError(
    () =>
      createGraphStoreMultipartStream(
        'multipart/related; boundary=rel; type="text/turtle"; start-info="text/turtle; =oops"',
        url,
      ),
    'E_VALIDATION_FAILED',
    400,
  );

  const nestedBody = multipartBody('outer', [
    {
      headers: [
        'Content-Disposition: form-data; name="urn:nested"',
        'Content-Type: multipart/mixed; boundary=inner',
      ],
      body: multipartBody('inner', [
        {
          headers: ['Content-Type: text/turtle'],
          body: '<urn:s> <urn:p> "bad\nline" .',
        },
      ]),
    },
  ]);
  const stream = createGraphStoreMultipartStream(
    'multipart/form-data; boundary=outer',
    url,
  );
  const immediate = expectNovaError(
    () => stream.push(nestedBody),
    'SPARQL_PARSE_ERROR',
    422,
  );
  assert.match(immediate.message, /single-line string/);
  expectNovaError(
    () => bufferedMultipart('multipart/form-data; boundary=outer', nestedBody),
    'SPARQL_PARSE_ERROR',
    422,
  );
});

interface TestServer {
  readonly base: string;
  readonly dir: string;
  readonly server: NovaServer;
  close(): Promise<void>;
}

async function startNova(): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-streaming-bodies-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config);
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    dir,
    server,
    async close(): Promise<void> {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('HTTP multipart rejects malformed part content before the request body completes', async () => {
  const ts = await startNova();
  try {
    const url = new URL(`${ts.base}/sparql/graph`);
    const result = await new Promise<{ readonly status: number; readonly body: string }>(
      (resolve, reject) => {
        const req = httpRequest(url, {
          method: 'POST',
          headers: {
            'content-type': 'multipart/form-data; boundary=b',
            'transfer-encoding': 'chunked',
          },
        });
        const timer = setTimeout(() => {
          req.destroy();
          reject(new Error('server did not reject malformed part content before the request ended'));
        }, 3000);
        req.on('response', (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            clearTimeout(timer);
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
          });
        });
        req.on('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
        // The malformed Turtle literal arrives, but the part and request never end.
        req.write(
          Buffer.from(
            '--b\r\nContent-Disposition: form-data; name="default"\r\nContent-Type: text/turtle\r\n\r\n<urn:s> <urn:p> "bad\nline',
            'latin1',
          ),
        );
      },
    );
    assert.equal(result.status, 422);
    assert.match(result.body, /SPARQL_PARSE_ERROR/);
  } finally {
    await ts.close();
  }
});

function bufferChunkPatterns(body: Buffer): readonly (readonly Uint8Array[])[] {
  const patterns: Uint8Array[][] = [];
  for (let index = 1; index < body.length; index += 1) {
    patterns.push([body.subarray(0, index), body.subarray(index)]);
  }
  patterns.push(Array.from(body, (_value, index) => body.subarray(index, index + 1)));
  const sizes = [1, 2, 3, 5, 7, 11];
  const pieces: Uint8Array[] = [];
  let offset = 0;
  let piece = 0;
  while (offset < body.length) {
    const size = sizes[piece % sizes.length]!;
    pieces.push(body.subarray(offset, Math.min(body.length, offset + size)));
    offset += size;
    piece += 1;
  }
  patterns.push(pieces);
  patterns.push([new Uint8Array(0), ...pieces, new Uint8Array(0)]);
  return patterns;
}

function streamMultipartChunks(
  contentType: string,
  chunks: readonly Uint8Array[],
  url = 'http://h/sparql/graph',
): ReturnType<ReturnType<typeof createGraphStoreMultipartStream>['finish']> {
  const stream = createGraphStoreMultipartStream(contentType, new URL(url));
  for (const chunk of chunks) stream.push(chunk);
  return stream.finish();
}

function expectSameMultipartError(contentType: string, body: Buffer): NovaError {
  const expected = captureError(() => bufferedMultipart(contentType, body));
  for (const size of [1, 7, body.length]) {
    const streamed = captureError(() => {
      const stream = createGraphStoreMultipartStream(
        contentType,
        new URL('http://h/sparql/graph'),
      );
      for (let offset = 0; offset < body.length; offset += size) {
        stream.push(body.subarray(offset, Math.min(body.length, offset + size)));
      }
      stream.finish();
    });
    assert.equal(streamed.code, expected.code);
    assert.equal(streamed.status, expected.status);
    if (expected.code === 'SPARQL_PARSE_ERROR') {
      assert.equal(
        (streamed.context as { expected?: string } | undefined)?.expected,
        (expected.context as { expected?: string } | undefined)?.expected,
      );
    } else {
      assert.equal(streamed.message, expected.message);
    }
  }
  return expected;
}

function outerWithNested(
  headers: readonly string[],
  body: string | Buffer,
): { readonly contentType: string; readonly body: Buffer } {
  return {
    contentType: 'multipart/form-data; boundary=outer',
    body: multipartBody('outer', [
      {
        headers: ['Content-Disposition: form-data; name="urn:nested"', ...headers],
        body,
      },
    ]),
  };
}

function nestedChain(
  depth: number,
  leafBody: string,
): { readonly contentType: string; readonly body: Buffer } {
  let body = multipartBody(`b${depth}`, [
    { headers: ['Content-Type: text/turtle'], body: leafBody },
  ]);
  for (let level = depth - 1; level >= 0; level -= 1) {
    body = multipartBody(`b${level}`, [
      {
        headers: [`Content-Type: multipart/mixed; boundary=b${level + 1}`],
        body,
      },
    ]);
  }
  return { contentType: 'multipart/mixed; boundary=b0', body };
}

test('streaming multipart streams nested container leaf bodies at every split point', () => {
  const inner = multipartBody(
    'inner',
    [
      {
        headers: ['Content-Type: text/turtle', 'Content-Location: sub/'],
        body: '<urn:inner> <urn:p> <rel> ; <urn:q> _:shared .',
      },
      {
        headers: [
          'Content-Disposition: attachment; name="urn:deep"',
          'Content-Type: multipart/related; boundary=deep; type="text/turtle"; start="<root>"',
        ],
        body: multipartBody('deep', [
          {
            headers: ['Content-ID: <other>', 'Content-Type: application/n-triples'],
            body: '<urn:other> <urn:p> _:shared .',
          },
          { headers: ['Content-ID: <root>'], body: '_:shared <urn:p> "root" .' },
        ]),
      },
      {
        headers: [
          'Content-Type: application/n-triples',
          'Content-Transfer-Encoding: base64',
        ],
        body: Buffer.from('<urn:b64> <urn:p> <urn:o> .\n', 'utf8').toString('base64'),
      },
    ],
    '',
    'inner-epilogue',
  );
  const body = multipartBody('outer', [
    {
      headers: [
        'Content-Disposition: form-data; name="urn:nested"',
        'Content-Type: multipart/mixed; boundary=inner',
        'Content-Transfer-Encoding: base64',
        'Content-Location: http://h/base/doc.ttl',
      ],
      body: inner.toString('base64'),
    },
    {
      headers: [
        'Content-Disposition: form-data; name="urn:top"',
        'Content-Type: text/turtle',
      ],
      body: '_:shared <urn:p> "top" .',
    },
  ]);
  const contentType = 'multipart/form-data; boundary=outer';
  const expected = bufferedMultipart(contentType, body);
  for (const chunks of bufferChunkPatterns(body)) {
    assert.deepEqual(streamMultipartChunks(contentType, chunks), expected);
  }
  assert.ok(
    expected.some(
      (part) =>
        part.target === 'urn:nested' &&
        part.triples.some(
          (triple) =>
            triple.object.kind === 'iri' && triple.object.iri === 'http://h/base/sub/rel',
        ),
    ),
  );
  const labels = new Set<string>();
  for (const part of expected) {
    for (const triple of part.triples) {
      if (triple.subject.kind === 'bnode') labels.add(triple.subject.label);
      if (triple.object.kind === 'bnode') labels.add(triple.object.label);
    }
  }
  assert.deepEqual([...labels].sort(), [
    'mp0_shared',
    'mp1_shared',
    'mp2_shared',
    'mp4_shared',
  ]);
  const trailing = createGraphStoreMultipartStream(contentType, new URL('http://h/sparql/graph'));
  trailing.push(new Uint8Array(0));
  trailing.push(body);
  trailing.push(Buffer.from('trailing epilogue', 'latin1'));
  assert.deepEqual(trailing.finish(), expected);
  assert.deepEqual(
    streamMultipart('multipart/form-data; boundary=outer', Buffer.alloc(0), [1]),
    bufferedMultipart('multipart/form-data; boundary=outer', Buffer.alloc(0)),
  );
  const emptyNested = outerWithNested(
    ['Content-Type: multipart/mixed; boundary=empty'],
    multipartBody('empty', []),
  );
  assert.deepEqual(
    streamMultipart(emptyNested.contentType, emptyNested.body, [1]),
    bufferedMultipart(emptyNested.contentType, emptyNested.body),
  );
  const emptyTransfer = outerWithNested(
    ['Content-Type: multipart/mixed; boundary=empty', 'Content-Transfer-Encoding: base64'],
    ' \r\n\t ',
  );
  assert.deepEqual(
    streamMultipart(emptyTransfer.contentType, emptyTransfer.body, [1]),
    bufferedMultipart(emptyTransfer.contentType, emptyTransfer.body),
  );
});

test('streaming multipart reports nested container failures like the buffered resolver', () => {
  const malformed = outerWithNested(
    ['Content-Type: multipart/mixed; boundary=inner'],
    multipartBody('inner', [
      {
        headers: ['Content-Type: text/turtle'],
        body: '<urn:s> <urn:p> "bad\nline" .',
      },
    ]),
  );
  const malformedError = expectSameMultipartError(malformed.contentType, malformed.body);
  assert.equal(malformedError.code, 'SPARQL_PARSE_ERROR');
  assert.match(malformedError.message, /single-line string/);

  const missingDelimiter = outerWithNested(
    ['Content-Type: multipart/mixed; boundary=inner'],
    'not a boundary',
  );
  assert.match(
    expectSameMultipartError(missingDelimiter.contentType, missingDelimiter.body).message,
    /missing boundary delimiter/,
  );
  const boundaryTail = outerWithNested(
    ['Content-Type: multipart/mixed; boundary=inner'],
    '--inner',
  );
  assert.match(
    expectSameMultipartError(boundaryTail.contentType, boundaryTail.body).message,
    /expected CRLF after boundary/,
  );
  const unterminatedHeaders = outerWithNested(
    ['Content-Type: multipart/mixed; boundary=inner'],
    '--inner\r\nContent-Type: text/turtle',
  );
  assert.match(
    expectSameMultipartError(unterminatedHeaders.contentType, unterminatedHeaders.body).message,
    /unterminated part headers/,
  );
  const unterminatedBody = outerWithNested(
    ['Content-Type: multipart/mixed; boundary=inner'],
    '--inner\r\nContent-Type: text/turtle\r\n\r\n<urn:s> <urn:p> <urn:o> .',
  );
  assert.match(
    expectSameMultipartError(unterminatedBody.contentType, unterminatedBody.body).message,
    /unterminated part body/,
  );
  const unsupportedSubtype = outerWithNested(
    ['Content-Type: multipart/alternative; boundary=inner'],
    multipartBody('inner', []),
  );
  assert.match(
    expectSameMultipartError(unsupportedSubtype.contentType, unsupportedSubtype.body).message,
    /nested multipart Graph Store part media type is not supported/,
  );
  const missingBoundary = outerWithNested(['Content-Type: multipart/mixed'], '');
  assert.match(
    expectSameMultipartError(missingBoundary.contentType, missingBoundary.body).message,
    /multipart body requires a boundary parameter/,
  );
  const unknownEncoding = outerWithNested(
    ['Content-Type: multipart/mixed; boundary=inner', 'Content-Transfer-Encoding: gzip'],
    '',
  );
  assert.match(
    expectSameMultipartError(unknownEncoding.contentType, unknownEncoding.body).message,
    /gzip/,
  );
  const missingStart = outerWithNested(
    [
      'Content-Type: multipart/related; boundary=inner; type="text/turtle"; start="<nope>"',
    ],
    multipartBody('inner', [
      {
        headers: ['Content-Type: application/n-triples'],
        body: '<urn:a> <urn:p> <urn:o> .',
      },
    ]),
  );
  assert.match(
    expectSameMultipartError(missingStart.contentType, missingStart.body).message,
    /multipart\/related start part is missing/,
  );
  const unsupportedLeaf = outerWithNested(
    ['Content-Type: multipart/mixed; boundary=inner'],
    multipartBody('inner', [{ headers: ['Content-Type: text/plain'], body: 'x' }]),
  );
  expectSameMultipartError(unsupportedLeaf.contentType, unsupportedLeaf.body);
  const truncatedTransfer = outerWithNested(
    ['Content-Type: multipart/mixed; boundary=inner', 'Content-Transfer-Encoding: base64'],
    multipartBody('inner', [
      {
        headers: ['Content-Type: text/turtle'],
        body: '<urn:s> <urn:p> <urn:o> .',
      },
    ])
      .toString('base64')
      .slice(0, -1),
  );
  assert.match(
    expectSameMultipartError(truncatedTransfer.contentType, truncatedTransfer.body).message,
    /invalid base64 Content-Transfer-Encoding/,
  );

  const deep = nestedChain(8, '<urn:deep> <urn:p> <urn:o> .');
  assert.deepEqual(
    streamMultipart(deep.contentType, deep.body, [1, 7, 13]),
    bufferedMultipart(deep.contentType, deep.body),
  );
  const tooDeep = nestedChain(9, '<urn:deep> <urn:p> <urn:o> .');
  assert.match(
    expectSameMultipartError(tooDeep.contentType, tooDeep.body).message,
    /multipart nesting is too deep/,
  );

  const premature = outerWithNested(
    ['Content-Type: multipart/mixed; boundary=inner'],
    '',
  );
  const stream = createGraphStoreMultipartStream(
    premature.contentType,
    new URL('http://h/sparql/graph'),
  );
  const prefix =
    '--outer\r\n' +
    'Content-Disposition: form-data; name="urn:nested"\r\n' +
    'Content-Type: multipart/mixed; boundary=inner\r\n\r\n' +
    '--inner\r\nContent-Type: text/turtle\r\n\r\n' +
    '<urn:s> <urn:p> "bad\nline and more characters';
  const early = expectNovaError(
    () => stream.push(Buffer.from(prefix, 'latin1')),
    'SPARQL_PARSE_ERROR',
    422,
  );
  assert.match(early.message, /single-line string/);
});

test('HTTP multipart rejects malformed nested part content before the request body completes', async () => {
  const ts = await startNova();
  try {
    const url = new URL(`${ts.base}/sparql/graph`);
    const result = await new Promise<{ readonly status: number; readonly body: string }>(
      (resolve, reject) => {
        const req = httpRequest(url, {
          method: 'POST',
          headers: {
            'content-type': 'multipart/form-data; boundary=b',
            'transfer-encoding': 'chunked',
          },
        });
        const timer = setTimeout(() => {
          req.destroy();
          reject(new Error('server did not reject malformed nested part content before the request ended'));
        }, 3000);
        req.on('response', (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            clearTimeout(timer);
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
          });
        });
        req.on('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
        req.write(
          Buffer.from(
            '--b\r\nContent-Disposition: form-data; name="default"\r\n' +
              'Content-Type: multipart/mixed; boundary=inner\r\n\r\n' +
              '--inner\r\nContent-Type: text/turtle\r\n\r\n' +
              '<urn:s> <urn:p> "bad\nline and more characters',
            'latin1',
          ),
        );
      },
    );
    assert.equal(result.status, 422);
    assert.match(result.body, /SPARQL_PARSE_ERROR/);
  } finally {
    await ts.close();
  }
});

test('streaming multipart decodes raw UTF-8 and ISO-8859-1 headers identically at every split point', () => {
  const contentType = 'multipart/form-data; boundary=hb';
  const body = Buffer.concat([
    Buffer.from('--hb\r\nContent-Disposition: form-data; name="urn:r', 'latin1'),
    Buffer.from('\u00e9', 'utf8'),
    Buffer.from('sum', 'latin1'),
    Buffer.from('\u00e9', 'utf8'),
    Buffer.from('"\r\nContent-Type: text/turtle\r\n\r\n<urn:a> <urn:p> <urn:o> .\r\n', 'latin1'),
    Buffer.from('--hb\r\nContent-Disposition: form-data; name="urn:caf', 'latin1'),
    Buffer.from([0xe9]),
    Buffer.from('"\r\nContent-Type: text/turtle\r\n\r\n<urn:b> <urn:p> <urn:o> .\r\n', 'latin1'),
    Buffer.from(
      '--hb\r\nContent-Disposition: form-data; name="urn:outer"\r\nContent-Type: multipart/mixed; boundary=nb\r\n\r\n',
      'latin1',
    ),
    Buffer.from('--nb\r\nX-Legacy: caf', 'latin1'),
    Buffer.from([0xe9]),
    Buffer.from('\r\nContent-Disposition: attachment; name="urn:n', 'latin1'),
    Buffer.from('\u00e9', 'utf8'),
    Buffer.from('st"\r\nContent-Type: text/turtle\r\n\r\n', 'latin1'),
    Buffer.from('<urn:c> <urn:p> <urn:o> .\r\n--nb--\r\n\r\n', 'latin1'),
    Buffer.from('--hb--\r\n', 'latin1'),
  ]);
  const expected = bufferedMultipart(contentType, body);
  assert.deepEqual(
    expected.map((part) => part.target),
    ['urn:r\u00e9sum\u00e9', 'urn:caf\u00e9', 'urn:n\u00e9st'],
  );
  assert.deepEqual(
    expected.map((part) => part.triples.length),
    [1, 1, 1],
  );
  for (let cut = 1; cut < body.length; cut += 1) {
    const actual = streamMultipart(contentType, body, [cut, body.length - cut]);
    assert.deepEqual(actual, expected, `split ${cut}`);
  }
  assert.deepEqual(streamMultipart(contentType, body, [1]), expected);
  assert.deepEqual(streamMultipart(contentType, body, [3, 5, 7, 11]), expected);
});

test('streaming multipart mirrors control-byte header failures at every split point', () => {
  const contentType = 'multipart/form-data; boundary=sb';
  const cases: readonly (readonly [string, Buffer])[] = [
    [
      'NUL',
      multipartBody('sb', [
        {
          headers: [
            'Content-Disposition: form-data; name="urn:nul\u0000x"',
            'Content-Type: text/turtle',
          ],
          body: '<urn:a> <urn:p> <urn:o> .',
        },
      ]),
    ],
    [
      'bare CR',
      multipartBody('sb', [
        {
          headers: [
            'Content-Disposition: form-data; name="urn:cr\rx"',
            'Content-Type: text/turtle',
          ],
          body: '<urn:a> <urn:p> <urn:o> .',
        },
      ]),
    ],
    [
      'DEL',
      multipartBody('sb', [
        {
          headers: [
            'Content-Disposition: form-data; name="urn:a"',
            'Content-Type: text/turtle\u007f',
          ],
          body: '<urn:a> <urn:p> <urn:o> .',
        },
      ]),
    ],
  ];
  for (const [label, body] of cases) {
    const error = expectSameMultipartError(contentType, body);
    assert.equal(error.code, 'E_VALIDATION_FAILED', label);
    assert.equal(error.status, 400, label);
    assert.match(error.message, /control character/, label);
  }
});

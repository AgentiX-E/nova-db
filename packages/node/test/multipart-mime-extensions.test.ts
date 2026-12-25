import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { NovaError } from '../src/errors.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import {
  isGraphStoreMultipart,
  resolveGraphStoreMultipart,
  resolveSparqlUpdateRequest,
  type ResolvedGraphStorePart,
} from '../src/http/sparql-protocol.ts';
import type { RdfTerm, RdfTriple } from '../src/ontology/index.ts';

function iri(value: string): RdfTerm {
  return { kind: 'iri', iri: value };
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

function multipartBody(
  boundary: string,
  parts: readonly { readonly headers: readonly string[]; readonly body: string | Buffer }[],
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
  return Buffer.concat([joined, Buffer.from(`\r\n--${boundary}--\r\n`)]);
}

function parse(
  contentType: string,
  body: string | Buffer,
  url = 'http://h/sparql/graph',
): readonly ResolvedGraphStorePart[] {
  return resolveGraphStoreMultipart({
    method: 'POST',
    url: new URL(url),
    contentType,
    body: Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8'),
  });
}

test('multipart parts decode RFC 2231 parameters, RFC 2047 words, folded headers and US-ASCII bodies', () => {
  const parts = parse(
    'multipart/form-data; boundary=b',
    multipartBody('b', [
      {
        headers: [
          'Content-Disposition: form-data; name*=utf-8\'\'urn%3Ag%E2%9C%93',
          'Content-Type: text/turtle',
        ],
        body: '<urn:s0> <urn:p> <urn:o> .',
      },
      {
        headers: [
          "Content-Disposition: form-data; name*1*=inued; name*0*=utf-8''urn%3Acont",
          'Content-Type: text/turtle',
        ],
        body: '<urn:s1> <urn:p> <urn:o> .',
      },
      {
        headers: [
          'Content-Disposition: form-data; name*0="urn:"; name*1="seg"',
          'Content-Type: text/turtle',
        ],
        body: '<urn:s2> <urn:p> <urn:o> .',
      },
      {
        headers: [
          'Content-Disposition: form-data; name="=?UTF-8?B?dXJuOmI=?="',
          'Content-Type: text/turtle',
        ],
        body: '<urn:s3> <urn:p> <urn:o> .',
      },
      {
        headers: [
          'Content-Disposition: form-data; name="=?utf-8?Q?urn:q=C3=A9?="',
          'Content-Type: text/turtle',
        ],
        body: '<urn:s4> <urn:p> <urn:o> .',
      },
      {
        headers: [
          'Content-Disposition: form-data; name="=?UTF-8?B?dXJuOg==?= =?UTF-8?B?Zw==?="',
          'Content-Type: text/turtle',
        ],
        body: '<urn:s5> <urn:p> <urn:o> .',
      },
      {
        headers: [
          'Content-Disposition: form-data; name="=?UTF-8?B?dXJuOg==?=x=?UTF-8?Q?h?="',
          'Content-Type: text/turtle',
        ],
        body: '<urn:s6> <urn:p> <urn:o> .',
      },
      {
        headers: [
          'Content-Disposition: form-data; name="=?utf-8*en?B?dXJuOmxhbmc=?="',
          'Content-Type: text/turtle',
        ],
        body: '<urn:s7> <urn:p> <urn:o> .',
      },
      {
        headers: [
          'Content-Disposition: form-data; name="urn:ignored"; name*=utf-8\'\'urn%3Aextended',
          'Content-Type: text/turtle',
        ],
        body: '<urn:s8> <urn:p> <urn:o> .',
      },
      {
        headers: [
          'Content-Disposition: form-data; name="urn:first"; name="urn:second"',
          'Content-Type: text/turtle',
        ],
        body: '<urn:s9> <urn:p> <urn:o> .',
      },
      {
        headers: [
          'Content-Disposition: form-data;\r\n name="urn:folded"',
          'Content-Type: text/turtle;\r\n\tcharset=us-ascii',
        ],
        body: '<urn:s10> <urn:p> <urn:o> .',
      },
      {
        headers: [
          'Content-Disposition: form-data; name="urn:stray"; stray',
          'Content-Type: text/turtle; ; ; charset=utf-8',
        ],
        body: '<urn:s11> <urn:p> <urn:o> .',
      },
      {
        headers: [
          'Content-Disposition: form-data; name="urn:fttl"; filename*=utf-8\'\'data%2Ettl',
        ],
        body: '<urn:s12> <urn:p> <urn:o> .',
      },
      {
        headers: [
          'Content-Disposition: form-data; name="urn:qfn"; filename="=?utf-8?Q?data.nq?="',
        ],
        body: '<urn:nq> <urn:p> <urn:o> <urn:qfn> .',
      },
      {
        headers: [
          'Content-Disposition: form-data; name="urn:qspace"; filename="=?utf-8?Q?a_b.ttl?="',
        ],
        body: '<urn:s14> <urn:p> <urn:o> .',
      },
      {
        headers: [
          "Content-Disposition: form-data; name*=iso-8859-1''urn%3Alat%3A%E9",
          'Content-Type: text/turtle',
        ],
        body: '<urn:s15> <urn:p> <urn:o> .',
      },
      {
        headers: [
          "Content-Disposition: form-data; name*0*=''urn%3A; name*1*=us",
          'Content-Type: text/turtle',
        ],
        body: '<urn:s16> <urn:p> <urn:o> .',
      },
    ]),
  );
  assert.deepEqual(
    parts.map((part) => part.target),
    [
      'urn:g\u2713',
      'urn:continued',
      'urn:seg',
      'urn:b',
      'urn:q\u00e9',
      'urn:g',
      'urn:xh',
      'urn:lang',
      'urn:extended',
      'urn:first',
      'urn:folded',
      'urn:stray',
      'urn:fttl',
      'urn:qfn',
      'urn:qspace',
      'urn:lat:\u00e9',
      'urn:us',
    ],
  );
  assert.deepEqual(parts[0]?.triples, [triple('urn:s0', 'urn:p', iri('urn:o'))]);
  assert.deepEqual(parts[10]?.triples, [triple('urn:s10', 'urn:p', iri('urn:o'))]);
  assert.deepEqual(parts[12]?.triples, [triple('urn:s12', 'urn:p', iri('urn:o'))]);
  assert.deepEqual(parts[13]?.triples, [triple('urn:nq', 'urn:p', iri('urn:o'))]);
  assert.deepEqual(parts[14]?.triples, [triple('urn:s14', 'urn:p', iri('urn:o'))]);
});

test('multipart containers resolve related roots, Content-ID ordering, Content-Location bases and mixed bodies', () => {
  const requestUrl = 'http://h/sparql/graph';
  assert.equal(
    isGraphStoreMultipart({
      method: 'POST',
      url: new URL(requestUrl),
      contentType: 'multipart/related; boundary=b',
      body: Buffer.alloc(0),
    }),
    true,
  );
  assert.equal(
    isGraphStoreMultipart({
      method: 'POST',
      url: new URL(requestUrl),
      contentType: 'multipart/mixed; boundary=b',
      body: Buffer.alloc(0),
    }),
    true,
  );

  const related = parse(
    'multipart/related; boundary=rel; type="text/turtle"; start="<root>"; start-info="application/x-root; version=2"',
    multipartBody('rel', [
      {
        headers: [
          'Content-Disposition: attachment; name="urn:g2"',
          'Content-Type: text/turtle',
        ],
        body: '<urn:a> <urn:p> <urn:o> .',
      },
      {
        headers: ['Content-ID: <root>', 'Content-Disposition: attachment; name="default"'],
        body: '<urn:root> <urn:p> <urn:o> .',
      },
      {
        headers: [
          'Content-ID: <other>',
          'Content-Disposition: form-data; name="urn:g3"',
          'Content-Type: text/turtle',
        ],
        body: '<urn:c> <urn:p> <urn:o> .',
      },
    ]),
  );
  assert.deepEqual(related.map((part) => part.target), [null, 'urn:g2', 'urn:g3']);
  assert.deepEqual(related[0]?.triples, [triple('urn:root', 'urn:p', iri('urn:o'))]);
  assert.deepEqual(related[1]?.triples, [triple('urn:a', 'urn:p', iri('urn:o'))]);

  const relatedFirstRoot = parse(
    'multipart/related; boundary=rel2; type=application/n-triples; start=root',
    multipartBody('rel2', [
      {
        headers: ['Content-ID: root', 'Content-Disposition: attachment; name="default"'],
        body: '<urn:first> <urn:p> <urn:o> .',
      },
      {
        headers: ['Content-Disposition: inline; name="urn:second"', 'Content-Type: text/turtle'],
        body: '<urn:second> <urn:p> <urn:o> .',
      },
    ]),
  );
  assert.deepEqual(relatedFirstRoot.map((part) => part.target), [null, 'urn:second']);
  assert.deepEqual(relatedFirstRoot[0]?.triples, [triple('urn:first', 'urn:p', iri('urn:o'))]);

  const noStart = parse(
    'multipart/related; boundary=rel3; type="application/n-triples"',
    multipartBody('rel3', [
      { headers: [], body: '<urn:first> <urn:p> <urn:o> .' },
      {
        headers: ['Content-Disposition: inline; name="urn:second"', 'Content-Type: text/turtle'],
        body: '<urn:second> <urn:p> <urn:o> .',
      },
    ]),
  );
  assert.deepEqual(noStart.map((part) => part.target), [null, 'urn:second']);

  const locations = parse(
    'multipart/form-data; boundary=loc',
    multipartBody('loc', [
      {
        headers: [
          'Content-Type: text/turtle',
          'Content-Location: http://example.org/base/doc.ttl',
        ],
        body: '<rel> <urn:p> <urn:o> .',
      },
      {
        headers: [
          'Content-Disposition: form-data; name="urn:cl"',
          'Content-Type: text/turtle',
          'Content-Location: data/doc.ttl',
        ],
        body: '<rel> <urn:p> <urn:o> .',
      },
      {
        headers: [
          'Content-Disposition: form-data; name="urn:inherit"',
          'Content-Type: multipart/mixed; boundary=inner',
          'Content-Location: http://example.org/base/sub/',
        ],
        body: multipartBody('inner', [
          {
            headers: [
              'Content-Disposition: x-weird; name="urn:ignored"',
              'Content-Type: text/turtle',
            ],
            body: '<child-rel> <urn:p> <urn:o> .',
          },
          {
            headers: [
              'Content-Disposition: form-data; name="urn:child2"',
              'Content-Type: text/turtle',
              'Content-Location: data/x.ttl',
            ],
            body: '<c2> <urn:p> <urn:o> .',
          },
        ]),
      },
    ]),
    requestUrl,
  );
  assert.deepEqual(locations.map((part) => part.target), [
    null,
    'urn:cl',
    'urn:inherit',
    'urn:child2',
  ]);
  assert.deepEqual(locations[0]?.triples, [
    triple('http://example.org/base/rel', 'urn:p', iri('urn:o')),
  ]);
  assert.deepEqual(locations[1]?.triples, [
    triple('http://h/sparql/data/rel', 'urn:p', iri('urn:o')),
  ]);
  assert.deepEqual(locations[2]?.triples, [
    triple('http://example.org/base/sub/child-rel', 'urn:p', iri('urn:o')),
  ]);
  assert.deepEqual(locations[3]?.triples, [
    triple('http://example.org/base/sub/data/c2', 'urn:p', iri('urn:o')),
  ]);

  const nestedRelated = parse(
    'multipart/related; boundary=outer; type="text/turtle"',
    multipartBody('outer', [
      {
        headers: ['Content-Type: multipart/related; boundary=inner; type=application/n-triples'],
        body: multipartBody('inner', [
          { headers: [], body: '<urn:deep> <urn:p> <urn:o> .' },
          {
            headers: ['Content-Disposition: form-data; name="urn:deep2"', 'Content-Type: text/turtle'],
            body: '<urn:deep2> <urn:p> <urn:o> .',
          },
        ]),
      },
    ]),
    requestUrl,
  );
  assert.deepEqual(nestedRelated.map((part) => part.target), [null, 'urn:deep2']);
  assert.deepEqual(nestedRelated[0]?.triples, [triple('urn:deep', 'urn:p', iri('urn:o'))]);

  const mixed = parse(
    'multipart/mixed; boundary=mix',
    multipartBody('mix', [
      {
        headers: ['Content-Disposition: attachment; filename="data.ttl"'],
        body: '<urn:m0> <urn:p> <urn:o> .',
      },
      {
        headers: ['Content-Disposition: inline; name="urn:m1"', 'Content-Type: text/turtle'],
        body: '<urn:m1> <urn:p> <urn:o> .',
      },
    ]),
  );
  assert.deepEqual(mixed.map((part) => part.target), [null, 'urn:m1']);
  assert.deepEqual(mixed[0]?.triples, [triple('urn:m0', 'urn:p', iri('urn:o'))]);
});

test('multipart parameter, header and container errors fail closed with named errors', () => {
  const partError = (
    headers: readonly string[],
    body: string | Buffer = '',
    container = 'multipart/form-data; boundary=b',
  ) =>
    () =>
      parse(container, multipartBody('b', [{ headers, body }]));
  const cases: readonly {
    readonly headers: readonly string[];
    readonly body?: string | Buffer;
    readonly container?: string;
  }[] = [
    {
      headers: ['Content-Disposition: form-data; name="urn:g"', 'Content-Type: text/turtle; charset="utf-8'],
    },
    { headers: [' Content-Type: text/turtle'] },
    { headers: ['Content-Disposition: form-data; name*abc="urn:g"'] },
    { headers: ['Content-Disposition: form-data; name*1="urn:g"'] },
    { headers: ['Content-Disposition: form-data; name*0="urn:"; name*2="g"'] },
    { headers: ['Content-Disposition: form-data; name*0="a"; name*0="b"'] },
    {
      headers: [
        "Content-Disposition: form-data; name*=utf-8''urn%3Ag; name*=utf-8''urn%3Ah",
      ],
    },
    {
      headers: [
        'Content-Disposition: form-data; name*0="urn:g"; name*=utf-8\'\'urn%3Ag',
      ],
    },
    { headers: ["Content-Disposition: form-data; name*=urn:g"] },
    { headers: ["Content-Disposition: form-data; name*=utf-8'urn%3Ag"] },
    { headers: ["Content-Disposition: form-data; name*=utf-8''urn%ZZ"] },
    { headers: ["Content-Disposition: form-data; name*=utf-8''urn%3"] },
    { headers: ["Content-Disposition: form-data; name*=utf-8''urn%3A\u00e9"] },
    { headers: ['Content-Disposition: form-data; =urn:g'] },
    { headers: ['Content-Disposition: form-data; *0="urn:g"'] },
    { headers: ['Content-Disposition: form-data; name**=x'] },
    { headers: ['Content-Disposition: form-data; name="urn:g"x'] },
    { headers: ['Content-Disposition: form-data; name="=?utf-8?B?!!!?="'] },
    { headers: ['Content-Disposition: form-data; name="=?utf-8?Q?a=ZZ?="'] },
    { headers: ['Content-Disposition: form-data; name="=?utf-8?Q?a=Z?="'] },
    { headers: ['Content-Disposition: form-data; name="=?utf-8?Q?\u00e9?="'] },
    { headers: ['Content-Disposition: form-data; name="=?*en?B?dXJuOmc=?="'] },
    {
      headers: [
        'Content-Disposition: form-data; name="urn:g"',
        'Content-Type: text/turtle; charset=us-ascii',
      ],
      body: Buffer.from([0x80]),
    },
    { headers: ['Content-Disposition: x-weird; name="urn:g"'] },
    { headers: ['Content-Disposition: form-data; name="urn:g"', 'Content-Location: '] },
    {
      headers: [
        'Content-Disposition: form-data; name="urn:g"',
        'Content-Location: http://[',
      ],
    },
    {
      headers: [
        'Content-Disposition: form-data; name="urn:g"',
        'Content-Location: file:///x',
      ],
    },
    {
      headers: ['Content-Disposition: form-data; name="urn:g"'],
      body: '',
      container: 'multipart/form-data; boundary=""',
    },
    {
      headers: ['Content-Disposition: form-data; name="urn:g"'],
      body: '',
      container: 'multipart/related; boundary=b',
    },
    {
      headers: ['Content-Disposition: form-data; name="urn:g"'],
      body: '',
      container: 'multipart/related; boundary=b; type=";x"',
    },
    {
      headers: ['Content-ID: <other>', 'Content-Type: text/turtle'],
      body: '',
      container: 'multipart/related; boundary=b; type="text/turtle"; start="<nope>"',
    },
    {
      headers: ['Content-ID: <root>', 'Content-Type: text/turtle'],
      body: '',
      container: 'multipart/related; boundary=b; type="text/turtle"; start=""',
    },
    {
      headers: ['Content-ID: <>', 'Content-Type: text/turtle'],
      body: '',
      container: 'multipart/related; boundary=b; type="text/turtle"; start=root',
    },
    {
      headers: ['Content-ID: <a b>', 'Content-Type: text/turtle'],
      body: '',
      container: 'multipart/related; boundary=b; type="text/turtle"; start=root',
    },
  ];
  for (const entry of cases) {
    expectNovaError(
      partError(entry.headers, entry.body ?? '', entry.container),
      'E_VALIDATION_FAILED',
      400,
    );
  }
  const unsupportedCharset = expectNovaError(
    partError(["Content-Disposition: form-data; name*=x-unknown''urn%3Ag"]),
    'SPARQL_UNSUPPORTED_MEDIA_TYPE',
    415,
  );
  assert.deepEqual(unsupportedCharset.context, {
    charset: 'x-unknown',
    supported: ['utf-8', 'utf-16le', 'utf-16be', 'iso-8859-1', 'windows-1252', 'us-ascii'],
  });
  const unsupportedWordCharset = expectNovaError(
    partError(['Content-Disposition: form-data; name="=?x-unknown?B?dXJuOmc=?="']),
    'SPARQL_UNSUPPORTED_MEDIA_TYPE',
    415,
  );
  assert.deepEqual(unsupportedWordCharset.context, {
    charset: 'x-unknown',
    supported: ['utf-8', 'utf-16le', 'utf-16be', 'iso-8859-1', 'windows-1252', 'us-ascii'],
  });
  expectNovaError(
    () => parse('multipart/form-data; boundary=""', ''),
    'E_VALIDATION_FAILED',
    400,
  );
  const missingUpdateMedia = expectNovaError(
    () =>
      resolveSparqlUpdateRequest({
        method: 'POST',
        url: new URL('http://h/sparql'),
        contentType: undefined,
        body: undefined,
      }),
    'SPARQL_UNSUPPORTED_MEDIA_TYPE',
    415,
  );
  assert.deepEqual(missingUpdateMedia.context, {
    contentType: null,
    supported: ['application/sparql-update', 'application/x-www-form-urlencoded'],
  });
});

interface TestServer {
  readonly base: string;
  readonly server: NovaServer;
  close(): Promise<void>;
}

async function startNova(): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-multipart-ext-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config);
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    server,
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
  headers: Readonly<Record<string, string>> = {},
  body?: Buffer,
): Promise<{ readonly status: number; readonly text: string }> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) init.body = new Uint8Array(body);
  const response = await fetch(`${base}${path}`, init);
  return { status: response.status, text: await response.text() };
}

test('multipart/related and multipart/mixed Graph Store POST merge over HTTP with Content-Location bases', async () => {
  const ts = await startNova();
  try {
    const body = multipartBody('httpb', [
      {
        headers: [
          'Content-ID: <named>',
          'Content-Disposition: attachment; name="urn:httpgraph"',
          'Content-Type: text/turtle',
          'Content-Location: http://example.org/g/base.ttl',
        ],
        body: '<rel> <urn:p> <urn:o> .',
      },
      {
        headers: ['Content-ID: <root>', 'Content-Disposition: attachment; name="default"'],
        body: '<urn:root> <urn:p> <urn:o> .',
      },
    ]);
    const written = await call(ts.base, 'POST', '/sparql/graph', {
      'Content-Type':
        'multipart/related; boundary=httpb; type="text/turtle"; start="<root>"',
    }, body);
    assert.equal(written.status, 204, written.text);
    const defaultGraph = await call(ts.base, 'GET', '/sparql/graph?default', {
      accept: 'application/n-triples',
    });
    assert.equal(defaultGraph.status, 200, defaultGraph.text);
    assert.equal(defaultGraph.text, '<urn:root> <urn:p> <urn:o> .\n');
    const namedGraph = await call(ts.base, 'GET', '/sparql/graph?graph=urn:httpgraph', {
      accept: 'application/n-triples',
    });
    assert.equal(namedGraph.status, 200, namedGraph.text);
    assert.equal(
      namedGraph.text,
      '<http://example.org/g/rel> <urn:p> <urn:o> .\n',
    );

    const before = ts.server.engine.lsn;
    const bad = await call(ts.base, 'POST', '/sparql/graph', {
      'Content-Type': 'multipart/related; boundary=httpb; type="text/turtle"',
    }, multipartBody('httpb', [
      {
        headers: [
          'Content-Disposition: attachment; name="urn:broken"',
          'Content-Type: text/turtle',
          'Content-Location: file:///x',
        ],
        body: '<urn:bad> <urn:p> <urn:o> .',
      },
    ]));
    assert.equal(bad.status, 400, bad.text);
    assert.equal(ts.server.engine.lsn, before);

    const mixed = await call(ts.base, 'POST', '/sparql/graph', {
      'Content-Type': 'multipart/mixed; boundary=mixb',
    }, multipartBody('mixb', [
      {
        headers: [
          'Content-Disposition: attachment; name="urn:mixedgraph"',
          'Content-Type: text/turtle',
        ],
        body: '<urn:m> <urn:p> <urn:o> .',
      },
    ]));
    assert.equal(mixed.status, 204, mixed.text);
    const mixedGraph = await call(ts.base, 'GET', '/sparql/graph?graph=urn:mixedgraph', {
      accept: 'application/n-triples',
    });
    assert.equal(mixedGraph.text, '<urn:m> <urn:p> <urn:o> .\n');
  } finally {
    await ts.close();
  }
});

test('raw non-ASCII part headers decode strict UTF-8 per line with ISO-8859-1 fallback', () => {
  const boundary = 'rawh';
  const utf8Name = Buffer.concat([
    Buffer.from('Content-Disposition: form-data; name="urn:r', 'latin1'),
    Buffer.from('\u00e9', 'utf8'),
    Buffer.from('sum', 'latin1'),
    Buffer.from('\u00e9', 'utf8'),
    Buffer.from('"\r\nContent-Type: text/turtle', 'latin1'),
  ]);
  const latin1Name = Buffer.concat([
    Buffer.from('Content-Disposition: form-data; name="urn:caf', 'latin1'),
    Buffer.from([0xe9]),
    Buffer.from('"\r\nContent-Type: text/turtle', 'latin1'),
  ]);
  const mixedBlock = Buffer.concat([
    Buffer.from('X-Legacy: caf', 'latin1'),
    Buffer.from([0xe9]),
    Buffer.from('\r\nContent-Disposition: form-data; name="urn:na', 'latin1'),
    Buffer.from('\u00ef', 'utf8'),
    Buffer.from('ve"\r\nContent-Type: text/turtle', 'latin1'),
  ]);
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\n`, 'latin1'),
    utf8Name,
    Buffer.from('\r\n\r\n<urn:a> <urn:p> <urn:o> .\r\n', 'latin1'),
    Buffer.from(`--${boundary}\r\n`, 'latin1'),
    latin1Name,
    Buffer.from('\r\n\r\n<urn:b> <urn:p> <urn:o> .\r\n', 'latin1'),
    Buffer.from(`--${boundary}\r\n`, 'latin1'),
    mixedBlock,
    Buffer.from('\r\n\r\n<urn:c> <urn:p> <urn:o> .\r\n', 'latin1'),
    Buffer.from(`--${boundary}--\r\n`, 'latin1'),
  ]);
  const parts = parse(`multipart/form-data; boundary=${boundary}`, body);
  assert.deepEqual(
    parts.map((part) => part.target),
    ['urn:r\u00e9sum\u00e9', 'urn:caf\u00e9', 'urn:na\u00efve'],
  );
  assert.deepEqual(
    parts.map((part) => part.triples.length),
    [1, 1, 1],
  );
  const joined = parts.map((part) => part.target).join('|');
  assert.ok(!joined.includes('\ufffd'));
});

test('part headers reject raw control bytes while keeping HTAB folds', () => {
  const malformedHeader = (header: string): NovaError =>
    expectNovaError(
      () =>
        parse(
          'multipart/form-data; boundary=b',
          multipartBody('b', [
            {
              headers: [
                header,
                'Content-Disposition: form-data; name="urn:a"',
                'Content-Type: text/turtle',
              ],
              body: '<urn:a> <urn:p> <urn:o> .',
            },
          ]),
        ),
      'E_VALIDATION_FAILED',
      400,
    );

  for (const [label, header] of [
    ['NUL', 'Content-Disposition: form-data; name="urn:nul\u0000x"'],
    ['vertical tab', 'Content-Disposition: form-data; name="urn:vt\u000bx"'],
    ['bare CR', 'Content-Disposition: form-data; name="urn:cr\rx"'],
    ['DEL', 'Content-Type: text/turtle\u007f'],
  ] as const) {
    const error = malformedHeader(header);
    assert.match(error.message, /control character/, label);
  }

  const folded = parse(
    'multipart/form-data; boundary=b',
    multipartBody('b', [
      {
        headers: [
          'Content-Disposition: form-data;\r\n\tname="urn:folded"',
          'Content-Type: text/turtle',
        ],
        body: '<urn:f> <urn:p> <urn:o> .',
      },
    ]),
  );
  assert.deepEqual(
    folded.map((part) => part.target),
    ['urn:folded'],
  );
});

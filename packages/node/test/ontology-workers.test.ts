import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { planOntologySpawns, isCoreOntologyCapability } from '../src/ontology/register.ts';
import { NovaError } from '../src/errors.ts';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, '..');

interface WorkerClient {
  readonly child: ChildProcessWithoutNullStreams;
  send(op: string, args?: Record<string, unknown>): Promise<Record<string, unknown>>;
  sendRaw(line: string): Promise<Record<string, unknown>>;
  close(): Promise<number | null>;
}

function startWorker(file: string): WorkerClient {
  const child = spawn(process.execPath, [join(pkgRoot, 'bin', file)], { stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map<number, (message: Record<string, unknown>) => void>();
  const queue: Record<string, unknown>[] = [];
  const waiters: ((message: Record<string, unknown>) => void)[] = [];
  let nextId = 1;
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    const message = JSON.parse(line) as Record<string, unknown>;
    const id = message['id'];
    if (typeof id === 'number' && pending.has(id)) {
      const resolver = pending.get(id)!;
      pending.delete(id);
      resolver(message);
      return;
    }
    const waiter = waiters.shift();
    if (waiter !== undefined) waiter(message);
    else queue.push(message);
  });
  return {
    child,
    send(op: string, args?: Record<string, unknown>): Promise<Record<string, unknown>> {
      const id = nextId;
      nextId += 1;
      return new Promise((resolvePromise) => {
        pending.set(id, resolvePromise);
        child.stdin.write(`${JSON.stringify({ id, op, ...(args === undefined ? {} : { args }) })}\n`);
      });
    },
    sendRaw(line: string): Promise<Record<string, unknown>> {
      const queued = queue.shift();
      const next = queued !== undefined
        ? Promise.resolve(queued)
        : new Promise<Record<string, unknown>>((resolvePromise) => waiters.push(resolvePromise));
      child.stdin.write(`${line}\n`);
      return next;
    },
    close(): Promise<number | null> {
      child.stdin.end();
      if (child.exitCode !== null) return Promise.resolve(child.exitCode);
      return new Promise((resolvePromise) => {
        child.once('exit', (code) => resolvePromise(code));
      });
    },
  };
}

test('ontology-worker answers ping, turtle, SPARQL and assessment requests over stdio', async () => {
  const worker = startWorker('ontology-worker.mjs');
  try {
    const ping = await worker.send('ping');
    assert.equal(ping['ok'], true);
    assert.deepEqual(ping['result'], { worker: 'ontology-worker', capability: 'ontology' });

    const turtle = await worker.send('parse-turtle', {
      content: '@prefix ex: <urn:ex:> .\nex:a ex:p "v" .',
    });
    assert.equal(turtle['ok'], true);
    const triples = (turtle['result'] as Record<string, unknown>)['triples'] as unknown[];
    assert.equal(triples.length, 1);

    const copied = await worker.send('parse-turtle', { content: '<urn:a> <urn:p> "x" .' });
    const parsed = (copied['result'] as Record<string, unknown>)['triples'] as unknown[];
    assert.equal(parsed.length, 1);
    const sparql = await worker.send('evaluate-sparql', {
      text: 'SELECT ?s WHERE { ?s <urn:p> ?o } ORDER BY ?s',
      triples: parsed,
      maxPathSteps: 64,
    });
    assert.equal(sparql['ok'], true);
    assert.deepEqual((sparql['result'] as Record<string, unknown>)['rows'], [{ '?s': '<urn:a>' }]);

    const sparqlDefaultBudget = await worker.send('evaluate-sparql', {
      text: 'ASK { ?s <urn:p> "x" }',
      triples: parsed,
    });
    assert.deepEqual((sparqlDefaultBudget['result'] as Record<string, unknown>)['rows'], [{ boolean: true }]);

    const assessment = await worker.send('evaluate-assessment', {
      ruleSetId: 'rs-1',
        profile: 'owl2rl',
        triples: [{ subject: { kind: 'iri', iri: 'urn:A' }, predicate: 'http://www.w3.org/2000/01/rdf-schema#subClassOf', object: { kind: 'iri', iri: 'urn:B' } }],
        assertions: [{ subject: { kind: 'iri', iri: 'urn:x' }, predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', object: { kind: 'iri', iri: 'urn:A' } }],
      shapeId: undefined,
    });
    assert.equal(assessment['ok'], true);
    assert.equal((assessment['result'] as Record<string, unknown>)['conforms'], true);

    const badBudget = await worker.send('evaluate-sparql', {
      text: 'ASK { ?s ?p ?o }',
      triples: [],
      maxPathSteps: 0,
    });
    assert.equal(badBudget['ok'], false);
    assert.equal((badBudget['error'] as Record<string, unknown>)['code'], 'E_VALIDATION_FAILED');

    const unknownOp = await worker.send('nope');
    assert.equal((unknownOp['error'] as Record<string, unknown>)['code'], 'E_VALIDATION_FAILED');

    const badArgs = await worker.sendRaw('{"id": 4242, "op": "parse-turtle", "args": []}');
    assert.equal((badArgs['error'] as Record<string, unknown>)['code'], 'E_VALIDATION_FAILED');

    const missingOp = await worker.sendRaw('{"id": 99}');
    assert.equal((missingOp['error'] as Record<string, unknown>)['code'], 'E_VALIDATION_FAILED');

    const malformed = await worker.sendRaw('{not json');
    assert.equal(malformed['ok'], false);
    assert.equal((malformed['error'] as Record<string, unknown>)['code'], 'E_VALIDATION_FAILED');

    const notObject = await worker.sendRaw('[]');
    assert.equal((notObject['error'] as Record<string, unknown>)['code'], 'E_VALIDATION_FAILED');

    const domainError = await worker.send('evaluate-sparql', {
      text: 'SELECT * WHERE',
      triples: [],
    });
    assert.equal(domainError['ok'], false);
    assert.equal((domainError['error'] as Record<string, unknown>)['code'], 'SPARQL_PARSE_ERROR');
    assert.equal((domainError['error'] as Record<string, unknown>)['status'], 422);

    worker.child.stdin.write('\n');
  } finally {
    assert.equal(await worker.close(), 0);
  }
});

test('federated-worker normalizes endpoints and fetches frozen SPARQL slices over real HTTP', async () => {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      requests.push(Buffer.concat(chunks).toString('utf8'));
      res.statusCode = 200;
      res.setHeader('etag', '"v1"');
      res.setHeader('content-type', 'application/sparql-results+json');
      res.end(
        JSON.stringify({
          results: {
            bindings: [{ s: { type: 'uri', value: 'urn:a' } }],
          },
        }),
      );
    })();
  });
  await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  const endpoint = `http://127.0.0.1:${address.port}/sparql`;
  const worker = startWorker('federated-worker.mjs');
  try {
    const ping = await worker.send('ping');
    assert.equal(ping['ok'], true);
    assert.equal((ping['result'] as Record<string, unknown>)['worker'], 'federated-worker');
    assert.equal((ping['result'] as Record<string, unknown>)['capability'], 'federatedService');

    const normalized = await worker.send('normalize-service-endpoint', { iri: endpoint });
    assert.deepEqual((normalized['result'] as Record<string, unknown>)['endpoint'], endpoint);
    const rejected = await worker.send('normalize-service-endpoint', {
      iri: 'ftp://example.invalid/x',
    });
    assert.equal((rejected['result'] as Record<string, unknown>)['endpoint'], null);

    const fetched = await worker.send('fetch-sparql', {
      config: { allow: [endpoint], authToken: 'token-1', timeoutMs: 2000, quotaPerMinute: 5, maxPathNodes: 64, pushdown: { maxRows: 64, maxChunks: 8 }, cache: { enabled: true, maxEntries: 8, ttlMs: 0 } },
      localWatermark: { groupId: '1', lsn: 3, publishedWatermark: 3 },
      requests: [{ key: 'service-1', iri: endpoint, query: 'SELECT ?s WHERE { ?s ?p ?o }', silent: false }],
    });
    assert.equal(fetched['ok'], true);
    const slices = (fetched['result'] as Record<string, unknown>)['slices'] as unknown[];
    assert.equal(slices.length, 1);
    const [key, slice] = slices[0] as [string, Record<string, unknown>];
    assert.equal(key, 'service-1');
    assert.equal(slice['ok'], true);
    const anchor = slice['anchor'] as Record<string, unknown>;
    assert.equal(anchor['etag'], '"v1"');
    assert.equal(anchor['federated'], true);
    assert.equal(anchor['remoteKnowsLocalWatermark'], false);
    assert.equal(typeof anchor['fetchSnapshotDigest'], 'string');
    assert.equal(requests.length, 1);

    const denied = await worker.send('fetch-sparql', {
      config: { allow: ['http://127.0.0.1:1/other'], authToken: null, timeoutMs: 2000, quotaPerMinute: 5, maxPathNodes: 64, pushdown: { maxRows: 64, maxChunks: 8 }, cache: { enabled: true, maxEntries: 8, ttlMs: 0 } },
      localWatermark: { groupId: '1', lsn: 3, publishedWatermark: 3 },
      requests: [{ key: 'service-1', iri: endpoint, query: 'SELECT ?s WHERE { ?s ?p ?o }', silent: false }],
    });
    const deniedSlice = ((denied['result'] as Record<string, unknown>)['slices'] as unknown[])[0] as [
      string,
      Record<string, unknown>,
    ];
    assert.equal(deniedSlice[1]['ok'], false);
    assert.equal((deniedSlice[1]['error'] as Record<string, unknown>)['code'], 'SERVICE_IRI_NOT_ALLOWED');

    const invalid = await worker.send('fetch-sparql', { config: {}, requests: {} });
    assert.equal(invalid['ok'], false);
    assert.equal((invalid['error'] as Record<string, unknown>)['code'], 'E_VALIDATION_FAILED');

    const unknownOp = await worker.send('nope');
    assert.equal((unknownOp['error'] as Record<string, unknown>)['code'], 'E_VALIDATION_FAILED');

    const malformed = await worker.sendRaw('not-json');
    assert.equal(malformed['ok'], false);
  } finally {
    assert.equal(await worker.close(), 0);
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
  }
});

test('the two worker bins keep runtime import graphs disjoint', () => {
  const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')) as {
    bin: Record<string, string>;
  };
  assert.deepEqual(Object.keys(pkg.bin).sort(), ['federated-worker', 'novadb', 'ontology-worker']);

  function runtimeImports(file: string): string[] {
    const source = readFileSync(file, 'utf8')
      .replace(/import\s+type[\s\S]*?from\s+['"][^'"]+['"];?/g, '')
      .replace(/export\s+type[\s\S]*?from\s+['"][^'"]+['"];?/g, '');
    const found: string[] = [];
    for (const match of source.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)) {
      const specifier = match[1]!;
      if (specifier.startsWith('.')) found.push(specifier);
    }
    return found;
  }

  function graph(entry: string): Set<string> {
    const seen = new Set<string>();
    const visit = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const specifier of runtimeImports(file)) {
        let target = resolve(dirname(file), specifier);
        if (!existsSync(target) && existsSync(`${target}.ts`)) target = `${target}.ts`;
        visit(target);
      }
    };
    visit(entry);
    return seen;
  }

  const ontologyGraph = graph(join(pkgRoot, 'bin', 'ontology-worker.mjs'));
  const federatedGraph = graph(join(pkgRoot, 'bin', 'federated-worker.mjs'));
  for (const file of ontologyGraph) {
    assert.equal(file.includes(`${join('src', 'ontology', 'federation')}${'/'}`), false, `ontology-worker loads ${file}`);
  }
  for (const file of federatedGraph) {
    assert.equal(file.includes(`${join('src', 'ontology', 'algebra')}${'/'}`), false, `federated-worker loads ${file}`);
    assert.equal(file.includes(`${join('src', 'ontology', 'semantics')}${'/'}`), false, `federated-worker loads ${file}`);
  }
  assert.ok(ontologyGraph.size > 2);
  assert.ok(federatedGraph.size >= 2);
});

test('planOntologySpawns maps the closed capability set to exactly one spawn per worker', () => {
  assert.equal(isCoreOntologyCapability('ontology'), true);
  assert.equal(isCoreOntologyCapability('federatedService'), true);
  assert.equal(isCoreOntologyCapability('workbench'), false);
  assert.deepEqual(planOntologySpawns([]), []);
  assert.deepEqual(planOntologySpawns(['ontology']), [
    { capability: 'ontology', worker: 'ontology-worker', entry: 'bin/ontology-worker.mjs' },
  ]);
  assert.deepEqual(planOntologySpawns(['ontology', 'federatedService', 'ontology']), [
    { capability: 'ontology', worker: 'ontology-worker', entry: 'bin/ontology-worker.mjs' },
    { capability: 'federatedService', worker: 'federated-worker', entry: 'bin/federated-worker.mjs' },
  ]);
  assert.throws(
    () => planOntologySpawns(['ontology', 'unknown']),
    (error: unknown) => {
      assert.ok(error instanceof NovaError);
      assert.equal(error.code, 'E_VALIDATION_FAILED');
      assert.deepEqual(error.context, { capability: 'unknown' });
      return true;
    },
  );
});

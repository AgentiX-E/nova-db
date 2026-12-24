import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import { RDF_TYPE_IRI, parseNTriples, type RdfTriple } from '../src/ontology/index.ts';
import {
  ASSESS_PROFILES,
  DEFAULT_REASONING_PROFILE,
  ONTOLOGY_MAX_FACTS,
  ONTOLOGY_MAX_ITERATIONS,
  ONTOLOGY_MAX_NODES,
  ONTOLOGY_SHAPE_PREFIX,
  OWL_NAMESPACE,
  RDF_NAMESPACE,
  RDFS_NAMESPACE,
  SHACL_NAMESPACE,
  evaluateAssessment,
  resolveAssessmentProfile,
  type AssessmentInput,
  type AssessmentResult,
} from '../src/ontology/index.ts';

const RDF = RDF_NAMESPACE;
const RDFS = RDFS_NAMESPACE;
const OWL = OWL_NAMESPACE;
const SH = SHACL_NAMESPACE;
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const SHAPE = `${ONTOLOGY_SHAPE_PREFIX}people`;

function graph(lines: readonly string[]): RdfTriple[] {
  return parseNTriples(lines.join('\n'));
}

function tnode(subject: string, predicate: string, object: string): string {
  return `<${subject}> <${predicate}> <${object}> .`;
}

function tlist(head: string, items: readonly string[], tail = `${RDF}nil`): string[] {
  const lines: string[] = [];
  let current = head;
  for (let index = 0; index < items.length; index += 1) {
    const next = index === items.length - 1 ? tail : `${head}-${index + 1}`;
    lines.push(tnode(current, `${RDF}first`, items[index]!));
    lines.push(tnode(current, `${RDF}rest`, next));
    current = next;
  }
  return lines;
}

function assess(
  input: Partial<AssessmentInput> & { triples: readonly RdfTriple[] },
): AssessmentResult {
  return evaluateAssessment({
    ruleSetId: 'rs-1',
    assertions: [],
    profile: 'owl2el',
    ...input,
  });
}

function hasTriple(result: AssessmentResult, subject: string, predicate: string, object: string): boolean {
  return result.closure.some(
    (triple) =>
      triple.subject.kind === 'iri' && triple.subject.iri === subject &&
      triple.predicate === predicate &&
      triple.object.kind === 'iri' &&
      triple.object.iri === object,
  );
}

function hasType(result: AssessmentResult, subject: string, cls: string): boolean {
  return hasTriple(result, subject, RDF_TYPE_IRI, cls);
}

function hasEdge(result: AssessmentResult, subject: string, predicate: string, object: string): boolean {
  return hasTriple(result, subject, predicate, object);
}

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
}

async function start(dir?: string): Promise<TestServer> {
  const dataDir = dir ?? mkdtempSync(join(tmpdir(), 'novadb-assess-'));
  const config = parseUserConfig({
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config);
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    server,
    dir: dataDir,
    async close(): Promise<void> {
      await server.close();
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
  return {
    status: response.status,
    headers: response.headers,
    json: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : null,
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function resultsOf(result: HttpResult): Record<string, unknown> {
  assert.equal(result.status, 200, JSON.stringify(result.json));
  assert.ok(result.json !== null);
  assert.deepEqual(Object.keys(result.json).sort(), ['applied', 'checks', 'degraded', 'explain', 'results']);
  return asRecord(result.json.results);
}

function assertProblem(result: HttpResult, status: number, code: string): Record<string, unknown> {
  assert.equal(result.status, status, JSON.stringify(result.json));
  assert.match(result.headers.get('content-type') ?? '', /^application\/problem\+json/);
  assert.ok(result.json !== null);
  assert.equal(result.json.code, code);
  assert.equal(result.json.engineWriteDelta, 0);
  return result.json;
}

async function loadOntology(
  ts: TestServer,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const outcome = await call(ts.base, 'POST', '/jobs', { kind: 'ONTOLOGY_LOAD', ...body });
  assert.equal(outcome.status, 202, JSON.stringify(outcome.json));
  const location = outcome.headers.get('location');
  assert.ok(location !== null);
  const jobResponse = await call(ts.base, 'GET', location);
  assert.equal(jobResponse.status, 200);
  const job = asRecord(asRecord(asRecord(jobResponse.json).results).job);
  return asRecord(job.result);
}

async function assessQuery(ts: TestServer, body: Record<string, unknown>): Promise<HttpResult> {
  return call(ts.base, 'POST', '/queries', { lang: 'assess', ...body });
}

const PEOPLE_ONTOLOGY = [
  tnode('urn:Student', `${RDFS}subClassOf`, 'urn:Person'),
  tnode('urn:Person', `${OWL}disjointWith`, 'urn:Robot'),
  tnode(SHAPE, `${RDF}type`, `${SH}NodeShape`),
  tnode(SHAPE, `${SH}targetClass`, 'urn:Person'),
  tnode(SHAPE, `${SH}property`, 'urn:ps-name'),
  tnode(SHAPE, `${SH}property`, 'urn:ps-knows'),
  tnode(SHAPE, `${SH}property`, 'urn:ps-dup1'),
  tnode(SHAPE, `${SH}property`, 'urn:ps-dup2'),
  tnode(SHAPE, `${SH}property`, 'urn:ps-free'),
  tnode('urn:ps-name', `${SH}path`, 'urn:name'),
  tnode('urn:ps-name', `${SH}minCount`, 'urn:count'),
  tnode('urn:ps-name', `${SH}maxCount`, 'urn:count'),
  tnode('urn:ps-name', `${SH}datatype`, `${XSD}string`),
  tnode('urn:ps-knows', `${SH}path`, 'urn:knows'),
  tnode('urn:ps-knows', `${SH}class`, 'urn:Person'),
  tnode('urn:ps-dup1', `${SH}path`, 'urn:code'),
  tnode('urn:ps-dup1', `${SH}minCount`, 'urn:count'),
  tnode('urn:ps-dup2', `${SH}path`, 'urn:code'),
  tnode('urn:ps-dup2', `${SH}minCount`, 'urn:count'),
  tnode('urn:ps-free', `${SH}path`, 'urn:note'),
].map((line) =>
  line.endsWith('<urn:count> .') ? line.replace('<urn:count> .', `"1"^^<${XSD}integer> .`) : line,
);

function violation(rows: readonly unknown[], expected: Record<string, unknown>): Record<string, unknown> {
  const found = rows.filter((row) => {
    const item = row as Record<string, unknown>;
    return Object.entries(expected).every(([key, value]) => item[key] === value);
  });
  assert.equal(found.length, 1, `expected one violation matching ${JSON.stringify(expected)}`);
  return found[0] as Record<string, unknown>;
}

test('RDFS closure derives subclass, subproperty, domain and range facts deterministically', () => {
  const rules = graph([
    tnode('urn:Student', `${RDFS}subClassOf`, 'urn:Person'),
    tnode('urn:Person', `${RDFS}subClassOf`, 'urn:Agent'),
    tnode('urn:Employee', `${RDFS}subClassOf`, 'urn:Student'),
    tnode('urn:worksAt', `${RDFS}subPropertyOf`, 'urn:relatedTo'),
    tnode('urn:relatedTo', `${RDFS}subPropertyOf`, 'urn:associatedWith'),
    tnode('urn:name', `${RDFS}domain`, 'urn:Thing'),
    tnode('urn:age', `${RDFS}range`, 'urn:Number'),
    tnode('urn:Student', `${OWL}equivalentClass`, 'urn:Learner'),
    tnode('urn:worksAt', `${OWL}equivalentProperty`, 'urn:employedBy'),
    `<urn:broken> <${RDFS}subClassOf> "literal" .`,
    `<urn:broken> <${RDFS}subPropertyOf> "literal" .`,
    `<urn:broken> <${RDFS}domain> "literal" .`,
    `<urn:broken> <${RDFS}range> "literal" .`,
    `<urn:broken> <${OWL}equivalentClass> "literal" .`,
    `<urn:broken> <${OWL}equivalentProperty> "literal" .`,
    `<urn:broken> <${OWL}disjointWith> "literal" .`,
    `<urn:alice> <${RDF}type> "literal" .`,
    `<urn:alice> <${RDF}type> <urn:IgnoredClass> .`,
    `<urn:alice> <${RDF}type> <urn:IgnoredClass> .`,
    `<urn:alice> <urn:name> <urn:nameValue> .`,
    `<urn:alice> <urn:age> <urn:ageValue> .`,
    `<urn:alice> <urn:unknownProp> <urn:unknownValue> .`,
  ]);
  const assertions = graph([
    tnode('urn:alice', `${RDF}type`, 'urn:Employee'),
    tnode('urn:alice', 'urn:worksAt', 'urn:acme'),
    `<urn:alice> <urn:name> "Alice" .`,
    `<urn:acme> <urn:locatedIn> <urn:paris> .`,
  ]);
  const forward = assess({ triples: rules, assertions, profile: 'rdfs' });
  const reversed = assess({
    triples: [...rules].reverse(),
    assertions: [...assertions].reverse(),
    profile: 'rdfs',
  });
  assert.equal(forward.conforms, true);
  assert.equal(forward.closureDigest, reversed.closureDigest);
  assert.match(forward.closureDigest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(forward.reasoningProfile, 'rdfs');
  assert.ok(hasType(forward, 'urn:alice', 'urn:Person'));
  assert.ok(hasType(forward, 'urn:alice', 'urn:Agent'));
  assert.ok(hasType(forward, 'urn:alice', 'urn:Thing'));
  assert.ok(hasType(forward, 'urn:ageValue', 'urn:Number'));
  assert.ok(hasEdge(forward, 'urn:alice', 'urn:relatedTo', 'urn:acme'));
  assert.ok(hasEdge(forward, 'urn:alice', 'urn:associatedWith', 'urn:acme'));
  assert.ok(hasType(forward, 'urn:alice', 'urn:Learner') === false);
  assert.equal(
    forward.closure.some((triple) => triple.predicate === 'urn:employedBy'),
    false,
  );

  const owl = assess({ triples: rules, assertions, profile: 'owl2el' });
  assert.ok(hasType(owl, 'urn:alice', 'urn:Learner'));
  assert.ok(hasEdge(owl, 'urn:alice', 'urn:employedBy', 'urn:acme'));
  assert.ok(hasType(owl, 'urn:acme', 'urn:Number') === false);
  assert.equal(owl.conforms, true);

  const literalObject = assess({
    triples: graph([
      tnode('urn:p', `${RDFS}domain`, 'urn:Dom'),
      tnode('urn:p', `${RDFS}range`, 'urn:Rng'),
    ]),
    assertions: graph([`<urn:s> <urn:p> "literal" .`]),
    profile: 'rdfs',
  });
  assert.ok(hasType(literalObject, 'urn:s', 'urn:Dom'));
  assert.ok(
    literalObject.closure.some(
      (triple) => triple.object.kind === 'literal' && triple.object.value === 'literal',
    ),
  );

  const duplicateDomain = assess({
    triples: graph([
      tnode('urn:p', `${RDFS}domain`, 'urn:First'),
      tnode('urn:p', `${RDFS}domain`, 'urn:Second'),
      tnode('urn:q', `${RDFS}subClassOf`, 'urn:First'),
    ]),
    assertions: graph([tnode('urn:s', 'urn:p', 'urn:o')]),
    profile: 'rdfs',
  });
  assert.ok(hasType(duplicateDomain, 'urn:s', 'urn:First'));
  assert.ok(hasType(duplicateDomain, 'urn:s', 'urn:Second'));
});

test('RDFS closure fires every domain and range declaration and adds rdf1, rdfs6 and rdfs10 axioms', () => {
  const rules = graph([
    tnode('urn:worksAt', `${RDFS}domain`, 'urn:EmployerA'),
    tnode('urn:worksAt', `${RDFS}domain`, 'urn:EmployerB'),
    tnode('urn:worksAt', `${RDFS}range`, 'urn:OrgA'),
    tnode('urn:worksAt', `${RDFS}range`, 'urn:OrgB'),
    tnode('urn:teammate', `${RDFS}subPropertyOf`, 'urn:worksAt'),
    tnode('urn:Student', `${RDFS}subClassOf`, 'urn:Person'),
    `_:blank <${RDFS}subClassOf> <urn:AnonClass> .`,
    `_:blank <${RDFS}subPropertyOf> <urn:anonProp> .`,
  ]);
  const assertions = graph([tnode('urn:alice', 'urn:teammate', 'urn:acme')]);
  for (const profile of ['rdfs', 'owl2rl', 'owl2el'] as const) {
    const closed = assess({ triples: rules, assertions, profile });
    assert.ok(hasType(closed, 'urn:alice', 'urn:EmployerA'), `${profile} first domain`);
    assert.ok(hasType(closed, 'urn:alice', 'urn:EmployerB'), `${profile} second domain`);
    assert.ok(hasType(closed, 'urn:acme', 'urn:OrgA'), `${profile} first range`);
    assert.ok(hasType(closed, 'urn:acme', 'urn:OrgB'), `${profile} second range`);
    assert.ok(
      hasType(closed, 'urn:worksAt', `${RDF}Property`),
      `${profile} types every predicate as rdf:Property`,
    );
    assert.ok(
      hasEdge(closed, 'urn:worksAt', `${RDFS}subPropertyOf`, 'urn:worksAt'),
      `${profile} makes a property its own sub-property`,
    );
    assert.ok(
      hasEdge(closed, 'urn:Student', `${RDFS}subClassOf`, 'urn:Student'),
      `${profile} makes a class its own subclass`,
    );
    assert.ok(
      hasEdge(closed, 'urn:EmployerA', `${RDFS}subClassOf`, 'urn:EmployerA'),
      `${profile} makes a domain class its own subclass`,
    );
    assert.ok(
      hasEdge(closed, 'urn:AnonClass', `${RDFS}subClassOf`, 'urn:AnonClass'),
      `${profile} types the object of a blank-node subclass statement`,
    );
    assert.ok(
      hasEdge(closed, 'urn:anonProp', `${RDFS}subPropertyOf`, 'urn:anonProp'),
      `${profile} types the object of a blank-node subproperty statement`,
    );
  }
});

test('OWL EL closure expands equivalence, transitivity, chains, restrictions and intersections', () => {
  const rules = graph([
    tnode('urn:Sub', `${OWL}equivalentClass`, 'urn:Super'),
    tnode('urn:Super', `${RDFS}subClassOf`, 'urn:Top'),
    tnode('urn:q', `${OWL}equivalentProperty`, 'urn:q2'),
    tnode('urn:knows', `${RDF}type`, `${OWL}TransitiveProperty`),
    tnode('urn:partOf', `${OWL}propertyChainAxiom`, 'urn:chain-head'),
    ...tlist('urn:chain-head', ['urn:knows', 'urn:friendOf']),
    tnode('urn:single', `${OWL}propertyChainAxiom`, 'urn:chain-single'),
    ...tlist('urn:chain-single', ['urn:friendOf']),
    tnode('urn:blocked-cycle', `${OWL}propertyChainAxiom`, 'urn:chain-cycle'),
    ...tlist('urn:chain-cycle', ['urn:knows'], 'urn:chain-cycle'),
    tnode('urn:blocked-missing', `${OWL}propertyChainAxiom`, 'urn:chain-missing'),
    tnode('urn:blocked-literal', `${OWL}propertyChainAxiom`, 'urn:chain-literal'),
    `<urn:blocked-head-literal> <${OWL}propertyChainAxiom> "literal" .`,
    tnode('urn:blocked-nil', `${OWL}propertyChainAxiom`, `${RDF}nil`),
    `<urn:chain-dup> <${RDF}first> <urn:a> .`,
    `<urn:chain-dup> <${RDF}first> <urn:b> .`,
    `<urn:chain-dup> <${RDF}rest> <${RDF}nil> .`,
    `<urn:chain-restliteral> <${RDF}first> <urn:a> .`,
    `<urn:chain-restliteral> <${RDF}rest> "literal" .`,
    `<urn:chain-firstliteral> <${RDF}first> "literal" .`,
    `<urn:chain-firstliteral> <${RDF}rest> <${RDF}nil> .`,
    `<urn:chain-sparse> <${RDF}rest> <${RDF}nil> .`,
    `<urn:chain-spare> <${RDF}first> <urn:a> .`,
    `<urn:chain-no-match-other> <${RDF}first> <urn:a> .`,
    `<urn:chain-no-match-other> <${RDF}rest> <${RDF}nil> .`,
    tnode('urn:blocked-dup', `${OWL}propertyChainAxiom`, 'urn:chain-dup'),
    tnode('urn:blocked-rest', `${OWL}propertyChainAxiom`, 'urn:chain-restliteral'),
    tnode('urn:blocked-first', `${OWL}propertyChainAxiom`, 'urn:chain-firstliteral'),
    tnode('urn:blocked-sparse', `${OWL}propertyChainAxiom`, 'urn:chain-sparse'),
    tnode('urn:blocked-spare', `${OWL}propertyChainAxiom`, 'urn:chain-spare'),
    tnode('urn:blocked-nomatch', `${OWL}propertyChainAxiom`, 'urn:chain-no-match'),
    tnode('urn:blocked-rest-absent', `${OWL}propertyChainAxiom`, 'urn:chain-rest-absent'),
    `<urn:chain-rest-absent> <${RDF}first> <urn:a> .`,
    tnode('urn:ExistsOn', `${OWL}onProperty`, 'urn:p'),
    tnode('urn:ExistsOn', `${OWL}someValuesFrom`, 'urn:Target'),
    tnode('urn:HasOn', `${OWL}onProperty`, 'urn:p'),
    tnode('urn:HasOn', `${OWL}hasValue`, 'urn:marker'),
    tnode('urn:HasOn', `${OWL}hasValue`, 'urn:zzzz-ignored'),
    tnode('urn:HasLit', `${OWL}onProperty`, 'urn:p'),
    '<urn:HasLit> <' + OWL + 'hasValue> "1"^^<' + XSD + 'integer> .',
    tnode('urn:NoProp', `${OWL}someValuesFrom`, 'urn:Target'),
    tnode('urn:OnlyProp', `${OWL}onProperty`, 'urn:p'),
    tnode('urn:PropDup', `${OWL}onProperty`, 'urn:first'),
    tnode('urn:PropDup', `${OWL}onProperty`, 'urn:second'),
    tnode('urn:PropDup', `${OWL}hasValue`, 'urn:marker'),
    tnode('urn:SomeLit', `${OWL}onProperty`, 'urn:p'),
    `<urn:SomeLit> <${OWL}someValuesFrom> "literal" .`,
    tnode('urn:WithExists', `${RDFS}subClassOf`, 'urn:ExistsOn'),
    tnode('urn:WithExistsEquivalent', `${OWL}equivalentClass`, 'urn:ExistsOn'),
    tnode('urn:WithPropDup', `${RDFS}subClassOf`, 'urn:PropDup'),
    tnode('urn:WithSomeLit', `${RDFS}subClassOf`, 'urn:SomeLit'),
    tnode('urn:WithNoProp', `${RDFS}subClassOf`, 'urn:NoProp'),
    tnode('urn:WithOnlyProp', `${RDFS}subClassOf`, 'urn:OnlyProp'),
    tnode('urn:WithHas', `${RDFS}subClassOf`, 'urn:HasOn'),
    tnode('urn:WithHasNoInstance', `${RDFS}subClassOf`, 'urn:HasOn'),
    tnode('urn:WithHasLit', `${RDFS}subClassOf`, 'urn:HasLit'),
    tnode('urn:Both', `${OWL}intersectionOf`, 'urn:both-head'),
    ...tlist('urn:both-head', ['urn:A', 'urn:B']),
    tnode('urn:BadIntersectionLiteral', `${OWL}intersectionOf`, 'urn:bad-intersection-literal'),
    tnode('urn:BadIntersectionMissing', `${OWL}intersectionOf`, 'urn:missing-head'),
    tnode('urn:BadIntersectionEmpty', `${OWL}intersectionOf`, `${RDF}nil`),
    `<urn:BadIntersectionHeadLiteral> <${OWL}intersectionOf> "literal" .`,
    `<urn:missing-head> <${RDF}first> <urn:A> .`,
  ]);
  const assertions = graph([
    tnode('urn:x', `${RDF}type`, 'urn:Sub'),
    tnode('urn:x', 'urn:knows', 'urn:y'),
    tnode('urn:y', 'urn:knows', 'urn:z'),
    `<urn:z> <urn:knows> "literal" .`,
    tnode('urn:x', 'urn:knows', 'urn:w'),
    tnode('urn:w', 'urn:knows', 'urn:x'),
    tnode('urn:x', 'urn:friendOf', 'urn:z'),
    tnode('urn:y', 'urn:friendOf', 'urn:z'),
    tnode('urn:y', 'urn:friendOf', 'urn:z2'),
    tnode('urn:x', 'urn:p', 'urn:target'),
    tnode('urn:target', `${RDF}type`, 'urn:Target'),
    tnode('urn:target2', 'urn:p', 'urn:target'),
    `<urn:x> <urn:p> "literal" .`,
    tnode('urn:markerHolder', `${RDF}type`, 'urn:WithHas'),
    tnode('urn:byValue', 'urn:p', 'urn:marker'),
    tnode('urn:byOther', 'urn:p', 'urn:otherMarker'),
    tnode('urn:litHolder', `${RDF}type`, 'urn:WithHasLit'),
    tnode('urn:litByValue', 'urn:p', 'urn:litValue'),
    `<urn:litByValue2> <urn:p> "1"^^<${XSD}integer> .`,
    tnode('urn:firstHolder', `${RDF}type`, 'urn:WithPropDup'),
    tnode('urn:firstHolder', 'urn:first', 'urn:ignoredTarget'),
    tnode('urn:firstHolder', 'urn:second', 'urn:ignoredTarget'),
    tnode('urn:a1', `${RDF}type`, 'urn:A'),
    tnode('urn:a1', `${RDF}type`, 'urn:B'),
    tnode('urn:a2', `${RDF}type`, 'urn:A'),
    tnode('urn:qedge', 'urn:q', 'urn:qtarget'),
    tnode('urn:qedge', 'urn:q2', 'urn:qtarget2'),
    tnode('urn:onlyA', `${RDF}type`, 'urn:A'),
  ]);
  const result = assess({ triples: rules, assertions, profile: 'owl2el' });
  assert.equal(result.conforms, true);
  const chainOnly = assess({
    triples: graph([tnode('urn:p', `${OWL}propertyChainAxiom`, 'urn:head')]),
    profile: 'owl2el',
  });
  assert.equal(chainOnly.conforms, true);
  assert.ok(hasType(result, 'urn:x', 'urn:Top'));
  assert.ok(hasType(result, 'urn:x', 'urn:WithExists'));
  assert.ok(hasType(result, 'urn:x', 'urn:WithExistsEquivalent'));
  assert.ok(hasType(result, 'urn:x', 'urn:Both') === false);
  assert.ok(hasType(result, 'urn:target', 'urn:WithExistsEquivalent') === false);
  assert.ok(hasType(result, 'urn:a1', 'urn:Both'));
  assert.ok(hasType(result, 'urn:onlyA', 'urn:Both') === false);
  assert.ok(hasType(result, 'urn:a1', 'urn:A'));
  assert.ok(hasType(result, 'urn:markerHolder', 'urn:WithHas'));
  assert.ok(hasEdge(result, 'urn:markerHolder', 'urn:p', 'urn:marker'));
  assert.ok(hasType(result, 'urn:byValue', 'urn:WithHas'));
  assert.ok(hasType(result, 'urn:byOther', 'urn:WithHas') === false);
  assert.ok(hasType(result, 'urn:litHolder', 'urn:WithHasLit'));
  assert.ok(result.closure.some((triple) => {
    if (triple.subject.kind !== 'iri' || triple.subject.iri !== 'urn:litHolder' || triple.predicate !== 'urn:p') return false;
    return triple.object.kind === 'literal' && triple.object.value === '1';
  }));
  assert.ok(hasType(result, 'urn:litByValue2', 'urn:WithHasLit'));
  assert.ok(hasType(result, 'urn:firstHolder', 'urn:WithPropDup'));
  assert.ok(hasEdge(result, 'urn:firstHolder', 'urn:first', 'urn:marker'));
  assert.ok(hasEdge(result, 'urn:firstHolder', 'urn:second', 'urn:marker') === false);
  assert.ok(hasEdge(result, 'urn:x', 'urn:knows', 'urn:z'));
  assert.ok(hasEdge(result, 'urn:x', 'urn:partOf', 'urn:z'));
  assert.ok(hasEdge(result, 'urn:x', 'urn:single', 'urn:z'));
  assert.ok(hasEdge(result, 'urn:qedge', 'urn:q2', 'urn:qtarget'));
  assert.ok(hasEdge(result, 'urn:qedge', 'urn:q', 'urn:qtarget2'));
  assert.equal(result.closure.some((triple) => triple.predicate === 'urn:blocked-dup'), false);

  const owlRl = assess({ triples: rules, assertions, profile: 'owl2rl' });
  assert.equal(owlRl.conforms, true);
  assert.equal(owlRl.reasoningProfile, 'owl2rl');
});

test('OWL RL adds allValuesFrom propagation while owl2el leaves it inert', () => {
  const rules = graph([
    tnode('urn:AllOn', `${OWL}onProperty`, 'urn:p'),
    tnode('urn:AllOn', `${OWL}allValuesFrom`, 'urn:Target'),
    tnode('urn:WithAll', `${RDFS}subClassOf`, 'urn:AllOn'),
    tnode('urn:WithAllUnused', `${RDFS}subClassOf`, 'urn:AllOn'),
    `<urn:WithAllLiteral> <${RDFS}subClassOf> <urn:AllOnLiteral> .`,
    `<urn:AllOnLiteral> <${OWL}onProperty> <urn:p> .`,
    `<urn:AllOnLiteral> <${OWL}allValuesFrom> "literal" .`,
  ]);
  const assertions = graph([
    tnode('urn:holder', `${RDF}type`, 'urn:WithAll'),
    tnode('urn:holder', 'urn:p', 'urn:successor'),
    `<urn:holder> <urn:p> "literal" .`,
    `<urn:other> <urn:p> "literal" .`,
    tnode('urn:other2', 'urn:p', 'urn:node'),
    tnode('urn:other3', `${RDF}type`, 'urn:WithAllLiteral'),
    `<urn:other3> <urn:p> <urn:node3> .`,
  ]);
  const el = assess({ triples: rules, assertions, profile: 'owl2el' });
  const rl = assess({ triples: rules, assertions, profile: 'owl2rl' });
  assert.equal(el.conforms, true);
  assert.ok(hasType(el, 'urn:successor', 'urn:Target') === false);
  assert.ok(hasType(rl, 'urn:successor', 'urn:Target'));
  assert.ok(hasType(rl, 'urn:node', 'urn:Target') === false);
  assert.ok(rl.factCount > el.factCount);
});

test('disjointness conflicts and closure budgets fail with named errors', () => {
  const conflict = graph([
    tnode('urn:Robot', `${OWL}disjointWith`, 'urn:Person'),
    tnode('urn:Person', `${OWL}disjointWith`, 'urn:Robot'),
    tnode('urn:Student', `${RDFS}subClassOf`, 'urn:Person'),
    tnode('urn:alice', `${RDF}type`, 'urn:Student'),
    tnode('urn:alice', `${RDF}type`, 'urn:Robot'),
  ]);
  assert.throws(
    () => assess({ triples: conflict, profile: 'rdfs' }),
    (error: unknown) => {
      const problem = error as { code: string; status: number; context: Record<string, unknown> };
      assert.equal(problem.code, 'ONTOLOGY_INCONSISTENT');
      assert.equal(problem.status, 422);
      assert.deepEqual(problem.context, {
        ruleSetId: 'rs-1',
        disjointPair: ['urn:Person', 'urn:Robot'],
      });
      return true;
    },
  );
  assert.throws(
    () =>
      assess({
        triples: graph([
          tnode('urn:A', `${OWL}disjointWith`, 'urn:B'),
          tnode('urn:C', `${OWL}disjointWith`, 'urn:D'),
        ]),
        assertions: graph([
          tnode('urn:x', `${RDF}type`, 'urn:C'),
          tnode('urn:x', `${RDF}type`, 'urn:D'),
        ]),
      }),
    (error: unknown) => {
      const problem = error as { code: string; context: Record<string, unknown> };
      assert.equal(problem.code, 'ONTOLOGY_INCONSISTENT');
      assert.deepEqual(problem.context.disjointPair, ['urn:C', 'urn:D']);
      return true;
    },
  );
  const consistent = assess({
    triples: graph([tnode('urn:Person', `${OWL}disjointWith`, 'urn:Robot')]),
    assertions: graph([tnode('urn:alice', `${RDF}type`, 'urn:Person')]),
  });
  assert.equal(consistent.conforms, true);

  const chain = graph([
    tnode('urn:A', `${RDFS}subClassOf`, 'urn:B'),
    tnode('urn:B', `${RDFS}subClassOf`, 'urn:C'),
    tnode('urn:x', `${RDF}type`, 'urn:A'),
  ]);
  assert.throws(
    () => assess({ triples: chain, limits: { maxIterations: 1 } }),
    (error: unknown) => {
      const problem = error as { code: string; status: number; context: Record<string, unknown> };
      assert.equal(problem.code, 'ONTOLOGY_CLOSURE_BUDGET_EXCEEDED');
      assert.equal(problem.status, 422);
      assert.equal(problem.context.budget, 1);
      assert.equal(typeof problem.context.iterations, 'number');
      assert.equal(typeof problem.context.facts, 'number');
      return true;
    },
  );
  assert.throws(
    () => assess({ triples: chain, limits: { maxIterations: 0 } }),
    { code: 'ONTOLOGY_CLOSURE_BUDGET_EXCEEDED' },
  );
  assert.throws(
    () => assess({ triples: chain, limits: { maxFacts: 4 } }),
    (error: unknown) => {
      const problem = error as { code: string; context: Record<string, unknown> };
      assert.equal(problem.code, 'ONTOLOGY_CLOSURE_BUDGET_EXCEEDED');
      assert.equal(problem.context.budget, 4);
      return true;
    },
  );
  assert.throws(
    () => assess({ triples: graph([tnode('urn:a', 'urn:b', 'urn:c')]), limits: { maxNodes: 1 } }),
    (error: unknown) => {
      const problem = error as { code: string; status: number; context: Record<string, unknown> };
      assert.equal(problem.code, 'ONTOLOGY_POISON_GRAPH');
      assert.equal(problem.status, 422);
      assert.deepEqual(problem.context, { seen: 2, maxNodes: 1 });
      return true;
    },
  );
  const shared = assess({
    triples: graph([
      tnode('urn:shared', 'urn:p1', 'urn:target'),
      tnode('urn:shared', 'urn:p2', 'urn:other'),
    ]),
    limits: { maxNodes: 9, maxFacts: 100 },
  });
  assert.equal(shared.conforms, true);
  assert.throws(
    () =>
      assess({
        triples: graph([
          tnode('urn:shared', 'urn:p1', 'urn:target'),
          tnode('urn:shared', 'urn:p2', 'urn:other'),
        ]),
        limits: { maxNodes: 8, maxFacts: 100 },
      }),
    (error: unknown) => {
      const problem = error as { code: string; context: Record<string, unknown> };
      assert.equal(problem.code, 'ONTOLOGY_POISON_GRAPH');
      assert.deepEqual(problem.context, { seen: 9, maxNodes: 8 });
      return true;
    },
  );
  assert.equal(ONTOLOGY_MAX_ITERATIONS, 64);
  assert.equal(ONTOLOGY_MAX_FACTS, 10_000);
  assert.equal(ONTOLOGY_MAX_NODES, 4_096);
  assert.deepEqual([...ASSESS_PROFILES], ['rdfs', 'owl2rl', 'owl2el', 'owl2dl-frozen', 'owl2dl']);
  assert.equal(DEFAULT_REASONING_PROFILE, 'owl2el');
});

test('assessment profile resolution refuses online DL and frozen DL by name', () => {
  for (const profile of ['rdfs', 'owl2rl', 'owl2el'] as const) {
    assert.equal(resolveAssessmentProfile(profile, 'rs'), profile);
  }
  assert.throws(
    () => resolveAssessmentProfile('owl2dl', 'rs-1'),
    (error: unknown) => {
      const problem = error as { code: string; status: number; context: Record<string, unknown> };
      assert.equal(problem.code, 'OWL_DL_FULL_REASONING_UNSUPPORTED');
      assert.equal(problem.status, 422);
      assert.match(String(problem.context.hint), /DL_CLASSIFY/);
      return true;
    },
  );
  assert.throws(
    () => resolveAssessmentProfile('owl2dl-frozen', 'rs-2'),
    (error: unknown) => {
      const problem = error as { code: string; status: number; context: Record<string, unknown> };
      assert.equal(problem.code, 'DL_CLASSIFICATION_PENDING');
      assert.equal(problem.status, 503);
      assert.equal(problem.context.ruleSetId, 'rs-2');
      return true;
    },
  );
});

const SHAPE_NODE = tnode(SHAPE, `${RDF}type`, `${SH}NodeShape`);
const TARGET = tnode(SHAPE, `${SH}targetClass`, 'urn:Person');
const LINK = tnode(SHAPE, `${SH}property`, 'urn:ps');
const PS_PATH = tnode('urn:ps', `${SH}path`, 'urn:p');

function intLit(value: number): string {
  return `"${value}"^^<${XSD}integer>`;
}

function shapeDocuments(lines: readonly string[], assertions: readonly string[] = []): AssessmentResult {
  return assess({
    triples: graph(lines),
    assertions: graph(assertions),
    shapeId: 'people',
  });
}

test('shape definitions reject malformed constraints with named errors', () => {
  const cases: readonly [string, readonly string[], string][] = [
    ['missing shape', [], 'E_NOT_FOUND'],
    ['missing target class', [SHAPE_NODE], 'E_VALIDATION_FAILED'],
    ['literal target class', [SHAPE_NODE, `<${SHAPE}> <${SH}targetClass> "x" .`], 'E_VALIDATION_FAILED'],
    ['literal property link', [SHAPE_NODE, TARGET, `<${SHAPE}> <${SH}property> "x" .`], 'E_VALIDATION_FAILED'],
    ['missing path', [SHAPE_NODE, TARGET, LINK], 'E_VALIDATION_FAILED'],
    ['duplicate path', [SHAPE_NODE, TARGET, LINK, PS_PATH, tnode('urn:ps', `${SH}path`, 'urn:q')], 'E_VALIDATION_FAILED'],
    ['literal path', [SHAPE_NODE, TARGET, LINK, `<urn:ps> <${SH}path> "x" .`], 'E_VALIDATION_FAILED'],
    [
      'duplicate min count',
      [SHAPE_NODE, TARGET, LINK, PS_PATH, tnode('urn:ps', `${SH}minCount`, 'urn:c1'), tnode('urn:ps', `${SH}minCount`, 'urn:c2')].map((line, index) =>
        index >= 4 ? line.replace(/<urn:c\d> \.$/, `${intLit(index - 3)} .`) : line,
      ),
      'E_VALIDATION_FAILED',
    ],
    [
      'duplicate max count',
      [SHAPE_NODE, TARGET, LINK, PS_PATH, tnode('urn:ps', `${SH}maxCount`, 'urn:c1'), tnode('urn:ps', `${SH}maxCount`, 'urn:c2')].map((line, index) =>
        index >= 4 ? line.replace(/<urn:c\d> \.$/, `${intLit(index - 3)} .`) : line,
      ),
      'E_VALIDATION_FAILED',
    ],
    ['non-literal count', [SHAPE_NODE, TARGET, LINK, PS_PATH, tnode('urn:ps', `${SH}minCount`, 'urn:one')], 'E_VALIDATION_FAILED'],
    ['wrong count datatype', [SHAPE_NODE, TARGET, LINK, PS_PATH, `<urn:ps> <${SH}minCount> "1"^^<${XSD}decimal> .`], 'E_VALIDATION_FAILED'],
    ['bad count lexical', [SHAPE_NODE, TARGET, LINK, PS_PATH, `<urn:ps> <${SH}minCount> "-1"^^<${XSD}integer> .`], 'E_VALIDATION_FAILED'],
    ['min above max', [SHAPE_NODE, TARGET, LINK, PS_PATH, `<urn:ps> <${SH}minCount> ${intLit(2)} .`, `<urn:ps> <${SH}maxCount> ${intLit(1)} .`], 'E_VALIDATION_FAILED'],
    [
      'duplicate datatype',
      [SHAPE_NODE, TARGET, LINK, PS_PATH, tnode('urn:ps', `${SH}datatype`, `${XSD}string`), tnode('urn:ps', `${SH}datatype`, `${XSD}integer`)],
      'E_VALIDATION_FAILED',
    ],
    ['literal datatype', [SHAPE_NODE, TARGET, LINK, PS_PATH, `<urn:ps> <${SH}datatype> "xsd:string" .`], 'E_VALIDATION_FAILED'],
    [
      'duplicate class',
      [SHAPE_NODE, TARGET, LINK, PS_PATH, tnode('urn:ps', `${SH}class`, 'urn:A'), tnode('urn:ps', `${SH}class`, 'urn:B')],
      'E_VALIDATION_FAILED',
    ],
    ['literal class', [SHAPE_NODE, TARGET, LINK, PS_PATH, `<urn:ps> <${SH}class> "urn:A" .`], 'E_VALIDATION_FAILED'],
  ];
  for (const [label, lines, code] of cases) {
    assert.throws(
      () => shapeDocuments(lines),
      (error: unknown) => {
        const problem = error as { code: string };
        assert.equal(problem.code, code, label);
        return true;
      },
      label,
    );
  }
  const free = shapeDocuments([
    SHAPE_NODE,
    TARGET,
    LINK,
    PS_PATH,
    tnode('urn:otherShape', `${RDF}type`, `${SH}NodeShape`),
    tnode('urn:otherShape', `${SH}targetClass`, 'urn:Other'),
    tnode('urn:otherShape', `${SH}property`, 'urn:ps2'),
    tnode('urn:ps2', `${SH}path`, 'urn:p'),
  ]);
  assert.equal(free.conforms, true);
  assert.deepEqual(free.violations, []);
});

test('shape validation reports deterministic violations and deduplicates identical constraints', () => {
  const valid = shapeDocuments(PEOPLE_ONTOLOGY, [
    tnode('urn:alice', `${RDF}type`, 'urn:Person'),
    '<urn:alice> <urn:name> "Alice"^^<' + XSD + 'string> .',
    '<urn:alice> <urn:code> "A" .',
    tnode('urn:alice', 'urn:knows', 'urn:bob'),
    tnode('urn:bob', `${RDF}type`, 'urn:Person'),
    '<urn:bob> <urn:name> "Bob" .',
    '<urn:bob> <urn:code> "B" .',
  ]);
  assert.equal(valid.conforms, true);
  assert.deepEqual(valid.violations, []);

  const invalid = shapeDocuments(PEOPLE_ONTOLOGY, [
    tnode('urn:c1', `${RDF}type`, 'urn:Student'),
    tnode('urn:c2', `${RDF}type`, 'urn:Person'),
    '<urn:c2> <urn:name> "A" .',
    '<urn:c2> <urn:name> "B" .',
    '<urn:c2> <urn:knows> "lit" .',
    tnode('urn:c3', `${RDF}type`, 'urn:Person'),
    '<urn:c3> <urn:name> "A"@en .',
    tnode('urn:c3', 'urn:knows', 'urn:c4'),
    tnode('urn:c4', `${RDF}type`, 'urn:Student'),
    '<urn:c4> <urn:name> "D"^^<' + XSD + 'integer> .',
    tnode('urn:c4', 'urn:knows', 'urn:c5'),
    tnode('urn:c5', `${RDF}type`, 'urn:Robot'),
  ]);
  assert.equal(invalid.conforms, false);
  const rows = invalid.violations as unknown[];
  assert.equal(rows.length, 10);
  for (const row of invalid.violations) assert.equal(row.shapeId, 'people');
  violation(rows, { focusNode: 'urn:c1', path: 'urn:name', constraint: 'minCount', expected: 1, actual: 0 });
  violation(rows, { focusNode: 'urn:c1', path: 'urn:code', constraint: 'minCount', expected: 1, actual: 0 });
  violation(rows, { focusNode: 'urn:c2', path: 'urn:name', constraint: 'maxCount', expected: 1, actual: 2 });
  violation(rows, { focusNode: 'urn:c2', path: 'urn:knows', constraint: 'class', expected: 'urn:Person', actual: '"lit"' });
  violation(rows, { focusNode: 'urn:c2', path: 'urn:code', constraint: 'minCount', expected: 1, actual: 0 });
  violation(rows, { focusNode: 'urn:c3', path: 'urn:name', constraint: 'datatype', expected: `${XSD}string`, actual: '"A"@en' });
  violation(rows, { focusNode: 'urn:c3', path: 'urn:code', constraint: 'minCount', expected: 1, actual: 0 });
  violation(rows, { focusNode: 'urn:c4', path: 'urn:name', constraint: 'datatype', expected: `${XSD}string`, actual: `"D"^^<${XSD}integer>` });
  violation(rows, { focusNode: 'urn:c4', path: 'urn:knows', constraint: 'class', expected: 'urn:Person', actual: '<urn:c5>' });
  violation(rows, { focusNode: 'urn:c4', path: 'urn:code', constraint: 'minCount', expected: 1, actual: 0 });

  const iriValue = shapeDocuments(
    [
      SHAPE_NODE,
      TARGET,
      LINK,
      PS_PATH,
      tnode('urn:ps', `${SH}datatype`, `${XSD}string`),
    ],
    [
      tnode('urn:p1', `${RDF}type`, 'urn:Person'),
      tnode('urn:p1', 'urn:p', 'urn:iriValue'),
    ],
  );
  assert.equal(iriValue.conforms, false);
  assert.deepEqual(iriValue.violations, [
    {
      shapeId: 'people',
      focusNode: 'urn:p1',
      path: 'urn:p',
      constraint: 'datatype',
      expected: `${XSD}string`,
      actual: '<urn:iriValue>',
    },
  ]);
});

test('assess HTTP returns verdict fields, applies stored shape, enforces epoch fence and paginates violations', async () => {
  const ts = await start();
  try {
    const content = PEOPLE_ONTOLOGY.join('\n');
    const loaded = await loadOntology(ts, { ruleSetId: 'people-rs', shapeId: 'people', encodingTag: 'nt', content });
    assert.equal(loaded.closureEpoch, 1);

    const validText = [
      '<urn:alice> <' + RDF_TYPE_IRI + '> <urn:Person> .',
      '<urn:alice> <urn:name> "Alice" .',
      '<urn:alice> <urn:code> "A" .',
      '<urn:alice> <urn:knows> <urn:bob> .',
      '<urn:bob> <' + RDF_TYPE_IRI + '> <urn:Person> .',
      '<urn:bob> <urn:name> "Bob" .',
      '<urn:bob> <urn:code> "B" .',
    ].join('\n');
    const valid = resultsOf(
      await assessQuery(ts, { ruleSetId: 'people-rs', closureEpoch: 1, text: validText }),
    );
    assert.equal(valid.conforms, true);
    assert.equal(valid.ruleSetId, 'people-rs');
    assert.equal(valid.shapeId, 'people');
    assert.equal(valid.closureEpoch, 1);
    assert.equal(valid.reasoningProfile, 'owl2el');
    assert.match(String(valid.closureDigest), /^sha256:[0-9a-f]{64}$/);
    assert.deepEqual(valid.rows, []);
    assert.equal(valid.total, 0);
    assert.deepEqual(valid.operators, ['ONTOLOGY_CLOSURE', 'DISJOINT_CHECK', 'SHAPE_VALIDATE']);
    assert.ok((valid.boundary as { uncovered: string[] }).uncovered.some((item) => item.includes('DL_CLASSIFY')));

    const explicitProfile = resultsOf(
      await assessQuery(ts, { ruleSetId: 'people-rs', profile: 'rdfs', text: validText }),
    );
    assert.equal(explicitProfile.reasoningProfile, 'rdfs');
    assert.equal(explicitProfile.conforms, true);
    assert.equal(explicitProfile.shapeId, 'people');

    const minimal = await loadOntology(ts, {
      ruleSetId: 'minimal-rs',
      encodingTag: 'nt',
      content,
    });
    assert.equal(minimal.closureEpoch, 1);
    const noShape = resultsOf(
      await assessQuery(ts, {
        ruleSetId: 'minimal-rs',
        text: tnode('urn:a', `${RDF}type`, 'urn:Student'),
      }),
    );
    assert.equal(noShape.conforms, true);
    assert.equal('shapeId' in noShape, false);
    assert.deepEqual(noShape.operators, ['ONTOLOGY_CLOSURE', 'DISJOINT_CHECK']);
    const explicitShape = resultsOf(
      await assessQuery(ts, {
        ruleSetId: 'minimal-rs',
        shapeId: 'people',
        text: tnode('urn:a', `${RDF}type`, 'urn:Student'),
      }),
    );
    assert.equal(explicitShape.status, undefined);
    assert.equal(explicitShape.conforms, false);
    assert.equal(explicitShape.shapeId, 'people');
    assert.deepEqual(explicitShape.operators, ['ONTOLOGY_CLOSURE', 'DISJOINT_CHECK', 'SHAPE_VALIDATE']);

    const invalidText = [
      tnode('urn:c1', `${RDF}type`, 'urn:Student'),
      tnode('urn:c2', `${RDF}type`, 'urn:Person'),
      '<urn:c2> <urn:name> "A" .',
      '<urn:c2> <urn:name> "B" .',
      '<urn:c2> <urn:knows> "lit" .',
      tnode('urn:c3', `${RDF}type`, 'urn:Person'),
      '<urn:c3> <urn:name> "A"@en .',
      tnode('urn:c3', 'urn:knows', 'urn:c4'),
      tnode('urn:c4', `${RDF}type`, 'urn:Student'),
      '<urn:c4> <urn:name> "D"^^<' + XSD + 'integer> .',
      tnode('urn:c4', 'urn:knows', 'urn:c5'),
      tnode('urn:c5', `${RDF}type`, 'urn:Robot'),
    ].join('\n');
    const first = resultsOf(
      await assessQuery(ts, { ruleSetId: 'people-rs', text: invalidText, limit: 4 }),
    );
    assert.equal(first.conforms, false);
    assert.equal(first.total, 10);
    assert.equal(first.hasMore, true);
    assert.equal((first.rows as unknown[]).length, 4);
    assert.equal(typeof first.nextCursor, 'string');
    const seen = new Set<string>();
    for (const row of first.rows as unknown[]) seen.add(JSON.stringify(row));
    let cursor: string | null = first.nextCursor as string | null;
    while (cursor !== null) {
      const next = resultsOf(
        await assessQuery(ts, { ruleSetId: 'people-rs', text: invalidText, limit: 4, cursor }),
      );
      for (const row of next.rows as unknown[]) seen.add(JSON.stringify(row));
      cursor = next.nextCursor as string | null;
    }
    assert.equal(seen.size, 10);
    assertProblem(
      await assessQuery(ts, { ruleSetId: 'people-rs', text: invalidText, cursor: 'not-a-cursor' }),
      400,
      'E_VALIDATION_FAILED',
    );

    const stale = assertProblem(
      await assessQuery(ts, { ruleSetId: 'people-rs', closureEpoch: 99, text: validText }),
      409,
      'E_STALE_RULESET',
    );
    assert.deepEqual((stale.context as Record<string, unknown>).publishedClosureEpoch, 1);

    const inconsistent = assertProblem(
      await assessQuery(ts, {
        ruleSetId: 'people-rs',
        text: [
          tnode('urn:r1', `${RDF}type`, 'urn:Person'),
          tnode('urn:r1', `${RDF}type`, 'urn:Robot'),
        ].join('\n'),
      }),
      422,
      'ONTOLOGY_INCONSISTENT',
    );
    assert.deepEqual((inconsistent.context as Record<string, unknown>).disjointPair, ['urn:Person', 'urn:Robot']);

    await loadOntology(ts, { ruleSetId: 'people-rs', shapeId: 'people', encodingTag: 'nt', content });
    const fenced = assertProblem(
      await assessQuery(ts, { ruleSetId: 'people-rs', closureEpoch: 1, text: validText }),
      409,
      'E_STALE_RULESET',
    );
    assert.equal((fenced.context as Record<string, unknown>).publishedClosureEpoch, 2);
    const current = resultsOf(await assessQuery(ts, { ruleSetId: 'people-rs', text: validText }));
    assert.equal(current.closureEpoch, 2);
  } finally {
    await ts.close();
    rmSync(ts.dir, { recursive: true, force: true });
  }
});

test('assess HTTP validates members and refuses DL profiles by name', async () => {
  const ts = await start();
  try {
    await loadOntology(ts, {
      ruleSetId: 'rs-1',
      encodingTag: 'nt',
      content: tnode('urn:A', `${RDFS}subClassOf`, 'urn:B'),
    });
    const base: Record<string, unknown> = {
      ruleSetId: 'rs-1',
      text: tnode('urn:x', `${RDF}type`, 'urn:A'),
    };
    const rejections: readonly [Record<string, unknown>, number, string][] = [
      [{ ...base, params: { a: 1 } }, 400, 'E_VALIDATION_FAILED'],
      [{ ...base, tables: ['t'] }, 400, 'E_VALIDATION_FAILED'],
      [{ ...base, select: ['x'] }, 400, 'E_VALIDATION_FAILED'],
      [{ ...base, maxPathSteps: 10 }, 400, 'E_VALIDATION_FAILED'],
      [{ ...base, nearest: { field: 'x', vector: [1] } }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'assess', text: 'x' }, 400, 'E_VALIDATION_FAILED'],
      [{ ...base, ruleSetId: 5 }, 400, 'E_VALIDATION_FAILED'],
      [{ ...base, ruleSetId: '' }, 400, 'E_VALIDATION_FAILED'],
      [{ ...base, ruleSetId: '1bad' }, 400, 'E_VALIDATION_FAILED'],
      [{ ...base, shapeId: 5 }, 400, 'E_VALIDATION_FAILED'],
      [{ ...base, shapeId: '1bad' }, 400, 'E_VALIDATION_FAILED'],
      [{ ...base, shapeId: '' }, 400, 'E_VALIDATION_FAILED'],
      [{ ...base, closureEpoch: 0 }, 400, 'E_VALIDATION_FAILED'],
      [{ ...base, closureEpoch: -1 }, 400, 'E_VALIDATION_FAILED'],
      [{ ...base, closureEpoch: 1.5 }, 400, 'E_VALIDATION_FAILED'],
      [{ ...base, closureEpoch: '1' }, 400, 'E_VALIDATION_FAILED'],
      [{ ...base, profile: 'bogus' }, 400, 'E_VALIDATION_FAILED'],
      [{ ...base, profile: 5 }, 400, 'E_VALIDATION_FAILED'],
      [{ ...base, profile: 'owl2dl' }, 422, 'OWL_DL_FULL_REASONING_UNSUPPORTED'],
      [{ ...base, profile: 'owl2dl-frozen' }, 503, 'DL_CLASSIFICATION_PENDING'],
      [{ ...base, text: '' }, 400, 'E_VALIDATION_FAILED'],
      [{ ...base, text: 5 }, 400, 'E_VALIDATION_FAILED'],
      [{ ...base, text: '<urn:a> <urn:p> .' }, 422, 'SPARQL_PARSE_ERROR'],
      [{ ...base, ruleSetId: 'ghost' }, 404, 'E_NOT_FOUND'],
      [{ ...base, shapeId: 'ghost' }, 404, 'E_NOT_FOUND'],
      [{ ...base, manifestId: 'missing-manifest' }, 404, 'E_MANIFEST_NOT_FOUND'],
    ];
    for (const [body, status, code] of rejections) {
      assertProblem(await call(ts.base, 'POST', '/queries', { lang: 'assess', ...body }), status, code);
    }
    const success = resultsOf(
      await call(ts.base, 'POST', '/queries', { lang: 'assess', ...base, text: undefined, profile: 'rdfs' }),
    );
    assert.equal(success.conforms, true);
    assert.equal(success.reasoningProfile, 'rdfs');
    assert.equal(success.total, 0);
  } finally {
    await ts.close();
    rmSync(ts.dir, { recursive: true, force: true });
  }
});

test('assess is tenant-isolated, read-only and survives restart with the same closure digest', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-assess-restart-'));
  const first = await start(dir);
  let digest: unknown;
  try {
    const content = PEOPLE_ONTOLOGY.join('\n');
    const outcome = first.server.engine.createJob(
      { kind: 'ONTOLOGY_LOAD', ruleSetId: 'tenant-rs', shapeId: 'people', encodingTag: 'nt', content },
      'other',
    );
    assert.equal(outcome.result.job.state, 'SUCCEEDED');
    assertProblem(
      await assessQuery(first, { ruleSetId: 'tenant-rs', text: tnode('urn:a', `${RDF}type`, 'urn:Person') }),
      404,
      'E_NOT_FOUND',
    );
    const other = first.server.engine.query(
      { lang: 'assess', ruleSetId: 'tenant-rs', text: tnode('urn:a', `${RDF}type`, 'urn:Person') },
      'other',
    );
    assert.equal(other.results.conforms, false);
    assert.equal(other.results.shapeId, 'people');
    digest = other.results.closureDigest;
    const beforeLsn = first.server.engine.lsn;
    const outcomeAfter = first.server.engine.query(
      { lang: 'assess', ruleSetId: 'tenant-rs', text: tnode('urn:a', `${RDF}type`, 'urn:Person') },
      'other',
    );
    assert.equal(outcomeAfter.applied, beforeLsn);
    assert.equal(outcomeAfter.results.closureDigest, digest);
  } finally {
    await first.close();
  }
  const reopened = await start(dir);
  try {
    const after = reopened.server.engine.query(
      { lang: 'assess', ruleSetId: 'tenant-rs', text: tnode('urn:a', `${RDF}type`, 'urn:Person') },
      'other',
    );
    assert.equal(after.results.closureDigest, digest);
  } finally {
    await reopened.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

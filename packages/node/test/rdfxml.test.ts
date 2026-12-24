import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRdfXml, serializeTriple } from '../src/ontology/index.ts';

const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const EX = 'http://example.org/';
const XSD = 'http://www.w3.org/2001/XMLSchema#';

function terms(doc: string, base: string | null = null): string[] {
  return parseRdfXml(doc, base).map((triple) => serializeTriple(triple).join(' '));
}

function parseError(doc: string, expected: string, base: string | null = null): void {
  assert.throws(() => parseRdfXml(doc, base), (error: unknown) => {
    const coded = error as Error & { code?: string; context?: Record<string, unknown> };
    assert.equal(coded.code, 'SPARQL_PARSE_ERROR');
    assert.equal(coded.context?.expected, expected);
    return true;
  });
}

test('RDF/XML parses descriptions, typed literals, resources, xml:base and relative IRIs', () => {
  const doc = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<!-- outer comment --><rdf:RDF xmlns:rdf="${RDF}" xmlns:ex="${EX}" xml:base="http://base.example/dir/doc.rdf">`,
    '  <rdf:Description rdf:about="thing">',
    '    <ex:name>Alan</ex:name>',
    `    <ex:code rdf:datatype="${XSD}integer">7</ex:code>`,
    '    <ex:link rdf:resource="../other"/>',
    '    <ex:self rdf:resource=""/>',
    '  </rdf:Description>',
    '</rdf:RDF>',
  ].join('\n');
  assert.deepEqual(terms(doc), [
    '<http://base.example/dir/thing> <http://example.org/code> "7"^^<http://www.w3.org/2001/XMLSchema#integer>',
    '<http://base.example/dir/thing> <http://example.org/link> <http://base.example/other>',
    '<http://base.example/dir/thing> <http://example.org/name> "Alan"',
    '<http://base.example/dir/thing> <http://example.org/self> <http://base.example/dir/doc.rdf>',
  ]);

  const relativeBase = parseRdfXml(
    `<rdf:RDF xmlns:rdf="${RDF}" xmlns:ex="${EX}"><rdf:Description rdf:about="a"><ex:p rdf:resource=""/></rdf:Description></rdf:RDF>`,
    'dir/doc.rdf',
  );
  assert.deepEqual(serializeTriple(relativeBase[0]!).slice(0, 1), ['<dir/a>']);
  assert.equal(serializeTriple(relativeBase[0]!)[2], '<dir/doc.rdf>');
  const resolvedAbsolute = parseRdfXml(
    `<rdf:RDF xmlns:rdf="${RDF}" xmlns:ex="${EX}"><rdf:Description rdf:about="a"><ex:p rdf:resource="//other.example/x"/></rdf:Description></rdf:RDF>`,
    'dir/doc.rdf',
  );
  assert.equal(serializeTriple(resolvedAbsolute[0]!)[2], '<http://other.example/x>');
  const noBase = parseRdfXml(
    `<rdf:RDF xmlns:rdf="${RDF}" xmlns:ex="${EX}"><rdf:Description rdf:about="a"><ex:p rdf:resource="rel"/></rdf:Description></rdf:RDF>`,
  );
  assert.equal(serializeTriple(noBase[0]!)[2], '<rel>');
});

test('RDF/XML keeps absolute IRIs verbatim, supports typed nodes, property attributes and language scopes', () => {
  const doc = [
    `<ex:Person xmlns:ex="${EX}" xmlns:rdf="${RDF}" rdf:about="http://www.example.orgperson"`,
    '  ex:name="Bob" xml:lang="en">',
    '  <ex:label>Bob</ex:label>',
    '  <ex:local xml:lang="">Bop</ex:local>',
    '  <ex:nested xml:lang="fr" rdf:parseType="Resource"><ex:kind>ami</ex:kind></ex:nested>',
    '</ex:Person>',
  ].join('\n');
  const triples = parseRdfXml(doc);
  const serialized = triples.map((triple) => serializeTriple(triple).join(' '));
  assert.ok(
    serialized.includes('<http://www.example.orgperson> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://example.org/Person>'),
  );
  assert.ok(serialized.includes('<http://www.example.orgperson> <http://example.org/name> "Bob"@en'));
  assert.ok(serialized.includes('<http://www.example.orgperson> <http://example.org/label> "Bob"@en'));
  assert.ok(serialized.includes('<http://www.example.orgperson> <http://example.org/local> "Bop"'));
  const nested = triples.find((triple) => triple.predicate === `${EX}nested`)!;
  assert.equal(nested.object.kind, 'bnode');
  const kind = triples.find((triple) => triple.predicate === `${EX}kind`)!;
  assert.equal(kind.object.kind, 'literal');
  assert.equal(kind.object.language, 'fr');
  assert.equal(kind.object.value, 'ami');

  const singleRoot = parseRdfXml(
    `<ex:Thing xmlns:ex="${EX}" rdf:about="urn:x"><ex:p>v</ex:p></ex:Thing>`,
  );
  assert.equal(singleRoot.length, 2);
});

test('RDF/XML expands node identifiers, parseType Resource and Collection lists and nested nodes', () => {
  const doc = [
    `<rdf:RDF xmlns:rdf="${RDF}" xmlns:ex="${EX}">`,
    '  <rdf:Description rdf:nodeID="b0"><ex:next rdf:nodeID="b0"/></rdf:Description>',
    '  <ex:Thing rdf:ID="thing">',
    '    <ex:items rdf:parseType="Collection">',
    '      <ex:Item ex:name="a"/>',
    '      <ex:Item ex:name="b"/>',
    '    </ex:items>',
    '    <ex:none rdf:parseType="Collection"/>',
    '    <ex:box rdf:parseType="Resource"><ex:v>1</ex:v></ex:box>',
    '    <ex:nested><ex:Child ex:k="v"/></ex:nested>',
    '    <ex:lit>a<![CDATA[<x> & y]]>b</ex:lit>',
    '    <ex:empty/>',
    '  </ex:Thing>',
    '</rdf:RDF>',
  ].join('\n');
  const triples = parseRdfXml(doc);
  const find = (predicate: string) => triples.filter((triple) => triple.predicate === predicate);
  assert.deepEqual(
    find(`${EX}next`).map((triple) => serializeTriple(triple)),
    [['_:b0', `<${EX}next>`, '_:b0']],
  );
  const items = find(`${EX}items`)[0]!;
  assert.equal(items.object.kind, 'bnode');
  const label = items.object.kind === 'bnode' ? items.object.label : '';
  assert.notEqual(label, 'b0');
  assert.equal(find(`${RDF}type`).filter((triple) => serializeTriple(triple)[2] === `<${EX}Item>`).length, 2);
  assert.equal(find(`${RDF}first`).length, 2);
  assert.equal(find(`${RDF}rest`).length, 2);
  const nil = find(`${EX}none`)[0]!;
  assert.deepEqual(serializeTriple(nil)[2], `<${RDF}nil>`);
  const box = find(`${EX}box`)[0]!;
  assert.equal(box.object.kind, 'bnode');
  const v = find(`${EX}v`)[0]!;
  assert.equal((v.object as { value: string }).value, '1');
  assert.ok(find(`${EX}k`)[0]!.object.kind === 'literal');
  assert.equal((find(`${EX}k`)[0]!.object as { value: string }).value, 'v');
  const lit = find(`${EX}lit`)[0]!;
  assert.equal(lit.object.kind, 'literal');
  assert.equal((lit.object as { value: string }).value, 'a<x> & yb');
  const empty = find(`${EX}empty`)[0]!;
  assert.equal(empty.object.kind, 'literal');
  assert.equal((empty.object as { value: string }).value, '');
  const subjectLabels = triples
    .filter((triple) => triple.subject.kind === 'bnode')
    .map((triple) => (triple.subject as { label: string }).label);
  assert.ok(new Set(subjectLabels).size > 1);
});

test('RDF/XML decodes every XML entity and honours default namespaces and CDATA text', () => {
  const doc = [
    '<?prolog data?>',
    `<RDF xmlns="${RDF}" xmlns:ex="${EX}">`,
    '  <Description rdf:ID="thing">',
    '    <ex:text>&amp;&lt;&gt;&quot;&apos;&#65;&#x42;</ex:text>',
    '    <!-- inner comment -->',
    '    <ex:cdata><![CDATA[raw <text>]]><?inner pi?></ex:cdata>',
    '  </Description>',
    '</RDF>',
  ].join('\n');
  const triples = parseRdfXml(doc, 'http://base.example/doc.rdf');
  const text = triples.find((triple) => triple.predicate === `${EX}text`)!;
  assert.equal((text.object as { value: string }).value, `&<>"'AB`);
  assert.deepEqual(serializeTriple(text).slice(0, 2), [
    '<http://base.example/doc.rdf#thing>',
    `<${EX}text>`,
  ]);
  const cdata = triples.find((triple) => triple.predicate === `${EX}cdata`)!;
  assert.equal((cdata.object as { value: string }).value, 'raw <text>');
});

test('RDF/XML refuses malformed documents and unsupported constructs by name', () => {
  parseError('', 'root element');
  parseError('text', 'root element');
  parseError('<!-- unterminated', 'closing comment delimiter');
  parseError('<?pi unterminated', 'closing processing instruction');
  parseError('<1bad/>', 'XML name');
  parseError('<a ', 'element tag end');
  parseError('<a b/>', 'attribute equals sign');
  parseError('<a b=unquoted/>', 'quoted attribute value');
  parseError('<a b="unterminated/>', 'closing attribute quote');
  parseError('<a b="x<y"/>', 'attribute value without <');
  parseError('<a b="1" b="2"/>', 'unique attribute names');
  parseError('<a>', 'closing tag for a');
  parseError('<a>text', 'closing tag for a');
  parseError('<a></b>', 'closing tag for a');
  parseError('<a></a x>', 'closing tag end');
  parseError('<a><![CDATA[x</a>', 'closing CDATA delimiter');
  parseError('<a>&bogus;</a>', 'valid entity reference for &bogus;');
  parseError('<a>&#x;</a>', 'valid entity reference for &#x;');
  parseError('<a>&#xD800;</a>', 'valid entity reference for &#xD800;');
  parseError('<a>&#x110000;</a>', 'valid entity reference for &#x110000;');
  parseError('<root/>', 'namespaced element name for root');
  parseError('<p:a/>', 'declared namespace prefix for p');
  parseError(`<rdf:RDF xmlns:rdf="${RDF}" foo="1"/>`, 'namespaced attribute name for foo');
  parseError(`<rdf:Description xmlns:rdf="${RDF}" z:a="1"/>`, 'declared namespace prefix for z');
  parseError(`<rdf:Description xmlns:rdf="${RDF}" xml:space="preserve"/>`, 'supported xml attribute, found space');
  parseError(`<rdf:Description xmlns:rdf="${RDF}" rdf:bagID="x"/>`, 'supported rdf attribute, found rdf:bagID');
  parseError(
    `<rdf:Description xmlns:rdf="${RDF}" xmlns:ex="${EX}" rdf:about="urn:x"><ex:p rdf:about="urn:y"/></rdf:Description>`,
    'supported rdf attribute, found rdf:about',
  );
  parseError(`<rdf:RDF xmlns:rdf="${RDF}" xmlns:ex="${EX}" ex:p="v"/>`, 'supported rdf:RDF attribute, found p');
  parseError(`<rdf:RDF xmlns:rdf="${RDF}" rdf:about="urn:x"/>`, 'supported rdf attribute, found rdf:about');
  parseError(
    `<rdf:Description xmlns:rdf="${RDF}" xmlns:ex="${EX}"><ex:p ex:q="v"/></rdf:Description>`,
    'supported property element attributes',
  );
  parseError(
    `<rdf:Description xmlns:rdf="${RDF}" xmlns:ex="${EX}"><ex:p rdf:parseType="Resource" rdf:resource="urn:x"/></rdf:Description>`,
    'exclusive rdf:parseType',
  );
  parseError(
    `<rdf:Description xmlns:rdf="${RDF}" xmlns:ex="${EX}"><ex:p rdf:parseType="Other"/></rdf:Description>`,
    'supported rdf:parseType value',
  );
  parseError(
    `<rdf:Description xmlns:rdf="${RDF}" xmlns:ex="${EX}"><ex:p rdf:resource="urn:x"><ex:q>v</ex:q></ex:p></rdf:Description>`,
    'resource property element without child elements',
  );
  parseError(
    `<rdf:Description xmlns:rdf="${RDF}" xmlns:ex="${EX}"><ex:p rdf:nodeID="n1"><ex:q>v</ex:q></ex:p></rdf:Description>`,
    'resource property element without child elements',
  );
  parseError(
    `<rdf:Description xmlns:rdf="${RDF}" xmlns:ex="${EX}"><ex:p rdf:datatype="urn:d"><ex:q/></ex:p></rdf:Description>`,
    'typed literal text',
  );
  parseError(
    `<rdf:Description xmlns:rdf="${RDF}" xmlns:ex="${EX}"><ex:p><ex:a/><ex:b/></ex:p></rdf:Description>`,
    'single nested node element',
  );
  parseError(
    `<rdf:Description xmlns:rdf="${RDF}" xmlns:ex="${EX}" rdf:about="urn:x"><ex:p>text<ex:q>v</ex:q></ex:p></rdf:Description>`,
    'single nested node element',
  );
  parseError(
    `<rdf:Description xmlns:rdf="${RDF}" rdf:about="urn:x" rdf:nodeID="n1"/>`,
    'single node subject attribute',
  );
  parseError(`<rdf:Description xmlns:rdf="${RDF}" rdf:nodeID="1bad"/>`, 'blank node identifier');
  parseError(`<rdf:Description xmlns:rdf="${RDF}" rdf:about="http://[bad"/>`, 'valid IRI');
  parseError(`<rdf:Description xmlns:rdf="${RDF}" rdf:about="x"/>`, 'valid IRI', 'http://[bad');
  parseError(`<rdf:RDF xmlns:rdf="${RDF}">text</rdf:RDF>`, 'node element');
  parseError(
    `<rdf:Description xmlns:rdf="${RDF}">text</rdf:Description>`,
    'property element',
  );
  parseError(`<rdf:RDF xmlns:rdf="${RDF}"></rdf:RDF>tail`, 'end of document');
  parseError(`<rdf:RDF xmlns:rdf="${RDF}">`, 'closing tag for rdf:RDF');
  assert.throws(
    () =>
      parseRdfXml(
        `<rdf:Description xmlns:rdf="${RDF}" xmlns:ex="${EX}"><ex:p rdf:parseType="Literal"><b>x</b></ex:p></rdf:Description>`,
      ),
    (error: unknown) => {
      const coded = error as Error & { code?: string; context?: Record<string, unknown> };
      assert.equal(coded.code, 'E_SEMANTIC_UNSUPPORTED');
      assert.deepEqual(coded.context, { feature: 'RDF_XML_LITERAL' });
      return true;
    },
  );
});

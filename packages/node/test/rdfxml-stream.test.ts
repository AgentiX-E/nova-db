import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NovaError } from '../src/errors.ts';
import {
  RdfXmlStreamParser,
  parseRdfXml,
  serializeTriple,
} from '../src/ontology/index.ts';

const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const EX = 'http://example.org/';
const XSD = 'http://www.w3.org/2001/XMLSchema#';

function chunkPatterns(text: string): readonly (readonly string[])[] {
  const patterns: string[][] = [];
  for (let index = 1; index < text.length; index += 1) {
    patterns.push([text.slice(0, index), text.slice(index)]);
  }
  patterns.push(Array.from(text));
  const sizes = [1, 2, 3, 5, 7, 11];
  const pieces: string[] = [];
  let offset = 0;
  let piece = 0;
  while (offset < text.length) {
    const size = sizes[piece % sizes.length]!;
    pieces.push(text.slice(offset, offset + size));
    offset += size;
    piece += 1;
  }
  patterns.push(pieces);
  patterns.push(['', ...pieces, '']);
  return patterns;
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

function parseStream(pieces: readonly string[], base: string | null = null): unknown {
  const parser = new RdfXmlStreamParser(base);
  for (const piece of pieces) parser.push(piece);
  return parser.finish();
}

function assertEquivalent(doc: string, base: string | null = null): void {
  const expected = parseRdfXml(doc, base);
  for (const pieces of chunkPatterns(doc)) {
    assert.deepEqual(parseStream(pieces, base), expected, `chunks ${pieces.length}`);
  }
}

function assertErrorMatches(doc: string, base: string | null = null): void {
  const expected = captureError(() => parseRdfXml(doc, base));
  for (const pieces of [Array.from(doc), [doc]]) {
    const actual = captureError(() => parseStream(pieces, base));
    assert.equal(actual.code, expected.code, doc);
    const expectedContext = expected.context as
      | { expected?: string; feature?: string }
      | undefined;
    const actualContext = actual.context as
      | { expected?: string; feature?: string }
      | undefined;
    assert.equal(actualContext?.expected, expectedContext?.expected, doc);
    assert.equal(actualContext?.feature, expectedContext?.feature, doc);
  }
}

const FULL_DOC = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<!-- leading comment -->',
  `<?prolog data?><rdf:RDF xmlns:rdf="${RDF}" xmlns:ex="${EX}"`,
  '  xml:base="http://base.example/dir/doc.rdf">',
  '  <rdf:Description rdf:about="thing" ex:name="Bob" xml:lang="en">',
  '    <ex:name>Alan</ex:name>',
  `    <ex:code rdf:datatype="${XSD}integer">7</ex:code>`,
  '    <ex:link rdf:resource="../other"/>',
  '    <ex:self rdf:resource=""/>',
  '    <ex:text>&amp;&lt;&gt;&quot;&apos;&#65;&#x42;</ex:text>',
  '    <!-- inner comment -->',
  '    <ex:cdata><![CDATA[raw <text>]]><?inner pi?></ex:cdata>',
  '    <ex:empty/>',
  '    <ex:space> </ex:space>',
  '  </rdf:Description>',
  '</rdf:RDF>',
  '<!-- trailing comment -->',
  '<?after data?>',
  '  ',
].join('\n');

const COLLECTION_DOC = [
  `<rdf:RDF xmlns:rdf="${RDF}" xmlns:ex="${EX}">`,
  '  <rdf:Description rdf:nodeID="b0"><ex:next rdf:nodeID="b0"/></rdf:Description>',
  '  <ex:Thing rdf:ID="thing">',
  '    <ex:items rdf:parseType="Collection">',
  '      <ex:Item ex:name="a"/>',
  '      <ex:Item ex:name="b"><ex:inner>v</ex:inner></ex:Item>',
  '    </ex:items>',
  '    <ex:none rdf:parseType="Collection"/>',
  '    <ex:wsResource rdf:resource="urn:x">  </ex:wsResource>',
  '    <ex:wsNode rdf:nodeID="n1">\n</ex:wsNode>',
  '    <ex:box rdf:parseType="Resource">',
  '      <ex:v>1</ex:v>',
  '      <ex:w rdf:resource="urn:w"/>',
  '    </ex:box>',
  '    <ex:emptyBox rdf:parseType="Resource"/>',
  '    <ex:nested><ex:Child ex:k="v"/></ex:nested>',
  '    <ex:lit>a<![CDATA[<x> & y]]>b</ex:lit>',
  '    <ex:spaced>',
  '      <ex:only/>',
  '    </ex:spaced>',
  '  </ex:Thing>',
  '</rdf:RDF>',
].join('\n');

const ROOT_NODE_DOC = [
  `<ex:Person xmlns:ex="${EX}" xmlns:rdf="${RDF}" rdf:about="http://www.example.orgperson"`,
  '  ex:name="Bob" xml:lang="en">',
  '  <ex:label>Bob</ex:label>',
  '  <ex:local xml:lang="">Bop</ex:local>',
  '  <ex:nested xml:lang="fr" rdf:parseType="Resource"><ex:kind>ami</ex:kind></ex:nested>',
  '</ex:Person>',
].join('\n');

const DEFAULT_NS_DOC = [
  `<?prolog data?><RDF xmlns="${RDF}" xmlns:ex="${EX}">`,
  '  <Description rdf:ID="thing">',
  '    <ex:text>&amp;&lt;&gt;&quot;&apos;&#65;&#x42;</ex:text>',
  '    <!-- inner comment -->',
  '    <ex:cdata><![CDATA[raw <text>]]><?inner pi?></ex:cdata>',
  '  </Description>',
  '</RDF>',
].join('\n');

test('streaming RDF/XML matches whole-document parsing for every split point', () => {
  assertEquivalent(FULL_DOC);
  assertEquivalent(COLLECTION_DOC);
  assertEquivalent(ROOT_NODE_DOC);
  assertEquivalent(DEFAULT_NS_DOC, 'http://base.example/doc.rdf');
  assertEquivalent(`<rdf:RDF xmlns:rdf="${RDF}"/>`);
  assertEquivalent(`<rdf:RDF xmlns:rdf="${RDF}">   <!-- c --><?pi?> </rdf:RDF>`);
  assertEquivalent(
    `<rdf:RDF xmlns:rdf="${RDF}" xmlns:ex="${EX}"><rdf:Description rdf:about="a"><ex:p rdf:resource=""/></rdf:Description></rdf:RDF>`,
    'dir/doc.rdf',
  );
  assertEquivalent(
    `<rdf:RDF xmlns:rdf="${RDF}" xmlns:ex="${EX}"><rdf:Description rdf:about="a"><ex:p rdf:resource="//other.example/x"/></rdf:Description></rdf:RDF>`,
    'dir/doc.rdf',
  );
  assertEquivalent(
    `<rdf:RDF xmlns:rdf="${RDF}" xmlns:ex="${EX}"><rdf:Description rdf:about="a"><ex:p rdf:resource="rel"/></rdf:Description></rdf:RDF>`,
  );
  assertEquivalent(
    `<rdf:RDF xmlns:rdf="${RDF}" xmlns:ex="${EX}" xml:base="http://base.example/dir/doc.rdf"><rdf:Description rdf:about="thing"><ex:p>v</ex:p></rdf:Description></rdf:RDF>`,
  );
  const serialized = parseRdfXml(FULL_DOC).map((triple) => serializeTriple(triple).join(' '));
  assert.ok(serialized.includes('<http://base.example/dir/thing> <http://example.org/name> "Alan"@en'));
});

test('streaming RDF/XML reports every malformed construct like the whole parser', () => {
  const docs = [
    '',
    '   ',
    'text',
    'text<x/>',
    '<!-- c -->',
    '<?pi?>',
    '<!-- unterminated',
    '<?pi unterminated',
    '<1bad/>',
    '<',
    '<a',
    '<a ',
    '<a b/>',
    '<a b=unquoted/>',
    '<a b="unterminated/>',
    '<a b="x<y"/>',
    '<a b="1" b="2"/>',
    '<root/>',
    '<p:a/>',
    `<rdf:RDF xmlns:rdf="${RDF}" foo="1"/>`,
    `<rdf:Description xmlns:rdf="${RDF}" z:a="1"/>`,
    `<rdf:Description xmlns:rdf="${RDF}" xml:space="preserve"/>`,
    `<rdf:Description xmlns:rdf="${RDF}" rdf:bagID="x"/>`,
    `<rdf:Description xmlns:rdf="${RDF}" xmlns:ex="${EX}" rdf:about="urn:x"><ex:p rdf:about="urn:y"/></rdf:Description>`,
    `<rdf:RDF xmlns:rdf="${RDF}" xmlns:ex="${EX}" ex:p="v"/>`,
    `<rdf:RDF xmlns:rdf="${RDF}" rdf:about="urn:x"/>`,
    `<rdf:Description xmlns:rdf="${RDF}" xmlns:ex="${EX}"><ex:p ex:q="v"/></rdf:Description>`,
    `<rdf:Description xmlns:rdf="${RDF}" xmlns:ex="${EX}" rdf:about="urn:x" rdf:ID="i"/>`,
    `<rdf:Description xmlns:rdf="${RDF}" rdf:nodeID="1bad"/>`,
    `<rdf:Description xmlns:rdf="${RDF}" rdf:about="http://["/>`,
    `<rdf:Description xmlns:rdf="${RDF}" xmlns:ex="${EX}"><ex:p rdf:parseType="Resource" rdf:resource="urn:x"/></rdf:Description>`,
    `<rdf:Description xmlns:rdf="${RDF}" xmlns:ex="${EX}"><ex:p rdf:parseType="Other"/></rdf:Description>`,
    `<rdf:Description xmlns:rdf="${RDF}" xmlns:ex="${EX}"><ex:p rdf:parseType="Literal"><b>x</b></ex:p></rdf:Description>`,
    `<rdf:Description xmlns:rdf="${RDF}" xmlns:ex="${EX}"><ex:p rdf:resource="urn:x"><ex:q>v</ex:q></ex:p></rdf:Description>`,
    `<rdf:Description xmlns:rdf="${RDF}" xmlns:ex="${EX}"><ex:p rdf:nodeID="n1"><ex:q>v</ex:q></ex:p></rdf:Description>`,
    `<rdf:Description xmlns:rdf="${RDF}" xmlns:ex="${EX}"><ex:p rdf:resource="urn:x">v</ex:p></rdf:Description>`,
    `<rdf:Description xmlns:rdf="${RDF}" xmlns:ex="${EX}"><ex:p rdf:datatype="urn:d"><ex:q/></ex:p></rdf:Description>`,
    `<rdf:Description xmlns:rdf="${RDF}" xmlns:ex="${EX}"><ex:p>text<ex:q>v</ex:q></ex:p></rdf:Description>`,
    `<rdf:Description xmlns:rdf="${RDF}" xmlns:ex="${EX}"><ex:p><ex:a/><ex:b/></ex:p></rdf:Description>`,
    `<rdf:Description xmlns:rdf="${RDF}" xmlns:ex="${EX}"><ex:p><ex:a/>text</ex:p></rdf:Description>`,
    `<rdf:RDF xmlns:rdf="${RDF}" xmlns:ex="${EX}">text<rdf:Description rdf:about="urn:x"/></rdf:RDF>`,
    `<rdf:RDF xmlns:rdf="${RDF}" xmlns:ex="${EX}"><rdf:Description rdf:about="urn:x">text</rdf:Description></rdf:RDF>`,
    `<rdf:RDF xmlns:rdf="${RDF}" xmlns:ex="${EX}"><rdf:Description rdf:about="urn:x"><ex:p rdf:parseType="Resource">text</ex:p></rdf:Description></rdf:RDF>`,
    `<rdf:RDF xmlns:rdf="${RDF}" xmlns:ex="${EX}"><rdf:Description rdf:about="urn:x"><ex:p rdf:parseType="Collection">text</ex:p></rdf:Description></rdf:RDF>`,
    `<rdf:RDF xmlns:rdf="${RDF}" xmlns:ex="${EX}"><rdf:Description rdf:about="urn:x"><ex:p>v</ex:p></rdf:Description></rdf:RDF><x/>`,
    `<rdf:RDF xmlns:rdf="${RDF}" xmlns:ex="${EX}"><rdf:Description rdf:about="urn:x"><ex:p>v</ex:p></rdf:Description></rdf:RDF>text`,
    `<rdf:RDF xmlns:rdf="${RDF}" xmlns:ex="${EX}"><rdf:Description rdf:about="urn:x"><ex:p>v</ex:p></rdf:Description></rdf:RDF>text<!-- c -->`,
    `<rdf:RDF xmlns:rdf="${RDF}" xmlns:ex="${EX}"><rdf:Description rdf:about="urn:x"><ex:p>v</ex:p></rdf:Description></rdf:RDF></x>`,
    `<rdf:RDF xmlns:rdf="${RDF}" xmlns:ex="${EX}"><rdf:Description rdf:about="urn:x"><ex:p>v</ex:p></rdf:Description></rdf:RDF><![CDATA[x]]>`,
    `</x>`,
    `<![CDATA[x]]>`,
    `<rdf:RDF xmlns:rdf="${RDF}"><!-- x`,
    `<rdf:RDF xmlns:rdf="${RDF}"><?pi x`,
    `<rdf:RDF xmlns:rdf="${RDF}"><![CDATA[x`,
    `<rdf:RDF xmlns:rdf="${RDF}"><rdf:Description rdf:about="urn:x"></rdf:Description`,
    `<rdf:RDF xmlns:rdf="${RDF}"></wrong`,
    `<rdf:RDF xmlns:rdf="${RDF}"><rdf:Description rdf:about="urn:x"`,
    `<rdf:RDF xmlns:rdf="${RDF}">`,
    `<rdf:RDF xmlns:rdf="${RDF}"><rdf:Description rdf:about="urn:x"></rdf:Description>`,
    `<rdf:RDF xmlns:rdf="${RDF}" xmlns:ex="${EX}"><rdf:Description rdf:about="urn:x"><ex:p>&bogus;</ex:p></rdf:Description></rdf:RDF>`,
    `<rdf:RDF xmlns:rdf="${RDF}" xmlns:ex="${EX}"><rdf:Description rdf:about="urn:x"><ex:p>a<![CDATA[x</ex:p></rdf:Description></rdf:RDF>`,
  ];
  for (const doc of docs) assertErrorMatches(doc);
});

test('streaming RDF/XML rejects errors during push before the document ends', () => {
  const prefix =
    `<rdf:RDF xmlns:rdf="${RDF}" xmlns:ex="${EX}">` +
    '<rdf:Description rdf:about="urn:x">';
  const literal = createParser();
  literal.push(prefix);
  const literalError = captureError(() =>
    literal.push('<ex:p rdf:parseType="Literal">x</ex:p>'),
  );
  assert.equal(literalError.code, 'E_SEMANTIC_UNSUPPORTED');
  assert.deepEqual(literalError.context, { feature: 'RDF_XML_LITERAL' });

  const entity = createParser();
  entity.push(prefix);
  const entityError = captureError(() => entity.push('<ex:p>&bogus;</ex:p>'));
  assert.equal(entityError.code, 'SPARQL_PARSE_ERROR');
  assert.equal(
    (entityError.context as { expected?: string }).expected,
    'valid entity reference for &bogus;',
  );

  const badge = createParser();
  badge.push(prefix);
  const badgeError = captureError(() => badge.push('<ex:p ex:q="v"/>'));
  assert.equal(
    (badgeError.context as { expected?: string }).expected,
    'supported property element attributes',
  );

  const closing = createParser();
  closing.push(prefix);
  const closingError = captureError(() => closing.push('</wrong>'));
  assert.equal(
    (closingError.context as { expected?: string }).expected,
    'closing tag for rdf:Description',
  );

  const literalAttribute = createParser();
  literalAttribute.push(prefix);
  const attributeError = captureError(() =>
    literalAttribute.push('<ex:p ex:q="v"/>'),
  );
  assert.equal(attributeError.code, 'SPARQL_PARSE_ERROR');
  assert.equal(attributeError.status, 422);
});

function createParser(): RdfXmlStreamParser {
  return new RdfXmlStreamParser();
}

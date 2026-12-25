import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import process from 'node:process';
import { parseNTriples, parseTurtle, parseTrig, parseRdfXml, evaluateSparql, evaluateOwlDirectQuery, collectSparqlServices, serviceSliceKey, termToJson, numericValue, evaluateAssessment, applySparqlUpdate, collectSparqlUpdateLoads } from '../packages/node/src/ontology/index.ts';

const XSD = 'http://www.w3.org/2001/XMLSchema#';

function walk(dir, predicate, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, predicate, out);
    else if (predicate(name)) out.push(full);
  }
  return out;
}

function decodeXml(text) {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replaceAll('&amp;', '&');
}

function parseXmlResults(text) {
  if (/<boolean>\s*(true|false)\s*<\/boolean>/.test(text)) {
    return { boolean: /<boolean>\s*true\s*<\/boolean>/.test(text), vars: [], rows: [] };
  }
  const vars = [...text.matchAll(/<variable\s+name="([^"]+)"/g)].map((match) => match[1]);
  const rows = [];
  for (const result of text.matchAll(/<result>([\s\S]*?)<\/result>/g)) {
    const binding = {};
    for (const match of result[1].matchAll(/<binding\s+name="([^"]+)">([\s\S]*?)<\/binding>/g)) {
      const name = match[1];
      const body = match[2].trim();
      const uri = /^<uri>([\s\S]*?)<\/uri>$/.exec(body);
      if (uri) {
        binding[name] = { type: 'uri', value: decodeXml(uri[1]) };
        continue;
      }
      const bnode = /^<bnode>([\s\S]*?)<\/bnode>$/.exec(body);
      if (bnode) {
        binding[name] = { type: 'bnode', value: decodeXml(bnode[1]) };
        continue;
      }
      const literal = /^<literal([^>]*)>([\s\S]*?)<\/literal>$/.exec(body);
      if (literal) {
        const attributes = literal[1];
        const datatype = /datatype="([^"]*)"/.exec(attributes);
        const lang = /(?:xml:lang|lang)="([^"]*)"/.exec(attributes);
        binding[name] = {
          type: 'literal',
          value: decodeXml(literal[2]),
          ...(datatype === null ? {} : { datatype: decodeXml(datatype[1]) }),
          ...(lang === null ? {} : { language: decodeXml(lang[1]) }),
        };
        continue;
      }
      throw new Error(`unsupported XML result binding: ${body.slice(0, 80)}`);
    }
    rows.push(binding);
  }
  return { vars, rows };
}

function parseJsonResults(text) {
  const data = JSON.parse(text);
  if (typeof data.boolean === 'boolean') return { boolean: data.boolean, vars: [], rows: [] };
  const vars = data.head?.vars ?? [];
  const rows = (data.results?.bindings ?? []).map((binding) => {
    const mapped = {};
    for (const [name, term] of Object.entries(binding)) {
      if (term.type === 'uri') mapped[name] = { type: 'uri', value: term.value };
      else if (term.type === 'bnode') mapped[name] = { type: 'bnode', value: term.value };
      else {
        mapped[name] = {
          type: 'literal',
          value: term.value,
          ...(term.datatype === undefined ? {} : { datatype: term.datatype }),
          ...(term['xml:lang'] === undefined ? {} : { language: term['xml:lang'] }),
        };
      }
    }
    return mapped;
  });
  return { vars, rows };
}

function unescapeTsv(text) {
  return text.replace(/\\(.)/g, (match, ch) => {
    if (ch === 't') return '\t';
    if (ch === 'n') return '\n';
    if (ch === 'r') return '\r';
    if (ch === 'b') return '\b';
    if (ch === 'f') return '\f';
    if (ch === '\\' || ch === '"' || ch === "'") return ch;
    return match;
  });
}

function parseTsvTerm(raw) {
  if (raw.startsWith('<') && raw.endsWith('>') && raw.length >= 2) {
    return { type: 'uri', value: raw.slice(1, -1) };
  }
  if (raw.startsWith('_:')) return { type: 'bnode', value: raw.slice(2) };
  if (raw.startsWith('"')) {
    let end = -1;
    for (let index = 1; index < raw.length; index += 1) {
      const ch = raw[index];
      if (ch === '\\') {
        index += 1;
        continue;
      }
      if (ch === '"') {
        end = index;
        break;
      }
    }
    if (end < 0) throw new Error(`unterminated TSV literal: ${raw}`);
    const value = unescapeTsv(raw.slice(1, end));
    const suffix = raw.slice(end + 1);
    if (suffix === '') return { type: 'literal', value };
    if (suffix.startsWith('@')) return { type: 'literal', value, language: suffix.slice(1) };
    if (suffix.startsWith('^^<') && suffix.endsWith('>')) {
      return { type: 'literal', value, datatype: suffix.slice(3, -1) };
    }
    throw new Error(`unsupported TSV literal suffix: ${suffix}`);
  }
  if (raw === 'true' || raw === 'false') {
    return { type: 'literal', value: raw, datatype: `${XSD}boolean` };
  }
  if (/^[+-]?[0-9]+$/.test(raw)) return { type: 'literal', value: raw, datatype: `${XSD}integer` };
  if (/^[+-]?(?:[0-9]*\.[0-9]+|[0-9]+)$/.test(raw)) {
    return { type: 'literal', value: raw, datatype: `${XSD}decimal` };
  }
  if (/^[+-]?(?:[0-9]+\.[0-9]*|\.[0-9]+|[0-9]+)[eE][+-]?[0-9]+$/.test(raw)) {
    return { type: 'literal', value: raw, datatype: `${XSD}double` };
  }
  throw new Error(`unsupported TSV term: ${raw}`);
}

function parseTsvResults(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  if (lines.length === 0) return { vars: [], rows: [] };
  const header = lines[0].split('\t');
  if (!header.every((cell) => cell.startsWith('?'))) throw new Error('TSV header must list ?variables');
  const vars = header.map((cell) => cell.slice(1));
  const rows = [];
  for (const line of lines.slice(1)) {
    const cells = line.split('\t');
    if (cells.length !== vars.length) {
      throw new Error(`TSV row has ${cells.length} cells for ${vars.length} variables`);
    }
    const binding = {};
    for (let index = 0; index < vars.length; index += 1) {
      const cell = cells[index];
      if (cell === '') continue;
      binding[vars[index]] = parseTsvTerm(cell);
    }
    rows.push(binding);
  }
  return { vars, rows };
}

const HARNESS_ANCHOR = {
  etag: '"harness-service"',
  bodyDigest: 'sha256:0',
  fetchSnapshotDigest: 'sha256:0',
  fetchLsn: 1,
  localWatermark: { groupId: 'harness', lsn: 1, publishedWatermark: 1 },
  federated: true,
  remoteKnowsLocalWatermark: false,
};

function jsonToTerm(value) {
  if (value !== null && typeof value === 'object' && typeof value.bnode === 'string') {
    return { kind: 'bnode', label: value.bnode };
  }
  if (typeof value === 'string') {
    if (value.startsWith('<') && value.endsWith('>') && value.length >= 2) {
      return { kind: 'iri', iri: value.slice(1, -1) };
    }
    return { kind: 'literal', value, datatype: null, language: null };
  }
  if (typeof value === 'boolean') {
    return { kind: 'literal', value: value ? 'true' : 'false', datatype: `${XSD}boolean`, language: null };
  }
  if (typeof value === 'number') {
    return {
      kind: 'literal',
      value: String(value),
      datatype: Number.isInteger(value) ? `${XSD}integer` : `${XSD}decimal`,
      language: null,
    };
  }
  throw new Error(`unsupported service binding value: ${String(value)}`);
}

function buildServiceRemote(queryText, endpointData) {
  const remote = new Map();
  for (const request of collectSparqlServices(queryText)) {
    // A constant endpoint maps to its fixture directly; a variable endpoint
    // (`SERVICE ?svc`) is simulated against every fixture endpoint so the
    // evaluator can select the slice bound per solution.
    const targets = request.iri === null
      ? [...endpointData.entries()]
      : endpointData.has(request.iri)
        ? [[request.iri, endpointData.get(request.iri)]]
        : [];
    if (targets.length === 0) continue;
    const nested = buildServiceRemote(request.query, endpointData);
    for (const [endpointIri, triples] of targets) {
      const evaluation = evaluateSparql(request.query, triples, {
        maxPathSteps: 10000,
        namedGraphs: new Map(),
        remote: nested,
      });
      const bindings = evaluation.rows.map((row) => {
        const binding = new Map();
        for (const [key, value] of Object.entries(row)) {
          if (!key.startsWith('?') || value === null || value === undefined) continue;
          binding.set(key.slice(1), jsonToTerm(value));
        }
        return binding;
      });
      remote.set(serviceSliceKey(request.key, request.iri === null ? endpointIri : null), {
        ok: true,
        bindings,
        anchor: HARNESS_ANCHOR,
      });
    }
  }
  return remote;
}

function normalizeExpectedTerm(term) {
  if (term.type === 'uri') return `<${term.value}>`;
  if (term.type === 'bnode') return { bnode: term.value };
  if (term.datatype === `${XSD}boolean`) return term.value === 'true' || term.value === '1';
  const numeric = numericValue({
    kind: 'literal',
    value: term.value,
    datatype: term.datatype ?? null,
    language: term.language ?? null,
  });
  if (numeric !== null) return numeric;
  return term.value;
}

function actualRowValues(vars, row) {
  return vars.map((name) => {
    const key = `?${name}`;
    if (!Object.hasOwn(row, key)) return null;
    const value = row[key];
    return value === undefined || value === null ? null : value;
  });
}

function expectedRowValues(vars, binding) {
  return vars.map((name) => {
    const term = binding[name];
    return term === undefined ? null : normalizeExpectedTerm(term);
  });
}

function isBnodeValue(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof value.bnode === 'string'
  );
}

function rowsEquivalent(expectedRows, actualRows) {
  const plainExpected = [];
  const plainActual = [];
  const bnodeExpected = [];
  const bnodeActual = [];
  for (const row of expectedRows) {
    (row.some(isBnodeValue) ? bnodeExpected : plainExpected).push(JSON.stringify(row));
  }
  for (const row of actualRows) {
    (row.some(isBnodeValue) ? bnodeActual : plainActual).push(JSON.stringify(row));
  }
  plainExpected.sort();
  plainActual.sort();
  if (JSON.stringify(plainExpected) !== JSON.stringify(plainActual)) return false;
  if (bnodeExpected.length !== bnodeActual.length) return false;
  const expected = bnodeExpected.map((key) => JSON.parse(key));
  const actual = bnodeActual.map((key) => JSON.parse(key));
  const useActual = new Array(actual.length).fill(false);
  const forward = new Map();
  const reverse = new Map();
  const search = (index) => {
    if (index === expected.length) return true;
    for (let candidate = 0; candidate < actual.length; candidate += 1) {
      if (useActual[candidate]) continue;
      const additions = [];
      let matched = true;
      for (let position = 0; position < expected[index].length && matched; position += 1) {
        const left = expected[index][position];
        const right = actual[candidate][position];
        if (isBnodeValue(left)) {
          if (!isBnodeValue(right)) {
            matched = false;
            break;
          }
          const bound = forward.get(left.bnode);
          if (bound !== undefined) {
            if (bound !== right.bnode) matched = false;
          } else if (reverse.has(right.bnode)) {
            matched = false;
          } else {
            forward.set(left.bnode, right.bnode);
            reverse.set(right.bnode, left.bnode);
            additions.push([left.bnode, right.bnode]);
          }
        } else if (JSON.stringify(left) !== JSON.stringify(right)) {
          matched = false;
        }
      }
      if (matched) {
        useActual[candidate] = true;
        if (search(index + 1)) return true;
        useActual[candidate] = false;
      }
      for (const [left, right] of additions) {
        forward.delete(left);
        reverse.delete(right);
      }
    }
    return false;
  };
  return search(0);
}

function parseManifest(manifestPath) {
  const text = readFileSync(manifestPath, 'utf8');
  const entries = [];
  const starts = [...text.matchAll(/^[ \t]*:([A-Za-z0-9_-]+)[ \t]*(?=\s|$)/gm)];
  for (let index = 0; index < starts.length; index += 1) {
    const start = starts[index];
    const end = index + 1 < starts.length ? starts[index + 1].index : text.length;
    const block = text.slice(start.index, end);
    const type = /(?:rdf:type|\ba)\s+mf:([A-Za-z0-9]+)/.exec(block);
    if (type === null) continue;
    entries.push({ id: start[1], type: type[1], block, dir: manifestPath.slice(0, manifestPath.lastIndexOf('/')) });
  }
  return entries;
}

const UPDATE_MANIFEST_DIRS = new Set([
  'add',
  'basic-update',
  'clear',
  'copy',
  'delete',
  'delete-data',
  'delete-insert',
  'delete-where',
  'drop',
  'move',
  'syntax-update-1',
  'syntax-update-2',
  'update-silent',
]);

function isUpdateManifest(manifestPath) {
  return UPDATE_MANIFEST_DIRS.has(manifestPath.slice(0, manifestPath.lastIndexOf('/')).split('/').pop());
}

function manifestSection(block, startMarker, endMarker) {
  const start = block.indexOf(startMarker);
  if (start < 0) return null;
  const from = start + startMarker.length;
  const end = endMarker === null ? -1 : block.indexOf(endMarker, from);
  return block.slice(from, end < 0 ? block.length : end);
}

function updateGraphRefs(section) {
  const refs = [];
  const pattern = /ut:graphData\s*\[\s*ut:graph\s*<([^>]+)>\s*;\s*rdfs:label\s+"([^"]+)"\s*\]/g;
  for (const match of section.matchAll(pattern)) refs.push({ graph: match[1], label: match[2] });
  return refs;
}

function loadUpdateDataset(dir, section) {
  const defaultGraph = [];
  for (const match of section.matchAll(/ut:data\s*<([^>]+)>/g)) {
    const path = join(dir, match[1]);
    if (!existsSync(path)) throw new Error(`missing update data ${match[1]}`);
    defaultGraph.push(...parseTurtle(readFileSync(path, 'utf8'), match[1]));
  }
  const namedGraphs = new Map();
  for (const ref of updateGraphRefs(section)) {
    const path = join(dir, ref.graph);
    if (!existsSync(path)) throw new Error(`missing update graph ${ref.graph}`);
    const triples = parseTurtle(readFileSync(path, 'utf8'), ref.graph);
    const existing = namedGraphs.get(ref.label);
    namedGraphs.set(ref.label, existing === undefined ? triples : [...existing, ...triples]);
  }
  return { defaultGraph, namedGraphs };
}

function updateTripleRows(triples) {
  return triples.map((triple) => [
    termToJson(triple.subject),
    `<${triple.predicate}>`,
    termToJson(triple.object),
  ]);
}

function updateDatasetsMatch(expected, actual) {
  if (!rowsEquivalent(updateTripleRows(expected.defaultGraph), updateTripleRows(actual.defaultGraph))) {
    return `default graph rows ${actual.defaultGraph.length} vs ${expected.defaultGraph.length}`;
  }
  const expectedKeys = [...expected.namedGraphs.keys()].sort();
  const actualKeys = [...actual.namedGraphs.keys()].sort();
  if (JSON.stringify(expectedKeys) !== JSON.stringify(actualKeys)) {
    return `named graphs [${actualKeys.join(', ')}] vs [${expectedKeys.join(', ')}]`;
  }
  for (const key of expectedKeys) {
    const wanted = expected.namedGraphs.get(key);
    const got = actual.namedGraphs.get(key);
    if (!rowsEquivalent(updateTripleRows(wanted), updateTripleRows(got))) {
      return `graph ${key} rows ${got.length} vs ${wanted.length}`;
    }
  }
  return null;
}

function runUpdateSuite(manifests, root) {
  const counts = {
    updateSyntaxPositive: { pass: 0, fail: 0 },
    updateSyntaxNegative: { pass: 0, fail: 0 },
    updateEvaluation: { pass: 0, fail: 0 },
  };
  const failures = [];
  for (const manifest of manifests) {
    for (const entry of parseManifest(manifest)) {
      const isPositiveSyntax =
        entry.type === 'PositiveUpdateSyntaxTest11' || entry.type === 'PositiveSyntaxTest11';
      const isNegativeSyntax =
        entry.type === 'NegativeUpdateSyntaxTest11' || entry.type === 'NegativeSyntaxTest11';
      if (isPositiveSyntax || isNegativeSyntax) {
        const action = manifestSection(entry.block, 'mf:action', null) ?? '';
        const request = /<([^>]+\.ru)>/.exec(action);
        if (request === null) {
          failures.push(`update syntax ${entry.id}: missing action`);
          continue;
        }
        const requestPath = join(entry.dir, request[1]);
        if (!existsSync(requestPath)) continue;
        const text = readFileSync(requestPath, 'utf8');
        if (isPositiveSyntax) {
          try {
            collectSparqlUpdateLoads(text);
            counts.updateSyntaxPositive.pass += 1;
          } catch (error) {
            counts.updateSyntaxPositive.fail += 1;
            failures.push(`${relative(root, requestPath)}: ${error.message}`);
          }
        } else {
          try {
            collectSparqlUpdateLoads(text);
            counts.updateSyntaxNegative.fail += 1;
            failures.push(`${relative(root, requestPath)}: accepted`);
          } catch {
            counts.updateSyntaxNegative.pass += 1;
          }
        }
        continue;
      }
      if (entry.type !== 'UpdateEvaluationTest') continue;
      const action = manifestSection(entry.block, 'mf:action', 'mf:result') ?? '';
      const result = manifestSection(entry.block, 'mf:result', null) ?? '';
      const request = /ut:request\s*<([^>]+)>/.exec(action);
      if (request === null) {
        failures.push(`update evaluation ${entry.id}: missing request`);
        continue;
      }
      const requestPath = join(entry.dir, request[1]);
      if (!existsSync(requestPath)) continue;
      try {
        const before = loadUpdateDataset(entry.dir, action);
        const expected = loadUpdateDataset(entry.dir, result);
        const applied = applySparqlUpdate(readFileSync(requestPath, 'utf8'), before);
        const mismatch = updateDatasetsMatch(expected, applied);
        if (mismatch === null) counts.updateEvaluation.pass += 1;
        else {
          counts.updateEvaluation.fail += 1;
          failures.push(`${relative(root, requestPath)}: ${mismatch}`);
        }
      } catch (error) {
        counts.updateEvaluation.fail += 1;
        failures.push(`${relative(root, requestPath)}: ${error.message}`);
      }
    }
  }
  return { counts, failures };
}

function inspectEntry(entry) {
  const serviceData = [];
  let actionBlock = entry.block;
  for (const match of entry.block.matchAll(/qt:serviceData\s*\[([\s\S]*?)\]/g)) {
    const endpoint = /qt:endpoint\s*<([^>]+)>/.exec(match[1]);
    const data = /qt:data\s*<([^>]+)>/.exec(match[1]);
    if (endpoint !== null && data !== null) {
      serviceData.push({ endpoint: endpoint[1], data: data[1] });
    }
    actionBlock = actionBlock.replace(match[0], '');
  }
  const refs = (property) => [...actionBlock.matchAll(new RegExp(`${property}\\s*<([^>]+)>`, 'g'))].map((m) => m[1]);
  return {
    id: entry.id,
    type: entry.type,
    dir: entry.dir,
    query: refs('qt:query')[0] ?? refs('mf:action')[0] ?? null,
    data: refs('qt:data'),
    graphData: refs('qt:graphData'),
    serviceData,
    result: refs('mf:result')[0] ?? null,
    hasGraphData: /qt:graph\b|sd:defaultGraph/.test(actionBlock),
    regimes: readEntailmentRegimes(entry.block),
  };
}

function readTermFile(path, baseIri = null) {
  const lower = path.toLowerCase();
  const text = readFileSync(path, 'utf8');
  if (lower.endsWith('.ttl')) return { triples: parseTurtle(text, baseIri), reason: null };
  if (lower.endsWith('.nt')) return { triples: parseNTriples(text), reason: null };
  if (lower.endsWith('.rdf')) return { triples: parseRdfXml(text, baseIri), reason: null };
  return { triples: [], reason: `data-format:${path.slice(path.lastIndexOf('.'))}` };
}

const DAWG_RESULT_NS = 'http://www.w3.org/2001/sw/DataAccess/tests/result-set#';

function rdfTermKey(term) {
  if (term.kind === 'iri') return `<${term.iri}>`;
  if (term.kind === 'bnode') return `_:${term.label}`;
  if (term.language !== null) return `${JSON.stringify(term.value)}@${term.language}`;
  if (term.datatype !== null) return `${JSON.stringify(term.value)}^^<${term.datatype}>`;
  return JSON.stringify(term.value);
}

function describeRdfTerm(term) {
  if (term.kind === 'iri') return { type: 'uri', value: term.iri };
  if (term.kind === 'bnode') return { type: 'bnode', value: term.label };
  return {
    type: 'literal',
    value: term.value,
    ...(term.datatype === null ? {} : { datatype: term.datatype }),
    ...(term.language === null ? {} : { language: term.language }),
  };
}

function parseDawgResults(triples) {
  const bySubject = new Map();
  for (const triple of triples) {
    const key = rdfTermKey(triple.subject);
    const list = bySubject.get(key);
    const entry = { predicate: triple.predicate, object: triple.object };
    if (list === undefined) bySubject.set(key, [entry]);
    else list.push(entry);
  }
  const objectsOf = (subjectKey, predicate) =>
    (bySubject.get(subjectKey) ?? []).filter((entry) => entry.predicate === predicate).map((entry) => entry.object);
  let resultSetKey = null;
  for (const [key, entries] of bySubject) {
    if (entries.some((entry) => entry.predicate === `${DAWG_RESULT_NS}resultVariable` || entry.predicate === `${DAWG_RESULT_NS}solution` || entry.predicate === `${DAWG_RESULT_NS}boolean`)) {
      resultSetKey = key;
      break;
    }
  }
  if (resultSetKey === null) return null;
  const booleanValues = objectsOf(resultSetKey, `${DAWG_RESULT_NS}boolean`);
  if (booleanValues.length > 0) {
    const raw = booleanValues[0];
    return { boolean: raw.kind === 'literal' && (raw.value === 'true' || raw.value === '1'), vars: [], rows: [] };
  }
  const vars = objectsOf(resultSetKey, `${DAWG_RESULT_NS}resultVariable`)
    .map((term) => (term.kind === 'literal' ? term.value : ''))
    .filter((name) => name.length > 0);
  const rows = [];
  for (const solutionTerm of objectsOf(resultSetKey, `${DAWG_RESULT_NS}solution`)) {
    const solutionKey = rdfTermKey(solutionTerm);
    const binding = {};
    for (const bindingTerm of objectsOf(solutionKey, `${DAWG_RESULT_NS}binding`)) {
      const bindingKey = rdfTermKey(bindingTerm);
      const variable = objectsOf(bindingKey, `${DAWG_RESULT_NS}variable`)[0];
      const value = objectsOf(bindingKey, `${DAWG_RESULT_NS}value`)[0];
      if (variable === undefined || value === undefined || variable.kind !== 'literal') continue;
      binding[variable.value] = describeRdfTerm(value);
    }
    rows.push(binding);
  }
  return { vars, rows };
}

const RDF_TYPE_PREDICATE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const RDF_PROPERTY_IRI = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#Property';

/**
 * Entailment regimes the product scores. The rule-based regimes (RDFS, D,
 * RDF) stay preferred for tests that declare them so existing readings remain
 * comparable. OWL RDF-Based is selected before OWL Direct so tests that
 * accept both exercise the independent forward-chaining closure; OWL
 * Direct-only tests still use the tableau. RIF has no engine and stays
 * reported as unsupported.
 */
const SCORED_ENTAILMENT_REGIMES = ['RDFS', 'D', 'RDF', 'OWL-RDF-Based', 'OWL-Direct'];

function isOwlRegime(regime) {
  return regime === 'owl-direct' || regime === 'owl-rdf-based';
}

function evaluateUnderRegime(queryText, triples, regime, sparqlOptions) {
  if (isOwlRegime(regime)) return evaluateOwlDirectQuery(queryText, triples, { regime });
  return evaluateSparql(queryText, triples, sparqlOptions);
}

function readEntailmentRegimes(block) {
  const match = /sd:entailmentRegime\s*(?:\(\s*([^)]*)\)|(ent:[A-Za-z-]+))/.exec(block);
  if (match === null) return [];
  const text = match[1] ?? match[2] ?? '';
  return [...new Set([...text.matchAll(/ent:([A-Za-z-]+)/g)].map((entry) => entry[1]))];
}

function selectEntailmentRegime(declared) {
  if (declared.length === 0) return 'simple';
  for (const regime of SCORED_ENTAILMENT_REGIMES) {
    if (declared.includes(regime)) return regime.toLowerCase();
  }
  return null;
}

/** rdf1: every predicate of the graph is an rdf:Property. */
function rdfEntailmentClosure(triples) {
  const present = new Set(
    triples.map((triple) => `${rdfTermKey(triple.subject)} ${triple.predicate} ${rdfTermKey(triple.object)}`),
  );
  const closed = [...triples];
  for (const triple of triples) {
    const fact = {
      subject: { kind: 'iri', iri: triple.predicate },
      predicate: RDF_TYPE_PREDICATE,
      object: { kind: 'iri', iri: RDF_PROPERTY_IRI },
    };
    const key = `${rdfTermKey(fact.subject)} ${fact.predicate} ${rdfTermKey(fact.object)}`;
    if (present.has(key)) continue;
    present.add(key);
    closed.push(fact);
  }
  return closed;
}

/** Close the data graph under the selected regime with the product saturator. */
function closeUnderRegime(triples, regime) {
  if (regime === 'rdfs') {
    return evaluateAssessment({
      ruleSetId: 'w3c-entailment',
      triples,
      assertions: [],
      profile: 'rdfs',
      onInconsistency: 'report',
    }).closure;
  }
  if (regime === 'rdf') return rdfEntailmentClosure(triples);
  return triples;
}

function classifyError(error) {
  if (error && typeof error === 'object') {
    if (typeof error.code === 'string') {
      if (error.code === 'E_SEMANTIC_UNSUPPORTED' || error.code === 'WRITE_STATEMENT_REJECTED') {
        return `unsupported:${error.code}:${error.context?.feature ?? ''}`;
      }
      if (error.code === 'SERVICE_IRI_NOT_ALLOWED') return `unsupported:${error.code}`;
      return null;
    }
  }
  return null;
}

function run(suiteDir) {
  const root = resolve(suiteDir);
  const allManifests = walk(join(root, 'sparql', 'sparql11'), (name) => name === 'manifest.ttl');
  if (allManifests.length === 0) throw new Error(`no SPARQL manifests under ${root}`);
  const updateManifests = allManifests.filter(isUpdateManifest);
  const manifests = allManifests.filter((manifest) => !isUpdateManifest(manifest));
  const counts = { positiveSyntax: { pass: 0, fail: 0, unsupported: 0 }, negativeSyntax: { pass: 0, fail: 0, unsupported: 0 }, queryEvaluation: { pass: 0, fail: 0, unsupported: 0 } };
  const failures = [];
  const unsupported = [];
  const entailmentScores = {
    simple: { declared: 0, pass: 0, fail: 0 },
    rdf: { declared: 0, pass: 0, fail: 0 },
    rdfs: { declared: 0, pass: 0, fail: 0 },
    d: { declared: 0, pass: 0, fail: 0 },
    'owl-direct': { declared: 0, pass: 0, fail: 0 },
    'owl-rdf-based': { declared: 0, pass: 0, fail: 0 },
  };
  const recordPass = (regime) => {
    counts.queryEvaluation.pass += 1;
    if (regime !== null) entailmentScores[regime].pass += 1;
  };
  const recordFail = (regime, message) => {
    counts.queryEvaluation.fail += 1;
    failures.push(message);
    if (regime !== null) entailmentScores[regime].fail += 1;
  };
  for (const manifest of manifests) {
    for (const entry of parseManifest(manifest)) {
      const info = inspectEntry(entry);
      if (entry.type === 'PositiveSyntaxTest11' || entry.type === 'PositiveSyntaxTest') {
        if (info.query === null) continue;
        const queryPath = join(info.dir, info.query);
        if (!existsSync(queryPath)) continue;
        try {
          collectSparqlServices(readFileSync(queryPath, 'utf8'));
          counts.positiveSyntax.pass += 1;
        } catch (error) {
          const reason = classifyError(error);
          if (reason === null) {
            counts.positiveSyntax.fail += 1;
            failures.push(`${relative(root, queryPath)}: ${error.message}`);
          } else {
            counts.positiveSyntax.unsupported += 1;
            unsupported.push(`${relative(root, queryPath)}: ${reason}`);
          }
        }
        continue;
      }
      if (entry.type === 'NegativeSyntaxTest11' || entry.type === 'NegativeSyntaxTest') {
        if (info.query === null) continue;
        const queryPath = join(info.dir, info.query);
        if (!existsSync(queryPath)) continue;
        try {
          collectSparqlServices(readFileSync(queryPath, 'utf8'));
          counts.negativeSyntax.fail += 1;
          failures.push(`${relative(root, queryPath)}: accepted`);
        } catch {
          counts.negativeSyntax.pass += 1;
        }
        continue;
      }
      if (entry.type !== 'QueryEvaluationTest') continue;
      if (info.query === null || info.result === null) continue;
      const queryPath = join(info.dir, info.query);
      const resultPath = join(info.dir, info.result);
      if (!existsSync(queryPath) || !existsSync(resultPath)) continue;
      if (info.hasGraphData) {
        counts.queryEvaluation.unsupported += 1;
        unsupported.push(`${relative(root, queryPath)}: named-graph-data`);
        continue;
      }
      const isEntailmentCase = info.regimes.length > 0 || info.dir.includes('/entailment');
      const entailmentRegime = isEntailmentCase ? selectEntailmentRegime(info.regimes) : null;
      if (isEntailmentCase && entailmentRegime === null) {
        counts.queryEvaluation.unsupported += 1;
        unsupported.push(`${relative(root, queryPath)}: entailment-regime:${info.regimes.join('+')}`);
        continue;
      }
      if (entailmentRegime !== null) {
        entailmentScores[entailmentRegime].declared += 1;
      }
      const resultExt = resultPath.slice(resultPath.lastIndexOf('.')).toLowerCase();
      if (resultExt !== '.srx' && resultExt !== '.srj' && resultExt !== '.ttl' && resultExt !== '.tsv') {
        counts.queryEvaluation.unsupported += 1;
        unsupported.push(`${relative(root, queryPath)}: result-format:${resultExt}`);
        continue;
      }
      let triples = [];
      let dataReason = null;
      const namedGraphs = new Map();
      const mergeGraph = (iri, graphTriples) => {
        const existing = namedGraphs.get(iri);
        namedGraphs.set(iri, existing === undefined ? [...graphTriples] : [...existing, ...graphTriples]);
      };
      const loadRef = (dataRef) => {
        const dataPath = join(info.dir, dataRef);
        if (!existsSync(dataPath)) return null;
        const lower = dataRef.toLowerCase();
        if (lower.endsWith('.trig')) {
          const dataset = parseTrig(readFileSync(dataPath, 'utf8'), dataRef);
          if (dataset.defaultGraph.length > 0) triples.push(...dataset.defaultGraph);
          for (const [iri, graphTriples] of dataset.namedGraphs) mergeGraph(iri, graphTriples);
          return null;
        }
        const loaded = readTermFile(dataPath, dataRef);
        if (loaded.reason !== null) return loaded.reason;
        return loaded.triples;
      };
      for (const dataRef of info.data) {
        try {
          const loaded = loadRef(dataRef);
          if (loaded === null) continue;
          if (typeof loaded === 'string') {
            dataReason = loaded;
            break;
          }
          triples.push(...loaded);
        } catch (error) {
          if (error && error.code === 'E_SEMANTIC_UNSUPPORTED') {
            dataReason = `data:${error.context?.feature ?? 'unsupported'}`;
            break;
          }
          throw error;
        }
      }
      if (dataReason === null) {
        for (const dataRef of info.graphData) {
          try {
            const dataPath = join(info.dir, dataRef);
            if (!existsSync(dataPath)) continue;
            if (dataRef.toLowerCase().endsWith('.trig')) {
              const loaded = loadRef(dataRef);
              if (typeof loaded === 'string') {
                dataReason = loaded;
                break;
              }
            } else {
              const loaded = readTermFile(dataPath, dataRef);
              if (loaded.reason !== null) {
                dataReason = loaded.reason;
                break;
              }
              mergeGraph(dataRef, loaded.triples);
            }
          } catch (error) {
            if (error && error.code === 'E_SEMANTIC_UNSUPPORTED') {
              dataReason = `data:${error.context?.feature ?? 'unsupported'}`;
              break;
            }
            throw error;
          }
        }
      }
      if (dataReason !== null) {
        counts.queryEvaluation.unsupported += 1;
        unsupported.push(`${relative(root, queryPath)}: ${dataReason}`);
        continue;
      }
      if (entailmentRegime !== null) triples = closeUnderRegime(triples, entailmentRegime);
      const queryText = readFileSync(queryPath, 'utf8');
      let serviceRemote = new Map();
      if (info.serviceData.length > 0) {
        const endpointData = new Map();
        for (const service of info.serviceData) {
          const servicePath = join(info.dir, service.data);
          if (!existsSync(servicePath)) continue;
          const loaded = readTermFile(servicePath, service.data);
          if (loaded.reason === null) endpointData.set(service.endpoint, loaded.triples);
        }
        try {
          serviceRemote = buildServiceRemote(queryText, endpointData);
        } catch {
          serviceRemote = new Map();
        }
      }
      if (resultExt === '.ttl') {
        let expectedTriples;
        try {
          expectedTriples = parseTurtle(readFileSync(resultPath, 'utf8'));
        } catch (error) {
          if (error && error.code === 'E_SEMANTIC_UNSUPPORTED') {
            counts.queryEvaluation.unsupported += 1;
            unsupported.push(`${relative(root, queryPath)}: result:${error.context?.feature ?? 'unsupported'}`);
            continue;
          }
          throw error;
        }
        try {
          const dawg = parseDawgResults(expectedTriples);
          if (dawg !== null) {
            const actual = evaluateUnderRegime(queryText, triples, entailmentRegime, { maxPathSteps: 10000, namedGraphs, remote: serviceRemote });
            if (dawg.boolean !== undefined) {
              if (actual.rows[0]?.boolean === dawg.boolean) recordPass(entailmentRegime);
              else {
                recordFail(entailmentRegime, `${relative(root, queryPath)}: ask mismatch`);
              }
              continue;
            }
            const actualRows = actual.rows.map((row) => actualRowValues(dawg.vars, row));
            const expectedRows = dawg.rows.map((binding) => expectedRowValues(dawg.vars, binding));
            if (rowsEquivalent(expectedRows, actualRows)) recordPass(entailmentRegime);
            else {
              recordFail(entailmentRegime, `${relative(root, queryPath)}: rows ${actualRows.length} vs ${dawg.rows.length}`);
            }
            continue;
          }
          const actual = evaluateUnderRegime(queryText, triples, entailmentRegime, { maxPathSteps: 10000, namedGraphs, remote: serviceRemote });
          const actualValues = actual.rows.map((row) => [row.subject ?? null, row.predicate ?? null, row.object ?? null]);
          const expectedValues = expectedTriples.map((triple) => [
            termToJson(triple.subject),
            termToJson({ kind: 'iri', iri: triple.predicate }),
            termToJson(triple.object),
          ]);
          if (rowsEquivalent(expectedValues, actualValues)) recordPass(entailmentRegime);
          else {
            recordFail(entailmentRegime, `${relative(root, queryPath)}: triples ${actual.rows.length} vs ${expectedTriples.length}`);
          }
        } catch (error) {
          const reason = classifyError(error);
          if (reason === null) {
            recordFail(entailmentRegime, `${relative(root, queryPath)}: ${error.message}`);
          } else {
            counts.queryEvaluation.unsupported += 1;
            unsupported.push(`${relative(root, queryPath)}: ${reason}`);
          }
        }
        continue;
      }
      try {
        const expectedText = readFileSync(resultPath, 'utf8');
        const expected =
          resultExt === '.srx'
            ? parseXmlResults(expectedText)
            : resultExt === '.srj'
              ? parseJsonResults(expectedText)
              : parseTsvResults(expectedText);
        const actual = evaluateUnderRegime(queryText, triples, entailmentRegime, { maxPathSteps: 10000, namedGraphs, remote: serviceRemote });
        if (expected.boolean !== undefined) {
          const actualBoolean = actual.rows[0]?.boolean;
          if (actualBoolean === expected.boolean) recordPass(entailmentRegime);
          else {
            recordFail(entailmentRegime, `${relative(root, queryPath)}: ask ${String(actualBoolean)} !== ${String(expected.boolean)}`);
          }
          continue;
        }
        const actualRows = actual.rows.map((row) => actualRowValues(expected.vars, row));
        const expectedRows = expected.rows.map((binding) => expectedRowValues(expected.vars, binding));
        if (rowsEquivalent(expectedRows, actualRows)) recordPass(entailmentRegime);
        else {
          recordFail(entailmentRegime, `${relative(root, queryPath)}: rows ${actualRows.length} vs ${expected.rows.length}`);
        }
      } catch (error) {
        const reason = classifyError(error);
        if (reason === null) {
          recordFail(entailmentRegime, `${relative(root, queryPath)}: ${error.message}`);
        } else {
          counts.queryEvaluation.unsupported += 1;
          unsupported.push(`${relative(root, queryPath)}: ${reason}`);
        }
      }
    }
  }
  const update = runUpdateSuite(updateManifests, root);
  counts.updateSyntaxPositive = update.counts.updateSyntaxPositive;
  counts.updateSyntaxNegative = update.counts.updateSyntaxNegative;
  counts.updateEvaluation = update.counts.updateEvaluation;
  failures.push(...update.failures);
  return { counts, failures, unsupported, entailment: entailmentScores };
}

function main() {
  const args = process.argv.slice(2);
  let suiteDir = '.rdf-tests-src';
  let reportPath = null;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--suite') suiteDir = args[index + 1];
    else if (args[index] === '--report') reportPath = args[index + 1];
  }
  const result = run(suiteDir);
  process.stdout.write(`${JSON.stringify(result.counts, null, 2)}\n`);
  if (result.failures.length > 0) {
    process.stderr.write(`FAILURES (${result.failures.length}):\n${result.failures.slice(0, 40).join('\n')}\n`);
  }
  if (result.unsupported.length > 0) {
    const byReason = {};
    for (const item of result.unsupported) {
      const reason = item.slice(item.indexOf(': ') + 2);
      byReason[reason] = (byReason[reason] ?? 0) + 1;
    }
    process.stdout.write(`UNSUPPORTED BY REASON (${result.unsupported.length}):\n${JSON.stringify(byReason, null, 2)}\n`);
  }
  process.stdout.write(`ENTAILMENT SCORING:\n${JSON.stringify(result.entailment, null, 2)}\n`);
  if (reportPath !== null) {
    writeFileSync(reportPath, `${JSON.stringify(result, null, 2)}\n`);
  }
  const failed =
    result.counts.positiveSyntax.fail +
    result.counts.negativeSyntax.fail +
    result.counts.queryEvaluation.fail +
    result.counts.updateSyntaxPositive.fail +
    result.counts.updateSyntaxNegative.fail +
    result.counts.updateEvaluation.fail;
  const passed =
    result.counts.positiveSyntax.pass +
    result.counts.negativeSyntax.pass +
    result.counts.queryEvaluation.pass +
    result.counts.updateSyntaxPositive.pass +
    result.counts.updateSyntaxNegative.pass +
    result.counts.updateEvaluation.pass;
  if (failed > 0 || passed === 0) {
    process.exitCode = 1;
  }
}

main();

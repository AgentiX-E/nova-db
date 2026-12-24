import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import process from 'node:process';
import { parseNTriples, parseTurtle, evaluateSparql, collectSparqlServices, termToJson } from '../packages/node/src/ontology/index.ts';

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

function normalizeExpectedTerm(term) {
  if (term.type === 'uri') return `<${term.value}>`;
  if (term.type === 'bnode') return `_:${term.value}`;
  if (term.datatype === `${XSD}boolean`) return term.value === 'true' || term.value === '1';
  if (term.datatype === `${XSD}integer` || term.datatype === `${XSD}decimal` || term.datatype === `${XSD}double` || term.datatype === `${XSD}float`) {
    const numeric = Number(term.value);
    if (Number.isFinite(numeric)) return numeric;
  }
  return term.value;
}

function rowKey(vars, row) {
  return JSON.stringify(vars.map((name) => {
    const value = row[name];
    return value === undefined || value === null ? null : value;
  }));
}

function expectedKey(vars, binding) {
  return JSON.stringify(vars.map((name) => {
    const term = binding[name];
    return term === undefined ? null : normalizeExpectedTerm(term);
  }));
}

function parseManifest(manifestPath) {
  const text = readFileSync(manifestPath, 'utf8');
  const entries = [];
  const matches = [...text.matchAll(/^:([A-Za-z0-9_-]+)\s+rdf:type\s+mf:([A-Za-z0-9]+)\s*;?/gm)];
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index];
    const end = index + 1 < matches.length ? matches[index + 1].index : text.length;
    const block = text.slice(match.index, end);
    entries.push({ id: match[1], type: match[2], block, dir: manifestPath.slice(0, manifestPath.lastIndexOf('/')) });
  }
  return entries;
}

function inspectEntry(entry) {
  const refs = (property) => [...entry.block.matchAll(new RegExp(`${property}\\s*<([^>]+)>`, 'g'))].map((m) => m[1]);
  return {
    id: entry.id,
    type: entry.type,
    dir: entry.dir,
    query: refs('qt:query')[0] ?? refs('mf:action')[0] ?? null,
    data: refs('qt:data'),
    result: refs('mf:result')[0] ?? null,
    hasGraphData: /qt:graphData|qt:graph\b|sd:defaultGraph/.test(entry.block),
  };
}

function readTermFile(path) {
  const lower = path.toLowerCase();
  const text = readFileSync(path, 'utf8');
  if (lower.endsWith('.ttl')) return { triples: parseTurtle(text), reason: null };
  if (lower.endsWith('.nt')) return { triples: parseNTriples(text), reason: null };
  return { triples: [], reason: `data-format:${path.slice(path.lastIndexOf('.'))}` };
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
  const manifests = walk(join(root, 'sparql', 'sparql11'), (name) => name === 'manifest.ttl');
  if (manifests.length === 0) throw new Error(`no SPARQL manifests under ${root}`);
  const counts = { positiveSyntax: { pass: 0, fail: 0, unsupported: 0 }, negativeSyntax: { pass: 0, fail: 0, unsupported: 0 }, queryEvaluation: { pass: 0, fail: 0, unsupported: 0 } };
  const failures = [];
  const unsupported = [];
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
      if (entry.block.includes('entailmentRegime') || info.dir.includes('/entailment')) {
        counts.queryEvaluation.unsupported += 1;
        unsupported.push(`${relative(root, queryPath)}: entailment-regime`);
        continue;
      }
      const resultExt = resultPath.slice(resultPath.lastIndexOf('.')).toLowerCase();
      if (resultExt !== '.srx' && resultExt !== '.srj' && resultExt !== '.ttl') {
        counts.queryEvaluation.unsupported += 1;
        unsupported.push(`${relative(root, queryPath)}: result-format:${resultExt}`);
        continue;
      }
      let triples = [];
      let dataReason = null;
      for (const dataRef of info.data) {
        const dataPath = join(info.dir, dataRef);
        if (!existsSync(dataPath)) continue;
        try {
          const loaded = readTermFile(dataPath);
          if (loaded.reason !== null) {
            dataReason = loaded.reason;
            break;
          }
          triples.push(...loaded.triples);
        } catch (error) {
          if (error && error.code === 'E_SEMANTIC_UNSUPPORTED') {
            dataReason = `data:${error.context?.feature ?? 'unsupported'}`;
            break;
          }
          throw error;
        }
      }
      if (dataReason !== null) {
        counts.queryEvaluation.unsupported += 1;
        unsupported.push(`${relative(root, queryPath)}: ${dataReason}`);
        continue;
      }
      const queryText = readFileSync(queryPath, 'utf8');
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
        const actual = evaluateSparql(queryText, triples, { maxPathSteps: 10000 });
        const actualKeys = actual.rows
          .map((row) => JSON.stringify([row.subject, row.predicate, row.object]))
          .sort();
        const expectedKeys = expectedTriples
          .map((triple) =>
            JSON.stringify([termToJson(triple.subject), termToJson({ kind: 'iri', iri: triple.predicate }), termToJson(triple.object)]),
          )
          .sort();
        if (JSON.stringify(actualKeys) === JSON.stringify(expectedKeys)) counts.queryEvaluation.pass += 1;
        else {
          counts.queryEvaluation.fail += 1;
          failures.push(`${relative(root, queryPath)}: triples ${actual.rows.length} vs ${expectedTriples.length}`);
        }
        continue;
      }
      try {
        const expected = resultExt === '.srx' ? parseXmlResults(readFileSync(resultPath, 'utf8')) : parseJsonResults(readFileSync(resultPath, 'utf8'));
        if (expected.rows.some((binding) => Object.values(binding).some((term) => term.type === 'bnode'))) {
          counts.queryEvaluation.unsupported += 1;
          unsupported.push(`${relative(root, queryPath)}: bnode-result`);
          continue;
        }
        const actual = evaluateSparql(queryText, triples, { maxPathSteps: 10000 });
        if (expected.boolean !== undefined) {
          const actualBoolean = actual.rows[0]?.boolean;
          if (actualBoolean === expected.boolean) counts.queryEvaluation.pass += 1;
          else {
            counts.queryEvaluation.fail += 1;
            failures.push(`${relative(root, queryPath)}: ask ${String(actualBoolean)} !== ${String(expected.boolean)}`);
          }
          continue;
        }
        const actualRows = actual.rows.map((row) => {
          const mapped = {};
          for (const name of expected.vars) {
            const key = `?${name}`;
            if (Object.hasOwn(row, key)) mapped[name] = row[key];
          }
          return mapped;
        });
        const actualKeys = actualRows.map((row) => rowKey(expected.vars, row)).sort();
        const expectedKeys = expected.rows.map((binding) => expectedKey(expected.vars, binding)).sort();
        if (JSON.stringify(actualKeys) === JSON.stringify(expectedKeys)) counts.queryEvaluation.pass += 1;
        else {
          counts.queryEvaluation.fail += 1;
          failures.push(`${relative(root, queryPath)}: rows ${actualRows.length} vs ${expected.rows.length}`);
        }
      } catch (error) {
        const reason = classifyError(error);
        if (reason === null) {
          counts.queryEvaluation.fail += 1;
          failures.push(`${relative(root, queryPath)}: ${error.message}`);
        } else {
          counts.queryEvaluation.unsupported += 1;
          unsupported.push(`${relative(root, queryPath)}: ${reason}`);
        }
      }
    }
  }
  return { counts, failures, unsupported };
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
  if (reportPath !== null) {
    writeFileSync(reportPath, `${JSON.stringify(result, null, 2)}\n`);
  }
  const failed = result.counts.positiveSyntax.fail + result.counts.negativeSyntax.fail + result.counts.queryEvaluation.fail;
  if (failed > 0 || result.counts.positiveSyntax.pass + result.counts.negativeSyntax.pass + result.counts.queryEvaluation.pass === 0) {
    process.exitCode = 1;
  }
}

main();

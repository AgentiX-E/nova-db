import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const failures = [];
const notes = [];

function fail(message) {
  failures.push(message);
}

function readJson(rel) {
  return JSON.parse(readFileSync(join(ROOT, rel), 'utf8'));
}

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (full.endsWith('.ts') || full.endsWith('.mjs')) out.push(full);
  }
  return out;
}

function runtimeImports(file) {
  const source = readFileSync(file, 'utf8')
    .replace(/import\s+type[\s\S]*?from\s+['"][^'"]+['"];?/g, '')
    .replace(/export\s+type[\s\S]*?from\s+['"][^'"]+['"];?/g, '');
  const found = [];
  for (const match of source.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)) {
    found.push(match[1]);
  }
  return found;
}

function importGraph(entry) {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const specifier of runtimeImports(file)) {
      if (!specifier.startsWith('.')) continue;
      let target = resolve(file, '..', specifier);
      if (!existsSync(target) && existsSync(`${target}.ts`)) target = `${target}.ts`;
      if (existsSync(target) && statSync(target).isFile()) visit(target);
    }
  };
  visit(entry);
  return [...seen];
}

// 1. Documented package inventory (source: nova-db-docs package directory tree).
const documented = {
  'packages/specs': '@agentix-e/novadb-specs',
  'packages/core/ontology': '@agentix-e/novadb-core-ontology',
  'packages/node': '@agentix-e/novadb-node',
  'packages/cluster': '@agentix-e/novadb-cluster',
  'packages/federation': '@agentix-e/novadb-federation',
};
for (const [dir, name] of Object.entries(documented)) {
  const manifest = `${dir}/package.json`;
  if (!existsSync(join(ROOT, manifest))) {
    fail(`documented package directory missing: ${dir}`);
    continue;
  }
  const pkg = readJson(manifest);
  if (pkg.name !== name) fail(`${dir} must be named ${name}, found ${pkg.name}`);
}

// 2. Core ontology projection: exactly two bins and documented isolation.
const ontologyManifest = 'packages/core/ontology/package.json';
if (existsSync(join(ROOT, ontologyManifest))) {
  const pkg = readJson(ontologyManifest);
  const bins = Object.keys(pkg.bin ?? {}).sort();
  if (JSON.stringify(bins) !== JSON.stringify(['federated-worker', 'ontology-worker'])) {
    fail(`core/ontology must export exactly ontology-worker and federated-worker bins, found ${bins.join(',')}`);
  }
  for (const [bin, target] of Object.entries(pkg.bin ?? {})) {
    if (!existsSync(join(ROOT, 'packages/core/ontology', target))) {
      fail(`core/ontology bin ${bin} points to a missing file ${target}`);
    }
  }
  const ontologyWorker = join(ROOT, 'packages/core/ontology/bin/ontology-worker.mjs');
  const federatedWorker = join(ROOT, 'packages/core/ontology/bin/federated-worker.mjs');
  if (existsSync(ontologyWorker)) {
    for (const file of importGraph(ontologyWorker)) {
      if (file.includes(`${join('src', 'federation')}${'/'}`)) {
        fail(`ontology-worker must not load federation modules: ${file}`);
      }
    }
  }
  if (existsSync(federatedWorker)) {
    for (const file of importGraph(federatedWorker)) {
      if (
        file.includes(`${join('src', 'algebra')}/`) ||
        file.includes(`${join('src', 'semantics')}/`)
      ) {
        fail(`federated-worker must not load algebra or semantics modules: ${file}`);
      }
    }
  }
  for (const file of walk(join(ROOT, 'packages/core/ontology/src'))) {
    for (const specifier of runtimeImports(file)) {
      if (
        specifier === '@agentix-e/novadb-node' ||
        specifier === '@agentix-e/novadb-cluster' ||
        specifier === '@agentix-e/novadb-federation'
      ) {
        fail(`core/ontology must not depend on upper layers: ${file} imports ${specifier}`);
      }
    }
  }
  for (const dir of ['algebra', 'semantics', 'reasoning', 'shacl', 'federation']) {
    if (!existsSync(join(ROOT, 'packages/core/ontology/src', dir))) {
      fail(`core/ontology is missing documented module directory src/${dir}`);
    }
  }
}

// 3. Known placement debt ledger. Every entry must describe a state that
// still exists; fixing the deviation must delete the entry in the same change.
const KNOWN_DEVIATIONS = [
  {
    id: 'workbench-in-node',
    detail: 'Workbench backend/UI live in packages/node instead of packages/extensions/workbench',
    active: () => existsSync(join(ROOT, 'packages/node/src/workbench')) && !existsSync(join(ROOT, 'packages/extensions/workbench')),
  },
  {
    id: 'ai-in-node',
    detail: 'AI extension providers live in packages/node instead of packages/extensions/ai',
    active: () => existsSync(join(ROOT, 'packages/node/src/ai')) && !existsSync(join(ROOT, 'packages/extensions/ai')),
  },
  {
    id: 'extensions-not-created',
    detail: 'No packages/extensions/* package exists yet for ai, monitor, aws, gcp, virtualization, workbench or mqs',
    active: () => !existsSync(join(ROOT, 'packages/extensions')),
  },
  {
    id: 'ontology-grounding-missing',
    detail: 'packages/core/ontology/src/grounding is not implemented yet',
    active: () => !existsSync(join(ROOT, 'packages/core/ontology/src/grounding')),
  },
];
for (const deviation of KNOWN_DEVIATIONS) {
  if (!deviation.active()) {
    fail(`stale deviation entry ${deviation.id}: delete it from scripts/layout-gate.mjs`);
  } else {
    notes.push(`deviation ${deviation.id}: ${deviation.detail}`);
  }
}

for (const note of notes) process.stdout.write(`layout-gate: ${note}\n`);
if (failures.length > 0) {
  for (const failure of failures) process.stderr.write(`layout-gate: ${failure}\n`);
  process.exit(1);
}
process.stdout.write(`layout-gate: ${Object.keys(documented).length} documented packages checked, ${notes.length} known deviations\n`);

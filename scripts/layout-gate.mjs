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
// The kernel ontology projection is a node-local module, not a delivery package.
const documented = {
  'packages/specs': '@agentix-e/novadb-specs',
  'packages/node': '@agentix-e/novadb-node',
  'packages/cluster': '@agentix-e/novadb-cluster',
  'packages/federation': '@agentix-e/novadb-federation',
  'packages/extensions/workbench': '@agentix-e/novadb-extension-workbench',
  'packages/extensions/ai': '@agentix-e/novadb-extension-ai',
  'packages/extensions/monitor': '@agentix-e/novadb-extension-monitor',
  'packages/extensions/aws': '@agentix-e/novadb-extension-aws',
  'packages/extensions/gcp': '@agentix-e/novadb-extension-gcp',
  'packages/extensions/mqs': '@agentix-e/novadb-extension-mqs',
  'packages/extensions/dvs': '@agentix-e/novadb-extension-dvs',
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

// 2. Kernel ontology projection: node-local module with two capability bins.
const NODE_DIR = join(ROOT, 'packages/node');
const ONTOLOGY_SRC = join(NODE_DIR, 'src', 'ontology');
if (existsSync(join(ROOT, 'packages/core'))) {
  fail('packages/core must not exist: the kernel ontology projection is a node-local module');
}
if (existsSync(join(NODE_DIR, 'package.json'))) {
  const pkg = readJson('packages/node/package.json');
  const bins = Object.keys(pkg.bin ?? {}).sort();
  if (JSON.stringify(bins) !== JSON.stringify(['federated-worker', 'novadb', 'ontology-worker'])) {
    fail(`node must export novadb, ontology-worker and federated-worker bins, found ${bins.join(',')}`);
  }
  for (const bin of ['ontology-worker', 'federated-worker']) {
    const target = pkg.bin?.[bin];
    if (typeof target !== 'string' || !existsSync(join(NODE_DIR, target))) {
      fail(`node bin ${bin} points to a missing file ${String(target)}`);
    }
  }
  if (!existsSync(join(NODE_DIR, 'bin', 'novadb.ts'))) {
    fail('node bin novadb source packages/node/bin/novadb.ts is missing');
  }
  if ('@agentix-e/novadb-core-ontology' in (pkg.dependencies ?? {})) {
    fail('node must not depend on @agentix-e/novadb-core-ontology');
  }
  if (existsSync(join(NODE_DIR, 'package.json'))) {
    const workspace = readFileSync(join(ROOT, 'pnpm-workspace.yaml'), 'utf8');
    if (workspace.includes('packages/core/*')) {
      fail('pnpm-workspace.yaml must not list packages/core/*');
    }
  }
  const ontologyWorker = join(NODE_DIR, 'bin', 'ontology-worker.mjs');
  const federatedWorker = join(NODE_DIR, 'bin', 'federated-worker.mjs');
  if (existsSync(ontologyWorker)) {
    for (const file of importGraph(ontologyWorker)) {
      if (file.includes(`${join('src', 'ontology', 'federation')}${'/'}`)) {
        fail(`ontology-worker must not load federation modules: ${file}`);
      }
    }
  }
  if (existsSync(federatedWorker)) {
    for (const file of importGraph(federatedWorker)) {
      if (
        file.includes(`${join('src', 'ontology', 'algebra')}${'/'}`) ||
        file.includes(`${join('src', 'ontology', 'semantics')}${'/'}`)
      ) {
        fail(`federated-worker must not load algebra or semantics modules: ${file}`);
      }
    }
  }
  for (const file of walk(ONTOLOGY_SRC)) {
    for (const specifier of runtimeImports(file)) {
      if (!specifier.startsWith('.')) continue;
      const target = resolve(file, '..', specifier);
      const insideOntology = target === ONTOLOGY_SRC || target.startsWith(`${ONTOLOGY_SRC}${'/'}`);
      const isErrors = target === join(NODE_DIR, 'src', 'errors.ts');
      if (!insideOntology && !isErrors) {
        fail(`ontology module must stay inside src/ontology or src/errors.ts: ${file} imports ${specifier}`);
      }
    }
  }
  for (const file of walk(join(NODE_DIR, 'src')).concat(walk(join(NODE_DIR, 'test')))) {
    for (const specifier of runtimeImports(file)) {
      if (specifier === '@agentix-e/novadb-core-ontology') {
        fail(`stale core ontology package import: ${file}`);
      }
    }
  }
  for (const dir of ['algebra', 'semantics', 'reasoning', 'shacl', 'federation', 'grounding', 'projection']) {
    if (!existsSync(join(ONTOLOGY_SRC, dir))) {
      fail(`node ontology projection is missing documented module directory src/ontology/${dir}`);
    }
  }
}

// 2b. Extension packages: Workbench and AI live under packages/extensions/*,
// never inside packages/node, and never import the node package.
for (const legacy of ['src/workbench', 'src/ai', 'ui']) {
  if (existsSync(join(NODE_DIR, legacy))) {
    fail(`packages/node/${legacy} must not exist: extension code lives under packages/extensions/*`);
  }
}
const nodePkg = existsSync(join(NODE_DIR, 'package.json')) ? readJson('packages/node/package.json') : {};
for (const dep of Object.keys(nodePkg.dependencies ?? {})) {
  if (dep.startsWith('@agentix-e/nl2charts-')) {
    fail(`node must not depend on chart packages: ${dep}`);
  }
}
for (const ext of ['workbench', 'ai', 'monitor', 'aws', 'gcp', 'mqs']) {
  const dep = `@agentix-e/novadb-extension-${ext}`;
  if (nodePkg.dependencies?.[dep] !== 'workspace:*') {
    fail(`node must depend on ${dep} via workspace:* as the composition root`);
  }
}
if (nodePkg.dependencies?.['@agentix-e/novadb-extension-dvs'] !== 'workspace:*') {
  fail('node must depend on @agentix-e/novadb-extension-dvs via workspace:* as the composition root');
}
const serverSource = existsSync(join(NODE_DIR, 'src', 'http', 'server.ts'))
  ? readFileSync(join(NODE_DIR, 'src', 'http', 'server.ts'), 'utf8')
  : '';
for (const literal of ["'/workbench/", "'/llm/", "'/embedding/", "'/v1/chat", "'/v1/models", "'/admin/llm/"]) {
  if (serverSource.includes(literal)) {
    fail(`node HTTP server must not inline extension route ${literal}`);
  }
}
if (!readFileSync(join(ROOT, 'pnpm-workspace.yaml'), 'utf8').includes('packages/extensions/*')) {
  fail('pnpm-workspace.yaml must include packages/extensions/*');
}

const WORKBENCH_DIR = join(ROOT, 'packages/extensions/workbench');
if (existsSync(join(WORKBENCH_DIR, 'package.json'))) {
  const pkg = readJson('packages/extensions/workbench/package.json');
  if (pkg.name !== '@agentix-e/novadb-extension-workbench') {
    fail(`workbench package name mismatch: ${pkg.name}`);
  }
  const bins = Object.keys(pkg.bin ?? {});
  if (JSON.stringify(bins) !== JSON.stringify(['workbench-gateway'])) {
    fail(`workbench must expose exactly one bin workbench-gateway, found ${bins.join(',')}`);
  }
  const binTarget = pkg.bin?.['workbench-gateway'];
  if (typeof binTarget !== 'string' || !existsSync(join(WORKBENCH_DIR, binTarget))) {
    fail(`workbench bin workbench-gateway points to a missing file ${String(binTarget)}`);
  }
  const exportKeys = Object.keys(pkg.exports ?? {}).sort();
  if (JSON.stringify(exportKeys) !== JSON.stringify(['.', './ui', './ui/*'])) {
    fail(`workbench exports must be ., ./ui and ./ui/*, found ${exportKeys.join(',')}`);
  }
  if (pkg.exports?.['./ui'] !== './ui/index.html') {
    fail('workbench ./ui export must resolve to ./ui/index.html');
  }
  if (pkg.exports?.['./ui/*'] !== './ui/*') {
    fail('workbench ./ui/* export must resolve to ./ui/*');
  }
  for (const asset of ['app.mjs', 'chart-shape.mjs', 'index.html', 'renderers.mjs', 'style.css']) {
    if (!existsSync(join(WORKBENCH_DIR, 'ui', asset))) {
      fail(`workbench UI asset missing: ui/${asset}`);
    }
  }
  for (const dep of Object.keys(pkg.dependencies ?? {})) {
    const allowed =
      dep === '@agentix-e/novadb-specs' ||
      dep === '@agentix-e/db-node' ||
      dep.startsWith('@agentix-e/nl2charts-');
    if (!allowed) fail(`workbench declares an unexpected runtime dependency: ${dep}`);
  }
  if ('@agentix-e/novadb-node' in (pkg.dependencies ?? {})) {
    fail('workbench must not depend on @agentix-e/novadb-node');
  }
  const sources = walk(join(WORKBENCH_DIR, 'src')).concat(walk(join(WORKBENCH_DIR, 'bin')));
  for (const file of sources) {
    for (const specifier of runtimeImports(file)) {
      if (
        specifier === '@agentix-e/novadb-node' ||
        specifier.startsWith('@agentix-e/novadb-node/') ||
        specifier === '@agentix-e/novadb-extension-ai' ||
        specifier.startsWith('@agentix-e/novadb-extension-ai/')
      ) {
        fail(`workbench must not import ${specifier}: ${file}`);
      }
    }
  }
  for (const file of importGraph(join(WORKBENCH_DIR, 'bin', 'workbench-gateway.mjs'))) {
    if (!file.startsWith(`${WORKBENCH_DIR}${'/'}`)) {
      fail(`workbench gateway bin must stay inside its package: ${file}`);
    }
  }
}

const AI_DIR = join(ROOT, 'packages/extensions/ai');
if (existsSync(join(AI_DIR, 'package.json'))) {
  const pkg = readJson('packages/extensions/ai/package.json');
  if (pkg.name !== '@agentix-e/novadb-extension-ai') {
    fail(`ai package name mismatch: ${pkg.name}`);
  }
  if (pkg.bin !== undefined) {
    fail('ai extension must not declare a bin');
  }
  const exportKeys = Object.keys(pkg.exports ?? {}).sort();
  if (JSON.stringify(exportKeys) !== JSON.stringify(['.', './embedding', './llm', './ontology'])) {
    fail(`ai exports must be ., ./llm, ./embedding and ./ontology, found ${exportKeys.join(',')}`);
  }
  for (const [key, target] of Object.entries(pkg.exports ?? {})) {
    const conditions = Object.keys(target ?? {}).sort();
    if (JSON.stringify(conditions) !== JSON.stringify(['development', 'import', 'types'])) {
      fail(`ai export ${key} must expose development, import and types conditions`);
    }
  }
  if (Object.keys(pkg.dependencies ?? {}).length !== 0) {
    fail(`ai extension must declare an empty runtime dependency closure, found ${Object.keys(pkg.dependencies ?? {}).join(',')}`);
  }
  if (pkg.devDependencies?.['@agentix-e/novadb-specs'] !== 'workspace:*') {
    fail('ai extension must declare @agentix-e/novadb-specs as a workspace devDependency');
  }
  const sources = walk(join(AI_DIR, 'src'));
  for (const file of sources) {
    for (const specifier of runtimeImports(file)) {
      if (!specifier.startsWith('.') && !specifier.startsWith('node:')) {
        fail(`ai extension runtime import must be relative or node builtin: ${file} imports ${specifier}`);
      }
      if (
        specifier === '@agentix-e/novadb-node' ||
        specifier.startsWith('@agentix-e/novadb-node/') ||
        specifier === '@agentix-e/novadb-extension-workbench' ||
        specifier.startsWith('@agentix-e/novadb-extension-workbench/')
      ) {
        fail(`ai extension must not import ${specifier}: ${file}`);
      }
    }
  }
}

// 2c. Remaining extension packages (monitor, aws, gcp, mqs, dvs) own their
// runtime dependency closures and never import the node package or each other.
// The AWS extension is the one documented exception: its design mandates the
// official AWS SDK v3 clients plus the OpenSearch client, so it may declare
// only that closed allowlist. Every other extension stays dependency free.
const AWS_SDK_DEPENDENCIES = new Set([
  '@aws-sdk/client-cloudwatch',
  '@aws-sdk/client-cloudwatch-logs',
  '@aws-sdk/client-dynamodb',
  '@aws-sdk/client-kinesis',
  '@aws-sdk/client-rds-data',
  '@aws-sdk/client-s3',
  '@aws-sdk/client-sns',
  '@aws-sdk/client-sqs',
  '@aws-sdk/credential-providers',
  '@opensearch-project/opensearch',
  '@smithy/node-http-handler',
]);
const EXTRA_EXTENSION_DIRS = [
  'packages/extensions/monitor',
  'packages/extensions/aws',
  'packages/extensions/gcp',
  'packages/extensions/mqs',
  'packages/extensions/dvs',
];
for (const dir of EXTRA_EXTENSION_DIRS) {
  const manifestPath = join(ROOT, dir, 'package.json');
  if (!existsSync(manifestPath)) {
    fail(`documented package manifest missing: ${dir}/package.json`);
    continue;
  }
  const pkg = readJson(`${dir}/package.json`);
  const exportKeys = Object.keys(pkg.exports ?? {});
  if (JSON.stringify(exportKeys) !== JSON.stringify(['.'])) {
    fail(`${dir} must expose only the root export, found ${exportKeys.join(',')}`);
  }
  const conditions = Object.keys(pkg.exports?.['.'] ?? {}).sort();
  if (JSON.stringify(conditions) !== JSON.stringify(['development', 'import', 'types'])) {
    fail(`${dir} root export must expose development, import and types conditions`);
  }
  if (pkg.bin !== undefined) {
    fail(`${dir} must not declare a bin`);
  }
  const dependencyNames = Object.keys(pkg.dependencies ?? {});
  const awsException = dir === 'packages/extensions/aws';
  if (awsException) {
    for (const dependency of dependencyNames) {
      if (!AWS_SDK_DEPENDENCIES.has(dependency)) {
        fail(`${dir} may only depend on the documented AWS SDK allowlist, found ${dependency}`);
      }
    }
  } else if (dependencyNames.length !== 0) {
    fail(`${dir} must declare an empty runtime dependency closure`);
  }
  if (pkg.devDependencies?.['@agentix-e/novadb-specs'] !== 'workspace:*') {
    fail(`${dir} must declare @agentix-e/novadb-specs as a workspace devDependency`);
  }
  for (const file of walk(join(ROOT, dir, 'src'))) {
    for (const specifier of runtimeImports(file)) {
      if (!specifier.startsWith('.') && !specifier.startsWith('node:')) {
        const allowedSdk = awsException && AWS_SDK_DEPENDENCIES.has(specifier);
        if (!allowedSdk) {
          fail(`${dir} runtime import must be relative or node builtin: ${file} imports ${specifier}`);
        }
      }
      if (specifier.startsWith('@agentix-e/')) {
        fail(`${dir} must not import a NovaDB package at runtime: ${file} imports ${specifier}`);
      }
    }
  }
}

// 3. Known placement debt ledger. Every entry must describe a state that
// still exists; fixing the deviation must delete the entry in the same change.
const KNOWN_DEVIATIONS = [];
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

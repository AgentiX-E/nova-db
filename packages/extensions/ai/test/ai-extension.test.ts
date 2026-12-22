import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AI_CAPABILITIES,
  AI_ONTOLOGY_CAPABILITIES,
  NovaError,
  isAiCapability,
  isAiOntologyCapability,
  isExtensionErrorCode,
  normalizeAiCapabilities,
} from '../src/index.ts';
import { isPlainObject } from '../src/support/primitives.ts';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, '..');

interface PackageManifest {
  readonly name: string;
  readonly bin?: Record<string, string>;
  readonly exports?: Record<string, unknown>;
  readonly dependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (full.endsWith('.ts')) out.push(full);
  }
  return out;
}

test('AI extension manifest matches the documented delivery unit', () => {
  const manifest = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')) as PackageManifest;
  assert.equal(manifest.name, '@agentix-e/novadb-extension-ai');
  assert.deepEqual(manifest.dependencies, {});
  assert.equal(manifest.bin, undefined);
  assert.deepEqual(Object.keys(manifest.exports ?? {}).sort(), ['.', './embedding', './llm', './ontology']);
  for (const target of Object.values(manifest.exports ?? {})) {
    assert.deepEqual(Object.keys(target as Record<string, string>).sort(), ['development', 'import', 'types']);
  }
  assert.equal(manifest.devDependencies?.['@agentix-e/novadb-specs'], 'workspace:*');
});

test('AI extension sources never import the node package or sibling extensions', () => {
  const imports: string[] = [];
  for (const file of sourceFiles(join(pkgRoot, 'src'))) {
    for (const match of readFileSync(file, 'utf8').matchAll(/from\s+'([^']+)'/g)) {
      const specifier = match[1];
      if (specifier !== undefined) imports.push(specifier);
    }
  }
  for (const forbidden of ['@agentix-e/novadb-node', '@agentix-e/novadb-extension-workbench', '@agentix-e/db-node']) {
    assert.equal(imports.some((name) => name === forbidden || name.startsWith(`${forbidden}/`)), false, forbidden);
  }
});

test('AI capability set is closed, validated and de-duplicated', () => {
  assert.deepEqual([...AI_CAPABILITIES], [
    'ai.llm',
    'ai.embedding',
    'ai.ontology.learning',
    'ai.ontology.grounding',
    'ai.ontology.sync',
  ]);
  assert.equal(isAiCapability('ai.llm'), true);
  assert.equal(isAiCapability('ai.other'), false);
  assert.deepEqual(normalizeAiCapabilities(['ai.llm', 'ai.embedding', 'ai.llm']), ['ai.llm', 'ai.embedding']);
  assert.deepEqual(normalizeAiCapabilities([]), []);
  assert.throws(
    () => normalizeAiCapabilities(['ai.llm', 'ai.unknown']),
    (error: unknown) => {
      assert.ok(error instanceof NovaError);
      assert.equal(error.code, 'E_AI_BAD_REQUEST');
      assert.equal(error.status, 422);
      assert.deepEqual(error.context, { capability: 'ai.unknown' });
      return true;
    },
  );
});

test('ontology capability projection only exposes the ai.ontology namespace', () => {
  assert.deepEqual([...AI_ONTOLOGY_CAPABILITIES], [
    'ai.ontology.learning',
    'ai.ontology.grounding',
    'ai.ontology.sync',
  ]);
  assert.equal(isAiOntologyCapability('ai.ontology.learning'), true);
  assert.equal(isAiOntologyCapability('ai.llm'), false);
  assert.equal(isAiOntologyCapability('ai.unknown'), false);
});

test('AI extension error catalogue keeps status, fallback and structured recognition', () => {
  assert.equal(isExtensionErrorCode('E_AI_BAD_REQUEST'), true);
  assert.equal(isExtensionErrorCode('E_NOT_IN_CATALOG'), false);
  const fallback = new NovaError('E_NOT_IN_CATALOG', 'custom detail', { source: 'test' });
  assert.equal(fallback.status, 500);
  assert.equal(fallback.title, 'Internal error');
  assert.equal(fallback.retryable, true);
  assert.equal(fallback.message, 'custom detail');
  const problem = fallback.toProblem();
  assert.equal(problem.type, 'urn:novadb:error:E_NOT_IN_CATALOG');
  assert.equal(problem.detail, 'custom detail');
  assert.deepEqual(problem.context, { source: 'test' });
  assert.equal(problem.engineWriteDelta, 0);

  const bare = new NovaError('E_AI_PROVIDER_NOT_FOUND');
  assert.equal(bare.message, 'No provider is registered for the token');
  assert.equal(bare.toProblem().detail, undefined);

  const structural = Object.assign(new Error('external'), {
    code: 'E_AI_BAD_REQUEST',
    status: 422,
    title: 'AI request or provider descriptor is malformed',
    retryable: false,
    toProblem: () => ({}),
  });
  assert.equal(structural instanceof NovaError, true);
  assert.equal(new Error('plain') instanceof NovaError, false);
  assert.equal(({} as unknown) instanceof NovaError, false);
  const unknown = Object.assign(new Error('unknown'), { ...structural, code: 'E_UNKNOWN' });
  assert.equal(unknown instanceof NovaError, false);
  const incomplete = Object.assign(new Error('incomplete'), {
    code: 'E_AI_BAD_REQUEST',
    status: 422,
    title: 'x',
    retryable: 'no',
    toProblem: () => ({}),
  });
  assert.equal(incomplete instanceof NovaError, false);
});

test('shared primitive recognises only plain JSON objects', () => {
  assert.equal(isPlainObject({}), true);
  assert.equal(isPlainObject(Object.create(null)), true);
  assert.equal(isPlainObject(null), false);
  assert.equal(isPlainObject([]), false);
  assert.equal(isPlainObject(new Date()), false);
  assert.equal(isPlainObject('value'), false);
});

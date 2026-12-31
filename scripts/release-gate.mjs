#!/usr/bin/env node
// Release readiness gate for the NovaDB workspace packages.
//
// Packs every package with pnpm (the repository package manager, so workspace
// dependency ranges are rewritten and publishConfig overrides apply), unpacks
// the tarball in memory with node built-ins, and verifies the artifact a
// consumer would actually install: manifest metadata, export and bin targets,
// dependency ranges, bundled license and readme, forbidden test or map files,
// secret markers and size budgets.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import process from 'node:process';
import { gunzipSync } from 'node:zlib';

const DEFAULT_ROOT = resolve(new URL('..', import.meta.url).pathname);
const REPOSITORY_URL = 'https://github.com/AgentiX-E/nova-db.git';
const HOMEPAGE_PREFIX = 'https://github.com/AgentiX-E/nova-db/tree/master/';
const ISSUES_URL = 'https://github.com/AgentiX-E/nova-db/issues';
const REQUIRED_NODE_ENGINE = '>=22.18';
const MAX_TARBALL_BYTES = 2_000_000;
const MAX_FILES_PER_PACKAGE = 400;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const FORBIDDEN_PATHS = [
  { pattern: /^package\/dist\/test(\/|$)/, message: 'compiled test files must not be published' },
  { pattern: /\/tsconfig\.tsbuildinfo$/, message: 'TypeScript build info must not be published' },
  { pattern: /\.map$/, message: 'source maps must not be published' },
  { pattern: /^package\/src\//, message: 'package source must not be published' },
  { pattern: /(^|\/)node_modules\//, message: 'node_modules must not be published' },
  { pattern: /(^|\/)coverage\//, message: 'coverage output must not be published' },
  { pattern: /^package\/\.git\//, message: 'git metadata must not be published' },
  { pattern: /(^|\/)\.env(\.|$)/, message: 'environment files must not be published' },
  { pattern: /\.test\.[cm]?[jt]s$/, message: 'test sources must not be published' },
  { pattern: /(^|\/)\.DS_Store$/, message: 'host artifacts must not be published' },
];
const TEXT_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.json', '.md', '.css', '.html', '.svg', '.txt', '.map',
]);
const SECRET_PATTERNS = [
  { pattern: /github_pat_[A-Za-z0-9_]{20,}/, message: 'hard-coded GitHub token' },
  { pattern: /\bsk-[A-Za-z0-9_-]{20,}/, message: 'hard-coded provider key' },
  { pattern: /BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY/, message: 'private key material' },
  { pattern: /DEEPSEEK_API_KEY=/, message: 'assigned DeepSeek key marker' },
  { pattern: /ZHIPU_API_KEY=/, message: 'assigned Zhipu key marker' },
  { pattern: /\/(?:root|Users)\/[A-Za-z0-9._-]+\//, message: 'absolute developer home path' },
];

function parseArguments(argv) {
  const options = { root: DEFAULT_ROOT, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') {
      options.json = true;
    } else if (arg === '--root') {
      const value = argv[index + 1];
      if (value === undefined) throw new Error('--root requires a directory argument');
      options.root = resolve(value);
      index += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function collectPackages(root) {
  const packages = [];
  const roots = [
    ['packages', join(root, 'packages')],
    ['extensions', join(root, 'packages', 'extensions')],
  ];
  for (const [kind, base] of roots) {
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base).sort()) {
      const dir = join(base, name);
      if (!existsSync(join(dir, 'package.json'))) continue;
      const relDir = relative(root, dir).split('\\').join('/');
      packages.push({ name, dir, relDir });
    }
  }
  return packages;
}

function readString(buffer, start, length) {
  const slice = buffer.subarray(start, start + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8');
}

function parsePaxPath(text) {
  let path = null;
  for (const line of text.split('\n')) {
    const match = /^\d+ path=(.*)$/.exec(line);
    if (match !== null) path = match[1];
  }
  return path;
}

// Minimal ustar reader sufficient for npm tarballs, including PAX long paths.
function parseTarball(tarball) {
  const bytes = gunzipSync(tarball);
  const files = new Map();
  let offset = 0;
  let pendingPath = null;
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = readString(header, 0, 100);
    const prefix = readString(header, 345, 155);
    const rawSize = readString(header, 124, 12).trim();
    const size = rawSize === '' ? 0 : Number.parseInt(rawSize, 8);
    if (!Number.isFinite(size) || size < 0) throw new Error(`invalid tar entry size: ${rawSize}`);
    const type = String.fromCharCode(header[156] === 0 ? 48 : header[156]);
    const dataStart = offset + 512;
    const data = bytes.subarray(dataStart, dataStart + size);
    if (type === 'x') {
      const paxPath = parsePaxPath(data.toString('utf8'));
      if (paxPath !== null) pendingPath = paxPath;
    } else if (type === '0' || type === '7') {
      files.set(pendingPath ?? (prefix === '' ? name : `${prefix}/${name}`), data);
      pendingPath = null;
    } else {
      pendingPath = null;
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return files;
}

function stripDevelopment(value) {
  if (Array.isArray(value)) return value.map(stripDevelopment);
  if (value !== null && typeof value === 'object') {
    const result = {};
    for (const [key, child] of Object.entries(value)) {
      if (key === 'development') continue;
      const stripped = stripDevelopment(child);
      if (stripped !== null && typeof stripped === 'object' && !Array.isArray(stripped) && Object.keys(stripped).length === 0) {
        continue;
      }
      result[key] = stripped;
    }
    return result;
  }
  return value;
}

function collectTargets(value, out = []) {
  if (typeof value === 'string') {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectTargets(item, out);
  } else if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) collectTargets(child, out);
  }
  return out;
}

function targetExists(files, target) {
  if (typeof target !== 'string' || !target.startsWith('./')) return false;
  if (target.includes('..') || target.includes('\\')) return false;
  const relativeTarget = target.slice(2);
  const star = relativeTarget.indexOf('*');
  if (star !== -1) {
    const prefix = `package/${relativeTarget.slice(0, star)}`;
    for (const path of files.keys()) {
      if (path.startsWith(prefix) && path.length > prefix.length) return true;
    }
    return false;
  }
  return files.has(`package/${relativeTarget}`);
}

function textExtension(path) {
  const dot = path.lastIndexOf('.');
  return dot === -1 ? '' : path.slice(dot);
}

function packPackage(dir) {
  const destination = mkdtempSync(join(tmpdir(), 'novadb-release-gate-'));
  try {
    const run = spawnSync('pnpm', ['pack', '--pack-destination', destination], {
      cwd: dir,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    if (run.error) return { error: `pnpm pack could not start: ${run.error.message}` };
    if (run.status !== 0) {
      const detail = `${run.stderr ?? ''}${run.stdout ?? ''}`.trim().split('\n').slice(-4).join(' | ');
      return { error: `pnpm pack exited ${String(run.status)}: ${detail}` };
    }
    const archives = readdirSync(destination).filter((name) => name.endsWith('.tgz'));
    if (archives.length !== 1) return { error: `expected one tarball, found ${archives.length}` };
    const tarball = readFileSync(join(destination, archives[0]));
    return { tarball, archiveName: archives[0] };
  } finally {
    rmSync(destination, { recursive: true, force: true });
  }
}

function checkPackage(context, pkg) {
  const { rootLicenseHash, inventory } = context;
  const violations = [];
  const fail = (message) => violations.push(`${pkg.relDir}: ${message}`);
  const manifestPath = join(pkg.dir, 'package.json');
  if (!existsSync(manifestPath)) {
    fail('package.json is missing');
    return { violations, files: 0, tarballBytes: 0 };
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    fail(`package.json is not valid JSON: ${error.message}`);
    return { violations, files: 0, tarballBytes: 0 };
  }
  const packedResult = packPackage(pkg.dir);
  if (packedResult.error !== undefined) {
    fail(packedResult.error);
    return { violations, files: 0, tarballBytes: 0 };
  }
  let files;
  try {
    files = parseTarball(packedResult.tarball);
  } catch (error) {
    fail(`tarball could not be read: ${error.message}`);
    return { violations, files: 0, tarballBytes: packedResult.tarball.length };
  }
  const tarballBytes = packedResult.tarball.length;
  const packedBytes = files.get('package/package.json');
  if (packedBytes === undefined) {
    fail('tarball is missing package/package.json');
    return { violations, files: files.size, tarballBytes };
  }
  let packed;
  try {
    packed = JSON.parse(packedBytes.toString('utf8'));
  } catch (error) {
    fail(`packed package.json is not valid JSON: ${error.message}`);
    return { violations, files: files.size, tarballBytes };
  }
  if (packed.name !== manifest.name) fail(`packed name ${String(packed.name)} differs from manifest ${String(manifest.name)}`);
  if (typeof packed.name !== 'string' || !packed.name.startsWith('@agentix-e/novadb-')) {
    fail(`unexpected package name ${String(packed.name)}`);
  }
  if (typeof packed.version !== 'string' || !SEMVER.test(packed.version)) {
    fail(`version must be exact semver, found ${String(packed.version)}`);
  }
  if (typeof packed.description !== 'string' || packed.description.trim() === '') fail('description is missing');
  if (packed.license !== 'Apache-2.0') fail(`license must be Apache-2.0, found ${String(packed.license)}`);
  if (packed.type !== 'module') fail(`type must be module, found ${String(packed.type)}`);
  if (packed.engines?.node !== REQUIRED_NODE_ENGINE) {
    fail(`engines.node must be ${REQUIRED_NODE_ENGINE}, found ${String(packed.engines?.node)}`);
  }
  if (packed.publishConfig?.access !== 'public') fail('publishConfig.access must be public');
  if (packed.repository?.type !== 'git' || packed.repository?.url !== REPOSITORY_URL) {
    fail(`repository must point to ${REPOSITORY_URL}`);
  }
  if (packed.repository?.directory !== pkg.relDir) {
    fail(`repository.directory must be ${pkg.relDir}, found ${String(packed.repository?.directory)}`);
  }
  if (packed.homepage !== `${HOMEPAGE_PREFIX}${pkg.relDir}#readme`) {
    fail(`homepage must be ${HOMEPAGE_PREFIX}${pkg.relDir}#readme`);
  }
  if (packed.bugs?.url !== ISSUES_URL) fail(`bugs.url must be ${ISSUES_URL}`);

  if (manifest.exports !== undefined) {
    const expectedExports = stripDevelopment(manifest.exports);
    if (JSON.stringify(packed.exports ?? null) !== JSON.stringify(expectedExports)) {
      fail('packed exports must equal manifest exports without the development condition');
    }
  }
  if (JSON.stringify(packed.exports ?? {}).includes('"development"')) {
    fail('packed exports must not expose the development condition');
  }
  if (packed.main !== manifest.main) fail(`packed main ${String(packed.main)} differs from manifest ${String(manifest.main)}`);
  if (packed.types !== manifest.types) fail(`packed types ${String(packed.types)} differs from manifest ${String(manifest.types)}`);
  for (const target of collectTargets(packed.exports ?? {})) {
    if (!targetExists(files, target)) fail(`missing export target ${target}`);
  }
  for (const field of ['main', 'types']) {
    const target = packed[field];
    if (target !== undefined && !targetExists(files, target)) fail(`missing ${field} target ${String(target)}`);
  }
  if (packed.bin !== undefined) {
    if (packed.bin === null || typeof packed.bin !== 'object' || Array.isArray(packed.bin)) {
      fail('bin must be an object');
    } else {
      for (const [name, target] of Object.entries(packed.bin)) {
        if (!targetExists(files, target)) {
          fail(`missing bin target ${name} -> ${String(target)}`);
          continue;
        }
        const content = files.get(`package/${target.slice(2)}`).toString('utf8');
        if (!content.startsWith('#!/usr/bin/env node\n')) {
          fail(`bin ${name} must start with a node shebang`);
        }
      }
    }
  }

  const license = files.get('package/LICENSE');
  if (license === undefined) {
    fail('tarball is missing LICENSE');
  } else if (rootLicenseHash !== null && createHash('sha256').update(license).digest('hex') !== rootLicenseHash) {
    fail('packaged LICENSE differs from the repository LICENSE');
  }
  const readme = files.get('package/README.md');
  if (readme === undefined) {
    fail('tarball is missing README.md');
  } else {
    const text = readme.toString('utf8');
    if (text.trim() === '') fail('packaged README.md is empty');
    if (typeof packed.name === 'string' && !text.startsWith(`# ${packed.name}\n`)) {
      fail(`packaged README.md must start with "# ${packed.name}"`);
    }
  }

  const internal = new Map();
  for (const item of inventory) internal.set(item.name, item.version);
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    const entries = packed[field];
    if (entries === undefined) continue;
    if (entries === null || typeof entries !== 'object' || Array.isArray(entries)) {
      fail(`${field} must be an object`);
      continue;
    }
    for (const [dep, spec] of Object.entries(entries)) {
      if (typeof spec !== 'string') {
        fail(`${field}.${dep} must be a string`);
        continue;
      }
      if (/workspace:|file:|link:|portal:|^git|^http/.test(spec)) {
        fail(`${field}.${dep} uses an unpublishable range ${spec}`);
        continue;
      }
      if (internal.has(dep)) {
        if (spec !== internal.get(dep)) {
          fail(`${field}.${dep} must resolve to workspace version ${internal.get(dep)}, found ${spec}`);
        }
        if (spec !== packed.version) fail(`${field}.${dep} version ${spec} differs from package version ${String(packed.version)}`);
      } else if (!SEMVER.test(spec)) {
        fail(`${field}.${dep} must be pinned to an exact version, found ${spec}`);
      }
    }
  }

  for (const path of files.keys()) {
    for (const rule of FORBIDDEN_PATHS) {
      if (rule.pattern.test(path)) fail(`${rule.message}: ${path}`);
    }
    if (!TEXT_EXTENSIONS.has(textExtension(path))) continue;
    const content = files.get(path).toString('utf8');
    for (const rule of SECRET_PATTERNS) {
      if (rule.pattern.test(content)) fail(`${rule.message}: ${path}`);
    }
  }
  if (tarballBytes > MAX_TARBALL_BYTES) {
    fail(`tarball is ${tarballBytes} bytes, above the ${MAX_TARBALL_BYTES} byte budget`);
  }
  if (files.size > MAX_FILES_PER_PACKAGE) {
    fail(`tarball packs ${files.size} files, above the ${MAX_FILES_PER_PACKAGE} file budget`);
  }
  return { violations, files: files.size, tarballBytes, name: packed.name, version: packed.version };
}

function run() {
  const options = parseArguments(process.argv.slice(2));
  const violations = [];
  if (!existsSync(options.root)) throw new Error(`root directory does not exist: ${options.root}`);
  const licenseBuffer = existsSync(join(options.root, 'LICENSE')) ? readFileSync(join(options.root, 'LICENSE')) : null;
  if (licenseBuffer === null) violations.push('repository root LICENSE is missing');
  const rootLicenseHash = licenseBuffer === null ? null : createHash('sha256').update(licenseBuffer).digest('hex');
  const discovered = collectPackages(options.root);
  if (discovered.length === 0) violations.push('no workspace packages found under packages/ or packages/extensions/');
  const inventory = [];
  for (const pkg of discovered) {
    let manifest = {};
    try {
      manifest = JSON.parse(readFileSync(join(pkg.dir, 'package.json'), 'utf8'));
    } catch {
      manifest = {};
    }
    inventory.push({ name: String(manifest.name ?? ''), version: String(manifest.version ?? ''), relDir: pkg.relDir });
  }
  const versions = new Set(inventory.map((item) => item.version));
  if (versions.size > 1) violations.push(`all workspace packages must share one release version, found ${[...versions].join(', ')}`);
  const results = [];
  for (const pkg of discovered) {
    const result = checkPackage({ rootLicenseHash, inventory }, pkg);
    violations.push(...result.violations);
    results.push({
      package: pkg.relDir,
      name: result.name ?? inventory.find((item) => item.relDir === pkg.relDir)?.name ?? pkg.relDir,
      version: result.version ?? null,
      files: result.files,
      tarballBytes: result.tarballBytes,
      pass: result.violations.length === 0,
    });
  }
  const pass = violations.length === 0;
  const totalBytes = results.reduce((sum, item) => sum + item.tarballBytes, 0);
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ pass, packages: results, totalTarballBytes: totalBytes, violations }, null, 2)}\n`);
  } else {
    for (const item of results) {
      process.stdout.write(`${item.pass ? 'PASS' : 'FAIL'} ${item.name} files=${item.files} tarball=${item.tarballBytes}\n`);
    }
    for (const violation of violations) process.stderr.write(`${violation}\n`);
    if (pass) {
      process.stdout.write(
        `release-gate: ${results.length} packages checked, 0 violations, total tarball ${totalBytes} bytes\n`,
      );
    } else {
      process.stderr.write(`release-gate: ${violations.length} violations across ${results.length} packages\n`);
    }
  }
  if (!pass) process.exitCode = 1;
}

run();

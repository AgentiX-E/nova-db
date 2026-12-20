// Links the pinned db-stack checkout at .upstream/db-stack and builds the
// @agentix-e/db-node subpaths NovaDB imports. The clone is shallow, the source
// digests in upstream.lock.json are verified, and nothing is copied into this
// repository: the dependency stays a link to the upstream working tree.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LOCK = JSON.parse(readFileSync(join(ROOT, 'upstream.lock.json'), 'utf8'));
const LINK_DIR = join(ROOT, '.upstream');
const CHECKOUT = join(LINK_DIR, 'db-stack');
const OUTPUTS = [
  'packages/node/dist/index.js',
  'packages/node/dist/audit/index.js',
  'packages/node/dist/auth/index.js',
  'packages/node/dist/core/index.js',
];

function fail(message) {
  process.stderr.write(`link-upstream: ${message}\n`);
  process.exit(1);
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.status !== 0) {
    process.stderr.write(result.stdout ?? '');
    process.stderr.write(result.stderr ?? '');
    fail(`${command} ${args.join(' ')} failed in ${cwd}`);
  }
  return (result.stdout ?? '').trim();
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

mkdirSync(LINK_DIR, { recursive: true });
if (!existsSync(CHECKOUT)) {
  const override = process.env.DBSTACK_ROOT;
  if (override !== undefined && override.length > 0) {
    symlinkSync(resolve(override), CHECKOUT, 'dir');
  } else {
    mkdirSync(CHECKOUT, { recursive: true });
    run('git', ['init', '-q'], CHECKOUT);
    run('git', ['remote', 'add', 'origin', `https://github.com/${LOCK.repository}.git`], CHECKOUT);
    run('git', ['fetch', '--depth', '1', 'origin', LOCK.commit], CHECKOUT);
    run('git', ['checkout', '-q', 'FETCH_HEAD'], CHECKOUT);
  }
}

const head = run('git', ['rev-parse', 'HEAD'], CHECKOUT);
if (head !== LOCK.commit) {
  fail(`.upstream/db-stack is at ${head}, expected ${LOCK.commit}`);
}
for (const [path, digest] of Object.entries(LOCK.sources)) {
  const actual = sha256(join(CHECKOUT, path));
  if (actual !== digest) {
    fail(`${path} digest ${actual} does not match upstream.lock.json`);
  }
}

const stamp = join(CHECKOUT, '.novadb-linked-build');
const built =
  OUTPUTS.every((output) => existsSync(join(CHECKOUT, output))) &&
  existsSync(stamp) &&
  readFileSync(stamp, 'utf8').trim() === LOCK.commit;
if (!built) {
  run(
    'pnpm',
    ['install', '--frozen-lockfile', '--filter', `${LOCK.package}...`, '--registry=https://registry.npmjs.org'],
    CHECKOUT,
  );
  run('pnpm', ['--filter', `${LOCK.package}...`, 'build'], CHECKOUT);
  for (const output of OUTPUTS) {
    if (!existsSync(join(CHECKOUT, output))) fail(`missing build output ${output}`);
  }
  writeFileSync(stamp, `${LOCK.commit}\n`);
}

process.stdout.write(
  `link-upstream: ${LOCK.repository}@${LOCK.commit.slice(0, 7)} ${LOCK.package}@${LOCK.packageVersion} linked at .upstream/db-stack\n`,
);

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import process from 'node:process';

const ROOT = new URL('..', import.meta.url).pathname;
const REPORT_DIR = join(ROOT, 'coverage');
const THRESHOLD = 95;

rmSync(join(REPORT_DIR, 'tmp'), { recursive: true, force: true });
mkdirSync(REPORT_DIR, { recursive: true });
const c8Path = join(ROOT, 'node_modules', 'c8', 'bin', 'c8.js');
if (!existsSync(c8Path)) {
  process.stderr.write('coverage: c8 is not installed (run pnpm install)\n');
  process.exit(1);
}
function collectTestFiles(dir, out) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir).sort()) {
    if (name.endsWith('.test.ts')) out.push(join(dir, name));
  }
}
const testFiles = [];
const workspaceRoots = [];
for (const pkg of readdirSync(join(ROOT, 'packages')).sort()) {
  const base = join(ROOT, 'packages', pkg);
  if (existsSync(join(base, 'test'))) workspaceRoots.push(base);
  if (pkg === 'extensions') {
    for (const ext of readdirSync(base).sort()) {
      const nested = join(base, ext);
      if (existsSync(join(nested, 'test'))) workspaceRoots.push(nested);
    }
  }
}
for (const root of workspaceRoots) collectTestFiles(join(root, 'test'), testFiles);
if (testFiles.length === 0) {
  process.stderr.write('coverage: no test files found\n');
  process.exit(1);
}
const args = [
  c8Path,
  '--reporter=text',
  '--reporter=json-summary',
  `--report-dir=${REPORT_DIR}`,
  '--exclude=**/test/**',
  '--exclude=**/dist/**',
  '--exclude=**/bin/**',
  '--exclude=**/node_modules/**',
  'node',
  '--conditions=development',
  '--test',
  '--test-concurrency=2',
  ...testFiles,
];
const run = spawnSync(process.execPath, args, {
  cwd: ROOT,
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
});
if (run.stdout) process.stdout.write(run.stdout);
if (run.stderr) process.stderr.write(run.stderr);
if (run.error) {
  process.stderr.write(`coverage: test runner failed to start: ${run.error.message}\n`);
} else if (run.signal) {
  process.stderr.write(`coverage: test runner terminated by signal ${run.signal}\n`);
}
if (run.status !== 0) {
  process.exitCode = run.status ?? 1;
  await new Promise((resolve) => {
    process.stdout.write('', () => {
      process.stderr.write('', resolve);
    });
  });
  process.exit(process.exitCode ?? 1);
}
const summary = JSON.parse(readFileSync(join(REPORT_DIR, 'coverage-summary.json'), 'utf8'));
const dims = ['lines', 'statements', 'functions', 'branches'];
const rows = [];
let failed = false;
for (const [file, metrics] of Object.entries(summary)) {
  if (file === 'total') continue;
  const rel = relative(ROOT, file);
  if (!rel.startsWith('packages/') || !rel.includes('/src/')) continue;
  const row = { file: rel, lines: 0, statements: 0, functions: 0, branches: 0 };
  for (const dim of dims) {
    const pct = metrics[dim].pct;
    row[dim] = pct;
    if (pct < THRESHOLD) failed = true;
  }
  rows.push(row);
}
if (rows.length === 0) {
  process.stderr.write('coverage: no source files measured\n');
  process.exit(1);
}
process.stdout.write('\ncoverage gate (per file, minimum 95% in every dimension):\n');
for (const row of rows) {
  const mark = dims.every((d) => row[d] >= THRESHOLD) ? 'PASS' : 'FAIL';
  process.stdout.write(
    `${mark} ${row.file}  lines=${row.lines}% statements=${row.statements}% functions=${row.functions}% branches=${row.branches}%\n`,
  );
}
writeFileSync(
  join(REPORT_DIR, 'coverage-gate.json'),
  `${JSON.stringify({ threshold: THRESHOLD, pass: !failed, files: rows }, null, 2)}\n`,
);
if (failed) {
  process.stderr.write('coverage gate failed: every dimension of every source file must be >= 95%\n');
  process.exitCode = 1;
}

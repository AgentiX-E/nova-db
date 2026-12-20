import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import process from 'node:process';

const ROOT = new URL('..', import.meta.url).pathname;
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'coverage']);

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full, out);
    else if (full.endsWith('.ts') || full.endsWith('.mjs')) out.push(full);
  }
  return out;
}

const SELF = join(ROOT, 'scripts', 'lint.mjs');
const files = [
  ...walk(join(ROOT, 'packages')),
  ...walk(join(ROOT, 'scripts')).filter((file) => file !== SELF),
];
const violations = [];

const forbidden = [
  { pattern: /github_pat_[A-Za-z0-9_]+/, message: 'hard-coded GitHub token' },
  { pattern: /\bsk-[A-Za-z0-9]{16,}/, message: 'hard-coded API key' },
  { pattern: /continue-on-error/, message: 'continue-on-error is forbidden' },
  { pattern: /\|\|\s*true\b/, message: "'|| true' masking is forbidden" },
  { pattern: /v8 ignore|istanbul ignore|c8 ignore/, message: 'coverage ignore annotations are forbidden' },
  { pattern: /eslint-disable/, message: 'eslint-disable is forbidden' },
  { pattern: /\bTODO\b|\bFIXME\b/, message: 'unresolved TODO/FIXME marker' },
  { pattern: /:\s*any\b|\bas any\b/, message: 'explicit any type is forbidden' },
  { pattern: /\.only\s*\(/, message: 'focused test (.only) is forbidden' },
];

for (const file of files) {
  const rel = relative(ROOT, file);
  const text = readFileSync(file, 'utf8');
  if (!text.endsWith('\n')) violations.push(`${rel}: missing trailing newline`);
  if (/[^\x09\x0a\x20-\x7e]/.test(text)) violations.push(`${rel}: non-ASCII content in source`);
  if (text.includes('\t')) violations.push(`${rel}: tab character`);
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    if (/[ \t]+$/.test(line)) violations.push(`${rel}:${index + 1}: trailing whitespace`);
    for (const rule of forbidden) {
      if (rule.pattern.test(line)) {
        violations.push(`${rel}:${index + 1}: ${rule.message}`);
      }
    }
  });
}

if (violations.length > 0) {
  for (const violation of violations) process.stderr.write(`${violation}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`lint: ${files.length} modules clean\n`);
}

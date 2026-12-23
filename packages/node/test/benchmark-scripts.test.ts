import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const ROOT = resolve(import.meta.dirname, '../../..');

interface RecordedRequest {
  readonly url: string;
  readonly authorization: string;
  readonly body: string;
}

async function withProvider(
  handler: (request: RecordedRequest, index: number, res: ServerResponse) => void,
  run: (base: string, requests: RecordedRequest[]) => Promise<void> | void,
): Promise<void> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const recorded: RecordedRequest = {
        url: req.url ?? '',
        authorization: String(req.headers.authorization ?? ''),
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(recorded);
      handler(recorded, requests.length - 1, res);
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  assert.notEqual(address, null);
  assert.equal(typeof address, 'object');
  const base = `http://127.0.0.1:${(address as { port: number }).port}`;
  try {
    await run(base, requests);
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
}

async function runScript(
  script: string,
  args: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string>>,
): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> {
  return await new Promise((resolveResult, reject) => {
    const child = spawn('python3', [join(ROOT, script), ...args], {
      cwd,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', ...env },
      timeout: 30_000,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolveResult({ status: code, stdout, stderr });
    });
  });
}

function readReport(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

test('retry policy unit tests cover backoff, retry-after, pacing and budgets', () => {
  const outcome = spawnSync(
    'python3',
    ['-m', 'unittest', 'discover', '-s', '.github/scripts', '-p', 'test_retry_policy.py'],
    { cwd: ROOT, encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(outcome.error, undefined);
  assert.equal(outcome.status, 0, outcome.stderr);
  assert.match(outcome.stderr, /Ran 11 tests/);
  assert.match(outcome.stderr, /OK/);
});

test('embedding check retries HTTP 429 with retry-after and fails honestly when exhausted', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'nova-embedding-'));
  try {
    await withProvider(
      (_request, index, res) => {
        if (index < 2) {
          res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
          res.end('{"error":{"message":"rate limit"}}');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          data: [{ embedding: [0.25, -0.5] }],
          usage: { total_tokens: 1000 },
        }));
      },
      async (base, requests) => {
        const ok = await runScript(
          '.github/scripts/check_embedding.py',
          [],
          cwd,
          {
            ZHIPU_API_KEY: 'test-zhipu-key',
            ZHIPU_BASE_URL: base,
            ZHIPU_MAX_ATTEMPTS: '4',
            ZHIPU_RETRY_BASE_SECONDS: '0.01',
            ZHIPU_RETRY_CAP_SECONDS: '0.02',
            ZHIPU_RETRY_BUDGET_SECONDS: '5',
            ZHIPU_MIN_INTERVAL_MS: '0',
          },
        );
        assert.equal(ok.status, 0, ok.stderr);
        assert.match(ok.stdout, /embedding ok: .*dimension=2 .*attempts=3/);
        assert.equal(requests.length, 3);
        assert.equal(requests[0]!.url, '/embeddings');
        assert.equal(requests[0]!.authorization, 'Bearer test-zhipu-key');
        const report = readReport(join(cwd, 'embedding-report.json'));
        assert.equal(report['status'], 'ok');
        assert.equal(report['dimension'], 2);
        assert.equal(report['attempts'], 3);
        assert.equal(report['total_tokens'], 1000);
        assert.equal(report['cost_cny'], 0.0005);
        assert.equal(JSON.stringify(report).includes('test-zhipu-key'), false);
      },
    );

    await withProvider(
      (_request, _index, res) => {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
        res.end('{"error":{"message":"still limited"}}');
      },
      async (base, requests) => {
        const limited = await runScript(
          '.github/scripts/check_embedding.py',
          [],
          cwd,
          {
            ZHIPU_API_KEY: 'test-zhipu-key',
            ZHIPU_BASE_URL: base,
            ZHIPU_MAX_ATTEMPTS: '2',
            ZHIPU_RETRY_BASE_SECONDS: '0.01',
            ZHIPU_RETRY_CAP_SECONDS: '0.02',
            ZHIPU_RETRY_BUDGET_SECONDS: '5',
            ZHIPU_MIN_INTERVAL_MS: '0',
          },
        );
        assert.equal(limited.status, 1);
        assert.match(limited.stderr, /rate limited after 2 attempt\(s\) \(HTTP 429\)/);
        assert.equal(limited.stderr.includes('quota exhausted'), false);
        assert.equal(requests.length, 2);
        const report = readReport(join(cwd, 'embedding-report.json'));
        assert.equal(report['status'], 'rate_limited');
        assert.equal(report['http_status'], 429);
        assert.equal(report['attempts'], 2);
        assert.equal(report['retry_after_seconds'], 0);
      },
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('benchmark runner retries HTTP 429 and records retry policy and attempts', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'nova-benchmark-'));
  const suite = join(cwd, 'suite.json');
  writeFileSync(
    suite,
    JSON.stringify({
      suite: 'retry-probe',
      items: [
        { id: 'arith-1', category: 'arithmetic', prompt: 'What is 17 multiplied by 23?', expect: 391, match: 'numeric' },
        { id: 'word-1', category: 'instruction', prompt: 'Reply with PONG', expect: 'PONG', match: 'word' },
      ],
    }),
    'utf8',
  );
  try {
    await withProvider(
      (request, index, res) => {
        if (index === 0) {
          res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
          res.end('{"error":{"message":"slow down"}}');
          return;
        }
        const parsed = JSON.parse(request.body) as { messages: { content: string }[] };
        const prompt = parsed.messages[0]!.content;
        const content = prompt.includes('17 multiplied') ? '391' : 'PONG';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content } }],
          usage: { prompt_tokens: 20, completion_tokens: 4 },
        }));
      },
      async (base) => {
        const outcome = await runScript(
          '.github/scripts/run_benchmark.py',
          ['--suite', suite, '--max-items', '2', '--min-interval-ms', '0', '--report', join(cwd, 'benchmark-report.json')],
          cwd,
          {
            DEEPSEEK_API_KEY: 'test-deepseek-key',
            DEEPSEEK_BASE_URL: base,
            BENCH_MAX_ATTEMPTS: '4',
            BENCH_RETRY_BASE_SECONDS: '0.01',
            BENCH_RETRY_CAP_SECONDS: '0.02',
            BENCH_RETRY_BUDGET_SECONDS: '5',
            BENCH_BUDGET_CNY: '5',
          },
        );
        assert.equal(outcome.status, 0, outcome.stderr);
        assert.match(outcome.stdout, /accuracy 2\/2 \(100\.0%\)/);
        assert.match(outcome.stdout, /provider attempts 3/);
        const report = readReport(join(cwd, 'benchmark-report.json'));
        assert.equal(report['passed'], 2);
        assert.equal(report['total'], 2);
        assert.equal(report['accuracy'], 1);
        assert.equal(report['request_attempts'], 3);
        assert.equal(report['stopped'], null);
        assert.deepEqual(report['retry_policy'], {
          max_attempts: 4,
          base_seconds: 0.01,
          cap_seconds: 0.02,
          budget_seconds: 5,
          min_interval_ms: 0,
        });
        assert.equal(JSON.stringify(report).includes('test-deepseek-key'), false);
      },
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('benchmark runner reports rate-limit exhaustion and budget stops with distinct exits', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'nova-benchmark-fail-'));
  const suite = join(cwd, 'suite.json');
  writeFileSync(
    suite,
    JSON.stringify({
      suite: 'failure-probe',
      items: [
        { id: 'arith-1', category: 'arithmetic', prompt: 'What is 17 multiplied by 23?', expect: 391, match: 'numeric' },
      ],
    }),
    'utf8',
  );
  try {
    await withProvider(
      (_request, _index, res) => {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
        res.end('{"error":{"message":"quota window"}}');
      },
      async (base) => {
        const outcome = await runScript(
          '.github/scripts/run_benchmark.py',
          ['--suite', suite, '--min-interval-ms', '0', '--max-attempts', '2', '--report', join(cwd, 'rate-limited.json')],
          cwd,
          {
            DEEPSEEK_API_KEY: 'test-deepseek-key',
            DEEPSEEK_BASE_URL: base,
            BENCH_RETRY_BASE_SECONDS: '0.01',
            BENCH_RETRY_CAP_SECONDS: '0.02',
            BENCH_RETRY_BUDGET_SECONDS: '5',
          },
        );
        assert.equal(outcome.status, 4, outcome.stderr);
        assert.match(outcome.stderr, /ERROR: provider returned HTTP 429/);
        const report = readReport(join(cwd, 'rate-limited.json'));
        assert.equal(report['stopped'], 'rate_limited');
        assert.equal(report['request_attempts'], 2);
        assert.equal(report['total'], 0);
        assert.match(String(report['error']), /HTTP 429/);
      },
    );

    await withProvider(
      (_request, _index, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: '391' } }],
          usage: { prompt_tokens: 10_000_000, completion_tokens: 1 },
        }));
      },
      async (base) => {
        const outcome = await runScript(
          '.github/scripts/run_benchmark.py',
          ['--suite', suite, '--min-interval-ms', '0', '--budget-cny', '5', '--report', join(cwd, 'budget.json')],
          cwd,
          {
            DEEPSEEK_API_KEY: 'test-deepseek-key',
            DEEPSEEK_BASE_URL: base,
            BENCH_RETRY_BUDGET_SECONDS: '5',
          },
        );
        assert.equal(outcome.status, 3, outcome.stderr);
        assert.match(outcome.stderr, /exceeded budget CNY 5\.000000/);
        const report = readReport(join(cwd, 'budget.json'));
        assert.equal(report['stopped'], 'budget_exceeded');
        assert.equal(report['passed'], 1);
        assert.equal(report['request_attempts'], 1);
      },
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

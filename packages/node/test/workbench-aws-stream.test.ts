import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer, type NovaServerOptions } from '../src/http/server.ts';
import {
  DEFAULT_WORKBENCH_AWS_STREAM_JOURNAL_CAPACITY,
  MAX_WORKBENCH_AWS_STREAM_JOURNAL_CAPACITY,
  WORKBENCH_AWS_STREAM_JOURNAL_FILE,
  WORKBENCH_AWS_STREAM_JOURNAL_SCHEMA,
  WorkbenchAwsStreamJournalStore,
  parseWorkbenchAwsStreamJournal,
} from '../src/http/workbench-aws-stream.ts';

const DIGEST_A = 'aaaaaaaaaaaaaaaa';
const DIGEST_B = 'bbbbbbbbbbbbbbbb';
const DIGEST_C = 'cccccccccccccccc';

function hexDigest(index: number): string {
  return index.toString(16).padStart(16, '0');
}

test('workbench aws stream journal validates snapshots and bounds capacities', () => {
  assert.deepEqual(parseWorkbenchAwsStreamJournal(null), []);
  assert.deepEqual(parseWorkbenchAwsStreamJournal([]), []);
  assert.deepEqual(parseWorkbenchAwsStreamJournal({ schema: 2, entries: [] }), []);
  assert.deepEqual(parseWorkbenchAwsStreamJournal({ schema: 1, entries: 'nope' }), []);
  const valid = { event: 'ready', digest: DIGEST_A, at: '2027-01-02T00:00:00.000Z' };
  assert.deepEqual(parseWorkbenchAwsStreamJournal({ schema: 1, entries: [valid] }), [valid]);
  assert.deepEqual(
    parseWorkbenchAwsStreamJournal({
      schema: 1,
      entries: [
        null,
        [],
        'x',
        { event: 'closed', digest: DIGEST_A, at: 't' },
        { event: 'ready', digest: 'short', at: 't' },
        { event: 'ready', digest: DIGEST_A.toUpperCase(), at: 't' },
        { event: 'ready', digest: DIGEST_A, at: '' },
        { event: 'ready', digest: DIGEST_A, at: 'x'.repeat(65) },
        { event: 'ready', digest: DIGEST_A, at: 7 },
        valid,
      ],
    }),
    [valid],
  );
  assert.equal(
    parseWorkbenchAwsStreamJournal(
      { schema: 1, entries: [1, 2, 3].map((index) => ({ event: 'change', digest: hexDigest(index), at: 't' })) },
      2,
    ).length,
    2,
  );
  const many = Array.from({ length: 70 }, (_, index) => ({
    event: 'change',
    digest: hexDigest(index),
    at: 't',
  }));
  assert.equal(
    parseWorkbenchAwsStreamJournal({ schema: 1, entries: many }, 0).length,
    DEFAULT_WORKBENCH_AWS_STREAM_JOURNAL_CAPACITY,
  );
  assert.equal(
    parseWorkbenchAwsStreamJournal(
      { schema: 1, entries: many },
      MAX_WORKBENCH_AWS_STREAM_JOURNAL_CAPACITY + 1,
    ).length,
    DEFAULT_WORKBENCH_AWS_STREAM_JOURNAL_CAPACITY,
  );
  assert.equal(
    parseWorkbenchAwsStreamJournal({ schema: 1, entries: many }, 1.5).length,
    DEFAULT_WORKBENCH_AWS_STREAM_JOURNAL_CAPACITY,
  );
  assert.equal(
    parseWorkbenchAwsStreamJournal({ schema: 1, entries: many }, -1).length,
    DEFAULT_WORKBENCH_AWS_STREAM_JOURNAL_CAPACITY,
  );
  const raw = Array.from({ length: 1100 }, (_, index) => ({
    event: 'change',
    digest: hexDigest(index),
    at: 't',
  }));
  const parsed = parseWorkbenchAwsStreamJournal({ schema: 1, entries: raw }, 256);
  assert.equal(parsed.length, 256);
  assert.equal(parsed.at(-1)?.digest, hexDigest(1023));
});

test('workbench aws stream journal store tolerates missing, malformed and unwritable storage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-aws-stream-store-'));
  try {
    const disabled = new WorkbenchAwsStreamJournalStore();
    disabled.append('ready', DIGEST_A);
    assert.deepEqual(disabled.replayAfter(DIGEST_A), { kind: 'unknown', entries: [] });

    const missing = join(dir, 'absent.json');
    const empty = new WorkbenchAwsStreamJournalStore({ filePath: missing });
    assert.deepEqual(empty.replayAfter(DIGEST_A), { kind: 'unknown', entries: [] });

    const malformed = join(dir, 'malformed.json');
    writeFileSync(malformed, 'not json', 'utf8');
    const broken = new WorkbenchAwsStreamJournalStore({ filePath: malformed });
    assert.deepEqual(broken.replayAfter(DIGEST_A), { kind: 'unknown', entries: [] });
    broken.append('ready', DIGEST_A);
    assert.deepEqual(broken.replayAfter(DIGEST_A), { kind: 'replayed', entries: [] });
    writeFileSync(malformed, JSON.stringify({ schema: 1, entries: 'nope' }), 'utf8');
    assert.deepEqual(broken.replayAfter(DIGEST_A), { kind: 'unknown', entries: [] });

    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'file', 'utf8');
    const blocked = new WorkbenchAwsStreamJournalStore({ filePath: join(blocker, 'nested.json') });
    blocked.append('ready', DIGEST_A);
    assert.deepEqual(blocked.replayAfter(DIGEST_A), { kind: 'unknown', entries: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench aws stream journal appends, trims and replays across store instances', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-aws-stream-append-'));
  try {
    const filePath = join(dir, 'nested', WORKBENCH_AWS_STREAM_JOURNAL_FILE);
    const times = [1000, 2000, 3000];
    const now = (): number => times.shift() ?? 0;
    const first = new WorkbenchAwsStreamJournalStore({ filePath, capacity: 2, now });
    first.append('ready', 'not-a-digest');
    first.append('ready', DIGEST_A);
    first.append('change', DIGEST_A);
    const stats = statSync(filePath);
    assert.equal(stats.mode & 0o777, 0o600);
    const snapshot = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schema: number;
      entries: Array<Record<string, string>>;
    };
    assert.equal(snapshot.schema, WORKBENCH_AWS_STREAM_JOURNAL_SCHEMA);
    assert.deepEqual(snapshot.entries, [
      { event: 'ready', digest: DIGEST_A, at: new Date(1000).toISOString() },
    ]);

    first.append('change', DIGEST_B);
    assert.deepEqual(first.replayAfter('not-a-digest'), { kind: 'unknown', entries: [] });
    assert.deepEqual(first.replayAfter(DIGEST_A), {
      kind: 'replayed',
      entries: [{ event: 'change', digest: DIGEST_B, at: new Date(2000).toISOString() }],
    });

    const secondTimes = [4000, 5000];
    const second = new WorkbenchAwsStreamJournalStore({
      filePath,
      capacity: 2,
      now: () => secondTimes.shift() ?? 0,
    });
    second.append('change', DIGEST_A);
    second.append('change', DIGEST_C);
    assert.deepEqual(second.replayAfter(DIGEST_A), {
      kind: 'replayed',
      entries: [{ event: 'change', digest: DIGEST_C, at: new Date(5000).toISOString() }],
    });
    assert.deepEqual(first.replayAfter(DIGEST_B), { kind: 'unknown', entries: [] });
    assert.deepEqual(JSON.parse(readFileSync(filePath, 'utf8')), {
      schema: WORKBENCH_AWS_STREAM_JOURNAL_SCHEMA,
      entries: [
        { event: 'change', digest: DIGEST_A, at: new Date(4000).toISOString() },
        { event: 'change', digest: DIGEST_C, at: new Date(5000).toISOString() },
      ],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface RunningServer {
  readonly base: string;
  readonly server: NovaServer;
  close(): Promise<void>;
}

async function startServer(
  dataDir: string,
  options: NovaServerOptions = {},
  extra: Record<string, unknown> = {},
): Promise<RunningServer> {
  const config = parseUserConfig({
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    ...extra,
  });
  const server = createNovaServer(config, options);
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    server,
    async close(): Promise<void> {
      await server.close();
    },
  };
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown>; text: string }> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return {
    status: response.status,
    body: text.length === 0 ? {} : (JSON.parse(text) as Record<string, unknown>),
    text,
  };
}

interface SseFrame {
  readonly id: string | null;
  readonly event: string;
  readonly data: Record<string, unknown>;
}

interface SseStream {
  next(): Promise<SseFrame>;
  abort(): void;
}

async function openStream(url: string, headers: Record<string, string> = {}): Promise<SseStream> {
  const controller = new AbortController();
  const response = await fetch(url, {
    headers: { accept: 'text/event-stream', ...headers },
    signal: controller.signal,
  });
  assert.equal(response.status, 200, `stream answered ${response.status}`);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    async next(): Promise<SseFrame> {
      for (;;) {
        const boundary = buffer.indexOf('\n\n');
        if (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          let id: string | null = null;
          let event = 'message';
          const dataLines: string[] = [];
          for (const line of frame.split('\n')) {
            if (line.startsWith('id: ')) id = line.slice(4);
            else if (line.startsWith('event: ')) event = line.slice(7);
            else if (line.startsWith('data: ')) dataLines.push(line.slice(6));
          }
          if (dataLines.length === 0) continue;
          return { id, event, data: JSON.parse(dataLines.join('\n')) as Record<string, unknown> };
        }
        const chunk = await reader.read();
        assert.equal(chunk.done, false, 'stream ended before the expected frame');
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    },
    abort(): void {
      controller.abort();
    },
  };
}

test('workbench aws connector stream resumes after Last-Event-ID over real HTTP', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'novadb-wb-aws-resume-'));
  const running = await startServer(dataDir);
  try {
    const registered = await call(running.base, 'POST', '/admin/connectors', {
      id: 'resume-a',
      kind: 's3',
      location: 's3://resume-a',
    });
    assert.equal(registered.status, 200, registered.text);

    const invalid = await call(running.base, 'GET', '/workbench/aws/connectors/stream', undefined, {
      'last-event-id': 'not-a-digest',
    });
    assert.equal(invalid.status, 409, invalid.text);
    assert.equal(invalid.body['code'], 'E_RESUME_UNAVAILABLE');

    const first = await openStream(
      `${running.base}/workbench/aws/connectors/stream?intervalMs=50&timeoutMs=10000&maxEvents=20`,
    );
    const ready = await first.next();
    assert.equal(ready.event, 'ready');
    assert.match(ready.id ?? '', /^[0-9a-f]{16}$/);
    assert.deepEqual(ready.data, { digest: ready.id });

    const second = await call(running.base, 'POST', '/admin/connectors', {
      id: 'resume-b',
      kind: 's3',
      location: 's3://resume-b',
    });
    assert.equal(second.status, 200, second.text);
    const change = await first.next();
    assert.equal(change.event, 'change');
    assert.notEqual(change.id, ready.id);
    first.abort();

    const resumed = await openStream(
      `${running.base}/workbench/aws/connectors/stream?intervalMs=500&timeoutMs=10000&maxEvents=20`,
      { 'last-event-id': ready.id! },
    );
    const replay = await resumed.next();
    assert.equal(replay.event, 'replay');
    assert.equal(replay.id, change.id);
    assert.deepEqual(replay.data, {
      event: 'change',
      digest: change.id,
      at: (replay.data as { at: string }).at,
    });
    assert.equal(typeof replay.data['at'], 'string');
    const readyAgain = await resumed.next();
    assert.equal(readyAgain.event, 'ready');
    assert.equal(readyAgain.id, change.id);
    assert.deepEqual(readyAgain.data, { digest: change.id, replayed: 1 });
    resumed.abort();

    const upToDate = await openStream(
      `${running.base}/workbench/aws/connectors/stream?intervalMs=500&timeoutMs=10000&maxEvents=20`,
      { 'last-event-id': change.id! },
    );
    const settled = await upToDate.next();
    assert.equal(settled.event, 'ready');
    assert.deepEqual(settled.data, { digest: change.id, replayed: 0 });
    upToDate.abort();

    const unknown = await openStream(
      `${running.base}/workbench/aws/connectors/stream?intervalMs=500&timeoutMs=10000&maxEvents=20`,
      { 'last-event-id': '0123456789abcdef' },
    );
    const resync = await unknown.next();
    assert.equal(resync.event, 'resync');
    assert.equal(resync.id, change.id);
    assert.deepEqual(resync.data, { digest: change.id, reason: 'unknown_event' });
    unknown.abort();
  } finally {
    await running.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('workbench aws connector stream replays journaled frames written by another process', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'novadb-wb-aws-xproc-'));
  const running = await startServer(dataDir);
  let child: ReturnType<typeof spawn> | null = null;
  try {
    const registered = await call(running.base, 'POST', '/admin/connectors', {
      id: 'proc-a',
      kind: 's3',
      location: 's3://proc-a',
    });
    assert.equal(registered.status, 200, registered.text);
    const first = await openStream(
      `${running.base}/workbench/aws/connectors/stream?intervalMs=50&timeoutMs=10000&maxEvents=20`,
    );
    const ready = await first.next();
    assert.equal(ready.event, 'ready');
    const changed = await call(running.base, 'POST', '/admin/connectors', {
      id: 'proc-b',
      kind: 's3',
      location: 's3://proc-b',
    });
    assert.equal(changed.status, 200, changed.text);
    const change = await first.next();
    assert.equal(change.event, 'change');
    first.abort();

    const script = `
import { parseUserConfig } from './src/config.ts';
import { createNovaServer } from './src/http/server.ts';
const config = parseUserConfig({
  dataDir: process.argv[1],
  listen: { host: '127.0.0.1', port: 0 },
  storage: { fsync: false },
});
const server = createNovaServer(config, {});
const { host, port } = await server.listen();
process.stdout.write(JSON.stringify({ ready: true, host, port }) + '\\n');
process.on('SIGTERM', () => {
  server.close().then(() => process.exit(0));
});
`;
    child = spawn(
      process.execPath,
      ['--conditions=development', '--input-type=module', '-e', script, dataDir],
      { cwd: resolve(import.meta.dirname, '..'), stdio: ['ignore', 'pipe', 'inherit'] },
    );
    const childBase = await waitPeerServer(child);

    const resumed = await openStream(
      `${childBase}/workbench/aws/connectors/stream?intervalMs=500&timeoutMs=10000&maxEvents=20`,
      { 'last-event-id': ready.id! },
    );
    const replay = await resumed.next();
    assert.equal(replay.event, 'replay');
    assert.equal(replay.id, change.id);
    assert.equal(replay.data['event'], 'change');
    assert.equal(replay.data['digest'], change.id);
    const readyAgain = await resumed.next();
    assert.equal(readyAgain.event, 'ready');
    assert.deepEqual(readyAgain.data, { digest: change.id, replayed: 1 });
    resumed.abort();
  } finally {
    await stopPeerServer(child);
    await running.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('workbench aws connector stream pushes changes written by another process', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'novadb-wb-aws-push-'));
  const running = await startServer(dataDir);
  let child: ReturnType<typeof spawn> | null = null;
  try {
    const stream = await openStream(
      `${running.base}/workbench/aws/connectors/stream?intervalMs=60000&timeoutMs=15000&maxEvents=10`,
    );
    const ready = await stream.next();
    assert.equal(ready.event, 'ready');

    child = spawnPeerServer(dataDir);
    const childBase = await waitPeerServer(child);
    const started = Date.now();
    const registered = await call(childBase, 'POST', '/admin/connectors', {
      id: 'push-a',
      kind: 's3',
      location: 's3://push-a',
    });
    assert.equal(registered.status, 200, registered.text);
    const change = await stream.next();
    assert.equal(change.event, 'change');
    assert.notEqual(change.id, ready.id);
    assert.ok(
      Date.now() - started < 5000,
      'a pushed change must arrive without waiting for the 60s poll interval',
    );
    stream.abort();
  } finally {
    await stopPeerServer(child);
    await running.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

function spawnPeerServer(dataDir: string): ReturnType<typeof spawn> {
  const script = `
import { parseUserConfig } from './src/config.ts';
import { createNovaServer } from './src/http/server.ts';
const config = parseUserConfig({
  dataDir: process.argv[1],
  listen: { host: '127.0.0.1', port: 0 },
  storage: { fsync: false },
});
const server = createNovaServer(config, {});
const { host, port } = await server.listen();
process.stdout.write(JSON.stringify({ ready: true, host, port }) + '\\n');
process.on('SIGTERM', () => {
  server.close().then(() => process.exit(0));
});
`;
  return spawn(
    process.execPath,
    ['--conditions=development', '--input-type=module', '-e', script, dataDir],
    { cwd: resolve(import.meta.dirname, '..'), stdio: ['ignore', 'pipe', 'inherit'] },
  );
}

async function waitPeerServer(child: ReturnType<typeof spawn>): Promise<string> {
  return await new Promise<string>((resolvePromise, rejectPromise) => {
    let output = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
      const index = output.indexOf('\n');
      if (index < 0) return;
      const message = JSON.parse(output.slice(0, index)) as { host: string; port: number };
      resolvePromise(`http://${message.host}:${message.port}`);
    });
    child.once('error', rejectPromise);
    child.once('exit', (code) => {
      rejectPromise(new Error(`child server exited early with code ${String(code)}`));
    });
  });
}

async function stopPeerServer(child: ReturnType<typeof spawn> | null): Promise<void> {
  if (child === null) return;
  child.kill('SIGTERM');
  await new Promise<void>((resolvePromise) => {
    child!.once('exit', () => resolvePromise());
    setTimeout(resolvePromise, 2000);
  });
}

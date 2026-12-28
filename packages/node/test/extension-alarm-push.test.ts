import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError } from '../src/errors.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  DEFAULT_EXTENSION_APPROVAL_ALARM_FOLLOW_MODE,
  DEFAULT_EXTENSION_APPROVAL_ALARM_WATCH_DEBOUNCE_MS,
  DEFAULT_EXTENSION_APPROVAL_ALARM_WATCH_RETRY_MS,
  EXTENSION_APPROVAL_ALARM_JOURNAL_FILE,
  ExtensionApprovalAlarmStream,
  MAX_EXTENSION_APPROVAL_ALARM_WATCH_DEBOUNCE_MS,
  MAX_EXTENSION_APPROVAL_ALARM_WATCH_RETRY_MS,
  MIN_EXTENSION_APPROVAL_ALARM_FOLLOW_INTERVAL_MS,
  MIN_EXTENSION_APPROVAL_ALARM_WATCH_DEBOUNCE_MS,
  MIN_EXTENSION_APPROVAL_ALARM_WATCH_RETRY_MS,
  type ExtensionApprovalAlarmEvent,
  type ExtensionApprovalAlarmEventInput,
} from '../src/http/extension-alarm-stream.ts';
import {
  DEFAULT_EXTENSION_ALARM_REPLICATION_MODE,
  DEFAULT_EXTENSION_ALARM_REPLICATION_RETRY_MS,
  EXTENSION_ALARM_REPLICATION_CURSOR_SCHEMA,
  ExtensionApprovalAlarmReplicator,
  MAX_EXTENSION_ALARM_REPLICATION_RETRY_MS,
  MIN_EXTENSION_ALARM_REPLICATION_RETRY_MS,
} from '../src/http/extension-alarm-replication.ts';
import { ExtensionLifecycleSurface } from '../src/http/extension-lifecycle.ts';

function configError(path: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof ConfigError && error.path === path;
}

function input(
  type: ExtensionApprovalAlarmEventInput['type'],
  overrides: Partial<ExtensionApprovalAlarmEventInput> = {},
): ExtensionApprovalAlarmEventInput {
  return {
    type,
    approvalId: 'approval-1',
    kind: 'near-due',
    deadlineAt: 5_000,
    ...overrides,
  };
}

function stored(
  seq: number,
  at: number,
  overrides: Partial<ExtensionApprovalAlarmEvent> = {},
): ExtensionApprovalAlarmEvent {
  return {
    seq,
    type: 'alarm.delivered',
    at,
    approvalId: `approval-${seq}`,
    kind: 'expired',
    deadlineAt: 900,
    ...overrides,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition was not reached in time');
    await sleep(10);
  }
}

function surfaceSettings(root: string): ConstructorParameters<typeof ExtensionLifecycleSurface>[0] {
  return {
    nodeId: 'node-alarm-push',
    rootDirectory: join(root, 'root'),
    registries: [{ url: 'http://127.0.0.1:9' }],
    approvals: {
      gate: {
        authorize: () => ({ decision: 'pending' }),
        alarm: () => {},
      },
      ttlMs: 300_000,
      nearDueMs: 600_000,
      alarms: { intervalMs: 3_600_000, backoffMs: 0 },
    },
  };
}

function runChildPublish(journalPath: string, approvalId: string): Promise<void> {
  const modulePath = fileURLToPath(
    new URL('../src/http/extension-alarm-stream.ts', import.meta.url),
  );
  const script = [
    `const { ExtensionApprovalAlarmStream } = await import(${JSON.stringify(modulePath)});`,
    `const stream = new ExtensionApprovalAlarmStream({ journalFile: ${JSON.stringify(journalPath)} });`,
    `stream.publish({ type: 'alarm.enqueued', approvalId: ${JSON.stringify(approvalId)}, kind: 'near-due', deadlineAt: 5000 });`,
    'stream.dispose();',
  ].join('\n');
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--conditions=development', '--input-type=module', '-e', script],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`publisher exited with ${String(code)}: ${stderr}`));
        return;
      }
      resolve();
    });
  });
}

interface OpenGate {
  readonly promise: Promise<void>;
  readonly open: () => void;
}

function openGate(): OpenGate {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, open: release };
}

interface ObservedRequest {
  readonly lastEventId: string | undefined;
  readonly url: string;
}

async function startSseServer(
  handler: (
    index: number,
    req: IncomingMessage,
    res: ServerResponse,
  ) => void | Promise<void>,
): Promise<{
  readonly base: string;
  readonly requests: ObservedRequest[];
  readonly close: () => Promise<void>;
}> {
  const requests: ObservedRequest[] = [];
  const server = createServer((req, res) => {
    const index = requests.length;
    requests.push({
      lastEventId: req.headers['last-event-id'] as string | undefined,
      url: req.url ?? '',
    });
    void handler(index, req, res);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as { port: number } | null;
  if (address === null) throw new Error('SSE test server has no address');
  return {
    base: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    },
  };
}

test('stream watch options validate and watch a journal across real processes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-watch-options-'));
  try {
    const journalPath = join(root, 'nested', 'alarms.jsonl');
    assert.equal(DEFAULT_EXTENSION_APPROVAL_ALARM_FOLLOW_MODE, 'poll');
    assert.equal(DEFAULT_EXTENSION_APPROVAL_ALARM_WATCH_DEBOUNCE_MS, 10);
    assert.equal(DEFAULT_EXTENSION_APPROVAL_ALARM_WATCH_RETRY_MS, 1_000);
    assert.throws(
      () =>
        new ExtensionApprovalAlarmStream({
          followMode: 'fs' as never,
        }),
      configError('extensionApprovalAlarmStream.followMode'),
    );
    assert.throws(
      () => new ExtensionApprovalAlarmStream({ followMode: 'watch' }),
      configError('extensionApprovalAlarmStream.followMode'),
    );
    assert.throws(
      () => new ExtensionApprovalAlarmStream({ journalFile: journalPath, watchDebounceMs: 5 }),
      configError('extensionApprovalAlarmStream.watchDebounceMs'),
    );
    assert.throws(
      () => new ExtensionApprovalAlarmStream({ journalFile: journalPath, watchRetryMs: 5 }),
      configError('extensionApprovalAlarmStream.watchRetryMs'),
    );
    for (const invalid of [
      0,
      MIN_EXTENSION_APPROVAL_ALARM_WATCH_DEBOUNCE_MS - 1,
      MAX_EXTENSION_APPROVAL_ALARM_WATCH_DEBOUNCE_MS + 1,
      1.5,
      '5',
    ]) {
      assert.throws(
        () =>
          new ExtensionApprovalAlarmStream({
            journalFile: journalPath,
            followMode: 'watch',
            watchDebounceMs: invalid as never,
          }),
        configError('extensionApprovalAlarmStream.watchDebounceMs'),
      );
    }
    for (const invalid of [
      0,
      MIN_EXTENSION_APPROVAL_ALARM_WATCH_RETRY_MS - 1,
      MAX_EXTENSION_APPROVAL_ALARM_WATCH_RETRY_MS + 1,
      1.5,
      '5',
    ]) {
      assert.throws(
        () =>
          new ExtensionApprovalAlarmStream({
            journalFile: journalPath,
            followMode: 'watch',
            watchRetryMs: invalid as never,
          }),
        configError('extensionApprovalAlarmStream.watchRetryMs'),
      );
    }
    const minimum = new ExtensionApprovalAlarmStream({
      journalFile: journalPath,
      followMode: 'watch',
      watchDebounceMs: MIN_EXTENSION_APPROVAL_ALARM_WATCH_DEBOUNCE_MS,
    });
    assert.equal(minimum.followMode, 'watch');
    assert.equal(minimum.watching, true);
    assert.equal(minimum.watchError, null);
    assert.equal(minimum.watchRetries, 0);
    assert.equal(minimum.fallbackPolling, false);
    minimum.dispose();
    minimum.dispose();
    assert.equal(minimum.watching, false);
    const maximum = new ExtensionApprovalAlarmStream({
      journalFile: journalPath,
      followMode: 'watch',
      watchDebounceMs: MAX_EXTENSION_APPROVAL_ALARM_WATCH_DEBOUNCE_MS,
    });
    maximum.dispose();

    const follower = new ExtensionApprovalAlarmStream({
      journalFile: journalPath,
      followMode: 'watch',
      watchDebounceMs: MIN_EXTENSION_APPROVAL_ALARM_WATCH_DEBOUNCE_MS,
    });
    const seen: number[] = [];
    follower.subscribe((event) => {
      seen.push(event.seq);
    });
    await runChildPublish(journalPath, 'child-1');
    await waitFor(() => follower.latestSeq === 1 && seen.length === 1);
    assert.equal(follower.replay(0)[0]?.approvalId, 'child-1');
    follower.dispose();
    assert.equal(follower.watching, false);
    await runChildPublish(journalPath, 'child-2');
    await sleep(80);
    assert.equal(follower.latestSeq, 1);
    assert.deepEqual(
      follower.syncFromJournal().map((event) => event.seq),
      [2],
    );

    // A journal path whose parent is a regular file cannot be watched; the
    // stream still constructs and records why watching is unavailable.
    const blockedParent = join(root, 'blocked');
    writeFileSync(blockedParent, 'file', 'utf8');
    const broken = new ExtensionApprovalAlarmStream({
      journalFile: join(blockedParent, 'alarms.jsonl'),
      followMode: 'watch',
      watchRetryMs: MAX_EXTENSION_APPROVAL_ALARM_WATCH_RETRY_MS,
    });
    assert.equal(broken.followMode, 'watch');
    assert.equal(broken.watching, false);
    assert.ok(broken.watchError !== null && broken.watchError.length > 0);
    assert.equal(broken.watchRetries, 0);
    assert.equal(broken.fallbackPolling, true);
    broken.dispose();
    assert.equal(broken.fallbackPolling, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lifecycle and server expose watch state and reject invalid debounce bounds', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-watch-surface-'));
  try {
    const settings = surfaceSettings(root);
    assert.throws(
      () =>
        new ExtensionLifecycleSurface(settings, join(root, 'missing'), {
          approvalAlarmFollowMode: 'watch',
        }),
      configError('extensionApprovalAlarmStream.followMode'),
    );
    const journalPath = join(root, 'surface.jsonl');
    const surface = new ExtensionLifecycleSurface(settings, join(root, 'surface'), {
      approvalAlarmJournalFile: journalPath,
      approvalAlarmFollowMode: 'watch',
      approvalAlarmWatchDebounceMs: 2,
      approvalAlarmWatchRetryMs: MIN_EXTENSION_APPROVAL_ALARM_WATCH_RETRY_MS,
    });
    assert.deepEqual(surface.approvalAlarmFederationStatus().stream, {
      journalFile: journalPath,
      followMode: 'watch',
      watching: true,
      watchError: null,
      watchRetries: 0,
      fallbackPolling: false,
    });
    const writer = new ExtensionApprovalAlarmStream({ journalFile: journalPath });
    writer.publish(input('alarm.enqueued'));
    await waitFor(() => surface.approvalAlarmStream().latestSeq === 1);
    surface.close();
    assert.equal(surface.approvalAlarmStream().watching, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const serverRoot = mkdtempSync(join(tmpdir(), 'novadb-alarm-watch-server-'));
  try {
    assert.throws(
      () =>
        createNovaServer(
          parseUserConfig({
            dataDir: serverRoot,
            listen: { host: '127.0.0.1', port: 0 },
            storage: { fsync: false },
          }),
          {
            extensionLifecycle: surfaceSettings(serverRoot),
            extensionAlarmWatch: { debounceMs: 0 },
          },
        ),
      configError('extensionApprovalAlarmStream.watchDebounceMs'),
    );
    assert.throws(
      () =>
        createNovaServer(
          parseUserConfig({
            dataDir: serverRoot,
            listen: { host: '127.0.0.1', port: 0 },
            storage: { fsync: false },
          }),
          {
            extensionLifecycle: surfaceSettings(serverRoot),
            extensionAlarmWatch: { retryMs: 0 },
          },
        ),
      configError('extensionApprovalAlarmStream.watchRetryMs'),
    );
    const server = createNovaServer(
      parseUserConfig({
        dataDir: serverRoot,
        listen: { host: '127.0.0.1', port: 0 },
        storage: { fsync: false },
      }),
      {
        extensionLifecycle: surfaceSettings(serverRoot),
        extensionAlarmWatch: { retryMs: MIN_EXTENSION_APPROVAL_ALARM_WATCH_RETRY_MS },
      },
    );
    const listening = await server.listen();
    try {
      const response = await fetch(
        `http://${listening.host}:${listening.port}` +
          '/control/extensions/lifecycle/approvals/alarms/replication',
      );
      const body = (await response.json()) as {
        results: { stream: Record<string, unknown> };
      };
      assert.deepEqual(body.results.stream, {
        journalFile: join(serverRoot, EXTENSION_APPROVAL_ALARM_JOURNAL_FILE),
        followMode: 'watch',
        watching: true,
        watchError: null,
        watchRetries: 0,
        fallbackPolling: false,
      });
    } finally {
      await server.close();
    }
  } finally {
    rmSync(serverRoot, { recursive: true, force: true });
  }

  const disabledRoot = mkdtempSync(join(tmpdir(), 'novadb-alarm-watch-disabled-'));
  try {
    const server = createNovaServer(
      parseUserConfig({
        dataDir: disabledRoot,
        listen: { host: '127.0.0.1', port: 0 },
        storage: { fsync: false },
      }),
      {
        extensionLifecycle: surfaceSettings(disabledRoot),
        extensionAlarmWatch: { enabled: false },
      },
    );
    const listening = await server.listen();
    try {
      const response = await fetch(
        `http://${listening.host}:${listening.port}` +
          '/control/extensions/lifecycle/approvals/alarms/replication',
      );
      const body = (await response.json()) as {
        results: { stream: Record<string, unknown> };
      };
      assert.deepEqual(body.results.stream, {
        journalFile: join(disabledRoot, EXTENSION_APPROVAL_ALARM_JOURNAL_FILE),
        followMode: 'poll',
        watching: false,
        watchError: null,
        watchRetries: 0,
        fallbackPolling: false,
      });
    } finally {
      await server.close();
    }
  } finally {
    rmSync(disabledRoot, { recursive: true, force: true });
  }
});

test('streaming replicator validates mode options and records connection failures', async () => {
  const stream = new ExtensionApprovalAlarmStream();
  const source = { id: 'node-a', baseUrl: 'http://127.0.0.1:9' };
  assert.equal(DEFAULT_EXTENSION_ALARM_REPLICATION_MODE, 'poll');
  assert.equal(DEFAULT_EXTENSION_ALARM_REPLICATION_RETRY_MS, 250);
  assert.throws(
    () =>
      new ExtensionApprovalAlarmReplicator({
        stream,
        sources: [source],
        mode: 'push' as never,
      }),
    configError('extensionApprovalAlarmReplicator.mode'),
  );
  assert.throws(
    () =>
      new ExtensionApprovalAlarmReplicator({
        stream,
        sources: [source],
        retryMs: MIN_EXTENSION_ALARM_REPLICATION_RETRY_MS,
      }),
    configError('extensionApprovalAlarmReplicator.retryMs'),
  );
  assert.throws(
    () =>
      new ExtensionApprovalAlarmReplicator({
        stream,
        sources: [source],
        mode: 'stream',
        intervalMs: 1_000,
      }),
    configError('extensionApprovalAlarmReplicator.intervalMs'),
  );
  for (const invalid of [
    MIN_EXTENSION_ALARM_REPLICATION_RETRY_MS - 1,
    MAX_EXTENSION_ALARM_REPLICATION_RETRY_MS + 1,
    1.5,
    '20',
  ]) {
    assert.throws(
      () =>
        new ExtensionApprovalAlarmReplicator({
          stream,
          sources: [source],
          mode: 'stream',
          retryMs: invalid as never,
        }),
      configError('extensionApprovalAlarmReplicator.retryMs'),
    );
  }

  let calls = 0;
  const failing = new ExtensionApprovalAlarmReplicator({
    stream,
    sources: [source],
    mode: 'stream',
    retryMs: MIN_EXTENSION_ALARM_REPLICATION_RETRY_MS,
    fetch: (async () => {
      calls += 1;
      throw new Error('offline');
    }) as typeof fetch,
  });
  await waitFor(() => failing.status().connections[0]?.lastError === 'offline');
  assert.ok(calls >= 1);
  const status = failing.status();
  assert.equal(status.mode, 'stream');
  assert.equal(status.connections.length, 1);
  assert.equal(status.connections[0]?.sourceId, 'node-a');
  assert.equal(status.connections[0]?.connected, false);
  assert.equal(status.connections[0]?.lastEventAt, null);
  failing.dispose();
  const callsAtDispose = calls;
  await sleep(60);
  assert.equal(calls, callsAtDispose);

  const noBody = new ExtensionApprovalAlarmReplicator({
    stream: new ExtensionApprovalAlarmStream(),
    sources: [source],
    mode: 'stream',
    retryMs: MIN_EXTENSION_ALARM_REPLICATION_RETRY_MS,
    fetch: (async () => new Response(null, { status: 200 })) as typeof fetch,
  });
  await waitFor(
    () => noBody.status().connections[0]?.lastError === 'alarm stream response has no body',
  );
  noBody.dispose();

  // Disposing while a connection attempt is pending ignores the abort error.
  const pending = new ExtensionApprovalAlarmReplicator({
    stream: new ExtensionApprovalAlarmStream(),
    sources: [source],
    mode: 'stream',
    retryMs: MIN_EXTENSION_ALARM_REPLICATION_RETRY_MS,
    fetch: ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      })) as unknown as typeof fetch,
  });
  pending.dispose();
  await sleep(40);
  assert.equal(pending.status().connections[0]?.lastError, null);
});

test('streaming replicator follows a live peer alarm feed and persists its cursor', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-stream-peer-'));
  const dirA = join(root, 'node-a');
  const serverA = createNovaServer(
    parseUserConfig({
      dataDir: dirA,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
    { extensionLifecycle: surfaceSettings(dirA) },
  );
  const listening = await serverA.listen();
  const baseA = `http://${listening.host}:${listening.port}`;
  try {
    const journalPath = join(dirA, EXTENSION_APPROVAL_ALARM_JOURNAL_FILE);
    const external = new ExtensionApprovalAlarmStream({ journalFile: journalPath });
    external.publish(input('alarm.enqueued', { approvalId: 'before-1' }));
    external.publish(input('alarm.delivered', { approvalId: 'before-1' }));

    const local = new ExtensionApprovalAlarmStream();
    const seen: number[] = [];
    local.subscribe((event) => {
      seen.push(event.seq);
    });
    const cursorFile = join(root, 'cursors.json');
    const replicator = new ExtensionApprovalAlarmReplicator({
      stream: local,
      sources: [{ id: 'node-a', baseUrl: baseA }],
      cursorFile,
      mode: 'stream',
      retryMs: MIN_EXTENSION_ALARM_REPLICATION_RETRY_MS,
    });
    await waitFor(() => local.latestSeq === 2);
    assert.deepEqual(
      local.replay(0).map((event) => event.seq),
      [1, 2],
    );
    assert.deepEqual(seen, [1, 2]);
    await waitFor(() => {
      try {
        const parsed = JSON.parse(readFileSync(cursorFile, 'utf8')) as {
          cursors: Record<string, number>;
        };
        return parsed.cursors['node-a'] === 2;
      } catch {
        return false;
      }
    });

    external.publish(input('alarm.snoozed', { approvalId: 'live-1' }));
    await waitFor(() => local.latestSeq === 3);
    assert.equal(local.replay(0)[2]?.approvalId, 'live-1');
    const status = replicator.status();
    assert.equal(status.mode, 'stream');
    assert.deepEqual(status.cursors, [{ sourceId: 'node-a', cursor: 3 }]);
    const connection = status.connections[0];
    assert.ok(connection !== undefined);
    assert.equal(connection.connected, true);
    assert.equal(connection.lastError, null);
    assert.ok(connection.lastEventAt !== null && connection.lastEventAt > 0);
    replicator.dispose();
    replicator.dispose();
    assert.equal(replicator.status().connections[0]?.connected, false);
    external.publish(input('alarm.failed', { approvalId: 'after-dispose', attempts: 1 }));
    await sleep(120);
    assert.equal(local.latestSeq, 3);
    const persisted = JSON.parse(readFileSync(cursorFile, 'utf8')) as {
      schema: number;
      cursors: Record<string, number>;
    };
    assert.equal(persisted.schema, EXTENSION_ALARM_REPLICATION_CURSOR_SCHEMA);
    assert.equal(persisted.cursors['node-a'], 3);
    external.dispose();
  } finally {
    await serverA.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('streaming replicator parses SSE frames, reconciles cursors and reconnects', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-sse-frames-'));
  const secondGate = openGate();
  try {
    const sse = await startSseServer((index, _req, res) => {
      if (index === 0) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write(': heartbeat\n\n');
        res.write('event: message\ndata: ignored\n\n');
        res.write('event: alarm\ndata: {bad json\n\n');
        res.write(
          `id: 7\nevent: alarm\ndata: ${JSON.stringify(stored(7, 1_000))}\n\n`,
        );
        res.write(
          `id: 7\nevent: alarm\ndata: ${JSON.stringify(
            stored(7, 1_000, { approvalId: 'conflict' }),
          )}\n\n`,
        );
        res.end();
        return;
      }
      if (index === 1) {
        void secondGate.promise.then(() => {
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
          res.write('retry\n\n');
          const json8 = JSON.stringify(stored(8, 2_000));
          const split = json8.indexOf('"approvalId"');
          res.write(`id: 8\nevent: alarm\ndata: ${json8.slice(0, split)}\n`);
          res.write(`data: ${json8.slice(split)}\n\n`);
          res.write(`event: alarm\ndata: ${JSON.stringify(stored(9, 3_000))}\n\n`);
        });
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    });
    const local = new ExtensionApprovalAlarmStream();
    const cursorFile = join(root, 'sse-cursors.json');
    const replicator = new ExtensionApprovalAlarmReplicator({
      stream: local,
      sources: [{ id: 'node-a', baseUrl: sse.base }],
      cursorFile,
      mode: 'stream',
      retryMs: MIN_EXTENSION_ALARM_REPLICATION_RETRY_MS,
    });
    try {
      await waitFor(() => local.latestSeq === 7);
      await waitFor(() => sse.requests.length === 2);
      assert.equal(sse.requests[0]?.lastEventId, '0');
      assert.equal(sse.requests[1]?.lastEventId, '7');
      assert.match(sse.requests[0]?.url ?? '', /alarms\/stream\?maxEvents=1000&timeoutMs=30000/);
      const blocked = replicator.status().connections[0];
      assert.ok(blocked !== undefined);
      assert.equal(blocked.connected, false);
      assert.match(blocked.lastError ?? '', /conflicts/);
      secondGate.open();
      await waitFor(() => local.latestSeq === 9);
      await waitFor(() => replicator.status().connections[0]?.connected === true);
      const connected = replicator.status().connections[0];
      assert.ok(connected !== undefined);
      assert.equal(connected.lastError, null);
      assert.ok(connected.reconnects >= 1);
      assert.deepEqual(
        local.replay(0).map((event) => event.seq),
        [7, 8, 9],
      );
      const persisted = JSON.parse(readFileSync(cursorFile, 'utf8')) as {
        cursors: Record<string, number>;
      };
      assert.equal(persisted.cursors['node-a'], 9);
    } finally {
      replicator.dispose();
      await waitFor(() => replicator.status().connections[0]?.connected === false);
      await sse.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('streaming replicator resets on HTTP 409 and reports HTTP failures', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-sse-reset-'));
  const gates = new Map<number, OpenGate>();
  const gateFor = (index: number): OpenGate => {
    const gate = openGate();
    gates.set(index, gate);
    return gate;
  };
  for (const index of [1, 2, 3, 4]) gateFor(index);
  try {
    const sse = await startSseServer((index, _req, res) => {
      const gate = gates.get(index);
      const respond = (): void => {
        if (index === 0) {
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
          res.write(`id: 5\nevent: alarm\ndata: ${JSON.stringify(stored(5, 1_000))}\n\n`);
          res.end();
          return;
        }
        if (index === 1 || index === 2) {
          res.writeHead(409, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 'E_RESUME_UNAVAILABLE' }));
          return;
        }
        if (index === 3) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end('{}');
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write(': ready\n\n');
      };
      if (gate === undefined) {
        respond();
        return;
      }
      void gate.promise.then(respond);
    });
    const local = new ExtensionApprovalAlarmStream();
    const cursorFile = join(root, 'reset-cursors.json');
    const replicator = new ExtensionApprovalAlarmReplicator({
      stream: local,
      sources: [{ id: 'node-a', baseUrl: sse.base }],
      cursorFile,
      mode: 'stream',
      retryMs: MIN_EXTENSION_ALARM_REPLICATION_RETRY_MS,
    });
    try {
      await waitFor(() => local.latestSeq === 5);
      await waitFor(() => sse.requests.length === 2);
      gates.get(1)?.open();
      await waitFor(() => sse.requests.length === 3);
      assert.equal(replicator.status().connections[0]?.lastError, 'remote alarm stream reset');
      assert.deepEqual(replicator.status().cursors, [{ sourceId: 'node-a', cursor: 0 }]);
      gates.get(2)?.open();
      await waitFor(() => sse.requests.length === 4);
      assert.equal(replicator.status().connections[0]?.lastError, 'remote alarm stream reset');
      gates.get(3)?.open();
      await waitFor(() => sse.requests.length === 5);
      assert.equal(replicator.status().connections[0]?.lastError, 'HTTP 500');
      gates.get(4)?.open();
      await waitFor(() => replicator.status().connections[0]?.connected === true);
      assert.deepEqual(
        sse.requests.map((request) => request.lastEventId),
        ['0', '5', '0', '0', '0'],
      );
      const persisted = JSON.parse(readFileSync(cursorFile, 'utf8')) as {
        cursors: Record<string, number>;
      };
      assert.equal(persisted.cursors['node-a'], 0);
    } finally {
      for (const gate of gates.values()) gate.open();
      replicator.dispose();
      await sse.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('failed journal watchers fall back to polling and recover on retry', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-watch-fallback-'));
  try {
    // A failed watcher with a far retry timer is covered by the dedicated
    // fallback poll timer, which ingests events written after the path heals.
    const blocked = join(root, 'blocked');
    writeFileSync(blocked, 'file', 'utf8');
    const fallbackJournal = join(blocked, 'alarms.jsonl');
    const fallback = new ExtensionApprovalAlarmStream({
      journalFile: fallbackJournal,
      followMode: 'watch',
      watchRetryMs: MAX_EXTENSION_APPROVAL_ALARM_WATCH_RETRY_MS,
      watchDebounceMs: MIN_EXTENSION_APPROVAL_ALARM_WATCH_DEBOUNCE_MS,
    });
    assert.equal(fallback.watching, false);
    assert.ok(fallback.watchError !== null && fallback.watchError.length > 0);
    assert.equal(fallback.fallbackPolling, true);
    rmSync(blocked, { force: true });
    mkdirSync(blocked, { recursive: true });
    const seen: number[] = [];
    fallback.subscribe((event) => {
      seen.push(event.seq);
    });
    const writer = new ExtensionApprovalAlarmStream({ journalFile: fallbackJournal });
    writer.publish(input('alarm.enqueued'));
    await waitFor(() => fallback.latestSeq === 1 && seen.length === 1);
    assert.equal(fallback.watching, false);
    assert.equal(fallback.fallbackPolling, true);
    assert.equal(fallback.watchRetries, 0);
    fallback.dispose();
    writer.dispose();
    assert.equal(fallback.fallbackPolling, false);

    // A configured poll interval covers the failure without a second timer,
    // and the watcher recovers as soon as a retry succeeds.
    const recoveringParent = join(root, 'recovering');
    writeFileSync(recoveringParent, 'file', 'utf8');
    const recoveringJournal = join(recoveringParent, 'alarms.jsonl');
    const recovering = new ExtensionApprovalAlarmStream({
      journalFile: recoveringJournal,
      followMode: 'watch',
      followIntervalMs: MIN_EXTENSION_APPROVAL_ALARM_FOLLOW_INTERVAL_MS,
      watchRetryMs: MIN_EXTENSION_APPROVAL_ALARM_WATCH_RETRY_MS,
      watchDebounceMs: MIN_EXTENSION_APPROVAL_ALARM_WATCH_DEBOUNCE_MS,
    });
    assert.equal(recovering.watching, false);
    assert.equal(recovering.fallbackPolling, true);
    rmSync(recoveringParent, { force: true });
    mkdirSync(recoveringParent, { recursive: true });
    await waitFor(() => recovering.watching && recovering.watchError === null);
    assert.equal(recovering.fallbackPolling, false);
    assert.equal(recovering.watchRetries, 0);
    const recovered: number[] = [];
    recovering.subscribe((event) => {
      recovered.push(event.seq);
    });
    const recoveredWriter = new ExtensionApprovalAlarmStream({ journalFile: recoveringJournal });
    recoveredWriter.publish(input('alarm.delivered'));
    await waitFor(() => recovering.latestSeq === 1 && recovered.length === 1);
    // Unrelated files in the watched directory are ignored by the watcher.
    writeFileSync(join(recoveringParent, 'unrelated.txt'), 'noise', 'utf8');
    await sleep(40);
    assert.equal(recovering.latestSeq, 1);
    assert.equal(recovered.length, 1);
    recovering.dispose();
    recoveredWriter.dispose();

    // Retries are counted while the watcher stays broken and freeze on dispose.
    const deadParent = join(root, 'dead');
    writeFileSync(deadParent, 'file', 'utf8');
    const dead = new ExtensionApprovalAlarmStream({
      journalFile: join(deadParent, 'alarms.jsonl'),
      followMode: 'watch',
      watchRetryMs: MIN_EXTENSION_APPROVAL_ALARM_WATCH_RETRY_MS,
    });
    await waitFor(() => dead.watchRetries >= 1);
    const retries = dead.watchRetries;
    dead.dispose();
    await sleep(60);
    assert.equal(dead.watchRetries, retries);
    assert.equal(dead.watching, false);
    assert.equal(dead.fallbackPolling, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

import { test } from 'node:test';
import { hlcToKey, makeHLC } from '@agentix-e/db-federation';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FederationConfig, FederationEnvelope } from '@agentix-e/novadb-specs';
import { NovaError } from '@agentix-e/novadb-node';
import {
  FederationRuntime,
  bucketDigests,
  createEntryEnvelope,
  parseFederationConfig,
  parseOutboxLinkState,
  parseInboxState,
  parseStamp,
  valueDigest,
} from '../src/index.ts';
import type { AppliedOutcome, RaftKvLogEntry } from '@agentix-e/novadb-cluster';

interface StubRequest {
  readonly path: string;
  readonly headers: IncomingMessage['headers'];
  readonly body: unknown;
}

interface StubPeer {
  readonly url: string;
  readonly requests: StubRequest[];
  readonly setHandler: (handler: (request: StubRequest, res: ServerResponse) => void) => void;
  readonly close: () => Promise<void>;
}

const EMPTY_DUMP = {
  groupId: '1',
  nodeId: 'h1',
  role: 'leader' as const,
  term: 1,
  appliedIndex: 1,
  commitIndex: 1,
  digest: 'd',
  kv: {},
};

function json(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function startStub(
  initial: (request: StubRequest, res: ServerResponse) => void,
): Promise<StubPeer> {
  let handler = initial;
  const requests: StubRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let body: unknown = null;
      if (text.length > 0) {
        try {
          body = JSON.parse(text) as unknown;
        } catch {
          body = text;
        }
      }
      const record: StubRequest = { path: req.url ?? '', headers: req.headers, body };
      requests.push(record);
      handler(record, res);
    });
  });
  return new Promise<StubPeer>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        requests,
        setHandler: (next) => {
          handler = next;
        },
        close: () =>
          new Promise<void>((resolveClose) => {
            server.close(() => resolveClose());
            server.closeAllConnections();
          }),
      });
    });
  });
}

function stampAt(wall: number, logical = 0, node = 'home'): string {
  return hlcToKey(makeHLC(BigInt(wall), logical, node));
}

function entry(index: number, command: RaftKvLogEntry['command']): RaftKvLogEntry {
  return { index, term: 1, command };
}

function applied(index: number): AppliedOutcome {
  return { ok: true, value: null, previous: null, applied: index, term: 1, duplicate: false };
}

function makeRuntime(
  peerUrl: string,
  overrides: Partial<FederationConfig> = {},
  options: {
    readonly groups?: readonly string[];
    readonly dump?: (groupId: string) => typeof EMPTY_DUMP;
  } = {},
): { runtime: FederationRuntime; dir: string; cleanup: () => Promise<void> } {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-fed-runtime-'));
  const config = parseFederationConfig({
    clusterId: 'home',
    authToken: 'home-secret',
    peers: [{ clusterId: 'm1', url: peerUrl, authToken: 'mirror-secret' }],
    buckets: 2,
    timeoutMs: 200,
    maxAttempts: 2,
    batchSize: 2,
    dispatchIntervalMs: 600000,
    antiEntropyIntervalMs: 600000,
    ...overrides,
  });
  const runtime = new FederationRuntime({
    config,
    groups: options.groups ?? ['1'],
    dataDir: dir,
    propose: () =>
      Promise.resolve({
        ok: true,
        key: 'k',
        value: 'v',
        previous: null,
        applied: 1,
        term: 1,
        fencingToken: '1:1',
        duplicate: false,
      }),
    dump: options.dump ?? (() => ({ ...EMPTY_DUMP })),
  });
  return {
    runtime,
    dir,
    cleanup: async () => {
      await runtime.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function isCode(code: string): (error: unknown) => boolean {
  return (error) => error instanceof NovaError && error.code === code;
}

function envelopeIds(body: unknown): string[] {
  const record = body as { envelopes?: Array<Record<string, unknown>> };
  return (record.envelopes ?? []).map((envelope) => {
    const kind = envelope['kind'] as string;
    if (kind === 'entry') {
      return `entry:${String(envelope['origin'])}:${String(envelope['groupId'])}:${String(envelope['version'])}`;
    }
    return `repair:${String(envelope['origin'])}:${String(envelope['groupId'])}:${String(envelope['op'])}:${String(envelope['key'])}:${String(envelope['version'])}:${String(envelope['digest'])}`;
  });
}

test('non-retryable peer refusals dead-letter batches and can be requeued', async () => {
  const stub = await startStub((_request, res) => {
    json(res, 403, { code: 'E_FEDERATION_FORBIDDEN' });
  });
  const { runtime, cleanup } = makeRuntime(stub.url);
  try {
    assert.equal(runtime.status().topology, 'primary-standby');
    assert.equal(runtime.status().acceptLocalWrites, true);
    runtime.recordApplied('1', entry(1, { op: 'SET', key: 'k', value: 'v' }), applied(1));
    assert.equal(runtime.status().peers[0]?.pending, 1);

    const summary = await runtime.sync();
    const peer = summary.peers[0];
    assert.equal(peer?.dispatched, 1);
    assert.equal(peer?.delivered, 0);
    assert.equal(peer?.deadLettered, 1);
    assert.equal(peer?.pending, 0);
    assert.equal(peer?.deadLetters, 1);
    assert.equal(peer?.converged, false);
    assert.equal(peer?.bucketsCompared, 0);
    assert.equal(peer?.bucketsDiffering, 0);
    assert.equal(peer?.repairsPushed, 0);
    assert.match(peer?.lastError ?? '', /^E_FEDERATION_FORBIDDEN: /);
    assert.equal(runtime.status().peers[0]?.deadLetters, 1);
    assert.match(runtime.status().peers[0]?.lastError ?? '', /^E_FEDERATION_FORBIDDEN: /);
    assert.deepEqual(runtime.status().inbox, { applied: 0, duplicates: 0, stale: 0 });

    assert.throws(() => runtime.retryDeadLetters('unknown'), isCode('E_NOT_FOUND'));
    assert.equal(runtime.retryDeadLetters('m1'), 1);
    const requeued = runtime.status().peers[0];
    assert.equal(requeued?.pending, 1);
    assert.equal(requeued?.deadLetters, 0);
    assert.equal(requeued?.lastError, null);
    assert.equal(runtime.retryDeadLetters('m1'), 0);
    assert.ok(stub.requests.length >= 2);
  } finally {
    await cleanup();
    await stub.close();
  }
});

test('unavailable peers retry up to maxAttempts before dead-lettering and clear errors on recovery', async () => {
  let failing = true;
  const localEmpty = bucketDigests(EMPTY_DUMP.kv, 2);
  const stub = await startStub((request, res) => {
    if (failing) {
      res.destroy();
      return;
    }
    if (request.path === '/federation/digest') {
      json(res, 200, {
        results: {
          origin: 'm1',
          groups: [
            {
              groupId: '1',
              commitIndex: 1,
              appliedIndex: 1,
              bucketCount: 2,
              digest: localEmpty.digest,
              buckets: localEmpty.buckets,
            },
          ],
        },
      });
      return;
    }
    json(res, 404, {});
  });
  const { runtime, cleanup } = makeRuntime(stub.url);
  try {
    runtime.recordApplied('1', entry(1, { op: 'SET', key: 'k', value: 'v' }), applied(1));
    const first = await runtime.sync();
    assert.equal(first.peers[0]?.dispatched, 1);
    assert.equal(first.peers[0]?.deadLettered, 0);
    assert.equal(first.peers[0]?.pending, 1);
    assert.equal(first.peers[0]?.deadLetters, 0);
    assert.match(first.peers[0]?.lastError ?? '', /^E_FEDERATION_UNAVAILABLE: /);
    assert.match(runtime.status().peers[0]?.lastError ?? '', /^E_FEDERATION_UNAVAILABLE: /);

    const second = await runtime.sync();
    assert.equal(second.peers[0]?.deadLettered, 1);
    assert.equal(second.peers[0]?.pending, 0);
    assert.equal(second.peers[0]?.deadLetters, 1);
    assert.match(second.peers[0]?.lastError ?? '', /^E_FEDERATION_UNAVAILABLE: /);

    failing = false;
    const recovered = await runtime.sync();
    assert.equal(recovered.peers[0]?.dispatched, 0);
    assert.equal(recovered.peers[0]?.deadLettered, 0);
    assert.equal(recovered.peers[0]?.pending, 0);
    assert.equal(recovered.peers[0]?.deadLetters, 1);
    assert.equal(recovered.peers[0]?.bucketsCompared, 2);
    assert.equal(recovered.peers[0]?.bucketsDiffering, 0);
    assert.equal(recovered.peers[0]?.converged, true);
    assert.equal(recovered.peers[0]?.lastError, null);
    assert.equal(runtime.status().peers[0]?.lastError, null);
  } finally {
    await cleanup();
    await stub.close();
  }
});

test('dispatch counts duplicate outcomes and retains envelopes missing from a batch reply', async () => {
  let calls = 0;
  const stub = await startStub((request, res) => {
    calls += 1;
    const ids = envelopeIds(request.body);
    if (calls === 1) {
      json(res, 200, {
        results: {
          origin: 'home',
          applied: 0,
          duplicates: ids.length,
          stale: 0,
          results: ids.map((id) => ({ id, outcome: 'duplicate' })),
        },
      });
      return;
    }
    const id = ids[0] as string;
    json(res, 200, {
      results: {
        origin: 'home',
        applied: 1,
        duplicates: 0,
        stale: 0,
        results: [{ id, outcome: 'applied' }],
      },
    });
  });
  const { runtime, cleanup } = makeRuntime(stub.url);
  try {
    runtime.recordApplied('1', entry(1, { op: 'SET', key: 'a', value: '1' }), applied(1));
    const duplicate = await runtime.dispatchAll();
    assert.equal(duplicate[0]?.dispatched, 1);
    assert.equal(duplicate[0]?.delivered, 1);
    assert.equal(duplicate[0]?.duplicates, 1);
    assert.equal(duplicate[0]?.deadLettered, 0);
    assert.equal(duplicate[0]?.error, null);
    assert.equal(runtime.status().peers[0]?.delivered, 1);
    assert.equal(runtime.status().peers[0]?.duplicates, 1);
    assert.equal(runtime.status().peers[0]?.pending, 0);

    runtime.recordApplied('1', entry(2, { op: 'SET', key: 'b', value: '2' }), applied(2));
    runtime.recordApplied('1', entry(3, { op: 'SET', key: 'c', value: '3' }), applied(3));
    assert.equal(runtime.status().peers[0]?.pending, 2);
    const partial = await runtime.dispatchAll();
    assert.equal(partial[0]?.dispatched, 2);
    assert.equal(partial[0]?.delivered, 1);
    assert.equal(partial[0]?.error, null);
    assert.equal(runtime.status().peers[0]?.pending, 1);
    const remaining = await runtime.dispatchAll();
    assert.equal(remaining[0]?.dispatched, 1);
    assert.equal(remaining[0]?.delivered, 1);
    assert.equal(runtime.status().peers[0]?.pending, 0);
  } finally {
    await cleanup();
    await stub.close();
  }
});

test('malformed peer replies dead-letter envelopes with named response errors', async () => {
  const cases: Array<{ readonly reply: (res: ServerResponse) => void }> = [
    {
      reply: (res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('not-json');
      },
    },
    {
      reply: (res) => {
        json(res, 200, { results: [] });
      },
    },
    {
      reply: (res) => {
        json(res, 200, { results: {} });
      },
    },
    {
      reply: (res) => {
        json(res, 200, {
          results: { origin: 'other', applied: 1, duplicates: 0, stale: 0, results: [] },
        });
      },
    },
    {
      reply: (res) => {
        json(res, 200, {
          results: {
            origin: 'home',
            applied: 1,
            duplicates: 0,
            stale: 0,
            results: [{ id: 'entry:home:1:9', outcome: 'applied' }],
          },
        });
      },
    },
  ];
  for (const scenario of cases) {
    const stub = await startStub((_request, res) => {
      scenario.reply(res);
    });
    const { runtime, cleanup } = makeRuntime(stub.url);
    try {
      runtime.recordApplied('1', entry(1, { op: 'SET', key: 'k', value: 'v' }), applied(1));
      const summary = await runtime.dispatchAll();
      assert.equal(summary[0]?.deadLettered, 1);
      assert.equal(summary[0]?.delivered, 0);
      assert.match(summary[0]?.error ?? '', /^E_FEDERATION_BAD_RESPONSE: /);
      assert.equal(runtime.status().peers[0]?.deadLetters, 1);
    } finally {
      await cleanup();
      await stub.close();
    }
  }
});

test('reconcile reports bucket count mismatches as named errors without converging', async () => {
  const stub = await startStub((request, res) => {
    if (request.path === '/federation/digest') {
      json(res, 200, {
        results: {
          origin: 'm1',
          groups: [
            {
              groupId: '1',
              commitIndex: 1,
              appliedIndex: 1,
              bucketCount: 1,
              digest: 'a'.repeat(64),
              buckets: ['b'.repeat(64)],
            },
          ],
        },
      });
      return;
    }
    json(res, 404, {});
  });
  const { runtime, cleanup } = makeRuntime(stub.url);
  try {
    const summary = await runtime.sync();
    assert.equal(summary.peers[0]?.converged, false);
    assert.equal(summary.peers[0]?.lastError?.includes('E_FEDERATION_BUCKET_MISMATCH'), true);
    assert.match(runtime.status().peers[0]?.lastError ?? '', /^E_FEDERATION_BUCKET_MISMATCH: /);
    assert.equal(runtime.status().peers[0]?.rounds, 1);
  } finally {
    await cleanup();
    await stub.close();
  }
});

test('reconcile stops repairing buckets whose key digests already match', async () => {
  const stub = await startStub((request, res) => {
    if (request.path === '/federation/digest') {
      json(res, 200, {
        results: {
          origin: 'm1',
          groups: [
            {
              groupId: '1',
              commitIndex: 0,
              appliedIndex: 0,
              bucketCount: 2,
              digest: 'a'.repeat(64),
              buckets: ['b'.repeat(64), 'c'.repeat(64)],
            },
          ],
        },
      });
      return;
    }
    if (request.path === '/federation/bucket-keys') {
      json(res, 200, {
        results: { origin: 'm1', groupId: '1', bucketCount: 2, keys: [] },
      });
      return;
    }
    json(res, 404, {});
  });
  const { runtime, cleanup } = makeRuntime(stub.url);
  try {
    const summary = await runtime.sync();
    assert.equal(summary.peers[0]?.bucketsCompared, 2);
    assert.equal(summary.peers[0]?.bucketsDiffering, 2);
    assert.equal(summary.peers[0]?.repairsPushed, 0);
    assert.equal(summary.peers[0]?.converged, false);
    assert.equal(summary.peers[0]?.lastError, null);
  } finally {
    await cleanup();
    await stub.close();
  }
});

test('writable runtime stamps local writes, tracks key watermarks and suppresses ingested rebroadcasts', async () => {
  const stub = await startStub((_request, res) => {
    json(res, 403, { code: 'E_FEDERATION_FORBIDDEN' });
  });
  const { runtime, dir, cleanup } = makeRuntime(stub.url);
  try {
    const fedEntry: RaftKvLogEntry = {
      index: 1,
      term: 1,
      command: { op: 'SET', key: 'fed', value: 'x' },
      requestId: 'fed:home:1:1',
    };
    runtime.recordApplied('1', fedEntry, applied(1));
    const repairEntry: RaftKvLogEntry = {
      index: 2,
      term: 1,
      command: { op: 'SET', key: 'fed', value: 'x' },
      requestId: 'fed-ae:home:1:SET:fed:1:abc',
    };
    runtime.recordApplied('1', repairEntry, applied(2));
    assert.equal(runtime.status().peers[0]?.pending, 0);

    runtime.recordApplied('1', entry(3, { op: 'SET', key: 'k', value: 'v' }), applied(3));
    runtime.recordApplied('1', entry(4, { op: 'DELETE', key: 'd' }), applied(4));
    runtime.recordApplied(
      '1',
      entry(5, { op: 'CAS', key: 'c', expected: null, value: 'x' }),
      { ...applied(5), ok: true },
    );
    runtime.recordApplied(
      '1',
      entry(6, { op: 'CAS', key: 'c2', expected: null, value: 'x' }),
      { ...applied(6), ok: false },
    );
    runtime.recordApplied('1', entry(7, { op: 'NOOP' }), applied(7));
    assert.equal(runtime.status().peers[0]?.pending, 5);
    const outbox = parseOutboxLinkState(
      JSON.parse(readFileSync(join(dir, 'federation', 'm1.outbox.json'), 'utf8')) as unknown,
      'm1',
    );
    assert.equal(outbox.pending.length, 5);
    assert.ok(outbox.pending.every((envelope) => envelope.stamp.length > 0));
    const inbox = parseInboxState(
      JSON.parse(readFileSync(join(dir, 'federation', 'inbox.json'), 'utf8')) as unknown,
    );
    assert.deepEqual(inbox.keyWatermarks[JSON.stringify(['1', 'k'])], {
      stamp: (outbox.pending[0] as FederationEnvelope).stamp,
      origin: 'home',
      version: 3,
      valueDigest: valueDigest('v'),
    });
    assert.equal(inbox.keyWatermarks[JSON.stringify(['1', 'c'])]?.origin, 'home');
    assert.equal(inbox.keyWatermarks[JSON.stringify(['1', 'c2'])], undefined);
    assert.notEqual(inbox.clock, null);
  } finally {
    await cleanup();
    await stub.close();
  }
});

test('watermark endpoint validates origin admission, quota and reports persisted clocks', async () => {
  const stub = await startStub((_request, res) => json(res, 404, {}));
  const { runtime, cleanup } = makeRuntime(stub.url, { quotaPerMinute: 2 });
  try {
    assert.throws(() => runtime.watermark(null), isCode('E_FEDERATION_PROTOCOL'));
    assert.throws(() => runtime.watermark({ origin: 'm1', extra: 1 }), isCode('E_FEDERATION_PROTOCOL'));
    assert.throws(() => runtime.watermark({ origin: '-bad' }), isCode('E_FEDERATION_PROTOCOL'));
    assert.throws(() => runtime.watermark({ origin: 'home' }), isCode('E_FEDERATION_FORBIDDEN'));
    const genesis = runtime.watermark({ origin: 'm1' });
    assert.equal(genesis.origin, 'home');
    assert.equal(parseStamp(genesis.clock)?.nodeId, 'home');
    assert.deepEqual(genesis.groups, [
      {
        groupId: '1',
        appliedIndex: EMPTY_DUMP.appliedIndex,
        commitIndex: EMPTY_DUMP.commitIndex,
        term: EMPTY_DUMP.term,
        role: EMPTY_DUMP.role,
        exportedIndex: 0,
      },
    ]);
    runtime.recordApplied('1', entry(3, { op: 'SET', key: 'k', value: 'v' }), applied(3));
    const afterWrite = runtime.watermark({ origin: 'm1' });
    assert.equal(afterWrite.groups[0]?.exportedIndex, 3);
    assert.equal(parseStamp(afterWrite.clock)?.nodeId, 'home');
    assert.notEqual(afterWrite.clock, genesis.clock);
    assert.throws(() => runtime.watermark({ origin: 'm1' }), isCode('E_FEDERATION_QUOTA_EXCEEDED'));
  } finally {
    await cleanup();
    await stub.close();
  }
});

test('read-only runtime subscribes to primary watermark, tracks lag and preserves last good reading', async () => {
  let step = 0;
  let watermarkBody: unknown = {
    origin: 'home',
    clock: stampAt(500, 0, 'home'),
    groups: [
      { groupId: '1', appliedIndex: 5, commitIndex: 6, term: 2, role: 'leader', exportedIndex: 5 },
      { groupId: '2', appliedIndex: 3, commitIndex: 3, term: 2, role: 'leader', exportedIndex: 3 },
    ],
  };
  let watermarkStatus = 200;
  const stub = await startStub((request, res) => {
    if (request.path !== '/federation/watermark') {
      json(res, 404, {});
      return;
    }
    step += 1;
    if (watermarkStatus !== 200) {
      json(res, watermarkStatus, { code: 'E_UNAVAILABLE' });
      return;
    }
    json(res, 200, { results: watermarkBody });
  });
  const { runtime, cleanup } = makeRuntime(
    stub.url,
    {
      clusterId: 'm1',
      acceptLocalWrites: false,
      peers: [{ clusterId: 'home', url: stub.url, authToken: 'home-secret' }],
      allow: ['home', 'other'],
      quotaPerMinute: 10,
    },
    {
      groups: ['1', '2'],
      dump: (groupId) => ({
        ...EMPTY_DUMP,
        groupId,
        appliedIndex: groupId === '1' ? 2 : 1,
        commitIndex: groupId === '1' ? 2 : 1,
      }),
    },
  );
  try {
    const initial = runtime.status();
    assert.deepEqual(initial.peers, []);
    assert.deepEqual(initial.subscriptions, [
      {
        clusterId: 'home',
        url: stub.url,
        rounds: 0,
        remoteApplied: null,
        localApplied: 0,
        lag: null,
        lastError: null,
      },
    ]);
    assert.deepEqual(await runtime.dispatchAll(), []);
    assert.deepEqual(await runtime.reconcileAll(), []);
    const outcome = { ...applied(3), value: 'v' };
    await runtime.ingest({
      origin: 'home',
      envelopes: [
        createEntryEnvelope(
          'home',
          '1',
          { index: 3, term: 1, command: { op: 'SET', key: 'k', value: 'v' } },
          outcome,
          stampAt(300, 0, 'home'),
        ),
      ],
    });
    await runtime.ingest({
      origin: 'home',
      envelopes: [
        createEntryEnvelope(
          'home',
          '1',
          { index: 2, term: 1, command: { op: 'SET', key: 'k', value: 'old' } },
          { ...applied(2), value: 'old' },
          stampAt(20, 0, 'home'),
        ),
      ],
    });
    await runtime.ingest({
      origin: 'other',
      envelopes: [
        createEntryEnvelope(
          'other',
          '1',
          { index: 5, term: 1, command: { op: 'SET', key: 'o', value: 'v' } },
          { ...applied(5), value: 'v' },
          stampAt(30, 0, 'other'),
        ),
      ],
    });
    assert.deepEqual(await runtime.refreshSubscriptions(), [
      {
        clusterId: 'home',
        url: stub.url,
        rounds: 1,
        remoteApplied: 5,
        localApplied: 3,
        lag: 2,
        lastError: null,
      },
    ]);
    assert.equal(step, 1);
    const request = stub.requests[stub.requests.length - 1] as StubRequest;
    assert.deepEqual(request.body, { origin: 'm1' });
    assert.equal(request.headers.authorization, 'Bearer home-secret');
    assert.equal(request.headers['x-novadb-federation'], '1');

    watermarkBody = {
      origin: 'other',
      clock: stampAt(600, 0, 'other'),
      groups: [{ groupId: '1', appliedIndex: 9, commitIndex: 9, term: 2, role: 'leader', exportedIndex: 9 }],
    };
    let summary = await runtime.sync();
    assert.equal(summary.acceptLocalWrites, false);
    assert.deepEqual(summary.peers, []);
    assert.equal(summary.subscriptions[0]?.rounds, 2);
    assert.equal(summary.subscriptions[0]?.remoteApplied, 5);
    assert.equal(summary.subscriptions[0]?.lag, 2);
    assert.match(summary.subscriptions[0]?.lastError ?? '', /^E_FEDERATION_BAD_RESPONSE: /);

    watermarkBody = {
      origin: 'home',
      clock: stampAt(700, 0, 'home'),
      groups: [{ groupId: '9', appliedIndex: 9, commitIndex: 9, term: 2, role: 'leader', exportedIndex: 9 }],
    };
    summary = await runtime.sync();
    assert.match(summary.subscriptions[0]?.lastError ?? '', /^E_FEDERATION_BAD_RESPONSE: /);
    assert.equal(summary.subscriptions[0]?.rounds, 3);

    watermarkBody = {
      origin: 'home',
      clock: stampAt(800, 0, 'home'),
      groups: [
        { groupId: '1', appliedIndex: 1, commitIndex: 1, term: 3, role: 'follower', exportedIndex: 1 },
        { groupId: '2', appliedIndex: 3, commitIndex: 3, term: 3, role: 'follower', exportedIndex: 3 },
      ],
    };
    watermarkStatus = 403;
    summary = await runtime.sync();
    assert.match(summary.subscriptions[0]?.lastError ?? '', /^E_FEDERATION_FORBIDDEN: /);
    assert.equal(summary.subscriptions[0]?.remoteApplied, 5);
    assert.equal(summary.subscriptions[0]?.lag, 2);
    assert.equal(summary.subscriptions[0]?.rounds, 4);

    watermarkStatus = 200;
    summary = await runtime.sync();
    assert.equal(summary.subscriptions[0]?.lastError, null);
    assert.equal(summary.subscriptions[0]?.remoteApplied, 3);
    assert.equal(summary.subscriptions[0]?.localApplied, 3);
    assert.equal(summary.subscriptions[0]?.lag, 0);
    assert.equal(summary.subscriptions[0]?.rounds, 5);

    const localWatermark = runtime.watermark({ origin: 'home' });
    assert.equal(localWatermark.origin, 'm1');
    assert.equal(localWatermark.groups.length, 2);
    assert.equal(parseStamp(localWatermark.clock)?.nodeId, 'm1');
  } finally {
    await cleanup();
    await stub.close();
  }
});

test('writable runtime skips watermark subscriptions and read-only standby polls on its timer', async () => {
  let calls = 0;
  const stub = await startStub((request, res) => {
    if (request.path === '/federation/watermark') {
      calls += 1;
      json(res, 200, {
        results: {
          origin: 'home',
          clock: stampAt(900, 0, 'home'),
          groups: [{ groupId: '1', appliedIndex: 4, commitIndex: 4, term: 1, role: 'leader', exportedIndex: 4 }],
        },
      });
      return;
    }
    json(res, 404, {});
  });
  const writable = makeRuntime(stub.url, { dispatchIntervalMs: 10 });
  const standby = makeRuntime(
    stub.url,
    {
      clusterId: 'm1',
      acceptLocalWrites: false,
      peers: [{ clusterId: 'home', url: stub.url, authToken: 'home-secret' }],
      allow: ['home'],
      dispatchIntervalMs: 10,
    },
    { dump: () => ({ ...EMPTY_DUMP, appliedIndex: 1 }) },
  );
  const quiet = makeRuntime(stub.url, {
    clusterId: 'm2',
    acceptLocalWrites: false,
    peers: [],
    allow: ['home'],
    dispatchIntervalMs: 10,
  });
  try {
    assert.deepEqual(await writable.runtime.refreshSubscriptions(), []);
    assert.deepEqual(writable.runtime.status().subscriptions, []);
    quiet.runtime.start();
    await quiet.cleanup();
    standby.runtime.start();
    const deadline = Date.now() + 2000;
    while (calls < 2 && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(calls >= 2);
    const status = standby.runtime.status();
    assert.equal(status.subscriptions[0]?.remoteApplied, 4);
    assert.equal(status.subscriptions[0]?.localApplied, 0);
    assert.equal(status.subscriptions[0]?.lag, 4);
  } finally {
    await standby.cleanup();
    await writable.cleanup();
    await stub.close();
  }
});

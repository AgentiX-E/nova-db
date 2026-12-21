import { test } from 'node:test';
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
  parseFederationConfig,
  parseOutboxLinkState,
  parseInboxState,
  valueDigest,
} from '../src/index.ts';
import type { AppliedOutcome, RaftLogEntry } from '@agentix-e/novadb-cluster';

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

function entry(index: number, command: RaftLogEntry['command']): RaftLogEntry {
  return { index, term: 1, command };
}

function applied(index: number): AppliedOutcome {
  return { ok: true, value: null, previous: null, applied: index, term: 1, duplicate: false };
}

function makeRuntime(
  peerUrl: string,
  overrides: Partial<FederationConfig> = {},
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
    groups: ['1'],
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
    dump: () => ({ ...EMPTY_DUMP }),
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
    const fedEntry: RaftLogEntry = {
      index: 1,
      term: 1,
      command: { op: 'SET', key: 'fed', value: 'x' },
      requestId: 'fed:home:1:1',
    };
    runtime.recordApplied('1', fedEntry, applied(1));
    const repairEntry: RaftLogEntry = {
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

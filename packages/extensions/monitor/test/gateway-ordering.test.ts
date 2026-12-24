import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createMonitorGateway,
  NovaError,
  type MonitorGatewayHost,
  type MonitorHttpContext,
  type MonitorHttpReply,
} from '../src/index.ts';

function varint(value: bigint): Buffer {
  const bytes: number[] = [];
  let remaining = value;
  for (;;) {
    const byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining > 0n) {
      bytes.push(byte | 0x80);
    } else {
      bytes.push(byte);
      return Buffer.from(bytes);
    }
  }
}

function fieldTag(field: number, wire: number): Buffer {
  return varint(BigInt((field << 3) | wire));
}

function delimited(field: number, data: Buffer): Buffer {
  return Buffer.concat([fieldTag(field, 2), varint(BigInt(data.length)), data]);
}

function labelBytes(name: string, value: string): Buffer {
  return Buffer.concat([delimited(1, Buffer.from(name, 'utf8')), delimited(2, Buffer.from(value, 'utf8'))]);
}

function sampleBytes(value: number, timestampMs: bigint): Buffer {
  const double = Buffer.alloc(8);
  double.writeDoubleLE(value, 0);
  return Buffer.concat([fieldTag(1, 1), double, fieldTag(2, 0), varint(timestampMs)]);
}

function seriesBytes(
  labels: ReadonlyArray<readonly [string, string]>,
  samples: readonly Buffer[],
): Buffer {
  const parts: Buffer[] = [];
  for (const [name, value] of labels) parts.push(delimited(1, labelBytes(name, value)));
  for (const sample of samples) parts.push(delimited(2, sample));
  return Buffer.concat(parts);
}

function snappyLiteral(data: Buffer): Buffer {
  const length = data.length;
  const value = length - 1;
  if (value < 60) return Buffer.concat([Buffer.from([value << 2]), data]);
  let extra = 1;
  while (value >= 2 ** (8 * extra)) extra += 1;
  const header = [((59 + extra) << 2) | 0x00];
  for (let index = 0; index < extra; index += 1) header.push((value >>> (8 * index)) & 0xff);
  return Buffer.concat([Buffer.from(header), data]);
}

function snappyBlock(raw: Buffer): Buffer {
  return Buffer.concat([varint(BigInt(raw.length)), snappyLiteral(raw)]);
}

function writeBody(series: readonly Buffer[]): Buffer {
  return snappyBlock(Buffer.concat(series.map((entry) => delimited(1, entry))));
}

const HEADERS = {
  'content-encoding': 'snappy',
  'content-type': 'application/x-protobuf',
  'x-prometheus-remote-write-version': '0.1.0',
};

function setup(
  rows: readonly Readonly<Record<string, unknown>>[],
  options?: { outOfOrderWindowMs?: number },
): {
  route: (ctx: MonitorHttpContext) => MonitorHttpReply;
  commits: number;
  reads: number;
} {
  const routes = new Map<string, (params: Record<string, string>, ctx: MonitorHttpContext) => MonitorHttpReply>();
  const state = { commits: 0, reads: 0 };
  const host: MonitorGatewayHost = {
    lsn: () => 1,
    add(method, pattern, handler) {
      routes.set(`${method} ${pattern}`, handler);
    },
    read() {
      state.reads += 1;
      return rows;
    },
    commit(_table, items) {
      state.commits += 1;
      return { applied: items.length, duplicate: false, committed: items.length };
    },
  };
  createMonitorGateway(options).register(host);
  const handler = routes.get('POST /ingestion/prometheus/remote-write')!;
  return {
    route: (ctx) => handler({}, ctx),
    get commits() {
      return state.commits;
    },
    get reads() {
      return state.reads;
    },
  };
}

function writeCtx(tenant: string, body: Buffer): MonitorHttpContext {
  return {
    tenant,
    principal: 'u:ada',
    body,
    url: new URL('http://localhost/ingestion/prometheus/remote-write'),
    idempotencyKey: undefined,
    headers: HEADERS,
  };
}

test('remote-write watermarks load from existing rows and reject older samples', () => {
  const gateway = setup([
    { name: 'up', timestamp: '100', attributes: { b: '2', a: '1' } },
    { name: 'up', timestamp: '50', attributes: { a: '1', b: '2' } },
    { name: '', timestamp: '100', attributes: {} },
    { name: 42, timestamp: '100', attributes: {} },
    { name: 'bad', timestamp: 100, attributes: {} },
    { name: 'bad', timestamp: 'abc', attributes: {} },
    { name: 'no-attrs', timestamp: '10', attributes: null },
    { name: 'arr-attrs', timestamp: '10', attributes: [] },
    { name: 'str-attrs', timestamp: '10', attributes: 'x' },
    { name: 'obj-attrs', timestamp: '10', attributes: { x: '1' } },
  ]);
  const body = (timestampMs: bigint): Buffer =>
    writeBody([seriesBytes([['__name__', 'up'], ['a', '1'], ['b', '2']], [sampleBytes(1, timestampMs)])]);

  assert.equal(gateway.route(writeCtx('acme', body(200n))).status, 204);
  assert.equal(gateway.reads, 1);
  assert.equal(gateway.commits, 1);

  const replay = gateway.route(writeCtx('acme', body(200n)));
  assert.equal(replay.status, 204);
  assert.equal(gateway.reads, 1);
  assert.equal(gateway.commits, 2);

  assert.throws(
    () => gateway.route(writeCtx('acme', body(199n))),
    (error: unknown) => error instanceof NovaError && (error.detail ?? '').includes('out of order'),
  );
  assert.equal(gateway.commits, 2);
});

test('remote-write rejects out-of-order samples within a single batch', () => {
  const gateway = setup([]);
  const disordered = writeBody([
    seriesBytes([['__name__', 'lag']], [sampleBytes(1, 5n), sampleBytes(2, 4n)]),
  ]);
  assert.throws(
    () => gateway.route(writeCtx('acme', disordered)),
    (error: unknown) => error instanceof NovaError && (error.detail ?? '').includes('out of order'),
  );
  assert.equal(gateway.commits, 0);
  assert.equal(gateway.reads, 1);

  const repeated = writeBody([
    seriesBytes([['__name__', 'eq']], [sampleBytes(1, 5n), sampleBytes(2, 5n)]),
    seriesBytes([['__name__', 'fresh']], [sampleBytes(3, 7n)]),
  ]);
  assert.equal(gateway.route(writeCtx('acme', repeated)).status, 204);
  assert.equal(gateway.commits, 1);
  assert.equal(gateway.reads, 1);
});

test('remote-write accepts out-of-order samples within the configured window', () => {
  const gateway = setup([], { outOfOrderWindowMs: 10 });
  const body = (timestampMs: bigint, value = 1): Buffer =>
    writeBody([seriesBytes([['__name__', 'up']], [sampleBytes(value, timestampMs)])]);
  assert.equal(gateway.route(writeCtx('acme', body(200n))).status, 204);
  assert.equal(gateway.route(writeCtx('acme', body(190n, 2))).status, 204);
  assert.equal(gateway.route(writeCtx('acme', body(196n, 3))).status, 204);
  assert.throws(
    () => gateway.route(writeCtx('acme', body(189n, 4))),
    (error: unknown) => error instanceof NovaError && (error.detail ?? '').includes('out of order'),
  );
  const batch = writeBody([seriesBytes([['__name__', 'lag']], [sampleBytes(1, 200n), sampleBytes(2, 195n)])]);
  assert.equal(gateway.route(writeCtx('acme', batch)).status, 204);
  assert.equal(gateway.commits, 4);
});

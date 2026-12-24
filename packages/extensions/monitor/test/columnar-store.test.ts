import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import {
  METRIC_COLUMNAR_BLOCK_CACHE,
  METRIC_COLUMNAR_CHUNK_SERIES,
  METRIC_COLUMNAR_META_CHUNK_SERIES,
  METRIC_COLUMNAR_VERSION,
  MetricsIndex,
  NovaError,
  buildMetricColumnarFiles,
  encodeMetricSeriesChunk,
  evaluatePromql,
  openMetricColumnarTable,
  parsePromql,
  type MetricColumnarFiles,
  type PromqlExpr,
  type PromqlSelectorExpr,
  type PromqlSeries,
} from '../src/index.ts';

const HOUR = 3_600_000;

function at(hour: number, offsetMs: number): number {
  return hour * HOUR + offsetMs;
}

function selectorOf(source: string): PromqlSelectorExpr {
  const expr = parsePromql(source);
  if (expr.kind !== 'selector') throw new Error(`expected selector: ${source}`);
  return expr;
}

interface TablePaths {
  readonly manifestPath: string;
  readonly segmentsPath: string;
}

function writeFiles(dir: string, name: string, files: { manifest: string; segments: Buffer }): TablePaths {
  const manifestPath = join(dir, `${name}.manifest.json`);
  const segmentsPath = join(dir, `${name}.segments.bin`);
  writeFileSync(manifestPath, files.manifest, 'utf8');
  writeFileSync(segmentsPath, files.segments);
  return { manifestPath, segmentsPath };
}

function persisted(dir: string, name: string, index: MetricsIndex, revision: number): TablePaths {
  return writeFiles(dir, name, buildMetricColumnarFiles(index, revision));
}

function open(paths: TablePaths, revision: number) {
  return openMetricColumnarTable({ ...paths, expectedRevision: revision });
}

function fixtureSeries(): PromqlSeries[] {
  return [
    {
      labels: { __name__: 'cpu', job: 'api', zone: 'a' },
      samples: [
        { timestampMs: at(10, 100_000), value: 1 },
        { timestampMs: at(10, 200_000), value: 2 },
        { timestampMs: at(10, 3_590_000), value: 3 },
        { timestampMs: at(11, 1_000), value: 4 },
      ],
    },
    {
      labels: { __name__: 'cpu', job: 'api', zone: 'b' },
      samples: [
        { timestampMs: at(10, 150_000), value: 10 },
        { timestampMs: at(11, 2_000), value: 20 },
      ],
    },
    {
      labels: { __name__: 'cpu', job: 'db', zone: 'a' },
      samples: [
        { timestampMs: at(10, 50_000), value: 100 },
        { timestampMs: at(11, 3_000), value: 200 },
      ],
    },
    {
      labels: { __name__: 'cpu', job: 'db', zone: 'c' },
      samples: [
        { timestampMs: at(10, 50_000), value: 100 },
        { timestampMs: at(10, 50_000), value: 101 },
      ],
    },
    {
      labels: { __name__: 'mem', job: 'api' },
      samples: [
        { timestampMs: at(10, 10_000), value: Number.NaN },
        { timestampMs: at(11, 10_000), value: Number.POSITIVE_INFINITY },
      ],
    },
    {
      labels: { __name__: 'neg', job: 'api' },
      samples: [
        { timestampMs: at(-1, 5_000), value: -0 },
        { timestampMs: at(-1, 6_000), value: 7 },
      ],
    },
  ];
}

function wideSeries(count: number): PromqlSeries[] {
  const out: PromqlSeries[] = [];
  for (let index = 0; index < count; index += 1) {
    out.push({
      labels: { __name__: 'wide', group: String(index % 3), idx: String(index) },
      samples: [
        { timestampMs: at(10, index * 1_000), value: index },
        { timestampMs: at(11, index * 1_000), value: index + 0.5 },
      ],
    });
  }
  return out;
}

test('columnar table round-trips every series and sample across chunks and hours', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-columnar-'));
  try {
    const index = new MetricsIndex(wideSeries(600));
    const files = buildMetricColumnarFiles(index, 7);
    assert.equal(files.revision, 7);
    assert.equal(files.series, 600);
    assert.equal(files.samples, 1_200);
    assert.equal(files.blocks, 4);
    const manifest = JSON.parse(files.manifest) as Record<string, unknown>;
    assert.equal(manifest['v'], METRIC_COLUMNAR_VERSION);
    assert.equal((manifest['seriesMeta'] as unknown[]).length, 2);
    assert.equal((manifest['blockIndex'] as unknown[]).length, 4);
    assert.deepEqual(manifest['blockIndex'], JSON.parse(files.manifest)['blockIndex']);
    const paths = persisted(dir, 'wide', index, 7);
    assert.equal(readFileSync(paths.manifestPath, 'utf8'), files.manifest);
    const table = open(paths, 7);
    assert.notEqual(table, null);
    assert.equal(table!.revision, 7);
    assert.equal(table!.seriesCount, 600);
    assert.equal(table!.sampleCount, 1_200);
    assert.equal(table!.blockReads, 0);
    assert.equal(table!.cachedBlocks, 0);
    assert.equal(table!.corrupt, false);
    const plain = index.allSeries().map((entry) => ({ labels: entry.labels, samples: entry.samples }));
    assert.deepEqual(table!.matchAny([]), plain);
    assert.equal(table!.blockReads, 4);
    assert.equal(table!.cachedBlocks, 4);
    assert.equal(open(paths, 8), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('columnar table handles empty indexes and rejects invalid producer input', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-columnar-'));
  try {
    const emptyIndex = new MetricsIndex([]);
    const files = buildMetricColumnarFiles(emptyIndex, 0);
    assert.equal(files.series, 0);
    assert.equal(files.samples, 0);
    assert.equal(files.blocks, 0);
    assert.equal(files.segments.length, 0);
    const paths = writeFiles(dir, 'empty', files);
    const table = open(paths, 0);
    assert.notEqual(table, null);
    assert.equal(table!.seriesCount, 0);
    assert.equal(table!.sampleCount, 0);
    assert.deepEqual(table!.matchAny([]), []);
    assert.deepEqual(table!.matchAny([selectorOf('up')], { startMs: 0, endMs: 1 }), []);
    assert.deepEqual(table!.matchAny([selectorOf('up')]), []);
    assert.deepEqual(table!.query(parsePromql('count(up)'), 1000), { kind: 'vector', samples: [] });

    const negative = (): void => {
      buildMetricColumnarFiles(emptyIndex, -1);
    };
    assert.throws(negative, /non-negative integer/);
    assert.throws(
      () => buildMetricColumnarFiles(emptyIndex, 1.5),
      /non-negative integer/,
    );
    assert.throws(
      () => buildMetricColumnarFiles(new MetricsIndex([{ labels: {}, samples: [{ timestampMs: 1, value: 1 }] }]), 1),
      /at least one label/,
    );
    assert.throws(
      () => buildMetricColumnarFiles(new MetricsIndex([{ labels: { __name__: 'm' }, samples: [] }]), 1),
      /at least one sample/,
    );
    assert.throws(
      () =>
        buildMetricColumnarFiles(
          new MetricsIndex([{ labels: { __name__: 'm' }, samples: [{ timestampMs: 1.5, value: 1 }] }]),
          1,
        ),
      /safe integers/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('vectorized aggregations match both the in-memory index and the shared evaluator', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-columnar-'));
  try {
    const index = new MetricsIndex(fixtureSeries());
    const paths = persisted(dir, 'fixture', index, 3);
    const table = open(paths, 3)!;
    const expressions = [
      'count(cpu)',
      'sum(cpu)',
      'avg(cpu)',
      'min(cpu)',
      'max(cpu)',
      'group(cpu)',
      'stddev(cpu)',
      'stdvar(cpu)',
      'sum by (job) (cpu)',
      'sum without (zone) (cpu)',
      'count by (zone) (cpu)',
      'avg by (zone) (cpu)',
      'min by (job, zone) (cpu)',
      'max without (__name__) (cpu)',
      'stddev by (job) (cpu)',
      'stdvar by (zone) (cpu)',
      'group by (job) (cpu)',
      'sum(cpu offset 5m)',
      'count(cpu offset 1h)',
      'max(cpu{job="api"})',
      'sum(cpu{zone=~"a|b"})',
      'count({__name__=~".+"})',
      'sum by (__name__) ({__name__=~".+"})',
      'count(metric{job="none"})',
      'sum(mem)',
      'count(mem)',
      'min(mem)',
      'max(mem)',
      'stddev(mem)',
      'count(neg)',
      'sum(neg)',
      'count(cpu{job="db"})',
    ];
    const evalTimes = [
      at(10, 0),
      at(10, 50_000),
      at(10, 60_000),
      at(10, 200_000),
      at(10, 300_000),
      at(10, 300_001),
      at(10, 500_000),
      at(10, 3_599_000),
      at(11, 0),
      at(11, 1_000),
      at(11, 200_000),
      at(11, 3_600_000),
      at(-1, 5_000),
      at(-1, 305_000),
      at(-1, 305_001),
      at(-1, 6_000),
    ];
    for (const source of expressions) {
      const expr = parsePromql(source);
      assert.equal(table.canEvaluateDirectly(expr), true, source);
      for (const evalTime of evalTimes) {
        const expected = index.query(expr, evalTime);
        assert.deepEqual(table.query(expr, evalTime), expected, `${source} at ${evalTime}`);
        assert.deepEqual(
          table.query(expr, evalTime, { startMs: evalTime - 1000, endMs: evalTime + 1000 }),
          expected,
          `${source} at ${evalTime} with bounds`,
        );
        assert.deepEqual(evaluatePromql(expr, index.allSeries(), evalTime), expected, `${source} shared`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unsupported shapes fall back to the shared evaluator with identical results', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-columnar-'));
  try {
    const index = new MetricsIndex(fixtureSeries());
    const table = open(persisted(dir, 'fallback', index, 2), 2)!;
    const sources = [
      'cpu',
      'cpu * 2',
      'sum(cpu) + 1',
      'sum(cpu) / count(cpu)',
      'topk(2, cpu)',
      'bottomk(1, cpu)',
      'quantile(0.5, cpu)',
      'count_values("v", cpu)',
      'sum(rate(cpu[5m]))',
      'sum(cpu @ 1000)',
      'sum by (job) (cpu * 2)',
      'sum(cpu or mem)',
      'sum(cpu) unless sum(mem)',
      'sum by (job) (abs(cpu))',
      'sum by (job) (label_replace(cpu, "extra", "$1", "job", "(.*)"))',
      'sum by (job) (label_join(cpu, "pair", "-", "job", "zone"))',
      '1 + 2',
      'sum(cpu) > 0',
    ];
    const rangeAggregate: PromqlExpr = {
      kind: 'aggregate',
      op: 'sum',
      param: null,
      arg: {
        kind: 'selector',
        matchers: [{ name: '__name__', op: '=', value: 'cpu' }],
        rangeMs: 300_000,
        offsetMs: 0,
        at: null,
      },
      grouping: null,
    };
    assert.equal(table.canEvaluateDirectly(rangeAggregate), false);
    const paramlessTopK: PromqlExpr = {
      kind: 'aggregate',
      op: 'topk',
      param: null,
      arg: {
        kind: 'selector',
        matchers: [{ name: '__name__', op: '=', value: 'cpu' }],
        rangeMs: null,
        offsetMs: 0,
        at: null,
      },
      grouping: null,
    };
    assert.equal(table.canEvaluateDirectly(paramlessTopK), false);
    const evalTime = at(11, 10_000);
    for (const source of sources) {
      const expr = parsePromql(source);
      assert.equal(table.canEvaluateDirectly(expr), false, source);
      const expected = index.query(expr, evalTime);
      assert.deepEqual(table.query(expr, evalTime), expected, source);
      assert.deepEqual(table.query(expr, evalTime, { startMs: evalTime, endMs: evalTime }), expected, source);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('selector matching, union, range pruning and candidates cover every access path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-columnar-'));
  try {
    const index = new MetricsIndex(fixtureSeries());
    const table = open(persisted(dir, 'match', index, 4), 4)!;
    const check = (sources: readonly string[], range?: { startMs: number; endMs: number }): void => {
      const selectors = sources.map(selectorOf);
      const expected = index
        .matchAny(selectors, range)
        .map((entry) => ({
          labels: entry.labels,
          samples:
            range === undefined
              ? entry.samples
              : entry.samples.filter(
                  (sample) => sample.timestampMs >= range.startMs && sample.timestampMs <= range.endMs,
                ),
        }))
        .filter((entry) => entry.samples.length > 0);
      assert.deepEqual(table.matchAny(selectors, range), expected, `${sources.join(',')} ${JSON.stringify(range)}`);
    };
    check([]);
    check([`{__name__="cpu"}`]);
    check([`{__name__="mem"}`]);
    check([`{__name__="cpu", job="api"}`]);
    check([`{__name__="cpu", job="api", zone="b"}`]);
    check([`{__name__="cpu", job="missing"}`]);
    check([`{__name__="cpu", job=~"a.*"}`]);
    check([`{__name__="cpu", job!="api"}`]);
    check([`{__name__="mem", zone=""}`]);
    check([`{__name__=~".+"}`]);
    check([`{__name__=~".*", job="api"}`]);
    check([`{__name__="cpu", job=~"api|db", zone!="c"}`]);
    check([`cpu`, `mem`]);
    check([`cpu`, `{__name__="cpu", job="api"}`]);
    check([`{__name__="cpu"}`, `{__name__="cpu", job="db"}`]);
    const range = { startMs: at(10, 0), endMs: at(10, HOUR - 1) };
    check([`{__name__="cpu"}`], range);
    check([`{__name__="cpu"}`], { startMs: at(10, 60_000), endMs: at(11, 1_500) });
    check([`{__name__="cpu"}`], { startMs: at(11, 0), endMs: at(11, 1_500) });
    check([`{__name__="cpu"}`], { startMs: at(10, 0), endMs: at(10, 60_000) });
    check([`{__name__="neg"}`], { startMs: Number.NEGATIVE_INFINITY, endMs: Number.POSITIVE_INFINITY });
    check([`{__name__="neg"}`], { startMs: Number.NEGATIVE_INFINITY, endMs: at(-1, 5_500) });
    check([`{__name__="neg"}`], { startMs: at(-1, 5_500), endMs: Number.POSITIVE_INFINITY });
    check([`{__name__="cpu"}`], { startMs: at(99, 0), endMs: at(99, HOUR) });
    check([`{__name__="cpu", job="missing"}`], range);
    check([`{__name__="cpu"}`], { startMs: at(10, 50_000), endMs: at(10, 50_000) });

    const candidates = table.candidates(parsePromql('sum(cpu) + max(mem) or min(neg)'));
    assert.deepEqual(
      candidates.map((entry) => entry.labels),
      index.candidates(parsePromql('sum(cpu) + max(mem) or min(neg)')).map((entry) => entry.labels),
    );
    assert.deepEqual(
      table.matchAny([selectorOf('cpu')]),
      index.matchAny([selectorOf('cpu')]).map((entry) => ({ labels: entry.labels, samples: entry.samples })),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('blocks are read lazily, cached, evicted and never read when out of scope', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-columnar-'));
  try {
    const index = new MetricsIndex(wideSeries(600));
    const paths = persisted(dir, 'prune', index, 5);
    const manifest = JSON.parse(readFileSync(paths.manifestPath, 'utf8')) as {
      blockIndex: number[][];
    };
    const corrupted = manifest.blockIndex.find((entry) => entry[0] === 1 && entry[1] === 11)!;
    const target = readFileSync(paths.segmentsPath);
    target.fill(0xff, corrupted[4]!, corrupted[4]! + corrupted[5]!);
    writeFileSync(paths.segmentsPath, target);

    const table = open(paths, 5)!;
    assert.notEqual(table, null);
    const narrow = parsePromql('count(wide{idx="0"})');
    assert.deepEqual(table.query(narrow, at(10, 500_000)), index.query(narrow, at(10, 500_000)));
    assert.equal(table.blockReads, 1);
    assert.equal(table.corrupt, false);
    const narrowSeries = table.matchAny(
      [selectorOf('wide{idx="0"}')],
      { startMs: at(10, 0), endMs: at(10, HOUR - 1) },
    );
    assert.equal(narrowSeries.length, 1);
    assert.equal(narrowSeries[0]!.labels['idx'], '0');
    assert.equal(narrowSeries[0]!.samples.length, 1);
    assert.equal(table.blockReads, 1);
    const again = table.query(narrow, at(10, 500_000));
    assert.deepEqual(again, index.query(narrow, at(10, 500_000)));
    assert.equal(table.blockReads, 1);

    const brokenQuery = parsePromql('count({__name__="wide", idx=~"5[0-9][0-9]"})');
    assert.throws(
      () => table.query(brokenQuery, at(11, 500_000)),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_MONITOR_COLUMNAR_CORRUPT',
    );
    assert.equal(table.corrupt, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('block cache is bounded and keeps recent decoded blocks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-columnar-'));
  try {
    const series: PromqlSeries[] = [];
    const blocks = METRIC_COLUMNAR_BLOCK_CACHE + 8;
    for (let hour = 1; hour <= blocks; hour += 1) {
      series.push({
        labels: { __name__: 'hourly', hour: String(hour) },
        samples: [{ timestampMs: at(hour, 0), value: hour }],
      });
    }
    const index = new MetricsIndex(series);
    const table = open(persisted(dir, 'cache', index, 6), 6)!;
    const all = table.matchAny([]);
    assert.equal(all.length, blocks);
    assert.equal(table.blockReads, blocks);
    assert.equal(table.cachedBlocks, METRIC_COLUMNAR_BLOCK_CACHE);
    const lastHour = table.matchAny(
      [
        {
          kind: 'selector',
          matchers: [
            { name: '__name__', op: '=', value: 'hourly' },
            { name: 'hour', op: '=', value: String(blocks) },
          ],
          rangeMs: null,
          offsetMs: 0,
          at: null,
        },
      ],
      { startMs: at(blocks, 0), endMs: at(blocks, 0) },
    );
    assert.equal(lastHour.length, 1);
    assert.equal(table.blockReads, blocks);
    assert.deepEqual(table.matchAny([]).length, blocks);
    assert.ok(table.blockReads > blocks);
    assert.equal(table.cachedBlocks, METRIC_COLUMNAR_BLOCK_CACHE);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface SyntheticMeta {
  readonly l: readonly (readonly [string, string])[];
  readonly n: number;
  readonly x: number;
}

interface SyntheticBlock {
  readonly chunk: number;
  readonly hour: number;
  readonly minTs: number;
  readonly maxTs: number;
  readonly payload: Buffer;
  readonly series: number;
  readonly samples: number;
}

function syntheticMetaChunks(meta: readonly SyntheticMeta[]): string[] {
  const chunks: string[] = [];
  for (let offset = 0; offset < meta.length; offset += METRIC_COLUMNAR_META_CHUNK_SERIES) {
    const slice = meta.slice(offset, offset + METRIC_COLUMNAR_META_CHUNK_SERIES);
    chunks.push(deflateRawSync(Buffer.from(JSON.stringify(slice), 'utf8')).toString('base64'));
  }
  return chunks;
}

function syntheticTable(
  dir: string,
  name: string,
  revision: number,
  meta: readonly SyntheticMeta[],
  blocks: readonly SyntheticBlock[],
): TablePaths {
  const parts: Buffer[] = [];
  let offset = 0;
  let samples = 0;
  const blockIndex: number[][] = [];
  for (const block of blocks) {
    blockIndex.push([
      block.chunk,
      block.hour,
      block.minTs,
      block.maxTs,
      offset,
      block.payload.length,
      block.series,
      block.samples,
    ]);
    parts.push(block.payload);
    offset += block.payload.length;
    samples += block.samples;
  }
  const metaChunks = syntheticMetaChunks(meta);
  const manifest = JSON.stringify({
    v: METRIC_COLUMNAR_VERSION,
    revision,
    series: meta.length,
    samples,
    blocks: blocks.length,
    bytes: offset,
    chunks: metaChunks.length,
    seriesMeta: metaChunks,
    blockIndex,
  });
  return writeFiles(dir, name, { manifest, segments: Buffer.concat(parts) });
}

function blockPayload(series: readonly PromqlSeries[]): Buffer {
  return deflateRawSync(encodeMetricSeriesChunk(series));
}

function validMeta(): SyntheticMeta {
  return { l: [['__name__', 'm'], ['job', 'a']], n: at(10, 0), x: at(10, 100) };
}

function validPayload(): Buffer {
  return blockPayload([
    { labels: { __name__: 'm', job: 'a' }, samples: [{ timestampMs: at(10, 0), value: 1 }] },
  ]);
}

function validBlock(overrides: Partial<SyntheticBlock> = {}): SyntheticBlock {
  const payload = overrides.payload ?? validPayload();
  return {
    chunk: 0,
    hour: 10,
    minTs: at(10, 0),
    maxTs: at(10, 100),
    payload,
    series: 1,
    samples: 1,
    ...overrides,
  };
}

function expectCorruptQuery(dir: string, name: string, table: NonNullable<ReturnType<typeof open>>): void {
  assert.throws(
    () => table.query(parsePromql('count(m)'), at(10, 500)),
    (error: unknown) => error instanceof NovaError && error.code === 'E_MONITOR_COLUMNAR_CORRUPT',
    name,
  );
  assert.equal(table.corrupt, true, name);
}

test('manifest and metadata validation reject every malformed shape', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-columnar-'));
  try {
    const index = new MetricsIndex([
      { labels: { __name__: 'm', job: 'a' }, samples: [{ timestampMs: at(10, 0), value: 1 }] },
    ]);
    const files = buildMetricColumnarFiles(index, 3);
    const base = JSON.parse(files.manifest) as Record<string, unknown>;
    const clone = (): Record<string, unknown> => JSON.parse(files.manifest) as Record<string, unknown>;

    const cases: Array<{ name: string; manifest?: string; segments?: Buffer; unlinkSegments?: boolean; dirSegments?: boolean; extra?: (paths: TablePaths) => void }> = [];
    const push = (
      name: string,
      mutate: (manifest: Record<string, unknown>) => void,
    ): void => {
      const manifest = clone();
      mutate(manifest);
      cases.push({ name, manifest: JSON.stringify(manifest) });
    };
    cases.push({ name: 'manifest not json', manifest: 'not json' });
    cases.push({ name: 'manifest not object', manifest: '[]' });
    push('wrong version', (manifest) => {
      manifest['v'] = 2;
    });
    push('revision negative', (manifest) => {
      manifest['revision'] = -1;
    });
    push('revision fraction', (manifest) => {
      manifest['revision'] = 3.5;
    });
    push('revision mismatch', (manifest) => {
      manifest['revision'] = 4;
    });
    for (const field of ['series', 'samples', 'blocks', 'bytes', 'chunks']) {
      push(`${field} negative`, (manifest) => {
        manifest[field] = -1;
      });
      push(`${field} string`, (manifest) => {
        manifest[field] = '1';
      });
    }
    push('chunks mismatch', (manifest) => {
      manifest['chunks'] = 2;
      manifest['seriesMeta'] = [...(manifest['seriesMeta'] as string[]), (manifest['seriesMeta'] as string[])[0]];
    });
    push('seriesMeta not array', (manifest) => {
      manifest['seriesMeta'] = 'x';
    });
    push('seriesMeta length mismatch', (manifest) => {
      manifest['seriesMeta'] = [];
    });
    push('seriesMeta not string', (manifest) => {
      manifest['seriesMeta'] = [7];
    });
    push('seriesMeta bad base64 padding', (manifest) => {
      manifest['seriesMeta'] = ['abc'];
    });
    push('seriesMeta not base64', (manifest) => {
      manifest['seriesMeta'] = ['****'];
    });
    push('seriesMeta bad deflate', (manifest) => {
      manifest['seriesMeta'] = [Buffer.from('not deflate').toString('base64')];
    });
    push('seriesMeta bad json', (manifest) => {
      manifest['seriesMeta'] = [deflateRawSync(Buffer.from('not json', 'utf8')).toString('base64')];
    });
    push('seriesMeta not array payload', (manifest) => {
      manifest['seriesMeta'] = [deflateRawSync(Buffer.from('{}', 'utf8')).toString('base64')];
    });
    push('seriesMeta entry count mismatch', (manifest) => {
      manifest['seriesMeta'] = [deflateRawSync(Buffer.from('[]', 'utf8')).toString('base64')];
    });
    const metaCase = (name: string, mutateEntry: (entry: Record<string, unknown>) => void): void => {
      const entry: Record<string, unknown> = { l: [['__name__', 'm'], ['job', 'a']], n: at(10, 0), x: at(10, 100) };
      mutateEntry(entry);
      push(name, (manifest) => {
        manifest['seriesMeta'] = [deflateRawSync(Buffer.from(JSON.stringify([entry]), 'utf8')).toString('base64')];
      });
    };
    push('meta entry not object', (manifest) => {
      manifest['seriesMeta'] = [deflateRawSync(Buffer.from(JSON.stringify(['x']), 'utf8')).toString('base64')];
    });
    metaCase('meta labels not array', (entry) => {
      entry['l'] = 'x';
    });
    metaCase('meta labels empty', (entry) => {
      entry['l'] = [];
    });
    metaCase('meta pair not array', (entry) => {
      entry['l'] = ['x'];
    });
    metaCase('meta pair wrong length', (entry) => {
      entry['l'] = [['__name__']];
    });
    metaCase('meta key not string', (entry) => {
      entry['l'] = [[1, 'm']];
    });
    metaCase('meta key empty', (entry) => {
      entry['l'] = [['', 'm']];
    });
    metaCase('meta value not string', (entry) => {
      entry['l'] = [['__name__', 1]];
    });
    metaCase('meta keys unsorted', (entry) => {
      entry['l'] = [['job', 'a'], ['__name__', 'm']];
    });
    metaCase('meta duplicate key', (entry) => {
      entry['l'] = [['__name__', 'm'], ['__name__', 'n']];
    });
    metaCase('meta min not integer', (entry) => {
      entry['n'] = 1.5;
    });
    metaCase('meta max not integer', (entry) => {
      entry['x'] = '1';
    });
    metaCase('meta min above max', (entry) => {
      entry['n'] = at(10, 100);
      entry['x'] = at(10, 0);
    });
    const duplicateMeta = [validMeta(), validMeta()];
    const dupManifest = clone();
    dupManifest['series'] = 2;
    dupManifest['samples'] = 2;
    dupManifest['chunks'] = 1;
    dupManifest['seriesMeta'] = syntheticMetaChunks(duplicateMeta);
    dupManifest['blockIndex'] = [[0, 10, at(10, 0), at(10, 100), 0, validPayload().length, 2, 2]];
    dupManifest['bytes'] = validPayload().length;
    cases.push({ name: 'duplicate meta series', manifest: JSON.stringify(dupManifest) });

    push('blockIndex not array', (manifest) => {
      manifest['blockIndex'] = 'x';
    });
    push('blockIndex length mismatch', (manifest) => {
      manifest['blockIndex'] = [];
    });
    push('block entry not array', (manifest) => {
      manifest['blockIndex'] = ['x'];
    });
    push('block entry wrong length', (manifest) => {
      manifest['blockIndex'] = [[0, 10, 0, 1]];
    });
    const blockCase = (name: string, mutateEntry: (entry: unknown[]) => void): void => {
      const entry: unknown[] = [0, 10, at(10, 0), at(10, 100), 0, validPayload().length, 1, 1];
      mutateEntry(entry);
      push(name, (manifest) => {
        manifest['blockIndex'] = [entry];
      });
    };
    blockCase('block chunk negative', (entry) => {
      entry[0] = -1;
    });
    blockCase('block hour fraction', (entry) => {
      entry[1] = 10.5;
    });
    blockCase('block min not integer', (entry) => {
      entry[2] = 'x';
    });
    blockCase('block max not integer', (entry) => {
      entry[3] = 1.5;
    });
    blockCase('block offset negative', (entry) => {
      entry[4] = -1;
    });
    blockCase('block length zero', (entry) => {
      entry[5] = 0;
    });
    blockCase('block series zero', (entry) => {
      entry[6] = 0;
    });
    blockCase('block samples zero', (entry) => {
      entry[7] = 0;
    });
    blockCase('block series above chunk', (entry) => {
      entry[6] = METRIC_COLUMNAR_CHUNK_SERIES + 1;
    });
    blockCase('block samples below series', (entry) => {
      entry[6] = 2;
    });
    blockCase('block min above max', (entry) => {
      entry[2] = at(10, 100);
      entry[3] = at(10, 0);
    });
    blockCase('block hour overflow', (entry) => {
      entry[1] = 2 ** 52;
    });
    blockCase('block min before hour', (entry) => {
      entry[2] = at(10, -1);
    });
    blockCase('block max after hour', (entry) => {
      entry[3] = at(11, 0);
    });
    blockCase('block chunk above series chunks', (entry) => {
      entry[0] = 1;
    });
    {
      const manifest = clone();
      manifest['blockIndex'] = [
        [0, 10, at(10, 0), at(10, 100), 0, validPayload().length, 1, 1],
        [0, 10, at(10, 0), at(10, 100), validPayload().length, validPayload().length, 1, 1],
      ];
      manifest['blocks'] = 2;
      manifest['samples'] = 2;
      manifest['bytes'] = validPayload().length * 2;
      cases.push({ name: 'block duplicate hour', manifest: JSON.stringify(manifest) });
    }
    {
      const manifest = clone();
      manifest['blockIndex'] = [
        [0, 11, at(11, 0), at(11, 100), 0, validPayload().length, 1, 1],
        [0, 10, at(10, 0), at(10, 100), validPayload().length, validPayload().length, 1, 1],
      ];
      manifest['blocks'] = 2;
      manifest['samples'] = 2;
      manifest['bytes'] = validPayload().length * 2;
      cases.push({ name: 'block hours descending', manifest: JSON.stringify(manifest) });
    }
    {
      const manifest = clone();
      manifest['blockIndex'] = [
        [0, 10, at(10, 0), at(10, 100), 0, validPayload().length, 1, 1],
        [0, 11, at(11, 0), at(11, 100), validPayload().length + 1, validPayload().length, 1, 1],
      ];
      manifest['blocks'] = 2;
      manifest['samples'] = 2;
      manifest['bytes'] = validPayload().length * 2 + 1;
      cases.push({ name: 'block offset gap', manifest: JSON.stringify(manifest) });
    }
    blockCase('block offset overflow', (entry) => {
      entry[5] = Number.MAX_SAFE_INTEGER;
    });
    {
      const manifest = clone();
      manifest['blockIndex'] = [
        [0, 10, at(10, 0), at(10, 100), 0, Number.MAX_SAFE_INTEGER, 1, 1],
        [0, 11, at(11, 0), at(11, 100), Number.MAX_SAFE_INTEGER, 1, 1, 1],
      ];
      manifest['blocks'] = 2;
      manifest['samples'] = 2;
      manifest['bytes'] = Number.MAX_SAFE_INTEGER;
      cases.push({ name: 'block offset sum overflow', manifest: JSON.stringify(manifest) });
    }
    {
      const manifest = clone();
      manifest['blockIndex'] = [
        [0, 10, at(10, 0), at(10, 100), 0, validPayload().length, 1, Number.MAX_SAFE_INTEGER],
        [0, 11, at(11, 0), at(11, 100), validPayload().length, validPayload().length, 1, 1],
      ];
      manifest['blocks'] = 2;
      manifest['samples'] = 1;
      manifest['bytes'] = validPayload().length * 2;
      cases.push({ name: 'block sample sum overflow', manifest: JSON.stringify(manifest) });
    }
    push('bytes mismatch', (manifest) => {
      manifest['bytes'] = (manifest['bytes'] as number) + 1;
    });
    push('samples mismatch', (manifest) => {
      manifest['samples'] = 2;
    });
    cases.push({ name: 'segments missing', unlinkSegments: true });
    cases.push({ name: 'segments is directory', dirSegments: true });
    cases.push({ name: 'segments size mismatch', segments: Buffer.concat([files.segments, Buffer.from([0])]) });
    cases.push({ name: 'segments truncated', segments: Buffer.alloc(0) });
    cases.push({
      name: 'segments replaced after manifest',
      manifest: files.manifest,
      extra: (paths) => writeFileSync(paths.segmentsPath, Buffer.alloc(0)),
    });
    assert.equal(cases.length > 60, true);
    for (const entry of cases) {
      rmSync(join(dir, 'case.segments.bin'), { recursive: true, force: true });
      rmSync(join(dir, 'case.manifest.json'), { recursive: true, force: true });
      const paths = writeFiles(dir, 'case', {
        manifest: entry.manifest ?? files.manifest,
        segments: entry.segments ?? files.segments,
      });
      if (entry.unlinkSegments === true) unlinkSync(paths.segmentsPath);
      if (entry.dirSegments === true) {
        unlinkSync(paths.segmentsPath);
        mkdirSync(paths.segmentsPath);
      }
      entry.extra?.(paths);
      assert.equal(open(paths, 3), null, entry.name);
    }
    {
      const paths = writeFiles(dir, 'missing-manifest', files);
      unlinkSync(paths.manifestPath);
      assert.equal(open(paths, 3), null);
    }
    {
      const manyMeta: SyntheticMeta[] = [];
      for (let index = 0; index <= METRIC_COLUMNAR_CHUNK_SERIES; index += 1) {
        manyMeta.push({ l: [['__name__', 'm'], ['idx', String(index)]], n: at(10, 0), x: at(10, 100) });
      }
      const payload = validPayload();
      const metaChunks = syntheticMetaChunks(manyMeta);
      const twoChunkManifest = JSON.stringify({
        v: METRIC_COLUMNAR_VERSION,
        revision: 3,
        series: manyMeta.length,
        samples: 2,
        blocks: 2,
        bytes: payload.length * 2,
        chunks: metaChunks.length,
        seriesMeta: metaChunks,
        blockIndex: [
          [0, 10, at(10, 0), at(10, 100), 0, payload.length, 1, 1],
          [1, 10, at(10, 0), at(10, 100), payload.length, payload.length, 1, 1],
        ],
      });
      const paths = writeFiles(dir, 'two-chunks', {
        manifest: twoChunkManifest,
        segments: Buffer.concat([payload, payload]),
      });
      const table = open(paths, 3);
      assert.notEqual(table, null);
      assert.equal(table!.seriesCount, manyMeta.length);
      assert.equal(table!.sampleCount, 2);
      const decreasingManifest = JSON.stringify({
        v: METRIC_COLUMNAR_VERSION,
        revision: 3,
        series: manyMeta.length,
        samples: 2,
        blocks: 2,
        bytes: payload.length * 2,
        chunks: metaChunks.length,
        seriesMeta: metaChunks,
        blockIndex: [
          [1, 10, at(10, 0), at(10, 100), 0, payload.length, 1, 1],
          [0, 10, at(10, 0), at(10, 100), payload.length, payload.length, 1, 1],
        ],
      });
      const decreasingPaths = writeFiles(dir, 'decreasing-chunks', {
        manifest: decreasingManifest,
        segments: Buffer.concat([payload, payload]),
      });
      assert.equal(open(decreasingPaths, 3), null);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('block validation rejects corrupt, mismatched and truncated blocks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-columnar-'));
  try {
    const meta = [validMeta()];
    const opened = (name: string, blocks: readonly SyntheticBlock[]): NonNullable<ReturnType<typeof open>> => {
      const table = open(syntheticTable(dir, name, 9, meta, blocks), 9);
      assert.notEqual(table, null, name);
      return table!;
    };

    expectCorruptQuery(
      dir,
      'series count mismatch',
      opened('series-mismatch', [validBlock({ series: 2, samples: 2 })]),
    );

    const unknown = open(
      syntheticTable(dir, 'unknown', 9, meta, [
        validBlock({
          payload: blockPayload([
            { labels: { __name__: 'm', job: 'b' }, samples: [{ timestampMs: at(10, 0), value: 1 }] },
          ]),
        }),
      ]),
      9,
    )!;
    expectCorruptQuery(dir, 'unknown series', unknown);

    const twoMeta = [
      { l: [['__name__', 'm'], ['job', 'a']] as const, n: at(10, 0), x: at(10, 100) },
      { l: [['__name__', 'm'], ['job', 'b']] as const, n: at(10, 0), x: at(10, 100) },
    ];
    const descending = open(
      syntheticTable(dir, 'descending', 9, twoMeta, [
        validBlock({
          series: 2,
          samples: 2,
          payload: blockPayload([
            { labels: { __name__: 'm', job: 'b' }, samples: [{ timestampMs: at(10, 10), value: 1 }] },
            { labels: { __name__: 'm', job: 'a' }, samples: [{ timestampMs: at(10, 20), value: 2 }] },
          ]),
        }),
      ]),
      9,
    )!;
    expectCorruptQuery(dir, 'descending ids', descending);

    const manyMeta: SyntheticMeta[] = [];
    for (let index = 0; index <= METRIC_COLUMNAR_CHUNK_SERIES; index += 1) {
      manyMeta.push({
        l: [['__name__', 'm'], ['idx', String(index)]],
        n: at(10, 0),
        x: at(10, 100),
      });
    }
    const wrongChunk = open(
      syntheticTable(dir, 'wrong-chunk', 9, manyMeta, [
        validBlock({
          payload: blockPayload([
            {
              labels: { __name__: 'm', idx: String(METRIC_COLUMNAR_CHUNK_SERIES) },
              samples: [{ timestampMs: at(10, 0), value: 1 }],
            },
          ]),
        }),
      ]),
      9,
    )!;
    expectCorruptQuery(dir, 'id outside chunk', wrongChunk);

    expectCorruptQuery(
      dir,
      'sample after hour',
      opened('after-hour', [
        validBlock({
          payload: blockPayload([
            { labels: { __name__: 'm', job: 'a' }, samples: [{ timestampMs: at(11, 100), value: 1 }] },
          ]),
        }),
      ]),
    );
    expectCorruptQuery(
      dir,
      'sample before hour',
      opened('before-hour', [
        validBlock({
          payload: blockPayload([
            { labels: { __name__: 'm', job: 'a' }, samples: [{ timestampMs: at(9, 100), value: 1 }] },
          ]),
        }),
      ]),
    );
    expectCorruptQuery(
      dir,
      'sample before declared range',
      opened('before-range', [
        validBlock({
          minTs: at(10, 50),
          payload: blockPayload([
            { labels: { __name__: 'm', job: 'a' }, samples: [{ timestampMs: at(10, 10), value: 1 }] },
          ]),
        }),
      ]),
    );
    expectCorruptQuery(
      dir,
      'sample after declared range',
      opened('after-range', [
        validBlock({
          maxTs: at(10, 80),
          payload: blockPayload([
            { labels: { __name__: 'm', job: 'a' }, samples: [{ timestampMs: at(10, 90), value: 1 }] },
          ]),
        }),
      ]),
    );
    expectCorruptQuery(
      dir,
      'sample count mismatch',
      opened('samples-mismatch', [validBlock({ samples: 2 })]),
    );
    expectCorruptQuery(
      dir,
      'invalid deflate',
      opened('bad-deflate', [validBlock({ payload: Buffer.from('garbage!') })]),
    );
    expectCorruptQuery(
      dir,
      'invalid chunk',
      opened('bad-chunk', [validBlock({ payload: deflateRawSync(Buffer.from('not a chunk')) })]),
    );

    const unlinkedPaths = syntheticTable(dir, 'unlinked', 9, meta, [validBlock()]);
    const unlinked = open(unlinkedPaths, 9)!;
    unlinkSync(unlinkedPaths.segmentsPath);
    expectCorruptQuery(dir, 'unlinked segments', unlinked);

    const truncatedPaths = syntheticTable(dir, 'truncated', 9, meta, [validBlock()]);
    const truncated = open(truncatedPaths, 9)!;
    truncateSync(truncatedPaths.segmentsPath, 0);
    assert.throws(
      () => truncated.query(parsePromql('count(m)'), at(10, 500)),
      (error: unknown) => error instanceof NovaError && error.code === 'E_MONITOR_COLUMNAR_CORRUPT',
    );

    const healthy = opened('healthy', [validBlock()]);
    assert.deepEqual(healthy.query(parsePromql('count(m)'), at(10, 500)), {
      kind: 'vector',
      samples: [{ labels: {}, value: 1 }],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

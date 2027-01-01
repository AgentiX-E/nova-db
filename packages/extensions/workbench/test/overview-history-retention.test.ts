import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NovaError } from '../src/errors.ts';
import {
  WORKBENCH_OVERVIEW_HISTORY_EXPORT_SCHEMA,
  formatWorkbenchOverviewHistoryExport,
  parseWorkbenchOverviewHistoryDeleteRange,
  parseWorkbenchOverviewHistoryDryRun,
  parseWorkbenchOverviewHistoryExportRange,
  removeWorkbenchOverviewHistorySamples,
  selectWorkbenchOverviewHistorySamples,
  summarizeWorkbenchOverview,
  validateWorkbenchOverviewHistoryRange,
  workbenchOverviewHistoryExportFilename,
  type WorkbenchOverviewMetrics,
  type WorkbenchOverviewSample,
} from '../src/index.ts';

const EMPTY_INPUT: WorkbenchOverviewMetrics = {
  replication: null,
  storageEvents: { activeStreams: 0, openedStreams: 0, droppedFrames: 0 },
  http: { requests: [] },
  queries: { requests: [], rows: [] },
  extensions: null,
  runProgress: null,
};

function overview(requests: number) {
  return summarizeWorkbenchOverview({
    ...EMPTY_INPUT,
    http: requests === 0 ? { requests: [] } : { requests: [{ route: '/queries', count: requests }] },
    queries: { requests: requests === 0 ? [] : [{ outcome: 'ok', count: requests }], rows: [] },
  });
}

function sample(at: number, requests = 1): WorkbenchOverviewSample {
  return Object.freeze({ at, overview: overview(requests) });
}

function badInput(error: unknown): boolean {
  return error instanceof NovaError && error.code === 'E_VIEW_BAD_INPUT' && error.status === 422;
}

function rangeError(error: unknown): boolean {
  return error instanceof RangeError;
}

test('delete range parser requires a bound, accepts one or both and rejects malformed windows', () => {
  const parse = (query: string) => parseWorkbenchOverviewHistoryDeleteRange(new URL(`http://localhost/?${query}`));
  assert.throws(() => parse(''), badInput);
  assert.throws(() => parse('since='), badInput);
  assert.throws(() => parse('since=-1'), badInput);
  assert.throws(() => parse('since=1.5'), badInput);
  assert.throws(() => parse('since=abc'), badInput);
  assert.throws(() => parse('since=99999999999999999999'), badInput);
  assert.throws(() => parse('until=abc'), badInput);
  assert.throws(() => parse('since=200&until=100'), badInput);
  assert.throws(() => parse('since=100&until='), badInput);
  assert.deepEqual(parse('since=0'), { since: 0, until: null });
  assert.deepEqual(parse('until=500'), { since: null, until: 500 });
  assert.deepEqual(parse('since=100&until=100'), { since: 100, until: 100 });
  const both = parse('since=100&until=200');
  assert.equal(Object.isFrozen(both), true);
});

test('export range parser allows an open window and rejects malformed or inverted bounds', () => {
  const parse = (query: string) => parseWorkbenchOverviewHistoryExportRange(new URL(`http://localhost/?${query}`));
  assert.deepEqual(parse(''), { since: null, until: null });
  assert.deepEqual(parse('since=5&until=9'), { since: 5, until: 9 });
  assert.throws(() => parse('since=x'), badInput);
  assert.throws(() => parse('until=-5'), badInput);
  assert.throws(() => parse('since=9007199254740992'), badInput);
  assert.throws(() => parse('since=10&until=9'), badInput);
});

test('range validation accepts open bounds and rejects invalid or inverted inputs', () => {
  const open = Object.freeze({ since: null, until: null });
  assert.equal(validateWorkbenchOverviewHistoryRange(open), open);
  const window = { since: 10, until: 20 };
  assert.equal(validateWorkbenchOverviewHistoryRange(window), window);
  for (const bad of [
    { since: -1, until: null },
    { since: 1.5, until: null },
    { since: Number.NaN, until: null },
    { since: null, until: -1 },
    { since: null, until: Number.POSITIVE_INFINITY },
    { since: null, until: 2.5 },
    { since: 30, until: 20 },
  ]) {
    assert.throws(() => validateWorkbenchOverviewHistoryRange(bad), rangeError);
  }
});

test('select and remove treat both bounds as inclusive and only drop matching samples', () => {
  const samples = [sample(100, 1), sample(200, 2), sample(300, 3), sample(400, 4)];
  const selected = selectWorkbenchOverviewHistorySamples(samples, { since: 200, until: 400 });
  assert.deepEqual(selected.map((entry) => entry.at), [200, 300, 400]);
  assert.equal(selected[0], samples[1]);
  assert.deepEqual(
    selectWorkbenchOverviewHistorySamples(samples, { since: null, until: null }).map((entry) => entry.at),
    [100, 200, 300, 400],
  );
  assert.deepEqual(
    selectWorkbenchOverviewHistorySamples(samples, { since: 250, until: 500 }).map((entry) => entry.at),
    [300, 400],
  );
  assert.throws(() => selectWorkbenchOverviewHistorySamples(samples, { since: 9, until: 1 }), rangeError);

  const partial = removeWorkbenchOverviewHistorySamples(samples, { since: 200, until: 300 });
  assert.equal(partial.removed, 2);
  assert.deepEqual(partial.kept.map((entry) => entry.at), [100, 400]);
  assert.equal(Object.isFrozen(partial), true);
  const all = removeWorkbenchOverviewHistorySamples(samples, { since: 100, until: 400 });
  assert.equal(all.removed, 4);
  assert.deepEqual(all.kept, []);
  const none = removeWorkbenchOverviewHistorySamples(samples, { since: 900, until: null });
  assert.equal(none.removed, 0);
  assert.deepEqual(none.kept.map((entry) => entry.at), [100, 200, 300, 400]);
  assert.throws(
    () => removeWorkbenchOverviewHistorySamples(samples, { since: -1, until: null }),
    rangeError,
  );
});

test('export document is deterministic schema 1 JSON carrying the range and counters', () => {
  const input = {
    samples: [sample(1000, 2), sample(2000, 5)],
    total: 7,
    dropped: 3,
    removed: 2,
    range: { since: 1000, until: null },
    exportedAt: 1_700_000_000_000,
  };
  const text = formatWorkbenchOverviewHistoryExport(input);
  const parsed = JSON.parse(text) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed), [
    'schema',
    'exportedAt',
    'range',
    'total',
    'dropped',
    'removed',
    'count',
    'samples',
  ]);
  assert.equal(parsed['schema'], WORKBENCH_OVERVIEW_HISTORY_EXPORT_SCHEMA);
  assert.equal(parsed['exportedAt'], '2023-11-14T22:13:20.000Z');
  assert.deepEqual(parsed['range'], { since: 1000, until: null });
  assert.equal(parsed['total'], 7);
  assert.equal(parsed['dropped'], 3);
  assert.equal(parsed['removed'], 2);
  assert.equal(parsed['count'], 2);
  const exportedSamples = parsed['samples'] as { at: number; overview: unknown }[];
  assert.deepEqual(exportedSamples.map((entry) => entry.at), [1000, 2000]);
  assert.deepEqual(exportedSamples[0]?.overview, overview(2));
  assert.equal(formatWorkbenchOverviewHistoryExport(input), text);

  // A subset export may account for fewer samples than total.
  const subset = JSON.parse(
    formatWorkbenchOverviewHistoryExport({
      samples: [sample(0, 0)],
      total: 10,
      dropped: 5,
      removed: 1,
      range: { since: null, until: null },
      exportedAt: 0,
    }),
  ) as Record<string, unknown>;
  assert.equal(subset['count'], 1);
  assert.equal(subset['exportedAt'], '1970-01-01T00:00:00.000Z');
  const empty = JSON.parse(
    formatWorkbenchOverviewHistoryExport({
      samples: [],
      total: 0,
      dropped: 0,
      removed: 0,
      range: { since: null, until: 5 },
      exportedAt: 1,
    }),
  ) as Record<string, unknown>;
  assert.equal(empty['count'], 0);
  assert.deepEqual(empty['samples'], []);
});

test('export formatter rejects invalid timestamps, counters, ordering and snapshots', () => {
  const base = {
    samples: [sample(1000, 1)],
    total: 1,
    dropped: 0,
    removed: 0,
    range: { since: null, until: null },
    exportedAt: 1,
  };
  assert.throws(() => formatWorkbenchOverviewHistoryExport({ ...base, range: { since: 5, until: 1 } }), rangeError);
  for (const exportedAt of [-1, 1.5, Number.NaN, 8_640_000_000_000_001]) {
    assert.throws(() => formatWorkbenchOverviewHistoryExport({ ...base, exportedAt }), rangeError);
  }
  for (const total of [-1, 1.5, Number.NaN]) {
    assert.throws(() => formatWorkbenchOverviewHistoryExport({ ...base, total }), rangeError);
  }
  assert.throws(() => formatWorkbenchOverviewHistoryExport({ ...base, dropped: -1 }), rangeError);
  assert.throws(() => formatWorkbenchOverviewHistoryExport({ ...base, removed: 2.5 }), rangeError);
  // More samples than recorded total.
  assert.throws(
    () => formatWorkbenchOverviewHistoryExport({ ...base, samples: [sample(1), sample(2)], total: 1 }),
    rangeError,
  );
  // Counters that do not fit inside total.
  assert.throws(
    () => formatWorkbenchOverviewHistoryExport({ ...base, total: 1, dropped: 1 }),
    rangeError,
  );
  assert.throws(
    () => formatWorkbenchOverviewHistoryExport({ ...base, total: 1, removed: 1 }),
    rangeError,
  );
  const badSamples = [
    [{ at: '1000', overview: overview(1) }],
    [{ at: -1, overview: overview(1) }],
    [{ at: 1.5, overview: overview(1) }],
    [{ at: 5000, overview: overview(1) }, { at: 1000, overview: overview(1) }],
    [{ at: 1000, overview: { bogus: true } }],
  ] as unknown as WorkbenchOverviewSample[][];
  for (const samples of badSamples) {
    assert.throws(
      () => formatWorkbenchOverviewHistoryExport({ ...base, samples, total: samples.length }),
      rangeError,
    );
  }
  // Repeated timestamps stay valid because samples are non-decreasing.
  const repeated = JSON.parse(
    formatWorkbenchOverviewHistoryExport({
      ...base,
      samples: [sample(1000, 1), sample(1000, 2)],
      total: 2,
    }),
  ) as Record<string, unknown>;
  assert.equal(repeated['count'], 2);
});

test('export filename embeds a portable compact timestamp and validates input', () => {
  assert.equal(
    workbenchOverviewHistoryExportFilename(1_700_000_000_000),
    'overview-history-2023-11-14T22-13-20-000Z.json',
  );
  assert.equal(workbenchOverviewHistoryExportFilename(0), 'overview-history-1970-01-01T00-00-00-000Z.json');
  for (const bad of [-1, 1.5, Number.NaN, 8_640_000_000_000_001]) {
    assert.throws(() => workbenchOverviewHistoryExportFilename(bad), rangeError);
  }
});

test('delete dry run flag accepts only the exact true and false strings', () => {
  assert.equal(parseWorkbenchOverviewHistoryDryRun(new URL('http://localhost/x')), false);
  assert.equal(
    parseWorkbenchOverviewHistoryDryRun(new URL('http://localhost/x?dryRun=true')),
    true,
  );
  assert.equal(
    parseWorkbenchOverviewHistoryDryRun(new URL('http://localhost/x?dryRun=false')),
    false,
  );
  for (const value of ['yes', '1', 'TRUE', '']) {
    assert.throws(
      () => parseWorkbenchOverviewHistoryDryRun(new URL(`http://localhost/x?dryRun=${value}`)),
      badInput,
    );
  }
});

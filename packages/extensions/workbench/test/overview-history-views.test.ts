import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NovaError } from '../src/errors.ts';
import {
  MAX_WORKBENCH_OVERVIEW_HISTORY_VIEWS,
  MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_NAME_LENGTH,
  MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_RANGE_MS,
  MIN_WORKBENCH_OVERVIEW_HISTORY_VIEW_RANGE_MS,
  isWorkbenchOverviewHistoryViewName,
  parseWorkbenchOverviewHistoryView,
  parseWorkbenchOverviewHistoryViewBody,
  parseWorkbenchOverviewHistoryViews,
  type WorkbenchOverviewHistoryView,
} from '../src/index.ts';

function badInputMatching(error: unknown, pattern: RegExp): boolean {
  return (
    error instanceof NovaError &&
    error.code === 'E_VIEW_BAD_INPUT' &&
    error.status === 422 &&
    pattern.test(error.message)
  );
}

function view(name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name,
    rangeMs: 3_600_000,
    step: 60_000,
    aggregate: 'p95',
    limit: 120,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

test('saved history view constants and name validation bound names to printable strings', () => {
  assert.equal(MAX_WORKBENCH_OVERVIEW_HISTORY_VIEWS, 20);
  assert.equal(MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_NAME_LENGTH, 64);
  assert.equal(MIN_WORKBENCH_OVERVIEW_HISTORY_VIEW_RANGE_MS, 1_000);
  assert.equal(MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_RANGE_MS, 604_800_000);

  assert.equal(isWorkbenchOverviewHistoryViewName('Peak rate'), true);
  assert.equal(isWorkbenchOverviewHistoryViewName('Peak p99 rate'), true);
  assert.equal(isWorkbenchOverviewHistoryViewName('x'.repeat(64)), true);
  for (const value of ['', ' x', 'x ', 'x'.repeat(65), 'bad\nname', 'tab\tname', 'del\u007f', 5, null, undefined, {}]) {
    assert.equal(isWorkbenchOverviewHistoryViewName(value), false);
  }
});

test('parseWorkbenchOverviewHistoryViewBody defaults missing fields and rejects malformed presets', () => {
  const defaults = parseWorkbenchOverviewHistoryViewBody({});
  assert.deepEqual(defaults, { rangeMs: null, step: null, aggregate: 'last', limit: 60 });
  assert.equal(Object.isFrozen(defaults), true);

  const explicit = parseWorkbenchOverviewHistoryViewBody({
    rangeMs: 300_000,
    step: 1,
    aggregate: 'p99',
    limit: 500,
  });
  assert.deepEqual(explicit, { rangeMs: 300_000, step: 1, aggregate: 'p99', limit: 500 });

  const nulls = parseWorkbenchOverviewHistoryViewBody({ rangeMs: null, step: null });
  assert.deepEqual(nulls, { rangeMs: null, step: null, aggregate: 'last', limit: 60 });

  for (const value of [null, [], 'body', 5]) {
    assert.throws(
      () => parseWorkbenchOverviewHistoryViewBody(value),
      (error: unknown) => badInputMatching(error, /^body must be a JSON object$/),
    );
  }
  assert.throws(
    () => parseWorkbenchOverviewHistoryViewBody({ foo: 1 }, 'payload'),
    (error: unknown) => badInputMatching(error, /^payload\.foo is not a recognised view field$/),
  );
  for (const rangeMs of [999, 604_800_001, 1.5, '300000', -1, Number.NaN]) {
    assert.throws(
      () => parseWorkbenchOverviewHistoryViewBody({ rangeMs }),
      (error: unknown) =>
        badInputMatching(error, /^body\.rangeMs must be an integer between 1000 and 604800000$/),
    );
  }
  for (const step of [0, 86_400_001, 1.5, '60000']) {
    assert.throws(
      () => parseWorkbenchOverviewHistoryViewBody({ step }),
      (error: unknown) =>
        badInputMatching(error, /^body\.step must be an integer between 1 and 86400000$/),
    );
  }
  for (const aggregate of ['median', 5, null, true]) {
    assert.throws(
      () => parseWorkbenchOverviewHistoryViewBody({ aggregate }),
      (error: unknown) =>
        badInputMatching(
          error,
          /^body\.aggregate must be one of last, avg, min, max, p50, p95, p99$/,
        ),
    );
  }
  for (const limit of [0, 501, 1.5, '60']) {
    assert.throws(
      () => parseWorkbenchOverviewHistoryViewBody({ limit }),
      (error: unknown) => badInputMatching(error, /^body\.limit must be an integer between 1 and 500$/),
    );
  }
});

test('parseWorkbenchOverviewHistoryView validates names, timestamps and unknown keys', () => {
  const parsed = parseWorkbenchOverviewHistoryView(view('Peak rate'));
  assert.deepEqual(parsed, {
    name: 'Peak rate',
    rangeMs: 3_600_000,
    step: 60_000,
    aggregate: 'p95',
    limit: 120,
    createdAt: 1_000,
    updatedAt: 2_000,
  });
  assert.equal(Object.isFrozen(parsed), true);

  const minimal = parseWorkbenchOverviewHistoryView({ name: 'Minimal', createdAt: 0, updatedAt: 0 });
  assert.deepEqual(minimal, {
    name: 'Minimal',
    rangeMs: null,
    step: null,
    aggregate: 'last',
    limit: 60,
    createdAt: 0,
    updatedAt: 0,
  });

  for (const value of [null, [], 'view', 5]) {
    assert.throws(
      () => parseWorkbenchOverviewHistoryView(value),
      (error: unknown) => badInputMatching(error, /^view must be a JSON object$/),
    );
  }
  assert.throws(
    () => parseWorkbenchOverviewHistoryView(view('A', { extra: 1 })),
    (error: unknown) => badInputMatching(error, /^view\.extra is not a recognised view field$/),
  );
  for (const name of ['', ' x', 'x'.repeat(65), 5, null]) {
    assert.throws(
      () => parseWorkbenchOverviewHistoryView(view(name as never)),
      (error: unknown) =>
        badInputMatching(
          error,
          /^view\.name must be a non-empty string of at most 64 printable characters without surrounding whitespace$/,
        ),
    );
  }
  for (const createdAt of [-1, 1.5, '1000', null]) {
    assert.throws(
      () => parseWorkbenchOverviewHistoryView(view('A', { createdAt })),
      (error: unknown) => badInputMatching(error, /^view\.createdAt must be a non-negative integer$/),
    );
  }
  for (const updatedAt of [-1, 1.5, '2000', null, 999]) {
    assert.throws(
      () => parseWorkbenchOverviewHistoryView(view('A', { updatedAt })),
      (error: unknown) => badInputMatching(error, /^view\.updatedAt must be an integer not before createdAt$/),
    );
  }
  assert.throws(
    () => parseWorkbenchOverviewHistoryView(view('A', { limit: 0 })),
    (error: unknown) => badInputMatching(error, /^view\.limit must be an integer between 1 and 500$/),
  );
});

test('parseWorkbenchOverviewHistoryViews enforces the cap, uniqueness and indexed paths', () => {
  assert.deepEqual(parseWorkbenchOverviewHistoryViews([]), []);
  const one = parseWorkbenchOverviewHistoryViews([view('One')]);
  assert.equal(one.length, 1);
  assert.equal(Object.isFrozen(one), true);

  const many = Array.from({ length: MAX_WORKBENCH_OVERVIEW_HISTORY_VIEWS }, (_, index) =>
    view(`View ${index}`),
  );
  assert.equal(parseWorkbenchOverviewHistoryViews(many).length, 20);

  assert.throws(
    () => parseWorkbenchOverviewHistoryViews('views'),
    (error: unknown) => badInputMatching(error, /^views must be an array$/),
  );
  assert.throws(
    () => parseWorkbenchOverviewHistoryViews([...many, view('Overflow')]),
    (error: unknown) => badInputMatching(error, /^at most 20 overview history views are supported$/),
  );
  assert.throws(
    () => parseWorkbenchOverviewHistoryViews([view('Dup'), view('Dup')]),
    (error: unknown) => badInputMatching(error, /^views\[1\]\.name must be unique$/),
  );
  assert.throws(
    () => parseWorkbenchOverviewHistoryViews([view('Ok'), view('Bad', { limit: 0 })]),
    (error: unknown) => badInputMatching(error, /^views\[1\]\.limit must be an integer between 1 and 500$/),
  );
  assert.throws(
    () => parseWorkbenchOverviewHistoryViews([{ ...view('Ok'), extra: true }]),
    (error: unknown) => badInputMatching(error, /^views\[0\]\.extra is not a recognised view field$/),
  );

  const typed: readonly WorkbenchOverviewHistoryView[] = one;
  assert.equal(typed[0]?.name, 'One');
});

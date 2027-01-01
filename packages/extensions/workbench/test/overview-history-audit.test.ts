import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NovaError } from '../src/errors.ts';
import {
  DEFAULT_WORKBENCH_OVERVIEW_HISTORY_AUDIT_LIMIT,
  MAX_WORKBENCH_OVERVIEW_HISTORY_AUDIT_ACTOR_LENGTH,
  MAX_WORKBENCH_OVERVIEW_HISTORY_AUDIT_EVENTS,
  MAX_WORKBENCH_OVERVIEW_HISTORY_AUDIT_LIMIT,
  WORKBENCH_OVERVIEW_HISTORY_AUDIT_ACTIONS,
  filterWorkbenchOverviewHistoryAuditEvents,
  isWorkbenchOverviewHistoryAuditAction,
  isWorkbenchOverviewHistoryAuditActor,
  parseWorkbenchOverviewHistoryAuditEvent,
  parseWorkbenchOverviewHistoryAuditEvents,
  parseWorkbenchOverviewHistoryAuditQuery,
  type WorkbenchOverviewHistoryAuditEvent,
} from '../src/index.ts';

function badInput(error: unknown): boolean {
  return error instanceof NovaError && error.code === 'E_VIEW_BAD_INPUT' && error.status === 422;
}

function event(sequence: number, overrides: Record<string, unknown> = {}): unknown {
  return {
    sequence,
    at: '2027-01-01T00:00:00.000Z',
    action: 'history.deleted',
    actor: 'operator@example.com',
    since: 10,
    until: 20,
    removed: 3,
    ...overrides,
  };
}

test('history audit guards accept the closed action set and printable actors', () => {
  assert.deepEqual([...WORKBENCH_OVERVIEW_HISTORY_AUDIT_ACTIONS], [
    'history.previewed',
    'history.deleted',
  ]);
  for (const action of WORKBENCH_OVERVIEW_HISTORY_AUDIT_ACTIONS) {
    assert.equal(isWorkbenchOverviewHistoryAuditAction(action), true);
  }
  for (const value of ['history.removed', '', null, 7, undefined]) {
    assert.equal(isWorkbenchOverviewHistoryAuditAction(value), false);
  }
  assert.equal(isWorkbenchOverviewHistoryAuditActor(''), true);
  assert.equal(isWorkbenchOverviewHistoryAuditActor('a'.repeat(MAX_WORKBENCH_OVERVIEW_HISTORY_AUDIT_ACTOR_LENGTH)), true);
  assert.equal(isWorkbenchOverviewHistoryAuditActor('a'.repeat(MAX_WORKBENCH_OVERVIEW_HISTORY_AUDIT_ACTOR_LENGTH + 1)), false);
  assert.equal(isWorkbenchOverviewHistoryAuditActor(' padded '), false);
  assert.equal(isWorkbenchOverviewHistoryAuditActor('line\nbreak'), false);
  assert.equal(isWorkbenchOverviewHistoryAuditActor('del\u007fchar'), false);
  assert.equal(isWorkbenchOverviewHistoryAuditActor(42), false);
});

test('history audit events parse every valid window shape and reject malformed documents', () => {
  const full = parseWorkbenchOverviewHistoryAuditEvent(event(1));
  assert.deepEqual(full, {
    sequence: 1,
    at: '2027-01-01T00:00:00.000Z',
    action: 'history.deleted',
    actor: 'operator@example.com',
    since: 10,
    until: 20,
    removed: 3,
  });
  assert.equal(Object.isFrozen(full), true);
  const sinceOnly = parseWorkbenchOverviewHistoryAuditEvent(
    event(2, { until: null, actor: '', removed: 0, action: 'history.previewed' }),
  );
  assert.equal(sinceOnly.until, null);
  assert.equal(sinceOnly.actor, '');
  assert.equal(
    parseWorkbenchOverviewHistoryAuditEvent(event(3, { since: null })).since,
    null,
  );
  assert.equal(
    parseWorkbenchOverviewHistoryAuditEvent(event(4, { since: 20, until: 20 })).until,
    20,
  );

  const cases: Array<[unknown, RegExp]> = [
    [null, /event must be a JSON object/],
    [[], /event must be a JSON object/],
    [event(1, { extra: true }), /event\.extra is not a supported field/],
    [event(0), /event\.sequence must be a positive integer/],
    [event(1, { sequence: 1.5 }), /event\.sequence must be a positive integer/],
    [event(1, { at: '2027-01-01 00:00:00' }), /event\.at must be an ISO 8601 UTC timestamp/],
    [event(1, { at: '2027-13-40T99:99:99Z' }), /event\.at must be an ISO 8601 UTC timestamp/],
    [event(1, { action: 'history.removed' }), /event\.action must be one of/],
    [event(1, { actor: ' bad' }), /event\.actor must be a string of at most/],
    [event(1, { since: -1 }), /event\.since must be null or a non-negative integer/],
    [event(1, { since: 1.5 }), /event\.since must be null or a non-negative integer/],
    [event(1, { since: 9_000_000_000_000_000 }), /event\.since must be null or a non-negative integer/],
    [event(1, { until: '20' }), /event\.until must be null or a non-negative integer/],
    [event(1, { since: null, until: null }), /event must carry at least one window bound/],
    [event(1, { since: 30, until: 20 }), /event\.since must not be greater than event\.until/],
    [event(1, { removed: -1 }), /event\.removed must be a non-negative integer/],
    [event(1, { removed: 1.5 }), /event\.removed must be a non-negative integer/],
    [event(1, { removed: '3' }), /event\.removed must be a non-negative integer/],
  ];
  for (const [value, pattern] of cases) {
    assert.throws(
      () => parseWorkbenchOverviewHistoryAuditEvent(value),
      (error: unknown) => badInput(error) && pattern.test((error as NovaError).detail ?? ''),
    );
  }
  assert.throws(
    () => parseWorkbenchOverviewHistoryAuditEvent(event(1, { extra: true }), 'root'),
    (error: unknown) =>
      badInput(error) && /root\.extra is not a supported field/.test((error as NovaError).detail ?? ''),
  );
});

test('history audit event lists enforce the array shape, bound and entry paths', () => {
  const parsed = parseWorkbenchOverviewHistoryAuditEvents([event(1), event(2)]);
  assert.equal(parsed.length, 2);
  assert.equal(Object.isFrozen(parsed), true);
  assert.deepEqual(parseWorkbenchOverviewHistoryAuditEvents([]), []);
  assert.throws(
    () => parseWorkbenchOverviewHistoryAuditEvents({ events: [] }),
    (error: unknown) => badInput(error) && /audit events must be an array/.test((error as NovaError).detail ?? ''),
  );
  const tooMany = Array.from({ length: MAX_WORKBENCH_OVERVIEW_HISTORY_AUDIT_EVENTS + 1 }, (_, index) =>
    event(index + 1),
  );
  assert.throws(
    () => parseWorkbenchOverviewHistoryAuditEvents(tooMany),
    (error: unknown) => badInput(error) && /at most 500 audit events/.test((error as NovaError).detail ?? ''),
  );
  assert.throws(
    () => parseWorkbenchOverviewHistoryAuditEvents([event(1), event(2, { action: 'nope' })]),
    (error: unknown) =>
      badInput(error) && /events\[1\]\.action must be one of/.test((error as NovaError).detail ?? ''),
  );
});

test('history audit query parsing enforces integer bounds and the closed filter set', () => {
  assert.deepEqual(parseWorkbenchOverviewHistoryAuditQuery({}), {
    limit: DEFAULT_WORKBENCH_OVERVIEW_HISTORY_AUDIT_LIMIT,
    before: null,
  });
  assert.equal(DEFAULT_WORKBENCH_OVERVIEW_HISTORY_AUDIT_LIMIT, 50);
  assert.equal(MAX_WORKBENCH_OVERVIEW_HISTORY_AUDIT_LIMIT, 200);
  assert.deepEqual(parseWorkbenchOverviewHistoryAuditQuery({ limit: '200', before: '99' }), {
    limit: 200,
    before: 99,
  });
  assert.deepEqual(parseWorkbenchOverviewHistoryAuditQuery({ limit: 1, before: null }), {
    limit: 1,
    before: null,
  });
  const badQueries: Array<[unknown, RegExp]> = [
    [null, /query must be a JSON object/],
    [[], /query must be a JSON object/],
    [{ offset: 1 }, /query\.offset is not a supported filter/],
    [{ limit: '0' }, /limit must be an integer between 1 and 200/],
    [{ limit: '201' }, /limit must be an integer between 1 and 200/],
    [{ limit: 201 }, /limit must be an integer between 1 and 200/],
    [{ limit: 'ten' }, /limit must be an integer between 1 and 200/],
    [{ limit: 0 }, /limit must be an integer between 1 and 200/],
    [{ before: '0' }, /before must be an integer between 1 and 9007199254740991/],
    [{ before: -5 }, /before must be an integer between 1 and 9007199254740991/],
    [{ before: 'abc' }, /before must be an integer between 1 and 9007199254740991/],
  ];
  for (const [input, pattern] of badQueries) {
    assert.throws(
      () => parseWorkbenchOverviewHistoryAuditQuery(input as never),
      (error: unknown) => badInput(error) && pattern.test((error as NovaError).detail ?? ''),
    );
  }
});

test('history audit pages walk newest first with an exclusive sequence cursor', () => {
  const events: WorkbenchOverviewHistoryAuditEvent[] = [5, 4, 3, 2, 1].map((sequence) =>
    parseWorkbenchOverviewHistoryAuditEvent(event(sequence)),
  );
  const first = filterWorkbenchOverviewHistoryAuditEvents(events, { limit: 2, before: null });
  assert.deepEqual(first.events.map((entry) => entry.sequence), [5, 4]);
  assert.equal(first.total, 5);
  assert.equal(first.nextBefore, 4);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.events), true);

  const second = filterWorkbenchOverviewHistoryAuditEvents(events, { limit: 2, before: 4 });
  assert.deepEqual(second.events.map((entry) => entry.sequence), [3, 2]);
  assert.equal(second.total, 5);
  assert.equal(second.nextBefore, 2);

  const last = filterWorkbenchOverviewHistoryAuditEvents(events, { limit: 2, before: 2 });
  assert.deepEqual(last.events.map((entry) => entry.sequence), [1]);
  assert.equal(last.nextBefore, null);

  const exact = filterWorkbenchOverviewHistoryAuditEvents(events, { limit: 5, before: null });
  assert.equal(exact.events.length, 5);
  assert.equal(exact.nextBefore, null);

  const none = filterWorkbenchOverviewHistoryAuditEvents([], { limit: 10, before: null });
  assert.deepEqual(none, { events: [], total: 0, nextBefore: null });
  const beyond = filterWorkbenchOverviewHistoryAuditEvents(events, { limit: 2, before: 1 });
  assert.deepEqual(beyond.events, []);
  assert.equal(beyond.nextBefore, null);
});

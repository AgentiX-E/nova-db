import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NovaError } from '../src/errors.ts';
import {
  DEFAULT_WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_LIMIT,
  MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_EVENTS,
  MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_LIMIT,
  WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_ACTIONS,
  filterWorkbenchOverviewHistoryViewAuditEvents,
  isWorkbenchOverviewHistoryViewAuditAction,
  parseWorkbenchOverviewHistoryViewAuditEvent,
  parseWorkbenchOverviewHistoryViewAuditEvents,
  parseWorkbenchOverviewHistoryViewAuditQuery,
  type WorkbenchOverviewHistoryViewAuditEvent,
} from '../src/index.ts';

function badInputMatching(error: unknown, pattern: RegExp): boolean {
  return (
    error instanceof NovaError &&
    error.code === 'E_VIEW_BAD_INPUT' &&
    error.status === 422 &&
    pattern.test(error.message)
  );
}

function event(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sequence: 1,
    at: '2027-01-01T00:00:00.000Z',
    action: 'view.saved',
    name: 'Peak rate',
    visibility: 'shared',
    owner: 'sre@ops',
    actor: 'sre@ops',
    ...overrides,
  };
}

test('view audit actions are a closed set and bounds are exported', () => {
  assert.deepEqual(WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_ACTIONS, ['view.saved', 'view.removed']);
  assert.equal(MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_EVENTS, 500);
  assert.equal(DEFAULT_WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_LIMIT, 50);
  assert.equal(MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_LIMIT, 200);
  assert.equal(isWorkbenchOverviewHistoryViewAuditAction('view.saved'), true);
  assert.equal(isWorkbenchOverviewHistoryViewAuditAction('view.removed'), true);
  for (const value of ['view.created', 'delivery.replayed', '', 5, null, undefined]) {
    assert.equal(isWorkbenchOverviewHistoryViewAuditAction(value), false);
  }
});

test('parseWorkbenchOverviewHistoryViewAuditEvent validates every field strictly', () => {
  const parsed = parseWorkbenchOverviewHistoryViewAuditEvent(event());
  assert.deepEqual(parsed, {
    sequence: 1,
    at: '2027-01-01T00:00:00.000Z',
    action: 'view.saved',
    name: 'Peak rate',
    visibility: 'shared',
    owner: 'sre@ops',
    actor: 'sre@ops',
  });
  assert.equal(Object.isFrozen(parsed), true);

  const anonymous = parseWorkbenchOverviewHistoryViewAuditEvent(
    event({ visibility: 'private', owner: 'sre@ops', actor: '' }),
  );
  assert.equal(anonymous.actor, '');

  for (const value of [null, [], 'event', 5]) {
    assert.throws(
      () => parseWorkbenchOverviewHistoryViewAuditEvent(value),
      (error: unknown) => badInputMatching(error, /^event must be a JSON object$/),
    );
  }
  assert.throws(
    () => parseWorkbenchOverviewHistoryViewAuditEvent(event({ extra: 1 })),
    (error: unknown) => badInputMatching(error, /^event\.extra is not a supported field$/),
  );
  for (const sequence of [0, -1, 1.5, '1', null]) {
    assert.throws(
      () => parseWorkbenchOverviewHistoryViewAuditEvent(event({ sequence })),
      (error: unknown) => badInputMatching(error, /^event\.sequence must be a positive integer$/),
    );
  }
  for (const at of ['2027-01-01', 'yesterday', 5, null, '2027-01-01T00:00:00+00:00']) {
    assert.throws(
      () => parseWorkbenchOverviewHistoryViewAuditEvent(event({ at })),
      (error: unknown) => badInputMatching(error, /^event\.at must be an ISO 8601 UTC timestamp$/),
    );
  }
  for (const action of ['view.created', 5, null]) {
    assert.throws(
      () => parseWorkbenchOverviewHistoryViewAuditEvent(event({ action })),
      (error: unknown) =>
        badInputMatching(error, /^event\.action must be one of view\.saved, view\.removed$/),
    );
  }
  for (const name of ['', ' peak', 'x'.repeat(65), 5, null]) {
    assert.throws(
      () => parseWorkbenchOverviewHistoryViewAuditEvent(event({ name })),
      (error: unknown) => badInputMatching(error, /^event\.name must be a valid overview history view name$/),
    );
  }
  for (const visibility of ['public', '', 5, null]) {
    assert.throws(
      () => parseWorkbenchOverviewHistoryViewAuditEvent(event({ visibility })),
      (error: unknown) =>
        badInputMatching(error, /^event\.visibility must be one of shared, private$/),
    );
  }
  for (const owner of [' owner', 'owner ', 'x'.repeat(129), 5, null, 'bad\nowner']) {
    assert.throws(
      () => parseWorkbenchOverviewHistoryViewAuditEvent(event({ owner })),
      (error: unknown) =>
        badInputMatching(
          error,
          /^event\.owner must be a string of at most 128 printable characters without surrounding whitespace$/,
        ),
    );
  }
  assert.throws(
    () => parseWorkbenchOverviewHistoryViewAuditEvent(event({ visibility: 'private', owner: '' })),
    (error: unknown) => badInputMatching(error, /^event\.owner is required for private views$/),
  );
  assert.throws(
    () => parseWorkbenchOverviewHistoryViewAuditEvent(event({ actor: 'x'.repeat(129) })),
    (error: unknown) =>
      badInputMatching(
        error,
        /^event\.actor must be a string of at most 128 printable characters without surrounding whitespace$/,
      ),
  );
  assert.throws(
    () => parseWorkbenchOverviewHistoryViewAuditEvent(event({ actor: 'bad\tactor' })),
    (error: unknown) =>
      badInputMatching(
        error,
        /^event\.actor must be a string of at most 128 printable characters without surrounding whitespace$/,
      ),
  );
});

test('parseWorkbenchOverviewHistoryViewAuditEvents bounds the list and indexes paths', () => {
  assert.deepEqual(parseWorkbenchOverviewHistoryViewAuditEvents([]), []);
  const events = parseWorkbenchOverviewHistoryViewAuditEvents([
    event({ sequence: 1 }),
    event({ sequence: 2, action: 'view.removed' }),
  ]);
  assert.equal(events.length, 2);
  assert.equal(Object.isFrozen(events), true);

  for (const value of [null, 'events', 5, {}]) {
    assert.throws(
      () => parseWorkbenchOverviewHistoryViewAuditEvents(value),
      (error: unknown) => badInputMatching(error, /^audit events must be an array$/),
    );
  }
  const many = Array.from({ length: MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_EVENTS + 1 }, (_, index) =>
    event({ sequence: index + 1 }),
  );
  assert.throws(
    () => parseWorkbenchOverviewHistoryViewAuditEvents(many),
    (error: unknown) =>
      badInputMatching(error, /^at most 500 audit events are supported$/),
  );
  assert.throws(
    () => parseWorkbenchOverviewHistoryViewAuditEvents([event(), event({ sequence: 0 })]),
    (error: unknown) => badInputMatching(error, /^events\[1\]\.sequence must be a positive integer$/),
  );
});

test('parseWorkbenchOverviewHistoryViewAuditQuery validates raw query values', () => {
  assert.deepEqual(parseWorkbenchOverviewHistoryViewAuditQuery({}), { limit: 50, before: null });
  assert.deepEqual(parseWorkbenchOverviewHistoryViewAuditQuery({ limit: null, before: null }), {
    limit: 50,
    before: null,
  });
  assert.deepEqual(parseWorkbenchOverviewHistoryViewAuditQuery({ limit: '10', before: '25' }), {
    limit: 10,
    before: 25,
  });
  assert.deepEqual(parseWorkbenchOverviewHistoryViewAuditQuery({ limit: 200, before: 1 }), {
    limit: 200,
    before: 1,
  });

  for (const input of [null, [], 'query', 5]) {
    assert.throws(
      () => parseWorkbenchOverviewHistoryViewAuditQuery(input as never),
      (error: unknown) => badInputMatching(error, /^query must be a JSON object$/),
    );
  }
  assert.throws(
    () => parseWorkbenchOverviewHistoryViewAuditQuery({ action: 'view.saved' } as never),
    (error: unknown) => badInputMatching(error, /^query\.action is not a supported filter$/),
  );
  for (const limit of ['0', '-1', '01', '1.5', '5x', 0, 201, 1.5]) {
    assert.throws(
      () => parseWorkbenchOverviewHistoryViewAuditQuery({ limit }),
      (error: unknown) =>
        badInputMatching(error, /^limit must be an integer between 1 and 200$/),
    );
  }
  for (const before of ['0', '01', '-2', 'x', 0, 1.5]) {
    assert.throws(
      () => parseWorkbenchOverviewHistoryViewAuditQuery({ before }),
      (error: unknown) =>
        badInputMatching(error, /^before must be an integer between 1 and 9007199254740991$/),
    );
  }
});

function auditEvent(sequence: number): WorkbenchOverviewHistoryViewAuditEvent {
  return parseWorkbenchOverviewHistoryViewAuditEvent(event({ sequence, name: `View ${sequence}` }));
}

test('filterWorkbenchOverviewHistoryViewAuditEvents pages newest-first events with an exclusive cursor', () => {
  const events = [auditEvent(5), auditEvent(4), auditEvent(3), auditEvent(2), auditEvent(1)];

  const first = filterWorkbenchOverviewHistoryViewAuditEvents(events, { limit: 2, before: null });
  assert.deepEqual(first.events.map((entry) => entry.sequence), [5, 4]);
  assert.equal(first.total, 5);
  assert.equal(first.nextBefore, 4);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.events), true);

  const second = filterWorkbenchOverviewHistoryViewAuditEvents(events, { limit: 2, before: 4 });
  assert.deepEqual(second.events.map((entry) => entry.sequence), [3, 2]);
  assert.equal(second.total, 5);
  assert.equal(second.nextBefore, 2);

  const last = filterWorkbenchOverviewHistoryViewAuditEvents(events, { limit: 2, before: 2 });
  assert.deepEqual(last.events.map((entry) => entry.sequence), [1]);
  assert.equal(last.nextBefore, null);

  const empty = filterWorkbenchOverviewHistoryViewAuditEvents(events, { limit: 2, before: 1 });
  assert.deepEqual(empty.events, []);
  assert.equal(empty.total, 5);
  assert.equal(empty.nextBefore, null);

  const none = filterWorkbenchOverviewHistoryViewAuditEvents([], { limit: 50, before: null });
  assert.deepEqual(none.events, []);
  assert.equal(none.total, 0);
  assert.equal(none.nextBefore, null);
});

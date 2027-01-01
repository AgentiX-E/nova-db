import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NovaError } from '../src/errors.ts';
import {
  DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_LIMIT,
  MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_EVENTS,
  filterWorkbenchOverviewAlertAuditEvents,
  parseWorkbenchOverviewAlertAuditQuery,
  workbenchOverviewAlertReceiptAuditInput,
  workbenchOverviewAlertReplayAuditInput,
  type WorkbenchOverviewAlertAuditAction,
  type WorkbenchOverviewAlertAuditEvent,
  type WorkbenchOverviewAlertAuditQuery,
} from '../src/overview-alert-audit.ts';

function isBadInput(error: unknown): boolean {
  return error instanceof NovaError && error.code === 'E_VIEW_BAD_INPUT' && error.status === 422;
}

function badInputWith(error: unknown, message: string): boolean {
  return isBadInput(error) && (error as NovaError).message === message;
}

function auditEvent(
  sequence: number,
  overrides: {
    readonly at?: string;
    readonly action?: WorkbenchOverviewAlertAuditAction;
    readonly receiver?: string | null;
    readonly format?: string | null;
    readonly silenceId?: string | null;
    readonly actor?: string;
  } = {},
): WorkbenchOverviewAlertAuditEvent {
  return Object.freeze({
    sequence,
    at: overrides.at ?? '2026-12-31T00:00:00.000Z',
    action: overrides.action ?? 'receiver.created',
    receiver: overrides.receiver === undefined ? 'oncall' : overrides.receiver,
    format: overrides.format === undefined ? 'json' : overrides.format,
    silenceId: overrides.silenceId ?? null,
    actor: overrides.actor ?? 'root@platform',
    changedFields: Object.freeze([]),
    expiresAt: null,
    receiptStatus: null,
  });
}

test('parseWorkbenchOverviewAlertAuditQuery fills defaults and accepts strings and numbers', () => {
  assert.deepEqual(parseWorkbenchOverviewAlertAuditQuery({}), {
    limit: DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_LIMIT,
    before: null,
    action: null,
    receiver: null,
    silenceId: null,
    actor: null,
    since: null,
    until: null,
  });
  const explicit = parseWorkbenchOverviewAlertAuditQuery({
    limit: '20',
    before: '15',
    action: 'delivery.replayed',
    receiver: 'oncall',
    silenceId: 'maintenance',
    actor: 'alice@ops',
    since: '2026-12-31T00:00:00.000Z',
    until: '2026-12-31T01:00:00.000Z',
  });
  assert.deepEqual(explicit, {
    limit: 20,
    before: 15,
    action: 'delivery.replayed',
    receiver: 'oncall',
    silenceId: 'maintenance',
    actor: 'alice@ops',
    since: '2026-12-31T00:00:00.000Z',
    until: '2026-12-31T01:00:00.000Z',
  });
  assert.equal(Object.isFrozen(explicit), true);
  const numeric = parseWorkbenchOverviewAlertAuditQuery({ limit: 5, before: 7 });
  assert.equal(numeric.limit, 5);
  assert.equal(numeric.before, 7);
  const nulls = parseWorkbenchOverviewAlertAuditQuery({
    limit: null,
    before: null,
    action: null,
    receiver: null,
    silenceId: null,
    actor: null,
    since: null,
    until: null,
  });
  assert.equal(nulls.limit, DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_LIMIT);
  assert.equal(nulls.before, null);
  assert.equal(nulls.silenceId, null);
  const bounds = parseWorkbenchOverviewAlertAuditQuery({
    limit: String(MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_EVENTS),
    before: String(Number.MAX_SAFE_INTEGER),
    since: '2026-12-31T00:00:00.000Z',
    until: '2026-12-31T00:00:00.000Z',
  });
  assert.equal(bounds.limit, MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_EVENTS);
  assert.equal(bounds.before, Number.MAX_SAFE_INTEGER);
});

test('parseWorkbenchOverviewAlertAuditQuery rejects malformed values with 422 messages', () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ limit: '0' }, 'limit must be an integer between 1 and 200'],
    [{ limit: '201' }, 'limit must be an integer between 1 and 200'],
    [{ limit: 'two' }, 'limit must be an integer between 1 and 200'],
    [{ limit: '05' }, 'limit must be an integer between 1 and 200'],
    [{ limit: -1 }, 'limit must be an integer between 1 and 200'],
    [{ limit: 1.5 }, 'limit must be an integer between 1 and 200'],
    [{ before: '0' }, 'before must be an integer between 1 and 9007199254740991'],
    [{ before: '-3' }, 'before must be an integer between 1 and 9007199254740991'],
    [{ before: 'nine' }, 'before must be an integer between 1 and 9007199254740991'],
    [{ before: 0 }, 'before must be an integer between 1 and 9007199254740991'],
    [
      { action: 'receiver.rotated' },
      'action must be one of receiver.created, receiver.replaced, receiver.deleted, receiver.secret-rotated, delivery.replayed, receipt.recorded, silence.created, silence.updated, silence.deleted',
    ],
    [{ receiver: 'OnCall' }, 'receiver must be a lowercase receiver name of at most 32 characters'],
    [{ receiver: '' }, 'receiver must be a lowercase receiver name of at most 32 characters'],
    [{ silenceId: 'BAD' }, 'silenceId must be a valid silence identifier'],
    [{ silenceId: '' }, 'silenceId must be a valid silence identifier'],
    [{ silenceId: 5 }, 'silenceId must be a valid silence identifier'],
    [
      { actor: '' },
      'actor must be a non-empty string of at most 128 printable characters',
    ],
    [
      { actor: 'a'.repeat(129) },
      'actor must be a non-empty string of at most 128 printable characters',
    ],
    [
      { actor: 'bad\u0000actor' },
      'actor must be a non-empty string of at most 128 printable characters',
    ],
    [{ since: '2026-12-31' }, 'since must be an ISO 8601 UTC timestamp'],
    [{ until: 'yesterday' }, 'until must be an ISO 8601 UTC timestamp'],
    [{ since: '2026-12-31T02:00:00.000Z', until: '2026-12-31T01:00:00.000Z' }, 'since must not be after until'],
  ];
  for (const [input, message] of cases) {
    assert.throws(
      () => parseWorkbenchOverviewAlertAuditQuery(input as never),
      (error: unknown) => badInputWith(error, message),
      JSON.stringify(input),
    );
  }
});

test('filterWorkbenchOverviewAlertAuditEvents filters, pages and reports accounting', () => {
  const events = [
    auditEvent(8, { at: '2026-12-31T08:00:00.000Z', action: 'silence.deleted', receiver: null, format: null, silenceId: 'weekend', actor: 'bob@ops' }),
    auditEvent(7, { at: '2026-12-31T07:00:00.000Z', action: 'silence.updated', receiver: null, format: null, silenceId: 'weekend' }),
    auditEvent(6, { at: '2026-12-31T06:00:00.000Z', action: 'delivery.replayed', receiver: 'pager', actor: 'bob@ops' }),
    auditEvent(5, { at: '2026-12-31T05:00:00.000Z', action: 'receiver.deleted', receiver: 'plain' }),
    auditEvent(4, { at: '2026-12-31T04:00:00.000Z', action: 'receiver.secret-rotated', actor: 'bob@ops' }),
    auditEvent(3, { at: '2026-12-31T03:00:00.000Z', action: 'receiver.replaced' }),
    auditEvent(2, { at: '2026-12-31T02:00:00.000Z', action: 'receiver.created', receiver: 'plain' }),
    auditEvent(1, { at: '2026-12-31T01:00:00.000Z', action: 'receiver.created' }),
  ];
  const query = (overrides: Partial<WorkbenchOverviewAlertAuditQuery> = {}): WorkbenchOverviewAlertAuditQuery =>
    parseWorkbenchOverviewAlertAuditQuery({
      limit: overrides.limit ?? 2,
      before: overrides.before ?? null,
      action: overrides.action ?? null,
      receiver: overrides.receiver ?? null,
      silenceId: overrides.silenceId ?? null,
      actor: overrides.actor ?? null,
      since: overrides.since ?? null,
      until: overrides.until ?? null,
    });

  const first = filterWorkbenchOverviewAlertAuditEvents(events, query());
  assert.deepEqual(first.events.map((event) => event.sequence), [8, 7]);
  assert.equal(first.matched, 8);
  assert.equal(first.total, 8);
  assert.equal(first.nextBefore, 7);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.events), true);

  const second = filterWorkbenchOverviewAlertAuditEvents(events, query({ before: 7 }));
  assert.deepEqual(second.events.map((event) => event.sequence), [6, 5]);
  assert.equal(second.matched, 8);
  assert.equal(second.total, 8);
  assert.equal(second.nextBefore, 5);

  const last = filterWorkbenchOverviewAlertAuditEvents(events, query({ before: 3 }));
  assert.deepEqual(last.events.map((event) => event.sequence), [2, 1]);
  assert.equal(last.matched, 8);
  assert.equal(last.nextBefore, null);

  const exact = filterWorkbenchOverviewAlertAuditEvents(events, query({ limit: 8 }));
  assert.equal(exact.events.length, 8);
  assert.equal(exact.nextBefore, null);

  const empty = filterWorkbenchOverviewAlertAuditEvents([], query());
  assert.deepEqual(empty.events, []);
  assert.equal(empty.matched, 0);
  assert.equal(empty.total, 0);
  assert.equal(empty.nextBefore, null);

  const noMatch = filterWorkbenchOverviewAlertAuditEvents(
    events,
    query({ action: 'delivery.replayed', receiver: 'oncall' }),
  );
  assert.equal(noMatch.matched, 0);
  assert.equal(noMatch.total, 8);
  assert.equal(noMatch.nextBefore, null);

  const byAction = filterWorkbenchOverviewAlertAuditEvents(events, query({ action: 'receiver.created' }));
  assert.deepEqual(byAction.events.map((event) => event.sequence), [2, 1]);
  assert.equal(byAction.matched, 2);

  const byReceiver = filterWorkbenchOverviewAlertAuditEvents(events, query({ receiver: 'plain' }));
  assert.deepEqual(byReceiver.events.map((event) => event.sequence), [5, 2]);

  const bySilence = filterWorkbenchOverviewAlertAuditEvents(
    events,
    query({ silenceId: 'weekend', limit: 8 }),
  );
  assert.deepEqual(bySilence.events.map((event) => event.sequence), [8, 7]);
  assert.equal(bySilence.matched, 2);
  const missingSilence = filterWorkbenchOverviewAlertAuditEvents(
    events,
    query({ silenceId: 'maintenance' }),
  );
  assert.equal(missingSilence.matched, 0);

  const byActor = filterWorkbenchOverviewAlertAuditEvents(events, query({ actor: 'bob@ops', limit: 1 }));
  assert.deepEqual(byActor.events.map((event) => event.sequence), [8]);
  assert.equal(byActor.matched, 3);
  assert.equal(byActor.nextBefore, 8);

  const window = filterWorkbenchOverviewAlertAuditEvents(
    events,
    query({
      limit: 8,
      since: '2026-12-31T02:00:00.000Z',
      until: '2026-12-31T05:00:00.000Z',
    }),
  );
  assert.deepEqual(window.events.map((event) => event.sequence), [5, 4, 3, 2]);
  assert.equal(window.matched, 4);
  assert.equal(window.total, 8);
});

test('workbenchOverviewAlertReplayAuditInput resolves the receiver format with a json fallback', () => {
  const withReceiver = workbenchOverviewAlertReplayAuditInput(
    { receiver: 'mailer' },
    [
      { name: 'oncall', format: 'json' },
      { name: 'mailer', format: 'email' },
    ],
    'alice@ops',
  );
  assert.deepEqual(withReceiver, {
    action: 'delivery.replayed',
    receiver: 'mailer',
    format: 'email',
    actor: 'alice@ops',
    changedFields: [],
    expiresAt: null,
  });
  assert.equal(Object.isFrozen(withReceiver), true);
  assert.equal(Object.isFrozen(withReceiver.changedFields), true);

  const removed = workbenchOverviewAlertReplayAuditInput({ receiver: 'gone' }, [], '');
  assert.deepEqual(removed, {
    action: 'delivery.replayed',
    receiver: 'gone',
    format: 'json',
    actor: '',
    changedFields: [],
    expiresAt: null,
  });
});

test('workbenchOverviewAlertReceiptAuditInput attributes receipts without leaking secrets', () => {
  const named = workbenchOverviewAlertReceiptAuditInput(
    { receiver: 'oncall', status: 'acknowledged', actor: 'pager@ext' },
    [{ name: 'oncall', format: 'json' }],
  );
  assert.deepEqual(named, {
    action: 'receipt.recorded',
    receiver: 'oncall',
    format: 'json',
    actor: 'pager@ext',
    changedFields: [],
    expiresAt: null,
    receiptStatus: 'acknowledged',
  });
  assert.equal(Object.isFrozen(named), true);
  assert.equal(Object.isFrozen(named.changedFields), true);

  const anonymous = workbenchOverviewAlertReceiptAuditInput(
    { receiver: 'mailer', status: 'resolved', actor: '' },
    [{ name: 'mailer', format: 'email' }],
  );
  assert.equal(anonymous.actor, 'receipt:mailer');
  assert.equal(anonymous.format, 'email');
  assert.equal(anonymous.receiptStatus, 'resolved');

  const removed = workbenchOverviewAlertReceiptAuditInput(
    { receiver: 'gone', status: 'rejected', actor: 'bot' },
    [],
  );
  assert.equal(removed.format, 'json');
  assert.equal(removed.actor, 'bot');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { NovaError } from '../src/errors.ts';
import type { WorkbenchOverviewAlertAuditEvent } from '../src/overview-alert-audit.ts';
import {
  DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BASE_DELAY_MS,
  DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_SIZE,
  DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_INTERVAL_MS,
  DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_MAX_DELAY_MS,
  DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_TIMEOUT_MS,
  MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_SIZE,
  MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_CREDENTIAL_LENGTH,
  MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_DELAY_MS,
  MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_ERROR_LENGTH,
  MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_INTERVAL_MS,
  MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_JITTER_MS,
  MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_PENDING,
  MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_TIMEOUT_MS,
  MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_URL_LENGTH,
  MIN_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_SIZE,
  MIN_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_DELAY_MS,
  MIN_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_INTERVAL_MS,
  MIN_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_TIMEOUT_MS,
  WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_HEADER,
  WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_SCHEMA,
  WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_SIGNATURE_HEADER,
  formatWorkbenchOverviewAlertAuditSinkBatch,
  isWorkbenchOverviewAlertAuditSinkBatchId,
  parseWorkbenchOverviewAlertAuditSinkInput,
  workbenchOverviewAlertAuditSinkSignature,
} from '../src/overview-alert-audit-sink.ts';

function auditEvent(sequence: number): WorkbenchOverviewAlertAuditEvent {
  return {
    sequence,
    at: '2027-01-01T00:00:00.000Z',
    action: 'receiver.created',
    receiver: 'oncall',
    format: 'json',
    silenceId: null,
    actor: 'ops@example.test',
    changedFields: [],
    expiresAt: null,
    receiptStatus: null,
  };
}

function rejectsBadInput(run: () => unknown): void {
  assert.throws(
    run,
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_VIEW_BAD_INPUT' &&
      error.status === 422,
  );
}

test('audit sink constants expose coherent bounds and defaults', () => {
  assert.equal(WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_SCHEMA, 1);
  assert.equal(WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_HEADER, 'x-novadb-audit-batch');
  assert.equal(
    WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_SIGNATURE_HEADER,
    'x-novadb-audit-signature',
  );
  assert.equal(MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_URL_LENGTH, 2048);
  assert.equal(MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_CREDENTIAL_LENGTH, 512);
  assert.ok(
    MIN_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_TIMEOUT_MS <
      DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_TIMEOUT_MS,
  );
  assert.ok(
    DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_TIMEOUT_MS <
      MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_TIMEOUT_MS,
  );
  assert.ok(
    MIN_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_SIZE <
      DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_SIZE,
  );
  assert.ok(
    DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_SIZE <
      MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_SIZE,
  );
  assert.ok(
    MIN_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_INTERVAL_MS <
      DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_INTERVAL_MS,
  );
  assert.ok(
    DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_INTERVAL_MS <
      MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_INTERVAL_MS,
  );
  assert.ok(
    MIN_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_DELAY_MS <
      DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BASE_DELAY_MS,
  );
  assert.ok(
    DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BASE_DELAY_MS <
      DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_MAX_DELAY_MS,
  );
  assert.ok(
    DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_MAX_DELAY_MS <
      MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_DELAY_MS,
  );
  assert.ok(MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_JITTER_MS > 0);
  assert.ok(MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_PENDING >= 200);
  assert.ok(MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_ERROR_LENGTH >= 100);
});

test('audit sink input applies defaults and accepts the full configuration', () => {
  const minimal = parseWorkbenchOverviewAlertAuditSinkInput({
    url: 'https://audit.example.test/ingest',
  });
  assert.deepEqual(minimal, {
    url: 'https://audit.example.test/ingest',
    token: null,
    secret: null,
    timeoutMs: DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_TIMEOUT_MS,
    batchSize: DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_SIZE,
    intervalMs: DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_INTERVAL_MS,
    baseDelayMs: DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BASE_DELAY_MS,
    maxDelayMs: DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_MAX_DELAY_MS,
    jitterMs: 0,
  });
  assert.equal(Object.isFrozen(minimal), true);

  const full = parseWorkbenchOverviewAlertAuditSinkInput({
    url: 'http://127.0.0.1:9000/audit',
    token: 'bearer-token',
    secret: 'sink-secret',
    timeoutMs: MIN_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_TIMEOUT_MS,
    batchSize: MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_SIZE,
    intervalMs: MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_INTERVAL_MS,
    baseDelayMs: 50,
    maxDelayMs: 500,
    jitterMs: MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_JITTER_MS,
  });
  assert.equal(full.token, 'bearer-token');
  assert.equal(full.secret, 'sink-secret');
  assert.equal(full.timeoutMs, MIN_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_TIMEOUT_MS);
  assert.equal(full.batchSize, MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_SIZE);
  assert.equal(full.intervalMs, MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_INTERVAL_MS);
  assert.equal(full.baseDelayMs, 50);
  assert.equal(full.maxDelayMs, 500);
  assert.equal(full.jitterMs, MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_JITTER_MS);

  const explicitNull = parseWorkbenchOverviewAlertAuditSinkInput({
    url: 'https://audit.example.test/ingest',
    token: null,
    secret: null,
  });
  assert.equal(explicitNull.token, null);
  assert.equal(explicitNull.secret, null);
});

test('audit sink input rejects malformed shapes, URLs and credentials', () => {
  for (const shape of [null, undefined, 'url', 42, [], true]) {
    rejectsBadInput(() => parseWorkbenchOverviewAlertAuditSinkInput(shape));
  }
  rejectsBadInput(() =>
    parseWorkbenchOverviewAlertAuditSinkInput({
      url: 'https://audit.example.test/ingest',
      extra: true,
    }),
  );
  for (const url of [
    undefined,
    42,
    '',
    `https://audit.example.test/${'a'.repeat(MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_URL_LENGTH)}`,
    'not a url',
    'ftp://audit.example.test/ingest',
    'https://user:pass@audit.example.test/ingest',
    'https://audit.example.test/ingest?token=1',
    'https://audit.example.test/ingest#fragment',
  ]) {
    rejectsBadInput(() =>
      parseWorkbenchOverviewAlertAuditSinkInput({ url }),
    );
  }
  for (const credential of [
    42,
    '',
    `token${'a'.repeat(MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_CREDENTIAL_LENGTH)}`,
    'has space',
    'has\nnewline',
    'has\u0000control',
  ]) {
    rejectsBadInput(() =>
      parseWorkbenchOverviewAlertAuditSinkInput({
        url: 'https://audit.example.test/ingest',
        token: credential,
      }),
    );
    rejectsBadInput(() =>
      parseWorkbenchOverviewAlertAuditSinkInput({
        url: 'https://audit.example.test/ingest',
        secret: credential,
      }),
    );
  }
});

test('audit sink input rejects out-of-range budgets and inverted backoff', () => {
  const url = 'https://audit.example.test/ingest';
  const invalid: Array<{ field: string; value: unknown }> = [
    { field: 'timeoutMs', value: 'fast' },
    { field: 'timeoutMs', value: MIN_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_TIMEOUT_MS - 1 },
    { field: 'timeoutMs', value: MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_TIMEOUT_MS + 1 },
    { field: 'timeoutMs', value: 100.5 },
    { field: 'batchSize', value: MIN_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_SIZE - 1 },
    { field: 'batchSize', value: MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_SIZE + 1 },
    { field: 'intervalMs', value: MIN_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_INTERVAL_MS - 1 },
    { field: 'intervalMs', value: MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_INTERVAL_MS + 1 },
    { field: 'baseDelayMs', value: MIN_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_DELAY_MS - 1 },
    { field: 'baseDelayMs', value: MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_DELAY_MS + 1 },
    { field: 'maxDelayMs', value: MIN_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_DELAY_MS - 1 },
    { field: 'maxDelayMs', value: MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_DELAY_MS + 1 },
    { field: 'jitterMs', value: -1 },
    { field: 'jitterMs', value: MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_JITTER_MS + 1 },
  ];
  for (const { field, value } of invalid) {
    rejectsBadInput(() =>
      parseWorkbenchOverviewAlertAuditSinkInput({ url, [field]: value }),
    );
  }
  rejectsBadInput(() =>
    parseWorkbenchOverviewAlertAuditSinkInput({
      url,
      baseDelayMs: 500,
      maxDelayMs: 100,
    }),
  );
});

test('audit sink batch identifiers accept 8 to 64 safe characters', () => {
  assert.equal(isWorkbenchOverviewAlertAuditSinkBatchId('batch-001'), true);
  assert.equal(isWorkbenchOverviewAlertAuditSinkBatchId('A'.repeat(64)), true);
  assert.equal(isWorkbenchOverviewAlertAuditSinkBatchId('short'), false);
  assert.equal(isWorkbenchOverviewAlertAuditSinkBatchId('A'.repeat(65)), false);
  assert.equal(isWorkbenchOverviewAlertAuditSinkBatchId('has space'), false);
  assert.equal(isWorkbenchOverviewAlertAuditSinkBatchId(42), false);
  assert.equal(isWorkbenchOverviewAlertAuditSinkBatchId(null), false);
});

test('audit sink batch format emits a canonical schema 1 document', () => {
  const body = formatWorkbenchOverviewAlertAuditSinkBatch('batch-0001', [
    auditEvent(1),
    auditEvent(2),
  ]);
  const parsed = JSON.parse(body) as {
    schema: number;
    batchId: string;
    events: WorkbenchOverviewAlertAuditEvent[];
  };
  assert.deepEqual(Object.keys(parsed), ['schema', 'batchId', 'events']);
  assert.equal(parsed.schema, WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_SCHEMA);
  assert.equal(parsed.batchId, 'batch-0001');
  assert.deepEqual(
    parsed.events.map((event) => event.sequence),
    [1, 2],
  );
  assert.equal(
    body,
    formatWorkbenchOverviewAlertAuditSinkBatch('batch-0001', [auditEvent(1), auditEvent(2)]),
  );
});

test('audit sink batch format rejects invalid identifiers, sizes and order', () => {
  rejectsBadInput(() => formatWorkbenchOverviewAlertAuditSinkBatch('short', [auditEvent(1)]));
  for (const events of [
    'not-an-array',
    [],
    Array.from(
      { length: MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_SIZE + 1 },
      (_, index) => auditEvent(index + 1),
    ),
  ]) {
    rejectsBadInput(() =>
      formatWorkbenchOverviewAlertAuditSinkBatch('batch-0001', events as never),
    );
  }
  rejectsBadInput(() =>
    formatWorkbenchOverviewAlertAuditSinkBatch('batch-0001', [auditEvent(2), auditEvent(1)]),
  );
  rejectsBadInput(() =>
    formatWorkbenchOverviewAlertAuditSinkBatch('batch-0001', [auditEvent(1), auditEvent(1)]),
  );
  rejectsBadInput(() =>
    formatWorkbenchOverviewAlertAuditSinkBatch('batch-0001', [
      { ...auditEvent(1), action: 'receiver.exploded' } as never,
    ]),
  );
});

test('audit sink signature matches HMAC-SHA256 over the exact body', () => {
  const body = formatWorkbenchOverviewAlertAuditSinkBatch('batch-0001', [auditEvent(1)]);
  const expected = `sha256=${createHmac('sha256', 'sink-secret').update(body).digest('hex')}`;
  const signature = workbenchOverviewAlertAuditSinkSignature('sink-secret', body);
  assert.equal(signature, expected);
  assert.match(signature, /^sha256=[0-9a-f]{64}$/);
  assert.equal(workbenchOverviewAlertAuditSinkSignature('sink-secret', body), signature);
  assert.notEqual(workbenchOverviewAlertAuditSinkSignature('other-secret', body), signature);
});

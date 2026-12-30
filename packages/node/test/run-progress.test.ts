import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  DEFAULT_RUN_PROGRESS_CAPACITY,
  MAX_RUN_PROGRESS_CAPACITY,
  MAX_RUN_PROGRESS_STEPS,
  MIN_RUN_PROGRESS_CAPACITY,
  RUN_PROGRESS_DETAIL_MAX_LENGTH,
  RUN_PROGRESS_FILE,
  RUN_PROGRESS_REASONS,
  RUN_PROGRESS_RUN_STATUSES,
  RUN_PROGRESS_SCHEMA,
  RUN_PROGRESS_STEP_STATUSES,
  RunProgressJournal,
  formatRunProgressMetricsPrometheus,
  parseRunProgressBeginBody,
  parseRunProgressCompleteBody,
  parseRunProgressMetricsQuery,
  parseRunProgressOptions,
  parseRunProgressQuery,
  parseRunProgressStepBody,
  type RunProgressOptions,
} from '../src/http/run-progress.ts';

const BASE_MS = Date.parse('2026-12-30T00:00:00.000Z');
const ISO = '2026-12-30T00:00:00.000Z';

interface HttpResult {
  status: number;
  headers: Headers;
  text: string;
  json: Record<string, unknown> | null;
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<HttpResult> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    text,
    json: text.length > 0 && text.startsWith('{') ? (JSON.parse(text) as Record<string, unknown>) : null,
  };
}

function assertProblem(result: HttpResult, status: number, code: string, needle?: string): void {
  assert.equal(result.status, status, JSON.stringify(result.json));
  assert.match(result.headers.get('content-type') ?? '', /^application\/problem\+json/);
  assert.ok(result.json !== null);
  assert.equal(result.json['code'], code);
  if (needle !== undefined) {
    assert.ok(JSON.stringify(result.json).includes(needle), JSON.stringify(result.json));
  }
}

function expectConfigError(fn: () => unknown, path: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof ConfigError);
    assert.equal(error.path, path, error.message);
    return true;
  });
}

function assertValidation(fn: () => unknown, pattern?: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof NovaError);
    assert.equal(error.code, 'E_VALIDATION_FAILED');
    if (pattern !== undefined) assert.match(error.message, pattern);
    return true;
  });
}

function assertTransition(fn: () => unknown, pattern?: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof NovaError);
    assert.equal(error.code, 'E_RUN_PROGRESS_TRANSITION');
    assert.equal(error.status, 409);
    assert.equal(error.retryable, false);
    if (pattern !== undefined) assert.match(error.message, pattern);
    return true;
  });
}

function assertNotFound(fn: () => unknown, pattern?: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof NovaError);
    assert.equal(error.code, 'E_NOT_FOUND');
    assert.equal(error.status, 404);
    if (pattern !== undefined) assert.match(error.message, pattern);
    return true;
  });
}

function assertPrecondition(fn: () => unknown, pattern?: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof NovaError);
    assert.equal(error.code, 'E_PRECONDITION_FAILED');
    assert.equal(error.status, 412);
    if (pattern !== undefined) assert.match(error.message, pattern);
    return true;
  });
}

function assertStateFailed(fn: () => unknown, pattern?: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof NovaError);
    assert.equal(error.code, 'E_RUN_PROGRESS_STATE_FAILED');
    assert.equal(error.status, 500);
    assert.equal(error.retryable, true);
    if (pattern !== undefined) assert.match(error.message, pattern);
    return true;
  });
}

function eventsOf(source: unknown): Array<Record<string, unknown>> {
  const results = source as Record<string, unknown>;
  const events = results['events'];
  assert.ok(Array.isArray(events));
  return events as Array<Record<string, unknown>>;
}

function runOf(source: unknown): Record<string, unknown> {
  const results = source as Record<string, unknown>;
  const run = results['run'];
  assert.ok(typeof run === 'object' && run !== null && !Array.isArray(run));
  return run as Record<string, unknown>;
}

interface NodeHandle {
  readonly base: string;
  close(): Promise<void>;
}

async function startNode(
  dataDir: string,
  options: { readonly runProgress?: RunProgressOptions } = {},
): Promise<NodeHandle> {
  const config = parseUserConfig({
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config, {
    snapshotSchedules: { now: () => BASE_MS, autoTickMs: null },
    ...(options.runProgress === undefined ? {} : { runProgress: options.runProgress }),
  });
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    async close(): Promise<void> {
      await server.close();
    },
  };
}

test('run progress parsers enforce closed contracts for options, bodies and queries', () => {
  assert.equal(parseRunProgressOptions(undefined), null);
  assert.equal(parseRunProgressOptions(null), null);
  expectConfigError(() => parseRunProgressOptions('x'), 'runProgress');
  expectConfigError(() => parseRunProgressOptions({ nope: 1 }), 'runProgress.nope');
  expectConfigError(() => parseRunProgressOptions({ stateFile: '' }), 'runProgress.stateFile');
  expectConfigError(() => parseRunProgressOptions({ stateFile: 9 }), 'runProgress.stateFile');
  expectConfigError(
    () => parseRunProgressOptions({ capacity: MIN_RUN_PROGRESS_CAPACITY - 1 }),
    'runProgress.capacity',
  );
  expectConfigError(
    () => parseRunProgressOptions({ capacity: MAX_RUN_PROGRESS_CAPACITY + 1 }),
    'runProgress.capacity',
  );
  expectConfigError(() => parseRunProgressOptions({ capacity: 4.5 }), 'runProgress.capacity');
  expectConfigError(() => parseRunProgressOptions({ capacity: '4' }), 'runProgress.capacity');
  expectConfigError(() => parseRunProgressOptions({ now: 'x' }), 'runProgress.now');
  expectConfigError(
    () => parseRunProgressOptions({ lockTimeoutMs: 0 }),
    'runProgress.lockTimeoutMs',
  );
  expectConfigError(
    () => parseRunProgressOptions({ lockStaleMs: 600_001 }),
    'runProgress.lockStaleMs',
  );
  const defaults = parseRunProgressOptions({});
  assert.deepEqual(defaults, {
    stateFile: null,
    capacity: DEFAULT_RUN_PROGRESS_CAPACITY,
    now: null,
    lockTimeoutMs: 2000,
    lockStaleMs: 10_000,
  });
  assert.equal(Object.isFrozen(defaults), true);
  const reader = (): number => BASE_MS;
  const resolved = parseRunProgressOptions({
    stateFile: '/tmp/progress.json',
    capacity: MIN_RUN_PROGRESS_CAPACITY,
    now: reader,
    lockTimeoutMs: 30,
    lockStaleMs: 400,
  });
  assert.equal(resolved!.stateFile, '/tmp/progress.json');
  assert.equal(resolved!.capacity, MIN_RUN_PROGRESS_CAPACITY);
  assert.equal(resolved!.now, reader);
  assert.equal(resolved!.lockTimeoutMs, 30);
  assert.equal(resolved!.lockStaleMs, 400);

  assertValidation(() => parseRunProgressBeginBody(null), /body must be a JSON object/);
  assertValidation(
    () => parseRunProgressBeginBody({ extra: 1 }),
    /body\.extra is not supported here/,
  );
  assertValidation(() => parseRunProgressBeginBody({ steps: ['a'] }), /body\.runId must be a run identifier/);
  assertValidation(
    () => parseRunProgressBeginBody({ runId: 'bad id', steps: ['a'] }),
    /body\.runId must be a run identifier/,
  );
  assertValidation(
    () => parseRunProgressBeginBody({ runId: 'run-1' }),
    /body\.steps must be an array of 1 to 32 step names/,
  );
  assertValidation(
    () => parseRunProgressBeginBody({ runId: 'run-1', steps: [] }),
    /body\.steps must be an array of 1 to 32 step names/,
  );
  assertValidation(
    () =>
      parseRunProgressBeginBody({
        runId: 'run-1',
        steps: Array.from({ length: MAX_RUN_PROGRESS_STEPS + 1 }, (_, index) => `s${index}`),
      }),
    /body\.steps must be an array of 1 to 32 step names/,
  );
  assertValidation(
    () => parseRunProgressBeginBody({ runId: 'run-1', steps: [7] }),
    /body\.steps\[0\] must be a step identifier/,
  );
  assertValidation(
    () => parseRunProgressBeginBody({ runId: 'run-1', steps: ['bad step'] }),
    /body\.steps\[0\] must be a step identifier/,
  );
  assertValidation(
    () => parseRunProgressBeginBody({ runId: 'run-1', steps: ['a', 'a'] }),
    /body\.steps\[1\] duplicates a/,
  );
  const begun = parseRunProgressBeginBody({ runId: 'run-1', steps: ['prepare', 'capture'] });
  assert.deepEqual(begun, { runId: 'run-1', steps: ['prepare', 'capture'] });
  assert.equal(Object.isFrozen(begun), true);
  assert.equal(Object.isFrozen(begun.steps), true);

  assertValidation(() => parseRunProgressStepBody(null), /body must be a JSON object/);
  assertValidation(
    () => parseRunProgressStepBody({ step: 'a', status: 'running', extra: 1 }),
    /body\.extra is not supported here/,
  );
  assertValidation(
    () => parseRunProgressStepBody({ step: 'bad step', status: 'running' }),
    /body\.step must be a step identifier/,
  );
  assertValidation(
    () => parseRunProgressStepBody({ step: 'a' }),
    /body\.status must be one of running, succeeded, failed, skipped, cancelled/,
  );
  assertValidation(
    () => parseRunProgressStepBody({ step: 'a', status: 'pending' }),
    /body\.status must be one of running, succeeded, failed, skipped, cancelled/,
  );
  assertValidation(
    () => parseRunProgressStepBody({ step: 'a', status: 'running', reason: 'boom' }),
    /body\.reason must be one of timeout, cancelled, lease-lost, backend-error, validation-error, precondition-failed, not-found, unknown/,
  );
  assertValidation(
    () => parseRunProgressStepBody({ step: 'a', status: 'running', detail: 7 }),
    /body\.detail must be 1 to 240 characters/,
  );
  assertValidation(
    () => parseRunProgressStepBody({ step: 'a', status: 'running', detail: '' }),
    /body\.detail must be 1 to 240 characters/,
  );
  assertValidation(
    () =>
      parseRunProgressStepBody({
        step: 'a',
        status: 'running',
        detail: 'x'.repeat(RUN_PROGRESS_DETAIL_MAX_LENGTH + 1),
      }),
    /body\.detail must be 1 to 240 characters/,
  );
  assertValidation(
    () => parseRunProgressStepBody({ step: 'a', status: 'running', detail: 'bad\u0001detail' }),
    /body\.detail contains a forbidden character/,
  );
  assertValidation(
    () => parseRunProgressStepBody({ step: 'a', status: 'failed' }),
    /body\.reason is required when status is failed/,
  );
  assertValidation(
    () => parseRunProgressStepBody({ step: 'a', status: 'cancelled' }),
    /body\.reason is required when status is cancelled/,
  );
  assertValidation(
    () => parseRunProgressStepBody({ step: 'a', status: 'succeeded', reason: 'timeout' }),
    /body\.reason is not allowed when status is succeeded/,
  );
  assertValidation(
    () => parseRunProgressStepBody({ step: 'a', status: 'running', reason: 'timeout' }),
    /body\.reason is not allowed when status is running/,
  );
  assertValidation(
    () => parseRunProgressStepBody({ step: 'a', status: 'skipped', reason: 'timeout' }),
    /body\.reason is not allowed when status is skipped/,
  );
  const running = parseRunProgressStepBody({ step: 'a', status: 'running', detail: 'warming' });
  assert.deepEqual(running, {
    step: 'a',
    status: 'running',
    reason: null,
    detail: 'warming',
  });
  const failed = parseRunProgressStepBody({
    step: 'a',
    status: 'failed',
    reason: 'timeout',
    detail: 'stalled',
  });
  assert.equal(failed.reason, 'timeout');
  assert.equal(failed.detail, 'stalled');
  const skipped = parseRunProgressStepBody({ step: 'a', status: 'skipped' });
  assert.equal(skipped.reason, null);
  assert.equal(skipped.detail, null);

  assertValidation(() => parseRunProgressCompleteBody(null), /body must be a JSON object/);
  assertValidation(
    () => parseRunProgressCompleteBody({ status: 'succeeded', extra: 1 }),
    /body\.extra is not supported here/,
  );
  assertValidation(
    () => parseRunProgressCompleteBody({}),
    /body\.status must be one of succeeded, failed, cancelled/,
  );
  assertValidation(
    () => parseRunProgressCompleteBody({ status: 'running' }),
    /body\.status must be one of succeeded, failed, cancelled/,
  );
  assertValidation(
    () => parseRunProgressCompleteBody({ status: 'failed' }),
    /body\.reason is required when status is failed/,
  );
  assertValidation(
    () => parseRunProgressCompleteBody({ status: 'cancelled' }),
    /body\.reason is required when status is cancelled/,
  );
  assertValidation(
    () => parseRunProgressCompleteBody({ status: 'succeeded', reason: 'timeout' }),
    /body\.reason is not allowed when status is succeeded/,
  );
  assertValidation(
    () => parseRunProgressCompleteBody({ status: 'succeeded', detail: 'bad\u0007' }),
    /body\.detail contains a forbidden character/,
  );
  assertValidation(
    () => parseRunProgressCompleteBody({ status: 'succeeded', reason: 'boom' }),
    /body\.reason must be one of/,
  );
  assert.deepEqual(parseRunProgressCompleteBody({ status: 'succeeded' }), {
    status: 'succeeded',
    reason: null,
    detail: null,
  });
  assert.deepEqual(
    parseRunProgressCompleteBody({ status: 'cancelled', reason: 'cancelled', detail: 'operator' }),
    { status: 'cancelled', reason: 'cancelled', detail: 'operator' },
  );

  assert.deepEqual(parseRunProgressQuery(new URL('http://x.test/progress/run-1')), {
    afterSeq: 0,
  });
  assert.deepEqual(parseRunProgressQuery(new URL('http://x.test/progress/run-1?afterSeq=7')), {
    afterSeq: 7,
  });
  assertValidation(
    () => parseRunProgressQuery(new URL('http://x.test/progress/run-1?other=1')),
    /query parameter other is not supported here/,
  );
  for (const afterSeq of ['-1', '1.5', 'abc']) {
    assertValidation(
      () => parseRunProgressQuery(new URL(`http://x.test/progress/run-1?afterSeq=${afterSeq}`)),
      /query afterSeq must be a non-negative integer/,
    );
  }

  assert.equal(parseRunProgressMetricsQuery(new URL('http://x.test/metrics')), 'json');
  assert.equal(parseRunProgressMetricsQuery(new URL('http://x.test/metrics?format=json')), 'json');
  assert.equal(
    parseRunProgressMetricsQuery(new URL('http://x.test/metrics?format=prometheus')),
    'prometheus',
  );
  assertValidation(
    () => parseRunProgressMetricsQuery(new URL('http://x.test/metrics?format=yaml')),
    /query format must be "json" or "prometheus"/,
  );
  assertValidation(
    () => parseRunProgressMetricsQuery(new URL('http://x.test/metrics?extra=1')),
    /query parameter extra is not supported here/,
  );
});

test('run progress journal tracks transitions, typed reasons and replay events', () => {
  let now = BASE_MS;
  const journal = new RunProgressJournal({ now: () => now });
  assert.equal(journal.snapshot('missing'), null);
  assert.deepEqual(journal.metrics(), {
    runs: { running: 0, succeeded: 0, failed: 0, cancelled: 0 },
    steps: { pending: 0, running: 0, succeeded: 0, failed: 0, skipped: 0, cancelled: 0 },
    failures: {
      timeout: 0,
      cancelled: 0,
      'lease-lost': 0,
      'backend-error': 0,
      'validation-error': 0,
      'precondition-failed': 0,
      'not-found': 0,
      unknown: 0,
    },
    events: 0,
  });

  const begun = journal.begin({ runId: 'run-1', steps: ['prepare', 'capture', 'verify'] });
  assert.deepEqual(runOf(begun), {
    runId: 'run-1',
    status: 'running',
    reason: null,
    detail: null,
    startedAt: ISO,
    finishedAt: null,
    steps: [
      {
        name: 'prepare',
        status: 'pending',
        reason: null,
        detail: null,
        startedAt: null,
        finishedAt: null,
      },
      {
        name: 'capture',
        status: 'pending',
        reason: null,
        detail: null,
        startedAt: null,
        finishedAt: null,
      },
      {
        name: 'verify',
        status: 'pending',
        reason: null,
        detail: null,
        startedAt: null,
        finishedAt: null,
      },
    ],
  });
  assert.deepEqual(begun.events, [
    {
      seq: 1,
      runId: 'run-1',
      type: 'run.started',
      step: null,
      stepStatus: null,
      runStatus: 'running',
      reason: null,
      detail: null,
      at: ISO,
    },
  ]);
  assertPrecondition(
    () => journal.begin({ runId: 'run-1', steps: ['again'] }),
    /run progress run-1 already exists/,
  );

  // pending -> running records the first start instant and an update event.
  now = BASE_MS + 1000;
  const started = journal.updateStep('run-1', {
    step: 'prepare',
    status: 'running',
    reason: null,
    detail: 'warming cache',
  });
  assert.deepEqual(runOf(started)['steps'], [
    {
      name: 'prepare',
      status: 'running',
      reason: null,
      detail: 'warming cache',
      startedAt: '2026-12-30T00:00:01.000Z',
      finishedAt: null,
    },
    {
      name: 'capture',
      status: 'pending',
      reason: null,
      detail: null,
      startedAt: null,
      finishedAt: null,
    },
    {
      name: 'verify',
      status: 'pending',
      reason: null,
      detail: null,
      startedAt: null,
      finishedAt: null,
    },
  ]);
  assert.deepEqual(started.events[1], {
    seq: 2,
    runId: 'run-1',
    type: 'step.updated',
    step: 'prepare',
    stepStatus: 'running',
    runStatus: null,
    reason: null,
    detail: 'warming cache',
    at: '2026-12-30T00:00:01.000Z',
  });

  // Repeating a running update keeps the original start instant.
  now = BASE_MS + 2000;
  const refreshed = journal.updateStep('run-1', {
    step: 'prepare',
    status: 'running',
    reason: null,
    detail: 'warming indexes',
  });
  const refreshedStep = (
    runOf(refreshed)['steps'] as Array<
      Record<string, unknown>
    >
  )[0]!;
  assert.equal(refreshedStep['startedAt'], '2026-12-30T00:00:01.000Z');
  assert.equal(refreshedStep['detail'], 'warming indexes');
  assert.equal(refreshed.events.length, 3);

  // A terminal transition stamps finishedAt; replaying it identically is a
  // no-op while any other change conflicts.
  now = BASE_MS + 3000;
  const succeeded = journal.updateStep('run-1', {
    step: 'prepare',
    status: 'succeeded',
    reason: null,
    detail: null,
  });
  assert.equal(
    (
      runOf(succeeded)['steps'] as Array<
        Record<string, unknown>
      >
    )[0]!['finishedAt'],
    '2026-12-30T00:00:03.000Z',
  );
  const eventsBeforeReplay = succeeded.events.length;
  const replayed = journal.updateStep('run-1', {
    step: 'prepare',
    status: 'succeeded',
    reason: null,
    detail: null,
  });
  assert.equal(replayed.events.length, eventsBeforeReplay);
  assert.deepEqual(replayed.run, succeeded.run);
  assertTransition(
    () =>
      journal.updateStep('run-1', {
        step: 'prepare',
        status: 'failed',
        reason: 'timeout',
        detail: null,
      }),
    /step prepare is already succeeded/,
  );

  // A typed failure reason is preserved on the step and its event.
  now = BASE_MS + 4000;
  const failedStep = journal.updateStep('run-1', {
    step: 'capture',
    status: 'failed',
    reason: 'timeout',
    detail: 'capture stalled',
  });
  assert.deepEqual(
    (runOf(failedStep)['steps'] as Array<
      Record<string, unknown>
    >)[1],
    {
      name: 'capture',
      status: 'failed',
      reason: 'timeout',
      detail: 'capture stalled',
      startedAt: '2026-12-30T00:00:04.000Z',
      finishedAt: '2026-12-30T00:00:04.000Z',
    },
  );
  assert.equal(failedStep.events[failedStep.events.length - 1]!['reason'], 'timeout');

  assertNotFound(
    () =>
      journal.updateStep(
        'ghost',
        { step: 'prepare', status: 'running', reason: null, detail: null },
        BASE_MS,
      ),
    /run progress ghost not found/,
  );
  assertValidation(
    () =>
      journal.updateStep('run-1', {
        step: 'unknown-step',
        status: 'running',
        reason: null,
        detail: null,
      }),
    /step unknown-step is not tracked by run run-1/,
  );

  // Completing a run whose steps are already terminal records only the
  // completion event.
  now = BASE_MS + 5000;
  const completed = journal.complete('run-1', {
    status: 'failed',
    reason: 'backend-error',
    detail: 'capture failed',
  });
  const completedRun = runOf(completed);
  assert.equal(completedRun['status'], 'failed');
  assert.equal(completedRun['reason'], 'backend-error');
  assert.equal(completedRun['detail'], 'capture failed');
  assert.equal(completedRun['finishedAt'], '2026-12-30T00:00:05.000Z');
  assert.deepEqual(
    completed.events.slice(-2).map((event) => ({
      seq: event.seq,
      type: event.type,
      step: event.step,
      stepStatus: event.stepStatus,
      runStatus: event.runStatus,
    })),
    [
      { seq: 6, type: 'step.updated', step: 'verify', stepStatus: 'skipped', runStatus: null },
      { seq: 7, type: 'run.completed', step: null, stepStatus: null, runStatus: 'failed' },
    ],
  );
  assert.deepEqual(completed.events[completed.events.length - 1], {
    seq: 7,
    runId: 'run-1',
    type: 'run.completed',
    step: null,
    stepStatus: null,
    runStatus: 'failed',
    reason: 'backend-error',
    detail: 'capture failed',
    at: '2026-12-30T00:00:05.000Z',
  });

  // Replaying the identical completion is a no-op; any other completion or
  // step update on the settled run is a transition conflict.
  const completionReplay = journal.complete('run-1', {
    status: 'failed',
    reason: 'backend-error',
    detail: 'capture failed',
  });
  assert.equal(completionReplay.events.length, completed.events.length);
  assertTransition(
    () =>
      journal.complete('run-1', {
        status: 'cancelled',
        reason: 'cancelled',
        detail: null,
      }),
    /run run-1 is already failed/,
  );
  assertTransition(
    () =>
      journal.updateStep('run-1', {
        step: 'verify',
        status: 'running',
        reason: null,
        detail: null,
      }),
    /run run-1 is already failed/,
  );
  assertNotFound(
    () => journal.complete('ghost', { status: 'succeeded', reason: null, detail: null }),
    /run progress ghost not found/,
  );

  // Completing with open steps closes them as skipped before the completion
  // event; snapshots replay incrementally from afterSeq.
  now = BASE_MS + 6000;
  const second = journal.begin({ runId: 'run-2', steps: ['one', 'two'] });
  assert.equal(second.events[0]!.seq, 8);
  now = BASE_MS + 7000;
  journal.updateStep('run-2', {
    step: 'one',
    status: 'running',
    reason: null,
    detail: null,
  });
  now = BASE_MS + 8000;
  const closed = journal.complete('run-2', { status: 'succeeded', reason: null, detail: 'done' });
  assert.deepEqual(
    (runOf(closed)['steps'] as Array<
      Record<string, unknown>
    >).map((step) => ({
      name: step['name'],
      status: step['status'],
      startedAt: step['startedAt'],
      finishedAt: step['finishedAt'],
    })),
    [
      {
        name: 'one',
        status: 'skipped',
        startedAt: '2026-12-30T00:00:07.000Z',
        finishedAt: '2026-12-30T00:00:08.000Z',
      },
      {
        name: 'two',
        status: 'skipped',
        startedAt: '2026-12-30T00:00:08.000Z',
        finishedAt: '2026-12-30T00:00:08.000Z',
      },
    ],
  );
  assert.deepEqual(
    closed.events.map((event) => `${event.seq}:${event.type}:${String(event.step)}:${String(event.stepStatus)}:${String(event.runStatus)}`),
    [
      '8:run.started:null:null:running',
      '9:step.updated:one:running:null',
      '10:step.updated:one:skipped:null',
      '11:step.updated:two:skipped:null',
      '12:run.completed:null:null:succeeded',
    ],
  );
  assert.deepEqual(
    closed.events.map((event) => event.seq),
    [8, 9, 10, 11, 12],
  );

  const replayedTail = journal.snapshot('run-2', 9);
  assert.ok(replayedTail !== null);
  assert.deepEqual(
    replayedTail.events.map((event) => event.seq),
    [10, 11, 12],
  );
  assert.deepEqual(journal.snapshot('run-2'), closed);
  assertTransition(
    () => journal.complete('run-2', { status: 'failed', reason: 'unknown', detail: null }),
    /run run-2 is already succeeded/,
  );

  const metrics = journal.metrics();
  assert.deepEqual(metrics.runs, { running: 0, succeeded: 1, failed: 1, cancelled: 0 });
  assert.equal(metrics.steps.skipped, 3);
  assert.equal(metrics.steps.succeeded, 1);
  assert.equal(metrics.steps.failed, 1);
  assert.equal(metrics.failures.timeout, 1);
  assert.equal(metrics.failures['backend-error'], 0);
  assert.equal(metrics.events, 12);

  const listed = journal.list();
  assert.deepEqual(
    listed.map((run) => [run.runId, run.status]),
    [
      ['run-2', 'succeeded'],
      ['run-1', 'failed'],
    ],
  );
  assert.equal(Object.isFrozen(listed), true);
  assert.equal(Object.isFrozen(listed[0]), true);
  const tied = new RunProgressJournal({ now: () => BASE_MS });
  tied.begin({ runId: 'alpha', steps: ['a'] });
  tied.begin({ runId: 'beta', steps: ['b'] });
  tied.begin({ runId: 'gamma', steps: ['c'] });
  assert.deepEqual(
    tied.list().map((run) => run.runId),
    ['gamma', 'beta', 'alpha'],
  );
  const reverseTied = new RunProgressJournal({ now: () => BASE_MS });
  reverseTied.begin({ runId: 'zulu', steps: ['a'] });
  reverseTied.begin({ runId: 'alpha', steps: ['b'] });
  assert.deepEqual(
    reverseTied.list().map((run) => run.runId),
    ['zulu', 'alpha'],
  );

  // Non-finite clocks are rejected before any change is made.
  assertValidation(
    () => journal.begin({ runId: 'clock-run', steps: ['a'] }, Number.NaN),
    /clock must be a finite non-negative millisecond value/,
  );
  assertValidation(
    () => journal.begin({ runId: 'negative-clock', steps: ['a'] }, -5),
    /clock must be a finite non-negative millisecond value/,
  );
  const clockFailing = new RunProgressJournal({
    now: () => {
      throw new NovaError('E_VALIDATION_FAILED', 'clock offline');
    },
  });
  assertValidation(
    () => clockFailing.begin({ runId: 'run-x', steps: ['a'] }),
    /clock offline/,
  );
});

test('run progress journal evicts the oldest settled runs first at capacity', () => {
  let now = BASE_MS;
  const journal = new RunProgressJournal({
    capacity: MIN_RUN_PROGRESS_CAPACITY,
    now: () => now,
  });
  const openRun = (runId: string): void => {
    now += 1000;
    journal.begin({ runId, steps: ['a'] });
  };
  const settleRun = (runId: string): void => {
    now += 1000;
    journal.complete(runId, { status: 'succeeded', reason: null, detail: null });
  };
  openRun('r1');
  settleRun('r1');
  openRun('r2');
  settleRun('r2');
  openRun('r3');
  openRun('r4');
  assert.equal(journal.metrics().runs.running, 2);
  assert.equal(journal.metrics().runs.succeeded, 2);

  // A fifth run evicts the oldest settled run (r1) and keeps every active run.
  openRun('r5');
  assert.equal(journal.snapshot('r1'), null);
  assert.equal(journal.snapshot('r2') === null, false);
  assert.equal(journal.metrics().runs.running, 3);
  assert.equal(journal.metrics().runs.succeeded, 1);
  assert.equal(journal.metrics().runs.succeeded + journal.metrics().runs.running, 4);

  // Settled history empties before an active run is touched.
  openRun('r6');
  assert.equal(journal.snapshot('r2'), null);
  assert.equal(journal.metrics().runs.running, 4);
  assert.equal(journal.metrics().runs.succeeded, 0);

  // With only active runs left the oldest started run is evicted.
  openRun('r7');
  assert.equal(journal.snapshot('r3'), null);
  assert.equal(journal.snapshot('r4') === null, false);
  assert.deepEqual(
    ['r4', 'r5', 'r6', 'r7'].map((runId) => journal.snapshot(runId) !== null),
    [true, true, true, true],
  );

  // Ties in settlement or start instants break by run identifier so
  // eviction stays deterministic across processes.
  const tiedSettled = new RunProgressJournal({ capacity: MIN_RUN_PROGRESS_CAPACITY });
  tiedSettled.begin({ runId: 'b-run', steps: ['a'] }, BASE_MS);
  tiedSettled.begin({ runId: 'a-run', steps: ['a'] }, BASE_MS + 1000);
  tiedSettled.complete(
    'b-run',
    { status: 'succeeded', reason: null, detail: null },
    BASE_MS + 2000,
  );
  tiedSettled.complete(
    'a-run',
    { status: 'succeeded', reason: null, detail: null },
    BASE_MS + 2000,
  );
  tiedSettled.begin({ runId: 'c-run', steps: ['a'] }, BASE_MS + 3000);
  tiedSettled.begin({ runId: 'd-run', steps: ['a'] }, BASE_MS + 4000);
  tiedSettled.begin({ runId: 'e-run', steps: ['a'] }, BASE_MS + 5000);
  assert.equal(tiedSettled.snapshot('a-run'), null);
  assert.ok(tiedSettled.snapshot('b-run') !== null);

  const tiedActive = new RunProgressJournal({ capacity: MIN_RUN_PROGRESS_CAPACITY });
  for (const runId of ['z-run', 'y-run', 'x-run', 'w-run', 'v-run']) {
    tiedActive.begin({ runId, steps: ['a'] }, BASE_MS);
  }
  assert.equal(tiedActive.snapshot('v-run'), null);
  assert.deepEqual(
    ['w-run', 'x-run', 'y-run', 'z-run'].map((runId) => tiedActive.snapshot(runId) !== null),
    [true, true, true, true],
  );
});

test('run progress journal persists events, reloads after restart and ignores damaged documents', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nova-run-progress-'));
  try {
    const file = join(dir, RUN_PROGRESS_FILE);
    let now = BASE_MS;
    const writer = new RunProgressJournal({ file, now: () => now });
    writer.begin({ runId: 'run-1', steps: ['a'] });
    now = BASE_MS + 1000;
    writer.updateStep('run-1', { step: 'a', status: 'running', reason: null, detail: null });
    now = BASE_MS + 2000;
    const completed = writer.complete('run-1', { status: 'succeeded', reason: null, detail: 'ok' });
    const document = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(document['schema'], RUN_PROGRESS_SCHEMA);
    assert.equal(document['nextSeq'], 5);
    const storedRuns = document['runs'] as Array<Record<string, unknown>>;
    assert.equal(storedRuns.length, 1);
    assert.equal((storedRuns[0]!['events'] as unknown[]).length, 4);

    // A fresh instance reloads the journal and continues the event sequence.
    const reader = new RunProgressJournal({ file, now: () => now });
    assert.deepEqual(reader.snapshot('run-1'), completed);
    const next = reader.begin({ runId: 'run-2', steps: ['b'] });
    assert.equal(next.events[0]!.seq, 5);

    // Every malformed field of the stored document falls back to an empty
    // journal instead of blocking the node.
    const baseDocument = (): {
      doc: Record<string, unknown>;
      run: Record<string, unknown>;
      step: Record<string, unknown>;
      event: Record<string, unknown>;
    } => {
      const step: Record<string, unknown> = {
        name: 'a',
        status: 'pending',
        reason: null,
        detail: null,
        startedAt: null,
        finishedAt: null,
      };
      const event: Record<string, unknown> = {
        seq: 1,
        runId: 'run-1',
        type: 'run.started',
        step: null,
        stepStatus: null,
        runStatus: 'running',
        reason: null,
        detail: null,
        at: ISO,
      };
      const run: Record<string, unknown> = {
        runId: 'run-1',
        status: 'running',
        reason: null,
        detail: null,
        startedAt: ISO,
        finishedAt: null,
        steps: [step],
        events: [event],
      };
      const doc: Record<string, unknown> = {
        schema: RUN_PROGRESS_SCHEMA,
        nextSeq: 2,
        runs: [run],
      };
      return { doc, run, step, event };
    };
    const corruptions: Array<
      (parts: {
        doc: Record<string, unknown>;
        run: Record<string, unknown>;
        step: Record<string, unknown>;
        event: Record<string, unknown>;
      }) => void
    > = [
      ({ doc }) => {
        doc['schema'] = 2;
      },
      ({ doc }) => {
        doc['nextSeq'] = 0;
      },
      ({ doc }) => {
        doc['nextSeq'] = 1.5;
      },
      ({ doc }) => {
        doc['runs'] = {};
      },
      ({ doc }) => {
        doc['runs'] = ['run'];
      },
      ({ run }) => {
        run['runId'] = 'bad id';
      },
      ({ doc, run }) => {
        doc['runs'] = [run, { ...run }];
      },
      ({ run }) => {
        run['status'] = 'paused';
      },
      ({ run }) => {
        run['reason'] = 'boom';
      },
      ({ run }) => {
        run['detail'] = '';
      },
      ({ run }) => {
        run['detail'] = 'x'.repeat(RUN_PROGRESS_DETAIL_MAX_LENGTH + 1);
      },
      ({ run }) => {
        run['startedAt'] = 'today';
      },
      ({ run }) => {
        run['finishedAt'] = 'today';
      },
      ({ run }) => {
        run['steps'] = {};
      },
      ({ run }) => {
        run['steps'] = [];
      },
      ({ run, step }) => {
        run['steps'] = Array.from({ length: MAX_RUN_PROGRESS_STEPS + 1 }, (_, index) => ({
          ...step,
          name: `s${index}`,
        }));
      },
      ({ run }) => {
        (run['steps'] as unknown[])[0] = 'step';
      },
      ({ step }) => {
        step['name'] = 'bad name';
      },
      ({ run, step }) => {
        run['steps'] = [step, { ...step }];
      },
      ({ step }) => {
        step['status'] = 'paused';
      },
      ({ step }) => {
        step['reason'] = 'boom';
      },
      ({ step }) => {
        step['detail'] = 'bad\u0001detail';
      },
      ({ step }) => {
        step['startedAt'] = 'today';
      },
      ({ step }) => {
        step['finishedAt'] = 'today';
      },
      ({ run }) => {
        run['events'] = {};
      },
      ({ run }) => {
        (run['events'] as unknown[])[0] = 'event';
      },
      ({ event }) => {
        event['seq'] = 0;
      },
      ({ run, event }) => {
        run['events'] = [event, { ...event }];
      },
      ({ event }) => {
        event['runId'] = 'run-2';
      },
      ({ event }) => {
        event['type'] = 'run.slept';
      },
      ({ event }) => {
        event['step'] = 'bad step';
      },
      ({ event }) => {
        event['step'] = 'missing-step';
      },
      ({ event }) => {
        event['stepStatus'] = 'paused';
      },
      ({ event }) => {
        event['runStatus'] = 'paused';
      },
      ({ event }) => {
        event['reason'] = 'boom';
      },
      ({ event }) => {
        event['detail'] = 'bad\u0007detail';
      },
      ({ event }) => {
        event['at'] = 'today';
      },
    ];
    for (const corrupt of corruptions) {
      const parts = baseDocument();
      corrupt(parts);
      writeFileSync(file, JSON.stringify(parts.doc));
      const reloaded = new RunProgressJournal({ file });
      assert.equal(reloaded.snapshot('run-1'), null);
      assert.equal(reloaded.metrics().events, 0);
    }
    for (const raw of ['not json', '[]']) {
      writeFileSync(file, raw);
      assert.equal(new RunProgressJournal({ file }).metrics().events, 0);
    }
    // An unreadable document path loads as an empty journal.
    const directoryPath = join(dir, 'not-a-file');
    mkdirSync(directoryPath);
    assert.equal(new RunProgressJournal({ file: directoryPath }).snapshot('run-1'), null);

    // A write failure answers the retryable store error and cleans up its
    // temporary sibling.
    const blocked = new RunProgressJournal({ file: directoryPath, now: () => BASE_MS });
    assertStateFailed(() => blocked.begin({ runId: 'run-1', steps: ['a'] }));
    assert.equal(
      readdirSync(dir).filter((name) => name.endsWith('.tmp')).length,
      0,
    );

    // A fresh foreign lock fails with the journal store error.
    writeFileSync(file, JSON.stringify(baseDocument().doc));
    writeFileSync(`${file}.lock`, '1\n');
    const locked = new RunProgressJournal({
      file,
      now: () => BASE_MS,
      lockTimeoutMs: 1,
      lockStaleMs: 60_000,
    });
    assertStateFailed(
      () => locked.begin({ runId: 'run-2', steps: ['a'] }),
      /was not released in time/,
    );
    rmSync(`${file}.lock`, { force: true });
    assert.ok(locked.snapshot('run-1') !== null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run progress HTTP routes begin, advance, complete, replay and export metrics', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-run-progress-http-'));
  const unconfigured = await startNode(root);
  try {
    for (const [method, path, body] of [
      ['POST', '/snapshots/runs/progress', { runId: 'r1', steps: ['a'] }],
      ['POST', '/snapshots/runs/progress/r1/steps', { step: 'a', status: 'running' }],
      ['POST', '/snapshots/runs/progress/r1/complete', { status: 'succeeded' }],
      ['GET', '/snapshots/runs/progress', undefined],
      ['GET', '/snapshots/runs/progress/r1', undefined],
      ['GET', '/snapshots/runs/progress/metrics', undefined],
    ] as const) {
      const result = await call(unconfigured.base, method, path, body);
      assertProblem(result, 404, 'E_NOT_FOUND', 'run progress is not configured');
    }
  } finally {
    await unconfigured.close();
  }

  let now = BASE_MS;
  const configured = await startNode(root, { runProgress: { now: () => now } });
  try {
    const begun = await call(configured.base, 'POST', '/snapshots/runs/progress', {
      runId: 'r1',
      steps: ['checkpoint', 'publish'],
    });
    assert.equal(begun.status, 201, JSON.stringify(begun.json));
    const begunResults = begun.json!['results'] as Record<string, unknown>;
    assert.equal(runOf(begunResults)['runId'], 'r1');
    assert.equal(eventsOf(begunResults).length, 1);

    now = BASE_MS + 1000;
    const step = await call(configured.base, 'POST', '/snapshots/runs/progress/r1/steps', {
      step: 'checkpoint',
      status: 'succeeded',
    });
    assert.equal(step.status, 200, JSON.stringify(step.json));
    const stepResults = step.json!['results'] as Record<string, unknown>;
    assert.equal(eventsOf(stepResults).length, 2);

    const replayed = await call(configured.base, 'GET', '/snapshots/runs/progress/r1?afterSeq=1');
    assert.equal(replayed.status, 200, JSON.stringify(replayed.json));
    const replayedResults = replayed.json!['results'] as Record<string, unknown>;
    assert.deepEqual(
      eventsOf(replayedResults).map((event) => event['seq']),
      [2],
    );
    const current = await call(configured.base, 'GET', '/snapshots/runs/progress/r1');
    assert.equal(current.status, 200);
    assert.equal(eventsOf(current.json!['results'] as Record<string, unknown>).length, 2);

    now = BASE_MS + 2000;
    const completed = await call(configured.base, 'POST', '/snapshots/runs/progress/r1/complete', {
      status: 'succeeded',
      detail: 'all done',
    });
    assert.equal(completed.status, 200, JSON.stringify(completed.json));
    const completedResults = completed.json!['results'] as Record<string, unknown>;
    assert.equal(runOf(completedResults)['status'], 'succeeded');
    assert.deepEqual(
      eventsOf(completedResults).map((event) => `${String(event['seq'])}:${String(event['type'])}`),
      ['1:run.started', '2:step.updated', '3:step.updated', '4:run.completed'],
    );

    const metricsJson = await call(configured.base, 'GET', '/snapshots/runs/progress/metrics');
    assert.equal(metricsJson.status, 200, JSON.stringify(metricsJson.json));
    const metrics = metricsJson.json!['results'] as Record<string, unknown>;
    assert.deepEqual(metrics['runs'], { running: 0, succeeded: 1, failed: 0, cancelled: 0 });
    assert.equal(metrics['events'], 4);
    const listedRuns = await call(configured.base, 'GET', '/snapshots/runs/progress');
    assert.equal(listedRuns.status, 200, JSON.stringify(listedRuns.json));
    const listResults = listedRuns.json!['results'] as Record<string, unknown>;
    assert.equal(listResults['total'], 1);
    assert.deepEqual(
      (listResults['runs'] as Array<Record<string, unknown>>).map((run) => [
        run['runId'],
        run['status'],
      ]),
      [['r1', 'succeeded']],
    );
    const metricsProm = await call(
      configured.base,
      'GET',
      '/snapshots/runs/progress/metrics?format=prometheus',
    );
    assert.equal(metricsProm.status, 200);
    assert.match(
      metricsProm.headers.get('content-type') ?? '',
      /^text\/plain; version=0\.0\.4; charset=utf-8/,
    );
    assert.match(metricsProm.text, /novadb_run_progress_runs\{status="succeeded"\} 1\n/);
    assert.match(metricsProm.text, /novadb_run_progress_steps\{status="skipped"\} 1\n/);
    assert.match(metricsProm.text, /novadb_run_progress_events_total 4\n/);
    assert.equal(metricsProm.text.endsWith('\n'), true);

    // Error paths over HTTP.
    assertProblem(
      await call(configured.base, 'GET', '/snapshots/runs/progress/ghost'),
      404,
      'E_NOT_FOUND',
      'run progress ghost not found',
    );
    assertProblem(
      await call(configured.base, 'GET', '/snapshots/runs/progress/bad%20id'),
      400,
      'E_VALIDATION_FAILED',
      'path runId must be a run identifier',
    );
    assertProblem(
      await call(configured.base, 'POST', '/snapshots/runs/progress/bad%20id/steps', {
        step: 'checkpoint',
        status: 'running',
      }),
      400,
      'E_VALIDATION_FAILED',
      'path runId must be a run identifier',
    );
    assertProblem(
      await call(configured.base, 'POST', '/snapshots/runs/progress/ghost/complete', {
        status: 'succeeded',
      }),
      404,
      'E_NOT_FOUND',
      'run progress ghost not found',
    );
    assertProblem(
      await call(configured.base, 'POST', '/snapshots/runs/progress/r1/steps', {
        step: 'checkpoint',
        status: 'running',
      }),
      409,
      'E_RUN_PROGRESS_TRANSITION',
      'run r1 is already succeeded',
    );
    assertProblem(
      await call(configured.base, 'GET', '/snapshots/runs/progress/r1?extra=1'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(configured.base, 'GET', '/snapshots/runs/progress/metrics?format=yaml'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(configured.base, 'GET', '/snapshots/runs/progress/metrics?extra=1'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(configured.base, 'POST', '/snapshots/runs/progress?extra=1', {
        runId: 'r2',
        steps: ['a'],
      }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(configured.base, 'POST', '/snapshots/runs/progress', { runId: 'r2' }),
      400,
      'E_VALIDATION_FAILED',
      'body.steps must be an array of 1 to 32 step names',
    );

    // A second node over the same data directory replays the persisted journal.
    await configured.close();
    const restarted = await startNode(root, { runProgress: { now: () => now } });
    try {
      const afterRestart = await call(restarted.base, 'GET', '/snapshots/runs/progress/r1');
      assert.equal(afterRestart.status, 200, JSON.stringify(afterRestart.json));
      assert.deepEqual(afterRestart.json!['results'], completedResults);
    } finally {
      await restarted.close();
    }
  } finally {
    await configured.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('run progress Prometheus exposition renders every status and reason series', () => {
  const metrics = {
    runs: { running: 1, succeeded: 2, failed: 3, cancelled: 4 },
    steps: { pending: 5, running: 6, succeeded: 7, failed: 8, skipped: 9, cancelled: 10 },
    failures: {
      timeout: 1,
      cancelled: 1,
      'lease-lost': 0,
      'backend-error': 2,
      'validation-error': 0,
      'precondition-failed': 0,
      'not-found': 0,
      unknown: 3,
    },
    events: 42,
  };
  const text = formatRunProgressMetricsPrometheus(metrics);
  assert.equal(text.endsWith('\n'), true);
  for (const status of RUN_PROGRESS_RUN_STATUSES) {
    assert.ok(text.includes(`novadb_run_progress_runs{status="${status}"} `), status);
  }
  for (const status of RUN_PROGRESS_STEP_STATUSES) {
    assert.ok(text.includes(`novadb_run_progress_steps{status="${status}"} `), status);
  }
  for (const reason of RUN_PROGRESS_REASONS) {
    assert.ok(text.includes(`novadb_run_progress_step_failures{reason="${reason}"} `), reason);
  }
  assert.ok(text.includes('novadb_run_progress_events_total 42\n'));
  assert.ok(text.includes('# TYPE novadb_run_progress_runs gauge'));
  assert.ok(text.includes('# TYPE novadb_run_progress_events_total counter'));
  assert.match(text, /novadb_run_progress_step_failures\{reason="unknown"\} 3\n/);
});

test('run progress journal exposes ordered events and process-local subscriptions', () => {
  const journal = new RunProgressJournal({ now: () => BASE_MS });
  const seen: string[][] = [];
  const failing = (): void => {
    throw new Error('listener failed');
  };
  const unsubscribeFailing = journal.subscribe(failing);
  const unsubscribe = journal.subscribe((events) => {
    seen.push(events.map((event) => `${String(event.seq)}:${String(event.type)}`));
  });
  journal.begin({ runId: 'r1', steps: ['a'] });
  journal.begin({ runId: 'r2', steps: ['a'] });
  journal.updateStep('r1', { step: 'a', status: 'succeeded', reason: null, detail: null });
  assert.deepEqual(seen, [['1:run.started'], ['2:run.started'], ['3:step.updated']]);

  const all = journal.events();
  assert.deepEqual(
    all.map((event) => event.seq),
    [1, 2, 3],
  );
  assert.equal(Object.isFrozen(all), true);
  assert.deepEqual(
    journal.events(1).map((event) => event.seq),
    [2, 3],
  );
  assert.deepEqual(
    journal.events(0, 'r1').map((event) => event.seq),
    [1, 3],
  );
  assert.deepEqual(
    journal.events(0, 'missing').map((event) => event.seq),
    [],
  );

  const replay = journal.updateStep('r1', {
    step: 'a',
    status: 'succeeded',
    reason: null,
    detail: null,
  });
  assert.equal(replay.events.length, 2);
  assert.equal(seen.length, 3);
  journal.complete('r2', { status: 'cancelled', reason: 'cancelled', detail: null });
  assert.deepEqual(seen[3], ['4:step.updated', '5:run.completed']);
  unsubscribe();
  unsubscribeFailing();
  journal.begin({ runId: 'r3', steps: ['a'] });
  assert.equal(seen.length, 4);
  assert.equal(journal.events(5).length, 1);

  const root = mkdtempSync(join(tmpdir(), 'nova-run-progress-events-'));
  try {
    const file = join(root, RUN_PROGRESS_FILE);
    const durable = new RunProgressJournal({ file, now: () => BASE_MS });
    const durableSeen: number[] = [];
    const unsubscribeDurable = durable.subscribe((events) => {
      durableSeen.push(...events.map((event) => event.seq));
    });
    durable.begin({ runId: 'f1', steps: ['a'] });
    assert.deepEqual(durableSeen, [1]);
    assert.deepEqual(
      durable.events(0, 'f1').map((event) => event.seq),
      [1],
    );
    unsubscribeDurable();
    durable.begin({ runId: 'f2', steps: ['a'] });
    assert.deepEqual(durableSeen, [1]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

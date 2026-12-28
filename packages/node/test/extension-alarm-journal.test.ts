import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  DEFAULT_EXTENSION_APPROVAL_ALARM_REPLAY_LIMIT,
  EXTENSION_APPROVAL_ALARM_JOURNAL_FILE,
  ExtensionApprovalAlarmJournal,
  ExtensionApprovalAlarmStream,
  MAX_EXTENSION_APPROVAL_ALARM_REPLAY_LIMIT,
  parseExtensionApprovalAlarmEvent,
  parseExtensionApprovalAlarmReplayQuery,
  replayExtensionApprovalAlarmPage,
  type ExtensionApprovalAlarmEvent,
  type ExtensionApprovalAlarmEventInput,
} from '../src/http/extension-alarm-stream.ts';

function isCode(code: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof NovaError && error.code === code;
}

function configError(path: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof ConfigError && error.path === path;
}

function input(
  overrides: Partial<ExtensionApprovalAlarmEventInput> = {},
): ExtensionApprovalAlarmEventInput {
  return {
    type: 'alarm.enqueued',
    approvalId: 'approval-1',
    kind: 'near-due',
    deadlineAt: 5_000,
    ...overrides,
  };
}

function stored(
  seq: number,
  overrides: Partial<ExtensionApprovalAlarmEvent> = {},
): ExtensionApprovalAlarmEvent {
  return {
    seq,
    type: 'alarm.delivered',
    at: 100 + seq,
    approvalId: `approval-${seq}`,
    kind: 'expired',
    deadlineAt: 4_000,
    ...overrides,
  };
}

test('parseExtensionApprovalAlarmEvent enforces the closed stored event shape', () => {
  const full: ExtensionApprovalAlarmEvent = {
    seq: 3,
    type: 'alarm.failed',
    at: 10,
    approvalId: 'approval-9',
    kind: 'expired',
    deadlineAt: 5,
    attempts: 2,
    retryAt: 20,
    snoozedUntil: 30,
    actor: 'ops',
  };
  const parsed = parseExtensionApprovalAlarmEvent(full);
  assert.deepEqual(parsed, full);
  assert.equal(Object.isFrozen(parsed), true);

  const minimal = { seq: 1, type: 'alarm.enqueued', at: 0, approvalId: 'a', kind: 'near-due', deadlineAt: 0 };
  const parsedMinimal = parseExtensionApprovalAlarmEvent(minimal);
  assert.deepEqual(parsedMinimal, minimal);
  assert.equal('actor' in (parsedMinimal ?? {}), false);

  // Copies the declared fields only, even when the input carries an inherited property.
  const withProto = Object.assign(Object.create({ extra: true }) as object, full);
  assert.deepEqual(parseExtensionApprovalAlarmEvent(withProto), full);

  for (const invalid of [
    null,
    undefined,
    'event',
    7,
    [],
    { ...minimal, extra: true },
    { ...minimal, seq: 0 },
    { ...minimal, seq: -1 },
    { ...minimal, seq: 1.5 },
    { ...minimal, seq: '1' },
    { ...minimal, seq: Number.MAX_SAFE_INTEGER + 1 },
    { ...minimal, at: -1 },
    { ...minimal, at: 1.5 },
    { ...minimal, at: '3' },
    { ...minimal, at: undefined },
    { ...minimal, type: 'alarm.unknown' },
    { ...minimal, kind: 'later' },
    { ...minimal, approvalId: '' },
    { ...minimal, deadlineAt: -1 },
    { ...minimal, attempts: -1 },
    { ...minimal, actor: '' },
  ]) {
    assert.equal(parseExtensionApprovalAlarmEvent(invalid), null, JSON.stringify(invalid));
  }
});

test('ExtensionApprovalAlarmJournal validates options, tolerates damaged lines and compacts', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-journal-'));
  try {
    assert.throws(
      () => new ExtensionApprovalAlarmJournal(null as never),
      configError('extensionApprovalAlarmJournal'),
    );
    assert.throws(
      () => new ExtensionApprovalAlarmJournal({} as never),
      configError('extensionApprovalAlarmJournal.file'),
    );
    assert.throws(
      () => new ExtensionApprovalAlarmJournal({ file: 7 } as never),
      configError('extensionApprovalAlarmJournal.file'),
    );
    assert.throws(
      () => new ExtensionApprovalAlarmJournal({ file: '' }),
      configError('extensionApprovalAlarmJournal.file'),
    );
    for (const maxEvents of [0, 1.5, 4097, '2']) {
      assert.throws(
        () => new ExtensionApprovalAlarmJournal({ file: join(root, 'x.jsonl'), maxEvents: maxEvents as never }),
        configError('extensionApprovalAlarmJournal.maxEvents'),
      );
    }

    const missing = new ExtensionApprovalAlarmJournal({ file: join(root, 'missing.jsonl') });
    assert.equal(missing.file, join(root, 'missing.jsonl'));
    assert.deepEqual(missing.load(), []);

    // A directory in place of the journal answers no events and swallows appends.
    const directory = join(root, 'journal-dir');
    mkdirSync(directory);
    const blocked = new ExtensionApprovalAlarmJournal({ file: directory });
    assert.deepEqual(blocked.load(), []);
    blocked.append(stored(1));

    const file = join(root, 'tolerant.jsonl');
    const lines = [
      '',
      '   ',
      '{not json}',
      JSON.stringify({ ...stored(4), extra: true }),
      JSON.stringify(stored(2, { type: 'alarm.cancelled' })),
      JSON.stringify(stored(1)),
      JSON.stringify(stored(3)),
      JSON.stringify(stored(2, { type: 'alarm.snoozed', actor: 'sre' })),
      JSON.stringify([1, 2, 3]),
      JSON.stringify(stored(4)),
      '',
    ];
    writeFileSync(file, `${lines.join('\n')}\n`);
    const tolerant = new ExtensionApprovalAlarmJournal({ file, maxEvents: 2 });
    assert.deepEqual(
      tolerant.load().map((event) => [event.seq, event.type]),
      [
        [3, 'alarm.delivered'],
        [4, 'alarm.delivered'],
      ],
    );

    const journalFile = join(root, 'nested', 'compact.jsonl');
    const journal = new ExtensionApprovalAlarmJournal({ file: journalFile, maxEvents: 2 });
    for (const seq of [1, 2, 3]) journal.append(stored(seq));
    assert.equal(readFileSync(journalFile, 'utf8').trim().split('\n').length, 3);
    journal.append(stored(4));
    const compacted = readFileSync(journalFile, 'utf8').trim().split('\n');
    assert.equal(compacted.length, 2);
    assert.deepEqual(
      compacted.map((line) => (JSON.parse(line) as { seq: number }).seq),
      [3, 4],
    );
    assert.deepEqual(journal.load().map((event) => event.seq), [3, 4]);

    // A failed compaction leaves the append-only journal readable and is swallowed.
    const stuckFile = join(root, 'stuck.jsonl');
    const stuck = new ExtensionApprovalAlarmJournal({ file: stuckFile, maxEvents: 2 });
    mkdirSync(`${stuckFile}.tmp-${process.pid}`);
    for (const seq of [1, 2, 3, 4]) stuck.append(stored(seq));
    const stuckLines = readFileSync(stuckFile, 'utf8').trim().split('\n');
    assert.equal(stuckLines.length, 4);
    assert.deepEqual(stuck.load().map((event) => event.seq), [3, 4]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ExtensionApprovalAlarmStream reloads its journal across restarts and keeps sequence continuity', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-stream-journal-'));
  try {
    const journalFile = join(root, 'alarms.jsonl');
    assert.equal(new ExtensionApprovalAlarmStream().journalFile, null);
    for (const journal of ['', 7]) {
      assert.throws(
        () => new ExtensionApprovalAlarmStream({ journalFile: journal as never }),
        configError('extensionApprovalAlarmStream.journalFile'),
      );
    }

    const first = new ExtensionApprovalAlarmStream({
      maxEvents: 3,
      now: () => 1_000,
      journalFile,
    });
    assert.equal(first.journalFile, journalFile);
    const published = [
      first.publish(input({ actor: 'alice' })),
      first.publish(input({ type: 'alarm.snoozed', snoozedUntil: 2_000, actor: 'bob' })),
      first.publish(input({ type: 'alarm.acknowledged', attempts: 2, actor: 'carol' })),
    ].map((event) => ({ ...event }));
    assert.deepEqual(published.map((event) => event.seq), [1, 2, 3]);
    assert.equal(readFileSync(journalFile, 'utf8').trim().split('\n').length, 3);

    const second = new ExtensionApprovalAlarmStream({
      maxEvents: 3,
      now: () => 2_000,
      journalFile,
    });
    assert.equal(second.latestSeq, 3);
    assert.equal(second.oldestSeq, 1);
    assert.equal(second.size, 3);
    assert.deepEqual(second.replay(0).map((event) => ({ ...event })), published);

    const live: number[] = [];
    const detach = second.subscribe((event) => live.push(event.seq));
    const fourth = second.publish(input({ type: 'alarm.failed', retryAt: 3_000 }));
    assert.equal(fourth.seq, 4);
    assert.equal(fourth.at, 2_000);
    assert.deepEqual(live, [4]);
    assert.deepEqual(second.replay(0).map((event) => event.seq), [2, 3, 4]);
    assert.equal(second.oldestSeq, 2);
    detach();

    const smaller = new ExtensionApprovalAlarmStream({ maxEvents: 2, journalFile });
    assert.equal(smaller.latestSeq, 4);
    assert.deepEqual(smaller.replay(0).map((event) => event.seq), [3, 4]);
    assert.equal(smaller.publish(input()).seq, 5);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('alarm replay query and page read the retained window by cursor', () => {
  const url = (query: string): URL =>
    new URL(`http://127.0.0.1/control/extensions/lifecycle/approvals/alarms/replay${query}`);
  const defaults = parseExtensionApprovalAlarmReplayQuery(url(''));
  assert.deepEqual(defaults, { after: 0, limit: DEFAULT_EXTENSION_APPROVAL_ALARM_REPLAY_LIMIT });
  assert.equal(Object.isFrozen(defaults), true);
  assert.deepEqual(
    parseExtensionApprovalAlarmReplayQuery(
      url(`?after=7&limit=${MAX_EXTENSION_APPROVAL_ALARM_REPLAY_LIMIT}`),
    ),
    { after: 7, limit: MAX_EXTENSION_APPROVAL_ALARM_REPLAY_LIMIT },
  );
  for (const query of [
    '?after=-1',
    '?after=1.5',
    '?after=abc',
    '?after=9007199254740992',
    '?limit=0',
    '?limit=1001',
    '?limit=1.5',
    '?limit=abc',
  ]) {
    assert.throws(
      () => parseExtensionApprovalAlarmReplayQuery(url(query)),
      isCode('E_VALIDATION_FAILED'),
      query,
    );
  }

  const stream = new ExtensionApprovalAlarmStream({ maxEvents: 3, now: () => 50 });
  const empty = replayExtensionApprovalAlarmPage(stream, { after: 0, limit: 5 });
  assert.deepEqual(empty, {
    events: [],
    count: 0,
    after: 0,
    nextAfter: 0,
    earliestSeq: null,
    latestSeq: 0,
    more: false,
  });
  for (let index = 0; index < 4; index += 1) stream.publish(input());

  const first = replayExtensionApprovalAlarmPage(stream, { after: 0, limit: 2 });
  assert.deepEqual(first.events.map((event) => event.seq), [2, 3]);
  assert.equal(first.count, 2);
  assert.equal(first.after, 0);
  assert.equal(first.nextAfter, 3);
  assert.equal(first.earliestSeq, 2);
  assert.equal(first.latestSeq, 4);
  assert.equal(first.more, true);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.events), true);

  const rest = replayExtensionApprovalAlarmPage(stream, { after: 3, limit: 2 });
  assert.deepEqual(rest.events.map((event) => event.seq), [4]);
  assert.equal(rest.nextAfter, 4);
  assert.equal(rest.more, false);

  const drained = replayExtensionApprovalAlarmPage(stream, { after: 4, limit: 2 });
  assert.deepEqual(drained.events, []);
  assert.equal(drained.nextAfter, 4);
  assert.equal(drained.more, false);

  const ahead = replayExtensionApprovalAlarmPage(stream, { after: 9, limit: 2 });
  assert.deepEqual(ahead.events, []);
  assert.equal(ahead.after, 9);
  assert.equal(ahead.nextAfter, 9);
  assert.equal(ahead.latestSeq, 4);
});

interface JsonResult {
  readonly status: number;
  readonly json: Record<string, unknown> | null;
  readonly text: string;
}

async function callJson(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<JsonResult> {
  const requestHeaders: Record<string, string> = { ...headers };
  const init: RequestInit = { method, headers: requestHeaders };
  if (body !== undefined) {
    requestHeaders['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

function resultsOf(result: JsonResult, status = 200): Record<string, unknown> {
  assert.equal(result.status, status, result.text);
  assert.ok(result.json !== null);
  const results = result.json['results'];
  assert.ok(typeof results === 'object' && results !== null);
  return results as Record<string, unknown>;
}

function lifecycleServer(root: string): ReturnType<typeof createNovaServer> {
  return createNovaServer(
    parseUserConfig({
      dataDir: root,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
    {
      extensionLifecycle: {
        nodeId: 'node-alarm-journal',
        registries: [{ url: 'http://127.0.0.1:9' }],
        approvals: {
          gate: {
            authorize: () => ({ decision: 'pending' }),
            alarm: () => {},
          },
          ttlMs: 300_000,
          nearDueMs: 600_000,
          alarms: { intervalMs: 3_600_000, backoffMs: 0 },
        },
      },
    },
  );
}

async function readSseIds(response: Response): Promise<Array<{ id: string | null; event: string | null }>> {
  assert.equal(response.status, 200);
  assert.ok(response.body !== null);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const frames: Array<{ id: string | null; event: string | null }> = [];
  let buffer = '';
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    let index = buffer.indexOf('\n\n');
    while (index >= 0) {
      const raw = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      let id: string | null = null;
      let event: string | null = null;
      for (const line of raw.split('\n')) {
        if (line.startsWith('id: ')) id = line.slice(4);
        else if (line.startsWith('event: ')) event = line.slice(7);
      }
      frames.push({ id, event });
      index = buffer.indexOf('\n\n');
    }
  }
  return frames;
}

test('alarm replay route serves durable pages across a node restart and rejects bad queries', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-journal-http-'));
  const first = lifecycleServer(root);
  const firstListening = await first.listen();
  let base = `http://${firstListening.host}:${firstListening.port}`;
  try {
    const initial = resultsOf(await callJson(base, 'GET', '/control/extensions/lifecycle/approvals/alarms/replay'));
    assert.deepEqual(initial, {
      events: [],
      count: 0,
      after: 0,
      nextAfter: 0,
      earliestSeq: null,
      latestSeq: 0,
      more: false,
    });

    const pending = await callJson(base, 'POST', '/control/extensions/lifecycle/ai/install', {
      version: '1.0.0',
    });
    resultsOf(pending, 202);
    const delivered = resultsOf(
      await callJson(base, 'POST', '/control/extensions/lifecycle/approvals/alarms'),
    );
    assert.equal(delivered['delivered'], 1);

    const page = resultsOf(
      await callJson(base, 'GET', '/control/extensions/lifecycle/approvals/alarms/replay'),
    );
    assert.equal(page['count'], 2);
    assert.equal(page['latestSeq'], 2);
    assert.equal(page['earliestSeq'], 1);
    assert.equal(page['more'], false);
    const events = page['events'] as Array<Record<string, unknown>>;
    assert.deepEqual(events.map((event) => event['seq']), [1, 2]);
    assert.equal(events[0]?.['type'], 'alarm.enqueued');
    assert.equal(events[1]?.['type'], 'alarm.delivered');

    const second = resultsOf(
      await callJson(base, 'GET', '/control/extensions/lifecycle/approvals/alarms/replay?after=1&limit=1'),
    );
    assert.deepEqual((second['events'] as Array<Record<string, unknown>>).map((event) => event['seq']), [2]);
    assert.equal(second['count'], 1);
    assert.equal(second['after'], 1);
    assert.equal(second['nextAfter'], 2);
    assert.equal(second['more'], false);

    for (const query of ['after=-1', 'after=1.5', 'after=abc', 'limit=0', 'limit=1001', 'limit=1.5', 'delta=true']) {
      const refused = await callJson(
        base,
        'GET',
        `/control/extensions/lifecycle/approvals/alarms/replay?${query}`,
      );
      assert.equal(refused.status, 400, query);
      assert.equal(refused.json?.['code'], 'E_VALIDATION_FAILED', query);
    }

    const journalPath = join(root, EXTENSION_APPROVAL_ALARM_JOURNAL_FILE);
    const journalLines = readFileSync(journalPath, 'utf8').trim().split('\n');
    assert.equal(journalLines.length, 2);
    await first.close();

    const secondServer = lifecycleServer(root);
    const listening = await secondServer.listen();
    base = `http://${listening.host}:${listening.port}`;
    try {
      const restored = resultsOf(
        await callJson(base, 'GET', '/control/extensions/lifecycle/approvals/alarms/replay?after=0'),
      );
      assert.equal(restored['latestSeq'], 2);
      assert.equal(restored['earliestSeq'], 1);
      assert.deepEqual(
        (restored['events'] as Array<Record<string, unknown>>).map((event) => event['seq']),
        [1, 2],
      );

      const resumed = await fetch(
        `${base}/control/extensions/lifecycle/approvals/alarms/stream?maxEvents=1&timeoutMs=5000&heartbeatMs=1000`,
        { headers: { 'last-event-id': '1' } },
      );
      assert.deepEqual(await readSseIds(resumed), [
        { id: '2', event: 'alarm' },
        { id: null, event: 'closed' },
      ]);

      const pendingAfter = await callJson(base, 'POST', '/control/extensions/lifecycle/monitor/install', {
        version: '2.0.0',
      });
      resultsOf(pendingAfter, 202);
      const deliveredAfter = resultsOf(
        await callJson(base, 'POST', '/control/extensions/lifecycle/approvals/alarms'),
      );
      assert.equal(deliveredAfter['delivered'], 1);

      const tail = resultsOf(
        await callJson(base, 'GET', '/control/extensions/lifecycle/approvals/alarms/replay?after=2&limit=10'),
      );
      assert.equal(tail['count'], 2);
      assert.equal(tail['nextAfter'], 4);
      assert.equal(tail['latestSeq'], 4);
      assert.equal(tail['more'], false);
      assert.deepEqual(
        (tail['events'] as Array<Record<string, unknown>>).map((event) => [event['seq'], event['type']]),
        [
          [3, 'alarm.enqueued'],
          [4, 'alarm.delivered'],
        ],
      );
      const afterHistory = resultsOf(
        await callJson(base, 'GET', '/control/extensions/lifecycle/approvals/alarms/replay?after=1&limit=2'),
      );
      assert.deepEqual(
        (afterHistory['events'] as Array<Record<string, unknown>>).map((event) => event['seq']),
        [2, 3],
      );
      assert.equal(afterHistory['more'], true);
    } finally {
      await secondServer.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('alarm replay route answers 503 when the lifecycle surface is not configured', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-journal-unconfigured-'));
  const server = createNovaServer(
    parseUserConfig({
      dataDir: root,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
  );
  const listening = await server.listen();
  try {
    const base = `http://${listening.host}:${listening.port}`;
    const refused = await callJson(
      base,
      'GET',
      '/control/extensions/lifecycle/approvals/alarms/replay',
    );
    assert.equal(refused.status, 503, refused.text);
    assert.equal(refused.json?.['code'], 'E_EXTENSION_LIFECYCLE_UNAVAILABLE');
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

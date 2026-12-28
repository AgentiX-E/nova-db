import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError, NovaError } from '../src/errors.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  EXTENSION_APPROVAL_ALARM_JOURNAL_FILE,
  ExtensionApprovalAlarmStream,
  pipeExtensionApprovalAlarmStream,
  type ExtensionApprovalAlarmEvent,
  type ExtensionApprovalAlarmEventInput,
  type ExtensionApprovalAlarmStreamResponse,
} from '../src/http/extension-alarm-stream.ts';
import {
  DEFAULT_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE,
  DEFAULT_EXTENSION_ALARM_SUBSCRIBER_LEASE_TTL_MS,
  DEFAULT_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT,
  EXTENSION_ALARM_SUBSCRIBERS_FILE,
  EXTENSION_ALARM_SUBSCRIBER_QUOTA_WINDOW_MS,
  EXTENSION_APPROVAL_ALARM_SUBSCRIBERS_SCHEMA,
  ExtensionApprovalAlarmSubscriberRegistry,
  MAX_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE,
  MAX_EXTENSION_ALARM_SUBSCRIBER_LEASE_TTL_MS,
  MAX_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT,
  MAX_EXTENSION_ALARM_SUBSCRIBER_USAGE_BATCHES,
  MIN_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE,
  MIN_EXTENSION_ALARM_SUBSCRIBER_LEASE_TTL_MS,
  MIN_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT,
  parseExtensionAlarmSubscriberAckBody,
  parseExtensionAlarmSubscriberDeclareBody,
  parseExtensionAlarmSubscriberEpoch,
  parseExtensionAlarmSubscriberLeaseBody,
  parseExtensionAlarmSubscriberLeaseOwner,
  parseExtensionAlarmSubscriberLimit,
  parseExtensionAlarmSubscriberQuotaBody,
  type ExtensionApprovalAlarmSubscriberRecord,
} from '../src/http/extension-alarm-subscribers.ts';
import { ExtensionLifecycleSurface } from '../src/http/extension-lifecycle.ts';

function configError(path: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof ConfigError && error.path === path;
}

function isCode(code: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof NovaError && error.code === code;
}

function input(
  type: ExtensionApprovalAlarmEventInput['type'],
  overrides: Partial<ExtensionApprovalAlarmEventInput> = {},
): ExtensionApprovalAlarmEventInput {
  return {
    type,
    approvalId: 'approval-1',
    kind: 'near-due',
    deadlineAt: 5_000,
    ...overrides,
  };
}

function seededStream(clock: () => number): ExtensionApprovalAlarmStream {
  const stream = new ExtensionApprovalAlarmStream({ maxEvents: 8, now: clock });
  stream.publish(input('alarm.enqueued', { approvalId: 'a1' }));
  stream.publish(input('alarm.failed', { approvalId: 'a1' }));
  stream.publish(input('alarm.delivered', { approvalId: 'a2' }));
  stream.publish(input('alarm.enqueued', { approvalId: 'a3' }));
  return stream;
}

function surfaceSettings(root: string): ConstructorParameters<typeof ExtensionLifecycleSurface>[0] {
  return {
    nodeId: 'node-alarm-subscribers',
    rootDirectory: join(root, 'root'),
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
  };
}

interface JsonResult {
  readonly status: number;
  readonly body: Record<string, unknown>;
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
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  return { status: response.status, body: parsed, text };
}

interface SseBlock {
  readonly id: string | null;
  readonly event: string | null;
  readonly data: string | null;
  readonly comment: string | null;
}

function parseSseBlock(raw: string): SseBlock {
  let id: string | null = null;
  let event: string | null = null;
  let data: string | null = null;
  let comment: string | null = null;
  for (const line of raw.split('\n')) {
    if (line.startsWith(':')) comment = line.slice(1).trim();
    else if (line.startsWith('id: ')) id = line.slice(4);
    else if (line.startsWith('event: ')) event = line.slice(7);
    else if (line.startsWith('data: ')) data = line.slice(6);
  }
  return { id, event, data, comment };
}

async function readSse(response: Response): Promise<SseBlock[]> {
  if (response.status !== 200) {
    throw new Error(`stream answered ${response.status}: ${await response.text()}`);
  }
  assert.ok(response.body !== null);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const frames: SseBlock[] = [];
  let buffer = '';
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    let index = buffer.indexOf('\n\n');
    while (index >= 0) {
      const raw = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      if (raw.length > 0) frames.push(parseSseBlock(raw));
      index = buffer.indexOf('\n\n');
    }
  }
  return frames;
}

test('subscriber registry validates options, quotas and request shapes', () => {
  const defaults = new ExtensionApprovalAlarmSubscriberRegistry();
  assert.equal(defaults.file, null);
  assert.deepEqual(defaults.defaultQuota, {
    subscribers: DEFAULT_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT,
    eventsPerMinute: DEFAULT_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE,
  });
  assert.equal(defaults.defaultQuota.subscribers, 32);
  assert.equal(defaults.defaultQuota.eventsPerMinute, 600);

  const partial = new ExtensionApprovalAlarmSubscriberRegistry({
    quota: { subscribers: MIN_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT },
    lockTimeoutMs: 50,
    lockStaleMs: 100,
    now: () => 7,
  });
  assert.deepEqual(partial.defaultQuota, {
    subscribers: MIN_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT,
    eventsPerMinute: DEFAULT_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE,
  });
  const otherSide = new ExtensionApprovalAlarmSubscriberRegistry({
    quota: { eventsPerMinute: MAX_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE },
  });
  assert.deepEqual(otherSide.defaultQuota, {
    subscribers: DEFAULT_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT,
    eventsPerMinute: MAX_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE,
  });
  const both = new ExtensionApprovalAlarmSubscriberRegistry({
    quota: {
      subscribers: MAX_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT,
      eventsPerMinute: MIN_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE,
    },
  });
  assert.deepEqual(both.defaultQuota, {
    subscribers: MAX_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT,
    eventsPerMinute: MIN_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE,
  });

  assert.throws(
    () => new ExtensionApprovalAlarmSubscriberRegistry(null as never),
    configError('extensionApprovalAlarmSubscriberRegistry'),
  );
  assert.throws(
    () => new ExtensionApprovalAlarmSubscriberRegistry({ extra: 1 } as never),
    configError('extensionApprovalAlarmSubscriberRegistry.extra'),
  );
  for (const file of ['', 42]) {
    assert.throws(
      () => new ExtensionApprovalAlarmSubscriberRegistry({ file: file as never }),
      configError('extensionApprovalAlarmSubscriberRegistry.file'),
    );
  }
  assert.throws(
    () => new ExtensionApprovalAlarmSubscriberRegistry({ now: 42 as never }),
    configError('extensionApprovalAlarmSubscriberRegistry.now'),
  );
  assert.throws(
    () => new ExtensionApprovalAlarmSubscriberRegistry({ quota: 'fast' as never }),
    configError('extensionApprovalAlarmSubscriberRegistry.quota'),
  );
  assert.throws(
    () =>
      new ExtensionApprovalAlarmSubscriberRegistry({
        quota: { extra: 1 } as never,
      }),
    configError('extensionApprovalAlarmSubscriberRegistry.quota.extra'),
  );
  for (const invalid of [
    0,
    MIN_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT - 1,
    MAX_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT + 1,
    1.5,
    '4',
  ]) {
    assert.throws(
      () =>
        new ExtensionApprovalAlarmSubscriberRegistry({
          quota: { subscribers: invalid as never },
        }),
      configError('extensionApprovalAlarmSubscriberRegistry.quota.subscribers'),
    );
  }
  for (const invalid of [
    0,
    MIN_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE - 1,
    MAX_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE + 1,
    2.5,
    '600',
  ]) {
    assert.throws(
      () =>
        new ExtensionApprovalAlarmSubscriberRegistry({
          quota: { eventsPerMinute: invalid as never },
        }),
      configError('extensionApprovalAlarmSubscriberRegistry.quota.eventsPerMinute'),
    );
  }
  for (const invalid of [0, 60_001, 1.5, '2000']) {
    assert.throws(
      () =>
        new ExtensionApprovalAlarmSubscriberRegistry({
          lockTimeoutMs: invalid as never,
        }),
      configError('extensionApprovalAlarmSubscriberRegistry.lockTimeoutMs'),
    );
  }
  for (const invalid of [0, 600_001, 1.5, '10000']) {
    assert.throws(
      () =>
        new ExtensionApprovalAlarmSubscriberRegistry({
          lockStaleMs: invalid as never,
        }),
      configError('extensionApprovalAlarmSubscriberRegistry.lockStaleMs'),
    );
  }

  for (const tenant of ['', 'BAD', 'Upper', 42, null]) {
    assert.throws(
      () => defaults.list(tenant as never),
      isCode('E_VALIDATION_FAILED'),
      String(tenant),
    );
    assert.throws(
      () => defaults.get(tenant as never, 'dash'),
      isCode('E_VALIDATION_FAILED'),
      String(tenant),
    );
    assert.throws(
      () => defaults.quotaStatus(tenant as never),
      isCode('E_VALIDATION_FAILED'),
      String(tenant),
    );
    assert.throws(
      () => defaults.setQuota(tenant as never, { subscribers: 1 }),
      isCode('E_VALIDATION_FAILED'),
      String(tenant),
    );
    assert.throws(
      () => defaults.clearQuota(tenant as never),
      isCode('E_VALIDATION_FAILED'),
      String(tenant),
    );
    assert.throws(
      () => defaults.declare(tenant as never, 'dash', {}, 0),
      isCode('E_VALIDATION_FAILED'),
      String(tenant),
    );
    assert.throws(
      () => defaults.claim(tenant as never, 'dash', { owner: 'worker-1' }),
      isCode('E_VALIDATION_FAILED'),
      String(tenant),
    );
    assert.throws(
      () => defaults.release(tenant as never, 'dash', 'worker-1'),
      isCode('E_VALIDATION_FAILED'),
      String(tenant),
    );
  }
  for (const name of ['', ' bad', 'a/b', 42, null]) {
    assert.throws(
      () => defaults.get('tenant-a', name as never),
      isCode('E_VALIDATION_FAILED'),
      String(name),
    );
    assert.throws(
      () => defaults.declare('tenant-a', name as never, {}, 0),
      isCode('E_VALIDATION_FAILED'),
      String(name),
    );
    assert.throws(
      () => defaults.remove('tenant-a', name as never),
      isCode('E_VALIDATION_FAILED'),
      String(name),
    );
    assert.throws(
      () => defaults.claim('tenant-a', name as never, { owner: 'worker-1' }),
      isCode('E_VALIDATION_FAILED'),
      String(name),
    );
    assert.throws(
      () => defaults.release('tenant-a', name as never, 'worker-1'),
      isCode('E_VALIDATION_FAILED'),
      String(name),
    );
  }
  for (const owner of ['', ' bad', 'a/b', 42, null]) {
    assert.throws(
      () => defaults.claim('tenant-a', 'dash', { owner: owner as never }),
      isCode('E_VALIDATION_FAILED'),
      String(owner),
    );
    assert.throws(
      () => defaults.release('tenant-a', 'dash', owner as never),
      isCode('E_VALIDATION_FAILED'),
      String(owner),
    );
  }
  assert.equal(defaults.get('tenant-a', 'dash'), null);
  assert.deepEqual(defaults.list(), []);
  assert.deepEqual(defaults.list('tenant-a'), []);

  assert.deepEqual(parseExtensionAlarmSubscriberDeclareBody(undefined), {});
  for (const invalid of ['text', 42, null, [], { extra: 1 }]) {
    assert.throws(
      () => parseExtensionAlarmSubscriberDeclareBody(invalid),
      isCode('E_VALIDATION_FAILED'),
      JSON.stringify(invalid),
    );
  }
  for (const invalid of [
    { types: 'alarm.failed' },
    { types: [] },
    { types: [1] },
    { types: ['alarm.unknown'] },
    { types: ['alarm.failed', 'alarm.failed'] },
  ]) {
    assert.throws(
      () => parseExtensionAlarmSubscriberDeclareBody(invalid),
      isCode('E_VALIDATION_FAILED'),
      JSON.stringify(invalid),
    );
  }
  for (const invalid of [-1, 1.5, '1', null]) {
    assert.throws(
      () => parseExtensionAlarmSubscriberDeclareBody({ cursor: invalid }),
      isCode('E_VALIDATION_FAILED'),
      String(invalid),
    );
  }
  assert.deepEqual(parseExtensionAlarmSubscriberDeclareBody({ types: null }), { types: null });
  assert.deepEqual(
    parseExtensionAlarmSubscriberDeclareBody({
      types: ['alarm.enqueued', 'alarm.failed'],
      cursor: 0,
    }),
    { types: Object.freeze(['alarm.enqueued', 'alarm.failed']), cursor: 0 },
  );

  for (const invalid of [undefined, null, 'text', {}, { cursor: -1 }, { cursor: 1.5 }, { cursor: '1' }, { cursor: 0, extra: 1 }]) {
    assert.throws(
      () => parseExtensionAlarmSubscriberAckBody(invalid),
      isCode('E_VALIDATION_FAILED'),
      JSON.stringify(invalid),
    );
  }
  assert.deepEqual(parseExtensionAlarmSubscriberAckBody({ cursor: 0 }), { cursor: 0 });
  assert.deepEqual(parseExtensionAlarmSubscriberAckBody({ cursor: 2, epoch: 0 }), {
    cursor: 2,
    epoch: 0,
  });
  for (const invalid of [{ epoch: -1 }, { epoch: 1.5 }, { epoch: '0' }, { epoch: null }]) {
    assert.throws(
      () => parseExtensionAlarmSubscriberAckBody({ cursor: 0, ...invalid }),
      isCode('E_VALIDATION_FAILED'),
      JSON.stringify(invalid),
    );
  }

  assert.deepEqual(parseExtensionAlarmSubscriberLeaseBody({ owner: 'worker-1' }), {
    owner: 'worker-1',
  });
  assert.deepEqual(
    parseExtensionAlarmSubscriberLeaseBody({
      owner: 'worker-1',
      ttlMs: MIN_EXTENSION_ALARM_SUBSCRIBER_LEASE_TTL_MS,
    }),
    { owner: 'worker-1', ttlMs: MIN_EXTENSION_ALARM_SUBSCRIBER_LEASE_TTL_MS },
  );
  assert.deepEqual(
    parseExtensionAlarmSubscriberLeaseBody({
      owner: 'worker-1',
      ttlMs: MAX_EXTENSION_ALARM_SUBSCRIBER_LEASE_TTL_MS,
    }),
    { owner: 'worker-1', ttlMs: MAX_EXTENSION_ALARM_SUBSCRIBER_LEASE_TTL_MS },
  );
  for (const invalid of [
    undefined,
    null,
    'worker-1',
    [],
    {},
    { owner: '' },
    { owner: ' bad' },
    { owner: 1 },
    { owner: 'worker-1', extra: 1 },
    { owner: 'worker-1', ttlMs: MIN_EXTENSION_ALARM_SUBSCRIBER_LEASE_TTL_MS - 1 },
    { owner: 'worker-1', ttlMs: MAX_EXTENSION_ALARM_SUBSCRIBER_LEASE_TTL_MS + 1 },
    { owner: 'worker-1', ttlMs: 1.5 },
    { owner: 'worker-1', ttlMs: '1000' },
  ]) {
    assert.throws(
      () => parseExtensionAlarmSubscriberLeaseBody(invalid),
      isCode('E_VALIDATION_FAILED'),
      JSON.stringify(invalid),
    );
  }
  assert.equal(parseExtensionAlarmSubscriberEpoch(new URL('http://localhost/stream')), undefined);
  assert.equal(parseExtensionAlarmSubscriberEpoch(new URL('http://localhost/stream?epoch=0')), 0);
  assert.equal(parseExtensionAlarmSubscriberEpoch(new URL('http://localhost/stream?epoch=12')), 12);
  for (const query of [
    'epoch=',
    'epoch=-1',
    'epoch=1.5',
    'epoch=abc',
    'epoch=99999999999999999999',
  ]) {
    assert.throws(
      () => parseExtensionAlarmSubscriberEpoch(new URL(`http://localhost/stream?${query}`)),
      isCode('E_VALIDATION_FAILED'),
      query,
    );
  }
  assert.equal(
    parseExtensionAlarmSubscriberLeaseOwner(new URL('http://localhost/lease?owner=worker-1')),
    'worker-1',
  );
  for (const query of ['', 'owner=', 'owner=%20bad']) {
    assert.throws(
      () => parseExtensionAlarmSubscriberLeaseOwner(new URL(`http://localhost/lease?${query}`)),
      isCode('E_VALIDATION_FAILED'),
      query,
    );
  }
  assert.throws(
    () => defaults.claim('tenant-a', 'dash', { owner: 'worker-1' }),
    isCode('E_NOT_FOUND'),
  );
  assert.throws(
    () => defaults.release('tenant-a', 'dash', 'worker-1'),
    isCode('E_NOT_FOUND'),
  );

  for (const invalid of [
    undefined,
    null,
    'fast',
    {},
    { extra: 1 },
    { subscribers: 0 },
    { subscribers: MAX_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT + 1 },
    { subscribers: 1.5 },
    { eventsPerMinute: 0 },
    { eventsPerMinute: MAX_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE + 1 },
    { eventsPerMinute: '5' },
  ]) {
    assert.throws(
      () => parseExtensionAlarmSubscriberQuotaBody(invalid),
      isCode('E_VALIDATION_FAILED'),
      JSON.stringify(invalid),
    );
  }
  assert.deepEqual(parseExtensionAlarmSubscriberQuotaBody({ subscribers: 3 }), {
    subscribers: 3,
  });
  assert.deepEqual(parseExtensionAlarmSubscriberQuotaBody({ eventsPerMinute: 9 }), {
    eventsPerMinute: 9,
  });
  assert.deepEqual(
    parseExtensionAlarmSubscriberQuotaBody({ subscribers: 3, eventsPerMinute: 9 }),
    { subscribers: 3, eventsPerMinute: 9 },
  );

  assert.equal(
    parseExtensionAlarmSubscriberLimit(new URL('http://localhost/events')),
    100,
  );
  assert.equal(
    parseExtensionAlarmSubscriberLimit(new URL('http://localhost/events?limit=7')),
    7,
  );
  for (const query of ['limit=0', 'limit=1001', 'limit=abc', 'limit=1.5', 'limit=-1']) {
    assert.throws(
      () => parseExtensionAlarmSubscriberLimit(new URL(`http://localhost/events?${query}`)),
      isCode('E_VALIDATION_FAILED'),
      query,
    );
  }
});

test('subscriber cursors page filtered events, acknowledge monotonically and enforce quotas', () => {
  let clock = 1_000;
  const stream = seededStream(() => clock);
  const registry = new ExtensionApprovalAlarmSubscriberRegistry({
    now: () => clock,
    quota: { subscribers: 2, eventsPerMinute: 10 },
  });
  assert.deepEqual(registry.quotaStatuses(), []);

  assert.throws(
    () => registry.declare('tenant-a', 'bad', { cursor: 5 }, 4),
    isCode('E_VALIDATION_FAILED'),
  );
  const all = registry.declare('tenant-a', 'all', { cursor: 0 }, 4);
  assert.equal(Object.isFrozen(all), true);
  assert.deepEqual(all, {
    tenant: 'tenant-a',
    name: 'all',
    cursor: 0,
    types: null,
    createdAt: 1_000,
    updatedAt: 1_000,
    lease: null,
    leaseEpoch: 0,
  });
  const head = registry.declare('tenant-a', 'head', {}, 4);
  assert.equal(head.cursor, 4);
  const filtered = registry.declare(
    'tenant-a',
    'head',
    { types: ['alarm.enqueued'], cursor: 4 },
    4,
  );
  assert.deepEqual(filtered.types, ['alarm.enqueued']);
  assert.equal(filtered.updatedAt, 1_000);
  clock = 1_050;
  const sameFilter = registry.declare(
    'tenant-a',
    'head',
    { types: ['alarm.enqueued'] },
    4,
  );
  assert.equal(sameFilter, filtered);
  const widened = registry.declare('tenant-a', 'head', { types: ['alarm.enqueued', 'alarm.failed'] }, 4);
  assert.deepEqual(widened.types, ['alarm.enqueued', 'alarm.failed']);
  assert.equal(widened.updatedAt, 1_050);
  const reordered = registry.declare(
    'tenant-a',
    'head',
    { types: ['alarm.failed', 'alarm.enqueued'] },
    4,
  );
  assert.deepEqual(reordered.types, ['alarm.failed', 'alarm.enqueued']);
  const cleared = registry.declare('tenant-a', 'head', { types: null }, 4);
  assert.equal(cleared.types, null);
  const clearedAgain = registry.declare('tenant-a', 'head', {}, 4);
  assert.equal(clearedAgain, cleared);
  assert.throws(
    () => registry.declare('tenant-a', 'head', { cursor: 3 }, 4),
    isCode('E_VALIDATION_FAILED'),
  );
  assert.equal(registry.declare('tenant-a', 'head', { cursor: 4 }, 4), cleared);

  assert.throws(
    () => registry.declare('tenant-a', 'third', {}, 4),
    (error: unknown): boolean =>
      error instanceof NovaError &&
      error.code === 'E_QUOTA_EXCEEDED' &&
      error.context?.['scope'] === 'extensionAlarmSubscribers' &&
      error.context?.['limit'] === 2 &&
      error.context?.['current'] === 2,
  );

  assert.throws(
    () => registry.read('tenant-a', 'missing', 10, stream),
    isCode('E_NOT_FOUND'),
  );
  for (const limit of [0, 1001, 1.5, '2']) {
    assert.throws(
      () => registry.read('tenant-a', 'all', limit as never, stream),
      isCode('E_VALIDATION_FAILED'),
      String(limit),
    );
  }
  const page = registry.read('tenant-a', 'all', 2, stream);
  assert.deepEqual(
    page.events.map((event) => event.seq),
    [1, 2],
  );
  assert.equal(page.count, 2);
  assert.equal(page.cursor, 0);
  assert.equal(page.nextAfter, 2);
  assert.equal(page.earliestSeq, 1);
  assert.equal(page.latestSeq, 4);
  assert.equal(page.pending, 4);
  assert.equal(page.more, true);
  assert.equal(page.subscriber.cursor, 0);
  assert.equal(Object.isFrozen(page.events), true);

  clock = 1_010;
  const narrowed = registry.declare('tenant-a', 'all', { types: ['alarm.enqueued'] }, 4);
  assert.deepEqual(narrowed.types, ['alarm.enqueued']);
  const filteredPage = registry.read('tenant-a', 'all', 10, stream);
  assert.deepEqual(
    filteredPage.events.map((event) => event.seq),
    [1, 4],
  );
  assert.equal(filteredPage.pending, 2);
  assert.equal(filteredPage.more, false);
  assert.equal(filteredPage.nextAfter, 4);
  const clearedAgainAfterRead = registry.declare('tenant-a', 'all', { types: null }, 4);
  assert.equal(clearedAgainAfterRead.types, null);

  clock = 1_020;
  const atHead = registry.declare('tenant-b', 'tail', {}, 4);
  assert.equal(atHead.cursor, 4);
  const reader = registry.declare('tenant-b', 'reader', { cursor: 0 }, 4);
  assert.equal(reader.cursor, 0);
  const empty = registry.read('tenant-b', 'tail', 5, stream);
  assert.deepEqual(empty.events, []);
  assert.equal(empty.count, 0);
  assert.equal(empty.nextAfter, 4);
  assert.equal(empty.pending, 0);
  assert.equal(empty.more, false);
  assert.equal(registry.quotaStatus('tenant-b').usage.eventsUsed, 0);
  assert.equal(registry.quotaStatus('tenant-b').usage.windowResetAt, null);

  clock = 1_100;
  const acked = registry.ack('tenant-a', 'all', { cursor: 2 }, 4);
  assert.equal(acked.cursor, 2);
  assert.equal(acked.updatedAt, 1_100);
  const idempotent = registry.ack('tenant-a', 'all', { cursor: 2 }, 4);
  assert.equal(idempotent, acked);
  assert.throws(
    () => registry.ack('tenant-a', 'all', { cursor: 1 }, 4),
    isCode('E_VALIDATION_FAILED'),
  );
  assert.throws(
    () => registry.ack('tenant-a', 'all', { cursor: 5 }, 4),
    isCode('E_VALIDATION_FAILED'),
  );
  assert.throws(
    () => registry.ack('tenant-a', 'missing', { cursor: 1 }, 4),
    isCode('E_NOT_FOUND'),
  );
  for (const invalid of [undefined, {}, { cursor: -1 }, { cursor: 1, extra: 1 }]) {
    assert.throws(
      () => registry.ack('tenant-a', 'all', invalid, 4),
      isCode('E_VALIDATION_FAILED'),
      JSON.stringify(invalid),
    );
  }

  const quotaStatus = registry.setQuota('tenant-b', { eventsPerMinute: 3 });
  assert.deepEqual(quotaStatus.quota, { subscribers: 2, eventsPerMinute: 3 });
  assert.equal(quotaStatus.usage.subscribers, 2);
  assert.equal(quotaStatus.usage.eventsUsed, 0);
  assert.equal(quotaStatus.usage.windowResetAt, null);
  clock = 2_000;
  const charged = registry.read('tenant-b', 'tail', 1, stream);
  assert.equal(charged.events.length, 0);
  assert.equal(registry.quotaStatus('tenant-b').usage.eventsUsed, 0);

  clock = 2_100;
  const first = registry.read('tenant-b', 'reader', 3, stream);
  assert.deepEqual(
    first.events.map((event) => event.seq),
    [1, 2, 3],
  );
  assert.equal(first.pending, 4);
  assert.equal(first.more, true);
  assert.throws(
    () => registry.read('tenant-b', 'reader', 1, stream),
    (error: unknown): boolean =>
      error instanceof NovaError &&
      error.code === 'E_QUOTA_EXCEEDED' &&
      error.context?.['scope'] === 'extensionAlarmSubscriberEvents' &&
      error.context?.['limit'] === 3 &&
      error.context?.['used'] === 3 &&
      error.context?.['retryAfterSeconds'] === 60,
  );
  const statusActive = registry.quotaStatus('tenant-b');
  assert.equal(statusActive.usage.eventsUsed, 3);
  assert.equal(statusActive.usage.windowResetAt, 2_100 + EXTENSION_ALARM_SUBSCRIBER_QUOTA_WINDOW_MS);
  clock = 62_099;
  assert.throws(
    () => registry.read('tenant-b', 'reader', 1, stream),
    (error: unknown): boolean =>
      error instanceof NovaError &&
      error.code === 'E_QUOTA_EXCEEDED' &&
      error.context?.['retryAfterSeconds'] === 1,
  );
  clock = 62_100;
  assert.equal(registry.quotaStatus('tenant-b').usage.eventsUsed, 0);
  assert.equal(registry.quotaStatus('tenant-b').usage.windowResetAt, null);
  const fresh = registry.read('tenant-b', 'reader', 1, stream);
  assert.deepEqual(
    fresh.events.map((event) => event.seq),
    [1],
  );
  assert.equal(registry.quotaStatus('tenant-b').usage.eventsUsed, 1);
  assert.equal(
    registry.quotaStatus('tenant-b').usage.windowResetAt,
    62_100 + EXTENSION_ALARM_SUBSCRIBER_QUOTA_WINDOW_MS,
  );

  const merged = registry.setQuota('tenant-b', { subscribers: 1 });
  assert.deepEqual(merged.quota, { subscribers: 1, eventsPerMinute: 3 });
  assert.throws(
    () => registry.declare('tenant-b', 'second', {}, 4),
    isCode('E_QUOTA_EXCEEDED'),
  );
  const overridden = registry.setQuota('tenant-b', { eventsPerMinute: 5 });
  assert.deepEqual(overridden.quota, { subscribers: 1, eventsPerMinute: 5 });
  const clearedQuota = registry.clearQuota('tenant-b');
  assert.deepEqual(clearedQuota.quota, { subscribers: 2, eventsPerMinute: 10 });
  assert.deepEqual(registry.clearQuota('tenant-b').quota, clearedQuota.quota);

  assert.deepEqual(
    registry.list().map((record) => `${record.tenant}/${record.name}`),
    ['tenant-a/all', 'tenant-a/head', 'tenant-b/reader', 'tenant-b/tail'],
  );
  assert.deepEqual(
    registry.list('tenant-a').map((record) => record.name),
    ['all', 'head'],
  );
  assert.equal(registry.remove('tenant-a', 'nobody').removed, false);
  assert.equal(registry.remove('tenant-a', 'head').removed, true);
  assert.equal(registry.get('tenant-a', 'head'), null);
  assert.equal(registry.get('tenant-a', 'all')?.cursor, 2);

  // Every tenant holding subscribers, a quota override or usage batches is reported once, sorted.
  registry.setQuota('tenant-c', { eventsPerMinute: 7 });
  registry.remove('tenant-b', 'reader');
  registry.remove('tenant-b', 'tail');
  assert.deepEqual(
    registry.quotaStatuses().map((status) => ({
      tenant: status.tenant,
      quota: status.quota,
      usage: status.usage,
    })),
    [
      {
        tenant: 'tenant-a',
        quota: { subscribers: 2, eventsPerMinute: 10 },
        usage: { subscribers: 1, eventsUsed: 0, windowResetAt: null },
      },
      {
        tenant: 'tenant-b',
        quota: { subscribers: 2, eventsPerMinute: 10 },
        usage: { subscribers: 0, eventsUsed: 1, windowResetAt: 122_100 },
      },
      {
        tenant: 'tenant-c',
        quota: { subscribers: 2, eventsPerMinute: 7 },
        usage: { subscribers: 0, eventsUsed: 0, windowResetAt: null },
      },
    ],
  );
});

test('subscriber registry persists cursors, quotas and windows under corrupt and I/O failure matrices', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-subscribers-file-'));
  try {
    const file = join(root, 'nested', EXTENSION_ALARM_SUBSCRIBERS_FILE);
    const clock = 5_000;
    const stream = seededStream(() => clock);
    const first = new ExtensionApprovalAlarmSubscriberRegistry({
      file,
      now: () => clock,
      lockTimeoutMs: 200,
      lockStaleMs: 1_000,
    });
    assert.equal(first.file, file);
    first.declare('tenant-b', 'zeta', { types: ['alarm.failed'], cursor: 0 }, 4);
    first.declare('tenant-a', 'alpha', { cursor: 0 }, 4);
    first.ack('tenant-a', 'alpha', { cursor: 2 }, 4);
    first.setQuota('tenant-a', { subscribers: 5, eventsPerMinute: 50 });
    first.setQuota('tenant-b', { subscribers: 6 });
    first.read('tenant-a', 'alpha', 2, stream);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const stored = JSON.parse(readFileSync(file, 'utf8')) as {
      schema: number;
      subscribers: ExtensionApprovalAlarmSubscriberRecord[];
      quotas: Record<string, Record<string, number>>;
      usage: Record<string, { entries: { at: number; count: number }[] }>;
    };
    assert.equal(stored.schema, EXTENSION_APPROVAL_ALARM_SUBSCRIBERS_SCHEMA);
    assert.deepEqual(
      stored.subscribers.map((record) => `${record.tenant}/${record.name}`),
      ['tenant-a/alpha', 'tenant-b/zeta'],
    );
    assert.deepEqual(stored.quotas, {
      'tenant-a': { subscribers: 5, eventsPerMinute: 50 },
      'tenant-b': { subscribers: 6, eventsPerMinute: 600 },
    });
    assert.deepEqual(stored.usage, {
      'tenant-a': { entries: [{ at: 5_000, count: 2 }] },
    });

    const second = new ExtensionApprovalAlarmSubscriberRegistry({ file, now: () => clock });
    assert.deepEqual(
      second.list().map((record) => `${record.tenant}/${record.name}:${record.cursor}`),
      ['tenant-a/alpha:2', 'tenant-b/zeta:0'],
    );
    assert.deepEqual(second.get('tenant-b', 'zeta')?.types, ['alarm.failed']);
    const status = second.quotaStatus('tenant-a');
    assert.deepEqual(status.quota, { subscribers: 5, eventsPerMinute: 50 });
    assert.equal(status.usage.eventsUsed, 2);
    assert.equal(status.usage.windowResetAt, 5_000 + EXTENSION_ALARM_SUBSCRIBER_QUOTA_WINDOW_MS);
    assert.equal(status.usage.subscribers, 1);
    second.setQuota('tenant-b', { eventsPerMinute: 9 });
    assert.deepEqual(first.quotaStatus('tenant-b').quota, {
      subscribers: 6,
      eventsPerMinute: 9,
    });
    first.remove('tenant-b', 'zeta');
    assert.equal(second.get('tenant-b', 'zeta'), null);
    assert.equal(second.remove('tenant-b', 'zeta').removed, false);

    // A missing file simply starts empty.
    const missing = new ExtensionApprovalAlarmSubscriberRegistry({
      file: join(root, 'absent.json'),
    });
    assert.deepEqual(missing.list(), []);

    // A directory in place of the registry document cannot be read.
    const directoryPath = join(root, 'directory.json');
    mkdirSync(directoryPath);
    assert.throws(
      () => new ExtensionApprovalAlarmSubscriberRegistry({ file: directoryPath }),
      isCode('E_EXTENSION_ALARM_SUBSCRIBER_FAILED'),
    );

    const corruptPath = join(root, 'corrupt.json');
    const expectCorrupt = (content: string): void => {
      writeFileSync(corruptPath, content, 'utf8');
      assert.throws(
        () => new ExtensionApprovalAlarmSubscriberRegistry({ file: corruptPath }),
        isCode('E_EXTENSION_ALARM_SUBSCRIBER_CORRUPT'),
        content,
      );
    };
    const doc = (
      subscribers: unknown,
      quotas: unknown = {},
      usage: unknown = {},
      schema: unknown = EXTENSION_APPROVAL_ALARM_SUBSCRIBERS_SCHEMA,
    ): string => JSON.stringify({ schema, subscribers, quotas, usage });
    const validRecord = {
      tenant: 'tenant-a',
      name: 'sub',
      cursor: 1,
      types: null,
      createdAt: 10,
      updatedAt: 10,
      lease: null,
      leaseEpoch: 0,
    };
    expectCorrupt('not json');
    expectCorrupt('[]');
    expectCorrupt(doc([], {}, {}, 3));
    expectCorrupt(doc([], {}, {}, 0));
    expectCorrupt(JSON.stringify({ schema: 1, subscribers: {}, quotas: {}, usage: {} }));
    expectCorrupt(JSON.stringify({ schema: 1, subscribers: [], quotas: [], usage: {} }));
    expectCorrupt(JSON.stringify({ schema: 1, subscribers: [], quotas: {}, usage: [] }));
    for (const usage of [
      { 'tenant-a': { windowStart: -1, events: 0 } },
      { 'tenant-a': { windowStart: 0, events: '0' } },
      { 'tenant-a': { windowStart: 0, events: 1.5 } },
      { 'tenant-a': { events: 0 } },
    ]) {
      expectCorrupt(JSON.stringify({ schema: 1, subscribers: [], quotas: {}, usage }));
    }
    for (const invalid of [
      'text',
      { ...validRecord, tenant: 1 },
      { ...validRecord, tenant: 'BAD' },
      { ...validRecord, name: 1 },
      { ...validRecord, name: ' bad' },
      { ...validRecord, types: 'x' },
      { ...validRecord, types: [] },
      { ...validRecord, types: [1] },
      { ...validRecord, types: ['alarm.unknown'] },
      { ...validRecord, types: ['alarm.failed', 'alarm.failed'] },
      { ...validRecord, cursor: -1 },
      { ...validRecord, cursor: 1.5 },
      { ...validRecord, createdAt: -1 },
      { ...validRecord, updatedAt: '10' },
      { ...validRecord, lease: 'worker-a' },
      { ...validRecord, lease: { owner: 'worker-a', expiresAt: -1 } },
      { ...validRecord, lease: { owner: ' worker', expiresAt: 10 } },
      { ...validRecord, lease: { owner: 1, expiresAt: 10 } },
      { ...validRecord, leaseEpoch: -1 },
      { ...validRecord, leaseEpoch: 1.5 },
      { ...validRecord, leaseEpoch: '0' },
    ]) {
      expectCorrupt(doc([invalid]));
    }
    expectCorrupt(doc([validRecord, { ...validRecord }]));
    expectCorrupt(
      doc([
        {
          tenant: 'tenant-a',
          name: 'sub',
          cursor: 1,
          types: null,
          createdAt: 10,
          updatedAt: 10,
          leaseEpoch: 0,
        },
      ]),
    );
    expectCorrupt(
      doc([
        {
          tenant: 'tenant-a',
          name: 'sub',
          cursor: 1,
          types: null,
          createdAt: 10,
          updatedAt: 10,
          lease: null,
        },
      ]),
    );
    expectCorrupt(doc([], { 'tenant-a': 'x' }));
    expectCorrupt(doc([], { BAD: { subscribers: 1, eventsPerMinute: 1 } }));
    expectCorrupt(doc([], { 'tenant-a': { subscribers: 0, eventsPerMinute: 1 } }));
    expectCorrupt(doc([], { 'tenant-a': { subscribers: 1, eventsPerMinute: 0 } }));
    expectCorrupt(doc([], { 'tenant-a': { subscribers: '1', eventsPerMinute: 1 } }));
    expectCorrupt(doc([], {}, { 'tenant-a': 'x' }));
    expectCorrupt(doc([], {}, { BAD: { entries: [] } }));
    expectCorrupt(doc([], {}, { 'tenant-a': { entries: 'x' } }));
    expectCorrupt(doc([], {}, { 'tenant-a': { entries: ['x'] } }));
    expectCorrupt(doc([], {}, { 'tenant-a': { entries: [{ at: -1, count: 1 }] } }));
    expectCorrupt(doc([], {}, { 'tenant-a': { entries: [{ at: 0, count: 0 }] } }));
    expectCorrupt(doc([], {}, { 'tenant-a': { entries: [{ at: 0, count: '1' }] } }));
    expectCorrupt(
      doc(
        [],
        {},
        {
          'tenant-a': {
            entries: Array.from(
              { length: MAX_EXTENSION_ALARM_SUBSCRIBER_USAGE_BATCHES + 1 },
              (_, index) => ({ at: index, count: 1 }),
            ),
          },
        },
      ),
    );

    // A hand-authored valid document loads its quota override, lease and batches.
    writeFileSync(
      corruptPath,
      doc(
        [
          {
            ...validRecord,
            types: ['alarm.enqueued', 'alarm.failed'],
            lease: { owner: 'worker-a', expiresAt: 2_000 },
            leaseEpoch: 3,
          },
        ],
        { 'tenant-a': { subscribers: 4, eventsPerMinute: 20 } },
        { 'tenant-a': { entries: [{ at: 900, count: 3 }] } },
      ),
      'utf8',
    );
    const loaded = new ExtensionApprovalAlarmSubscriberRegistry({
      file: corruptPath,
      now: () => 1_000,
    });
    assert.deepEqual(loaded.get('tenant-a', 'sub')?.types, [
      'alarm.enqueued',
      'alarm.failed',
    ]);
    assert.deepEqual(loaded.get('tenant-a', 'sub')?.lease, {
      owner: 'worker-a',
      expiresAt: 2_000,
    });
    assert.equal(loaded.get('tenant-a', 'sub')?.leaseEpoch, 3);
    const loadedStatus = loaded.quotaStatus('tenant-a');
    assert.deepEqual(loadedStatus.quota, { subscribers: 4, eventsPerMinute: 20 });
    assert.equal(loadedStatus.usage.eventsUsed, 3);
    assert.equal(loadedStatus.usage.windowResetAt, 900 + EXTENSION_ALARM_SUBSCRIBER_QUOTA_WINDOW_MS);

    // A schema 1 document migrates in memory and rewrites as schema 2.
    const legacyPath = join(root, 'legacy.json');
    writeFileSync(
      legacyPath,
      JSON.stringify({
        schema: 1,
        subscribers: [
          {
            tenant: 'tenant-a',
            name: 'sub',
            cursor: 2,
            types: ['alarm.failed'],
            createdAt: 10,
            updatedAt: 20,
          },
        ],
        quotas: { 'tenant-a': { subscribers: 4, eventsPerMinute: 20 } },
        usage: {
          'tenant-a': { windowStart: 900, events: 3 },
          'tenant-b': { windowStart: 100, events: 0 },
        },
      }),
      'utf8',
    );
    const legacy = new ExtensionApprovalAlarmSubscriberRegistry({
      file: legacyPath,
      now: () => 1_000,
    });
    assert.deepEqual(legacy.get('tenant-a', 'sub'), {
      tenant: 'tenant-a',
      name: 'sub',
      cursor: 2,
      types: ['alarm.failed'],
      createdAt: 10,
      updatedAt: 20,
      lease: null,
      leaseEpoch: 0,
    });
    assert.equal(legacy.quotaStatus('tenant-a').usage.eventsUsed, 3);
    assert.equal(
      legacy.quotaStatus('tenant-a').usage.windowResetAt,
      900 + EXTENSION_ALARM_SUBSCRIBER_QUOTA_WINDOW_MS,
    );
    assert.equal(legacy.quotaStatus('tenant-b').usage.eventsUsed, 0);
    assert.equal(legacy.quotaStatus('tenant-b').usage.windowResetAt, null);
    legacy.ack('tenant-a', 'sub', { cursor: 3 }, 4);
    const rewritten = JSON.parse(readFileSync(legacyPath, 'utf8')) as {
      schema: number;
      subscribers: ExtensionApprovalAlarmSubscriberRecord[];
      usage: Record<string, { entries: { at: number; count: number }[] }>;
    };
    assert.equal(rewritten.schema, EXTENSION_APPROVAL_ALARM_SUBSCRIBERS_SCHEMA);
    assert.deepEqual(rewritten.usage, {
      'tenant-a': { entries: [{ at: 900, count: 3 }] },
    });
    assert.deepEqual(rewritten.subscribers[0]?.lease, null);
    assert.equal(rewritten.subscribers[0]?.leaseEpoch, 0);

    // Write failures raise the retryable failure code and clean temporary files.
    const writePath = join(root, 'write.json');
    const writer = new ExtensionApprovalAlarmSubscriberRegistry({ file: writePath });
    const blockedTemp = `${writePath}.tmp-${process.pid}`;
    mkdirSync(blockedTemp);
    assert.throws(
      () => writer.declare('tenant-a', 'blocked', {}, 0),
      isCode('E_EXTENSION_ALARM_SUBSCRIBER_FAILED'),
    );
    rmSync(blockedTemp, { recursive: true, force: true });
    mkdirSync(writePath);
    assert.throws(
      () => writer.declare('tenant-a', 'nested', {}, 0),
      isCode('E_EXTENSION_ALARM_SUBSCRIBER_FAILED'),
    );
    rmSync(writePath, { recursive: true, force: true });
    assert.equal(writer.declare('tenant-a', 'nested', {}, 0).name, 'nested');

    // A held lock times out with the failure code; a stale lock is reclaimed.
    const lockPath = join(root, 'lock.json');
    const locked = new ExtensionApprovalAlarmSubscriberRegistry({
      file: lockPath,
      lockTimeoutMs: 30,
      lockStaleMs: 50,
    });
    writeFileSync(`${lockPath}.lock`, `${process.pid}\n`, 'utf8');
    assert.throws(
      () => locked.declare('tenant-a', 'held', {}, 0),
      isCode('E_EXTENSION_ALARM_SUBSCRIBER_FAILED'),
    );
    const past = new Date(Date.now() - 5_000);
    utimesSync(`${lockPath}.lock`, past, past);
    assert.equal(locked.declare('tenant-a', 'stale', {}, 0).name, 'stale');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('subscriber registry serializes concurrent writers and quotas across real processes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-subscribers-processes-'));
  const modulePath = fileURLToPath(
    new URL('../src/http/extension-alarm-subscribers.ts', import.meta.url),
  );
  const runChild = (
    file: string,
    tenant: string,
    name: string,
    quotaSubscribers?: number,
  ): Promise<{ code: number; stdout: string; stderr: string }> => {
    const options = [
      `file: ${JSON.stringify(file)}`,
      ...(quotaSubscribers === undefined
        ? []
        : [`quota: { subscribers: ${quotaSubscribers} }`]),
    ].join(', ');
    const script = [
      `const { ExtensionApprovalAlarmSubscriberRegistry } = await import(${JSON.stringify(modulePath)});`,
      `const registry = new ExtensionApprovalAlarmSubscriberRegistry({ ${options} });`,
      'try {',
      `  registry.declare(${JSON.stringify(tenant)}, ${JSON.stringify(name)}, { cursor: 0 }, 1);`,
      `  registry.ack(${JSON.stringify(tenant)}, ${JSON.stringify(name)}, { cursor: 1 }, 1);`,
      `  process.stdout.write(JSON.stringify({ ok: true }));`,
      '} catch (error) {',
      `  process.stdout.write(JSON.stringify({ ok: false, code: error?.code ?? "E_UNKNOWN" }));`,
      '}',
    ].join('\n');
    return new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--conditions=development', '--input-type=module', '-e', script],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.on('error', reject);
      child.on('close', (code) => {
        resolve({ code: code ?? 1, stdout, stderr });
      });
    });
  };
  try {
    const shared = join(root, 'shared.json');
    const results = await Promise.all([
      runChild(shared, 'tenant-a', 'writer-1'),
      runChild(shared, 'tenant-a', 'writer-2'),
      runChild(shared, 'tenant-a', 'writer-3'),
    ]);
    for (const result of results) {
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { ok: true });
    }
    const registry = new ExtensionApprovalAlarmSubscriberRegistry({ file: shared });
    assert.deepEqual(
      registry.list().map((record) => `${record.name}:${record.cursor}`),
      ['writer-1:1', 'writer-2:1', 'writer-3:1'],
    );

    const limited = join(root, 'limited.json');
    const outcomes = await Promise.all([
      runChild(limited, 'tenant-a', 'child-1', 2),
      runChild(limited, 'tenant-a', 'child-2', 2),
      runChild(limited, 'tenant-a', 'child-3', 2),
    ]);
    const parsed = outcomes.map((outcome) => {
      assert.equal(outcome.code, 0, outcome.stderr);
      return JSON.parse(outcome.stdout) as { ok: boolean; code?: string };
    });
    assert.equal(parsed.filter((entry) => entry.ok).length, 2);
    const refused = parsed.filter((entry) => !entry.ok);
    assert.equal(refused.length, 1);
    assert.equal(refused[0]?.code, 'E_QUOTA_EXCEEDED');
    const limitedRegistry = new ExtensionApprovalAlarmSubscriberRegistry({
      file: limited,
    });
    assert.equal(limitedRegistry.list().length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('stream pipe filters subscriber types and closes on delivery commit failure', () => {
  const stream = new ExtensionApprovalAlarmStream({ now: () => 5 });
  stream.publish(input('alarm.enqueued', { approvalId: 'a1' }));
  stream.publish(input('alarm.failed', { approvalId: 'a1' }));
  stream.publish(input('alarm.delivered', { approvalId: 'a2' }));
  stream.publish(input('alarm.enqueued', { approvalId: 'a3' }));

  const writes: string[] = [];
  const delivered: number[] = [];
  let ended = 0;
  const fake = {
    writeHead(): void {},
    write(chunk: string): void {
      writes.push(chunk);
    },
    end(): void {
      ended += 1;
    },
    on(): void {},
  } as unknown as ExtensionApprovalAlarmStreamResponse;
  pipeExtensionApprovalAlarmStream(
    stream,
    {
      maxEvents: 2,
      timeoutMs: 1_000,
      heartbeatMs: 10_000,
      resumeFrom: 0,
      types: ['alarm.enqueued'],
      onDeliver: (event) => {
        delivered.push(event.seq);
      },
    },
    fake,
  );
  assert.deepEqual(delivered, [1, 4]);
  assert.equal(writes.length, 3);
  assert.match(writes[0]!, /^id: 1\nevent: alarm\ndata: /);
  assert.match(writes[1]!, /^id: 4\nevent: alarm\ndata: /);
  assert.equal(writes[2], 'event: closed\ndata: {"reason":"max_events"}\n\n');
  assert.equal(ended, 1);
  assert.equal(stream.subscriberCount, 0);

  const live = new ExtensionApprovalAlarmStream({ now: () => 5 });
  const liveWrites: string[] = [];
  let liveEnded = 0;
  const liveFake = {
    writeHead(): void {},
    write(chunk: string): void {
      liveWrites.push(chunk);
    },
    end(): void {
      liveEnded += 1;
    },
    on(): void {},
  } as unknown as ExtensionApprovalAlarmStreamResponse;
  pipeExtensionApprovalAlarmStream(
    live,
    {
      maxEvents: 1,
      timeoutMs: 1_000,
      heartbeatMs: 10_000,
      resumeFrom: 0,
      types: ['alarm.failed'],
    },
    liveFake,
  );
  live.publish(input('alarm.enqueued'));
  assert.equal(liveWrites.length, 0);
  assert.equal(liveEnded, 0);
  live.publish(input('alarm.failed'));
  assert.equal(liveWrites.length, 2);
  assert.match(liveWrites[0]!, /^id: 2\nevent: alarm\ndata: /);
  assert.equal(liveWrites[1], 'event: closed\ndata: {"reason":"max_events"}\n\n');
  assert.equal(liveEnded, 1);

  const failing = new ExtensionApprovalAlarmStream({ now: () => 5 });
  failing.publish(input('alarm.failed'));
  failing.publish(input('alarm.failed'));
  const failWrites: string[] = [];
  const failEnded: number[] = [];
  const failFake = {
    writeHead(): void {},
    write(chunk: string): void {
      failWrites.push(chunk);
    },
    end(): void {
      failEnded.push(1);
    },
    on(): void {},
  } as unknown as ExtensionApprovalAlarmStreamResponse;
  pipeExtensionApprovalAlarmStream(
    failing,
    {
      maxEvents: 10,
      timeoutMs: 1_000,
      heartbeatMs: 10_000,
      resumeFrom: 0,
      types: ['alarm.failed'],
      onDeliver: () => {
        throw new Error('commit failed');
      },
    },
    failFake,
  );
  assert.equal(failWrites.length, 2);
  assert.match(failWrites[0]!, /^id: 1\nevent: alarm\ndata: /);
  assert.equal(failWrites[1], 'event: closed\ndata: {"reason":"commit_failed"}\n\n');
  assert.equal(failEnded.length, 1);
  assert.equal(failing.subscriberCount, 0);
});

test('HTTP subscriber routes expose durable cursors, quotas and named SSE streams', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-subscribers-http-'));
  const journalPath = join(root, EXTENSION_APPROVAL_ALARM_JOURNAL_FILE);
  const seed = new ExtensionApprovalAlarmStream({ journalFile: journalPath });
  seed.publish(input('alarm.enqueued', { approvalId: 'a1' }));
  seed.publish(input('alarm.failed', { approvalId: 'a1' }));
  seed.publish(input('alarm.delivered', { approvalId: 'a2' }));
  seed.publish(input('alarm.enqueued', { approvalId: 'a3' }));
  seed.dispose();
  const server = createNovaServer(
    parseUserConfig({
      dataDir: root,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
    { extensionLifecycle: surfaceSettings(root) },
  );
  const listening = await server.listen();
  const base = `http://${listening.host}:${listening.port}`;
  const prefix = '/control/extensions/lifecycle/approvals/alarms';
  try {
    const emptyList = await callJson(base, 'GET', `${prefix}/subscribers`);
    assert.equal(emptyList.status, 200);
    assert.deepEqual(emptyList.body['results'], { subscribers: [] });

    const declared = await callJson(
      base,
      'PUT',
      `${prefix}/subscribers/tenant-a/dash`,
      { types: ['alarm.enqueued', 'alarm.failed'], cursor: 0 },
    );
    assert.equal(declared.status, 200, declared.text);
    const subscriber = (declared.body['results'] as { subscriber: ExtensionApprovalAlarmSubscriberRecord })
      .subscriber;
    assert.equal(subscriber.tenant, 'tenant-a');
    assert.equal(subscriber.name, 'dash');
    assert.equal(subscriber.cursor, 0);
    assert.deepEqual(subscriber.types, ['alarm.enqueued', 'alarm.failed']);
    assert.equal(statSync(join(root, EXTENSION_ALARM_SUBSCRIBERS_FILE)).mode & 0o777, 0o600);

    const list = await callJson(base, 'GET', `${prefix}/subscribers?tenant=tenant-a`);
    assert.equal(list.status, 200);
    assert.equal((list.body['results'] as { subscribers: unknown[] }).subscribers.length, 1);
    const otherTenant = await callJson(base, 'GET', `${prefix}/subscribers?tenant=tenant-b`);
    assert.deepEqual(otherTenant.body['results'], { subscribers: [] });
    const badListQuery = await callJson(base, 'GET', `${prefix}/subscribers?extra=1`);
    assert.equal(badListQuery.status, 400);
    assert.equal(badListQuery.body['code'], 'E_VALIDATION_FAILED');
    const badTenantList = await callJson(base, 'GET', `${prefix}/subscribers?tenant=BAD`);
    assert.equal(badTenantList.status, 400);
    assert.equal(badTenantList.body['code'], 'E_VALIDATION_FAILED');

    const conflict = await callJson(
      base,
      'PUT',
      `${prefix}/subscribers/tenant-a/dash`,
      { cursor: 1 },
    );
    assert.equal(conflict.status, 400);
    assert.equal(conflict.body['code'], 'E_VALIDATION_FAILED');
    const badBody = await callJson(
      base,
      'PUT',
      `${prefix}/subscribers/tenant-a/other`,
      { extra: 1 },
    );
    assert.equal(badBody.status, 400);
    assert.equal(badBody.body['code'], 'E_VALIDATION_FAILED');
    const badPathTenant = await callJson(
      base,
      'PUT',
      `${prefix}/subscribers/BAD/dash`,
      {},
    );
    assert.equal(badPathTenant.status, 400);
    assert.equal(badPathTenant.body['code'], 'E_VALIDATION_FAILED');

    const page = await callJson(
      base,
      'GET',
      `${prefix}/subscribers/tenant-a/dash/events?limit=1`,
    );
    assert.equal(page.status, 200, page.text);
    const pageBody = page.body['results'] as {
      events: ExtensionApprovalAlarmEvent[];
      count: number;
      cursor: number;
      nextAfter: number;
      earliestSeq: number;
      latestSeq: number;
      pending: number;
      more: boolean;
      subscriber: ExtensionApprovalAlarmSubscriberRecord;
    };
    assert.deepEqual(
      pageBody.events.map((event) => event.seq),
      [1],
    );
    assert.equal(pageBody.count, 1);
    assert.equal(pageBody.cursor, 0);
    assert.equal(pageBody.nextAfter, 1);
    assert.equal(pageBody.earliestSeq, 1);
    assert.equal(pageBody.latestSeq, 4);
    assert.equal(pageBody.pending, 3);
    assert.equal(pageBody.more, true);
    assert.equal(pageBody.subscriber.cursor, 0);

    const defaultLimit = await callJson(
      base,
      'GET',
      `${prefix}/subscribers/tenant-a/dash/events`,
    );
    assert.equal(defaultLimit.status, 200);
    assert.deepEqual(
      (defaultLimit.body['results'] as { events: ExtensionApprovalAlarmEvent[] }).events.map(
        (event) => event.seq,
      ),
      [1, 2, 4],
    );
    for (const query of ['limit=0', 'limit=1001', 'limit=abc', 'limit=1.5', 'extra=1']) {
      const refused = await callJson(
        base,
        'GET',
        `${prefix}/subscribers/tenant-a/dash/events?${query}`,
      );
      assert.equal(refused.status, 400, query);
      assert.equal(refused.body['code'], 'E_VALIDATION_FAILED', query);
    }
    const missingEvents = await callJson(
      base,
      'GET',
      `${prefix}/subscribers/tenant-a/missing/events`,
    );
    assert.equal(missingEvents.status, 404);
    assert.equal(missingEvents.body['code'], 'E_NOT_FOUND');
    const missingQuery = await callJson(
      base,
      'GET',
      `${prefix}/subscribers/tenant-a/dash/events?extra=1`,
    );
    assert.equal(missingQuery.status, 400);

    // Named SSE streams resume from the durable cursor and acknowledge frames.
    const sseResponse = await fetch(
      `${base}${prefix}/stream?tenant=tenant-a&subscriber=dash&maxEvents=2&timeoutMs=5000&heartbeatMs=1000`,
    );
    const sseFrames = await readSse(sseResponse);
    assert.deepEqual(
      sseFrames.map((frame) => ({ id: frame.id, event: frame.event })),
      [
        { id: '1', event: 'alarm' },
        { id: '2', event: 'alarm' },
        { id: null, event: 'closed' },
      ],
    );
    assert.deepEqual(JSON.parse(sseFrames[2]!.data!), { reason: 'max_events' });
    const afterStream = await callJson(base, 'GET', `${prefix}/subscribers/tenant-a/dash/events`);
    assert.equal(afterStream.status, 200);
    assert.equal(
      (afterStream.body['results'] as { subscriber: ExtensionApprovalAlarmSubscriberRecord })
        .subscriber.cursor,
      2,
    );

    // An external writer appends a new event; the next SSE connection replays it.
    const external = new ExtensionApprovalAlarmStream({ journalFile: journalPath });
    external.publish(input('alarm.failed', { approvalId: 'a4' }));
    external.dispose();
    const liveResponse = await fetch(
      `${base}${prefix}/stream?tenant=tenant-a&subscriber=dash&maxEvents=2&timeoutMs=5000&heartbeatMs=1000`,
    );
    const liveFrames = await readSse(liveResponse);
    assert.deepEqual(
      liveFrames.map((frame) => ({ id: frame.id, event: frame.event })),
      [
        { id: '4', event: 'alarm' },
        { id: '5', event: 'alarm' },
        { id: null, event: 'closed' },
      ],
    );
    const afterLive = await callJson(base, 'GET', `${prefix}/subscribers/tenant-a/dash/events`);
    assert.equal(
      (afterLive.body['results'] as { subscriber: ExtensionApprovalAlarmSubscriberRecord })
        .subscriber.cursor,
      5,
    );

    // Last-Event-ID overrides the stored cursor; already acknowledged frames
    // below the stored cursor are delivered without moving it backwards.
    const headerResponse = await fetch(
      `${base}${prefix}/stream?tenant=tenant-a&subscriber=dash&maxEvents=2&timeoutMs=5000&heartbeatMs=1000`,
      { headers: { 'last-event-id': '0' } },
    );
    const headerFrames = await readSse(headerResponse);
    assert.deepEqual(
      headerFrames.map((frame) => frame.id),
      ['1', '2', null],
    );
    const stillFive = await callJson(base, 'GET', `${prefix}/subscribers/tenant-a/dash/events`);
    assert.equal(
      (stillFive.body['results'] as { subscriber: ExtensionApprovalAlarmSubscriberRecord })
        .subscriber.cursor,
      5,
    );

    // A filtered subscriber receives no frames and times out without moving.
    const filteredDeclared = await callJson(
      base,
      'PUT',
      `${prefix}/subscribers/tenant-a/filtered`,
      { types: ['alarm.delivered'], cursor: 0 },
    );
    assert.equal(filteredDeclared.status, 200);
    const timeoutResponse = await fetch(
      `${base}${prefix}/stream?tenant=tenant-a&subscriber=filtered&maxEvents=5&timeoutMs=120&heartbeatMs=60`,
      { headers: { 'last-event-id': '3' } },
    );
    const timeoutFrames = await readSse(timeoutResponse);
    assert.equal(
      timeoutFrames.some((frame) => frame.event === 'alarm'),
      false,
    );
    assert.deepEqual(JSON.parse(timeoutFrames.at(-1)!.data!), { reason: 'timeout' });

    const idempotentAck = await callJson(
      base,
      'POST',
      `${prefix}/subscribers/tenant-a/dash/ack`,
      { cursor: 5 },
    );
    assert.equal(idempotentAck.status, 200, idempotentAck.text);
    assert.equal(
      (idempotentAck.body['results'] as { subscriber: ExtensionApprovalAlarmSubscriberRecord })
        .subscriber.cursor,
      5,
    );
    const backwards = await callJson(
      base,
      'POST',
      `${prefix}/subscribers/tenant-a/dash/ack`,
      { cursor: 1 },
    );
    assert.equal(backwards.status, 400);
    assert.equal(backwards.body['code'], 'E_VALIDATION_FAILED');
    const ahead = await callJson(
      base,
      'POST',
      `${prefix}/subscribers/tenant-a/dash/ack`,
      { cursor: 99 },
    );
    assert.equal(ahead.status, 400);
    assert.equal(ahead.body['code'], 'E_VALIDATION_FAILED');
    const malformedAck = await callJson(
      base,
      'POST',
      `${prefix}/subscribers/tenant-a/dash/ack`,
    );
    assert.equal(malformedAck.status, 400);
    assert.equal(malformedAck.body['code'], 'E_VALIDATION_FAILED');
    const unknownAck = await callJson(
      base,
      'POST',
      `${prefix}/subscribers/tenant-a/missing/ack`,
      { cursor: 1 },
    );
    assert.equal(unknownAck.status, 404);
    assert.equal(unknownAck.body['code'], 'E_NOT_FOUND');

    const tenantBQuota = await callJson(base, 'GET', `${prefix}/subscriber-quotas/tenant-b`);
    assert.equal(tenantBQuota.status, 200);
    assert.deepEqual(tenantBQuota.body['results'], {
      tenant: 'tenant-b',
      quota: {
        subscribers: DEFAULT_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT,
        eventsPerMinute: DEFAULT_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE,
      },
      usage: { subscribers: 0, eventsUsed: 0, windowResetAt: null },
    });
    const initialQuota = await callJson(base, 'GET', `${prefix}/subscriber-quotas/tenant-a`);
    assert.equal(initialQuota.status, 200);
    const initialQuotaBody = initialQuota.body['results'] as {
      tenant: string;
      quota: { subscribers: number; eventsPerMinute: number };
      usage: { subscribers: number; eventsUsed: number; windowResetAt: number | null };
    };
    assert.equal(initialQuotaBody.tenant, 'tenant-a');
    assert.deepEqual(initialQuotaBody.quota, {
      subscribers: DEFAULT_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT,
      eventsPerMinute: DEFAULT_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE,
    });
    assert.equal(initialQuotaBody.usage.subscribers, 2);
    assert.equal(initialQuotaBody.usage.eventsUsed, 5);
    assert.equal(typeof initialQuotaBody.usage.windowResetAt, 'number');
    const badQuota = await callJson(
      base,
      'PUT',
      `${prefix}/subscriber-quotas/tenant-a`,
      { subscribers: 0 },
    );
    assert.equal(badQuota.status, 400);
    assert.equal(badQuota.body['code'], 'E_VALIDATION_FAILED');
    const missingQuotaBody = await callJson(
      base,
      'PUT',
      `${prefix}/subscriber-quotas/tenant-a`,
      {},
    );
    assert.equal(missingQuotaBody.status, 400);
    assert.equal(missingQuotaBody.body['code'], 'E_VALIDATION_FAILED');

    const setQuota = await callJson(
      base,
      'PUT',
      `${prefix}/subscriber-quotas/tenant-a`,
      { subscribers: 2, eventsPerMinute: 5 },
    );
    assert.equal(setQuota.status, 200, setQuota.text);
    assert.deepEqual((setQuota.body['results'] as { quota: unknown }).quota, {
      subscribers: 2,
      eventsPerMinute: 5,
    });
    const overSubscriberQuota = await callJson(
      base,
      'PUT',
      `${prefix}/subscribers/tenant-a/second`,
      { cursor: 0 },
    );
    assert.equal(overSubscriberQuota.status, 429);
    assert.equal(overSubscriberQuota.body['code'], 'E_QUOTA_EXCEEDED');
    const overEventQuota = await callJson(
      base,
      'GET',
      `${prefix}/subscribers/tenant-a/filtered/events?limit=1`,
    );
    assert.equal(overEventQuota.status, 429);
    assert.equal(overEventQuota.body['code'], 'E_QUOTA_EXCEEDED');
    const raisedQuota = await callJson(
      base,
      'PUT',
      `${prefix}/subscriber-quotas/tenant-a`,
      { eventsPerMinute: 6 },
    );
    assert.equal(raisedQuota.status, 200, raisedQuota.text);
    assert.deepEqual((raisedQuota.body['results'] as { quota: unknown }).quota, {
      subscribers: 2,
      eventsPerMinute: 6,
    });
    const withinQuota = await callJson(
      base,
      'GET',
      `${prefix}/subscribers/tenant-a/filtered/events?limit=1`,
    );
    assert.equal(withinQuota.status, 200, withinQuota.text);
    assert.deepEqual(
      (withinQuota.body['results'] as { events: ExtensionApprovalAlarmEvent[] }).events.map(
        (event) => event.seq,
      ),
      [3],
    );
    const exhausted = await callJson(
      base,
      'GET',
      `${prefix}/subscribers/tenant-a/filtered/events?limit=1`,
    );
    assert.equal(exhausted.status, 429);
    assert.equal(exhausted.body['code'], 'E_QUOTA_EXCEEDED');
    const clearedQuota = await callJson(base, 'DELETE', `${prefix}/subscriber-quotas/tenant-a`);
    assert.equal(clearedQuota.status, 200);
    assert.deepEqual((clearedQuota.body['results'] as { quota: unknown }).quota, {
      subscribers: DEFAULT_EXTENSION_ALARM_SUBSCRIBER_LIMIT_PER_TENANT,
      eventsPerMinute: DEFAULT_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE,
    });
    const clearedAgain = await callJson(base, 'DELETE', `${prefix}/subscriber-quotas/tenant-a`);
    assert.equal(clearedAgain.status, 200);
    assert.deepEqual(clearedAgain.body['results'], clearedQuota.body['results']);

    // A subscriber declared without a body starts at the current stream head.
    const head = await callJson(base, 'PUT', `${prefix}/subscribers/tenant-b/head`);
    assert.equal(head.status, 200, head.text);
    const headRecord = (head.body['results'] as { subscriber: ExtensionApprovalAlarmSubscriberRecord })
      .subscriber;
    assert.equal(headRecord.cursor, 5);
    assert.equal(headRecord.types, null);

    for (const query of [
      'tenant=tenant-a',
      'subscriber=dash',
      'tenant=BAD&subscriber=dash',
      'tenant=tenant-a&subscriber=bad%2Fname',
    ]) {
      const refused = await fetch(`${base}${prefix}/stream?${query}`);
      const body = (await refused.json()) as Record<string, unknown>;
      assert.equal(refused.status, 400, query);
      assert.equal(body['code'], 'E_VALIDATION_FAILED', query);
    }
    const missingStream = await fetch(
      `${base}${prefix}/stream?tenant=tenant-a&subscriber=missing&timeoutMs=100&heartbeatMs=50`,
    );
    assert.equal(missingStream.status, 404);
    assert.equal(((await missingStream.json()) as Record<string, unknown>)['code'], 'E_NOT_FOUND');

    const removed = await callJson(base, 'DELETE', `${prefix}/subscribers/tenant-b/head`);
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.body['results'], { removed: true });
    const removedAgain = await callJson(base, 'DELETE', `${prefix}/subscribers/tenant-b/head`);
    assert.deepEqual(removedAgain.body['results'], { removed: false });
    const deleteQuery = await callJson(base, 'DELETE', `${prefix}/subscribers/tenant-b/head?extra=1`);
    assert.equal(deleteQuery.status, 400);
    const ackQuery = await callJson(
      base,
      'POST',
      `${prefix}/subscribers/tenant-a/dash/ack?extra=1`,
      { cursor: 5 },
    );
    assert.equal(ackQuery.status, 400);
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }

  // A subscriber cursor ahead of the stream is refused on reconnect.
  const aheadRoot = mkdtempSync(join(tmpdir(), 'novadb-alarm-subscribers-ahead-'));
  try {
    const aheadJournal = join(aheadRoot, EXTENSION_APPROVAL_ALARM_JOURNAL_FILE);
    const aheadSeed = new ExtensionApprovalAlarmStream({ journalFile: aheadJournal });
    aheadSeed.publish(input('alarm.enqueued'));
    aheadSeed.dispose();
    const aheadRegistry = new ExtensionApprovalAlarmSubscriberRegistry({
      file: join(aheadRoot, EXTENSION_ALARM_SUBSCRIBERS_FILE),
    });
    aheadRegistry.declare('tenant-a', 'ahead', { cursor: 9 }, 9);
    const aheadServer = createNovaServer(
      parseUserConfig({
        dataDir: aheadRoot,
        listen: { host: '127.0.0.1', port: 0 },
        storage: { fsync: false },
      }),
      { extensionLifecycle: surfaceSettings(aheadRoot) },
    );
    const aheadListening = await aheadServer.listen();
    const aheadBase = `http://${aheadListening.host}:${aheadListening.port}`;
    try {
      const refused = await fetch(
        `${aheadBase}${prefix}/stream?tenant=tenant-a&subscriber=ahead&timeoutMs=100&heartbeatMs=50`,
      );
      assert.equal(refused.status, 409);
      assert.equal(((await refused.json()) as Record<string, unknown>)['code'], 'E_RESUME_UNAVAILABLE');
    } finally {
      await aheadServer.close();
    }
  } finally {
    rmSync(aheadRoot, { recursive: true, force: true });
  }
});

test('server subscriber persistence toggles, lifecycle wiring and unavailable surface', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-subscribers-server-'));
  const settings = surfaceSettings(root);
  const surface = new ExtensionLifecycleSurface(settings, join(root, 'surface'), {
    approvalAlarmJournalFile: join(root, 'surface-alarms.jsonl'),
    approvalAlarmSubscriberFile: join(root, 'surface-subscribers.json'),
    approvalAlarmSubscriberQuota: { subscribers: 3, eventsPerMinute: 40 },
  });
  try {
    assert.deepEqual(surface.approvalAlarmSubscriberRegistry().defaultQuota, {
      subscribers: 3,
      eventsPerMinute: 40,
    });
    const record = surface.declareApprovalAlarmSubscriber('tenant-a', 'dash', { cursor: 0 });
    assert.equal(record.cursor, 0);
    assert.deepEqual(surface.approvalAlarmSubscribers('tenant-a'), [record]);
    assert.deepEqual(surface.approvalAlarmSubscriber('tenant-a', 'dash'), record);
    assert.deepEqual(surface.approvalAlarmSubscriber('tenant-a', 'other'), null);
    surface.approvalAlarmStream().publish(input('alarm.failed'));
    const page = surface.readApprovalAlarmSubscriber('tenant-a', 'dash', 5);
    assert.equal(page.count, 1);
    assert.equal(page.latestSeq, 1);
    const acked = surface.ackApprovalAlarmSubscriber('tenant-a', 'dash', { cursor: 1 });
    assert.equal(acked.cursor, 1);
    const leased = surface.claimApprovalAlarmSubscriberLease('tenant-a', 'dash', {
      owner: 'worker-a',
    });
    assert.equal(leased.lease.epoch, 1);
    assert.equal(leased.subscriber.leaseEpoch, 1);
    assert.throws(
      () => surface.ackApprovalAlarmSubscriber('tenant-a', 'dash', { cursor: 1 }),
      isCode('E_EXTENSION_ALARM_SUBSCRIBER_LEASE_HELD'),
    );
    assert.equal(
      surface.ackApprovalAlarmSubscriber('tenant-a', 'dash', { cursor: 1, epoch: 1 }).cursor,
      1,
    );
    const released = surface.releaseApprovalAlarmSubscriberLease('tenant-a', 'dash', 'worker-a');
    assert.equal(released.lease, null);
    assert.equal(released.leaseEpoch, 2);
    assert.deepEqual(
      {
        tenant: surface.approvalAlarmSubscriberQuota('tenant-a').tenant,
        quota: surface.approvalAlarmSubscriberQuota('tenant-a').quota,
      },
      { tenant: 'tenant-a', quota: { subscribers: 3, eventsPerMinute: 40 } },
    );
    assert.deepEqual(
      surface.setApprovalAlarmSubscriberQuota('tenant-a', { subscribers: 1 }).quota,
      { subscribers: 1, eventsPerMinute: 40 },
    );
    assert.deepEqual(
      surface.clearApprovalAlarmSubscriberQuota('tenant-a').quota,
      { subscribers: 3, eventsPerMinute: 40 },
    );
    assert.deepEqual(
      surface.removeApprovalAlarmSubscriber('tenant-a', 'dash'),
      { removed: true },
    );
  } finally {
    surface.close();
  }

  // The server persists subscribers by default and disables persistence on demand.
  const durableRoot = mkdtempSync(join(tmpdir(), 'novadb-alarm-subscribers-durable-'));
  try {
    const durableServer = createNovaServer(
      parseUserConfig({
        dataDir: durableRoot,
        listen: { host: '127.0.0.1', port: 0 },
        storage: { fsync: false },
      }),
      {
        extensionLifecycle: surfaceSettings(durableRoot),
        extensionAlarmSubscribers: { quota: { subscribers: 4 } },
      },
    );
    const durableListening = await durableServer.listen();
    try {
      const declared = await callJson(
        `http://${durableListening.host}:${durableListening.port}`,
        'PUT',
        '/control/extensions/lifecycle/approvals/alarms/subscribers/tenant-a/kept',
        {},
      );
      assert.equal(declared.status, 200, declared.text);
      const quota = await callJson(
        `http://${durableListening.host}:${durableListening.port}`,
        'GET',
        '/control/extensions/lifecycle/approvals/alarms/subscriber-quotas/tenant-a',
      );
      assert.deepEqual((quota.body['results'] as { quota: unknown }).quota, {
        subscribers: 4,
        eventsPerMinute: DEFAULT_EXTENSION_ALARM_SUBSCRIBER_EVENTS_PER_MINUTE,
      });
    } finally {
      await durableServer.close();
    }
    const persisted = new ExtensionApprovalAlarmSubscriberRegistry({
      file: join(durableRoot, EXTENSION_ALARM_SUBSCRIBERS_FILE),
    });
    assert.equal(persisted.get('tenant-a', 'kept')?.cursor, 0);
  } finally {
    rmSync(durableRoot, { recursive: true, force: true });
  }

  const memoryRoot = mkdtempSync(join(tmpdir(), 'novadb-alarm-subscribers-memory-'));
  try {
    const memoryServer = createNovaServer(
      parseUserConfig({
        dataDir: memoryRoot,
        listen: { host: '127.0.0.1', port: 0 },
        storage: { fsync: false },
      }),
      {
        extensionLifecycle: surfaceSettings(memoryRoot),
        extensionAlarmSubscribers: { enabled: false },
      },
    );
    const memoryListening = await memoryServer.listen();
    try {
      const declared = await callJson(
        `http://${memoryListening.host}:${memoryListening.port}`,
        'PUT',
        '/control/extensions/lifecycle/approvals/alarms/subscribers/tenant-a/ephemeral',
        { cursor: 0 },
      );
      assert.equal(declared.status, 200);
      assert.throws(
        () => statSync(join(memoryRoot, EXTENSION_ALARM_SUBSCRIBERS_FILE)),
      );
    } finally {
      await memoryServer.close();
    }
  } finally {
    rmSync(memoryRoot, { recursive: true, force: true });
  }

  const bareRoot = mkdtempSync(join(tmpdir(), 'novadb-alarm-subscribers-bare-'));
  try {
    const bareServer = createNovaServer(
      parseUserConfig({
        dataDir: bareRoot,
        listen: { host: '127.0.0.1', port: 0 },
        storage: { fsync: false },
      }),
    );
    const bareListening = await bareServer.listen();
    try {
      const base = `http://${bareListening.host}:${bareListening.port}`;
      for (const [method, path] of [
        ['GET', '/control/extensions/lifecycle/approvals/alarms/subscribers'],
        ['PUT', '/control/extensions/lifecycle/approvals/alarms/subscribers/tenant-a/dash'],
        ['GET', '/control/extensions/lifecycle/approvals/alarms/subscriber-quotas/tenant-a'],
      ] as const) {
        const response = await callJson(
          base,
          method,
          path,
          method === 'PUT' ? {} : undefined,
        );
        assert.equal(response.status, 503, `${method} ${path}`);
        assert.equal(response.body['code'], 'E_EXTENSION_LIFECYCLE_UNAVAILABLE');
      }
    } finally {
      await bareServer.close();
    }
  } finally {
    rmSync(bareRoot, { recursive: true, force: true });
  }
});

test('subscriber leases fence stale consumers and rolling windows release capacity batch by batch', () => {
  let clock = 1_000;
  const stream = seededStream(() => clock);
  const registry = new ExtensionApprovalAlarmSubscriberRegistry({
    now: () => clock,
    quota: { subscribers: 4, eventsPerMinute: 3 },
  });
  const declared = registry.declare('tenant-a', 'work', { cursor: 0 }, 4);
  assert.equal(declared.lease, null);
  assert.equal(declared.leaseEpoch, 0);

  // First claimant receives epoch 1 and renews without advancing it.
  const first = registry.claim('tenant-a', 'work', { owner: 'worker-a' });
  assert.deepEqual(first.lease, {
    owner: 'worker-a',
    expiresAt: 1_000 + DEFAULT_EXTENSION_ALARM_SUBSCRIBER_LEASE_TTL_MS,
    epoch: 1,
  });
  assert.deepEqual(first.subscriber.lease, {
    owner: 'worker-a',
    expiresAt: 1_000 + DEFAULT_EXTENSION_ALARM_SUBSCRIBER_LEASE_TTL_MS,
  });
  assert.equal(first.subscriber.leaseEpoch, 1);
  assert.equal(first.subscriber.updatedAt, declared.updatedAt);

  // Shorter renewal never shrinks the lease and the holder extends it explicitly.
  clock = 2_000;
  const shorter = registry.claim('tenant-a', 'work', { owner: 'worker-a', ttlMs: 10_000 });
  assert.equal(shorter.subscriber, first.subscriber);
  assert.deepEqual(shorter.lease, {
    owner: 'worker-a',
    expiresAt: 1_000 + DEFAULT_EXTENSION_ALARM_SUBSCRIBER_LEASE_TTL_MS,
    epoch: 1,
  });
  clock = 20_000;
  const extended = registry.claim('tenant-a', 'work', { owner: 'worker-a', ttlMs: 60_000 });
  assert.deepEqual(extended.lease, { owner: 'worker-a', expiresAt: 80_000, epoch: 1 });
  assert.equal(extended.subscriber.leaseEpoch, 1);
  assert.notEqual(extended.subscriber, first.subscriber);
  assert.equal(extended.subscriber.updatedAt, declared.updatedAt);

  // A competing owner is refused while the lease is live.
  clock = 22_000;
  assert.throws(
    () => registry.claim('tenant-a', 'work', { owner: 'worker-b' }),
    (error: unknown): boolean =>
      error instanceof NovaError &&
      error.code === 'E_EXTENSION_ALARM_SUBSCRIBER_LEASE_HELD' &&
      error.context?.['owner'] === 'worker-a' &&
      error.context?.['epoch'] === 1 &&
      error.context?.['expiresAt'] === 80_000,
  );

  // The holder must present its epoch to acknowledge.
  assert.throws(
    () => registry.ack('tenant-a', 'work', { cursor: 1 }, 4),
    isCode('E_EXTENSION_ALARM_SUBSCRIBER_LEASE_HELD'),
  );
  assert.throws(
    () => registry.ack('tenant-a', 'work', { cursor: 1, epoch: 0 }, 4),
    (error: unknown): boolean =>
      error instanceof NovaError &&
      error.code === 'E_EXTENSION_ALARM_SUBSCRIBER_LEASE_HELD' &&
      error.context?.['epoch'] === 0 &&
      error.context?.['current'] === 1,
  );
  const acked = registry.ack('tenant-a', 'work', { cursor: 1, epoch: 1 }, 4);
  assert.equal(acked.cursor, 1);
  assert.equal(acked.leaseEpoch, 1);

  // Only the holder may release; release fences the previous epoch.
  assert.throws(
    () => registry.release('tenant-a', 'work', 'worker-b'),
    isCode('E_EXTENSION_ALARM_SUBSCRIBER_LEASE_HELD'),
  );
  const released = registry.release('tenant-a', 'work', 'worker-a');
  assert.equal(released.lease, null);
  assert.equal(released.leaseEpoch, 2);
  assert.equal(registry.release('tenant-a', 'work', 'worker-a'), released);
  assert.throws(
    () => registry.ack('tenant-a', 'work', { cursor: 2, epoch: 1 }, 4),
    isCode('E_EXTENSION_ALARM_SUBSCRIBER_LEASE_HELD'),
  );
  assert.equal(registry.ack('tenant-a', 'work', { cursor: 2 }, 4).cursor, 2);

  // An expired lease does not keep the subscriber locked; takeover advances the epoch.
  clock = 30_000;
  const third = registry.claim('tenant-a', 'work', { owner: 'worker-c', ttlMs: 1_000 });
  assert.deepEqual(third.lease, { owner: 'worker-c', expiresAt: 31_000, epoch: 3 });
  clock = 31_000;
  const fourth = registry.claim('tenant-a', 'work', { owner: 'worker-b', ttlMs: 5_000 });
  assert.deepEqual(fourth.lease, { owner: 'worker-b', expiresAt: 36_000, epoch: 4 });
  assert.throws(
    () => registry.ack('tenant-a', 'work', { cursor: 3, epoch: 3 }, 4),
    isCode('E_EXTENSION_ALARM_SUBSCRIBER_LEASE_HELD'),
  );

  // A lapsed lease is only released by its owner; another owner sees it untouched.
  clock = 36_000;
  const untouched = registry.release('tenant-a', 'work', 'worker-c');
  assert.deepEqual(untouched.lease, { owner: 'worker-b', expiresAt: 36_000 });
  assert.equal(untouched.leaseEpoch, 4);
  const reclaimed = registry.release('tenant-a', 'work', 'worker-b');
  assert.equal(reclaimed.lease, null);
  assert.equal(reclaimed.leaseEpoch, 5);
  const fifth = registry.claim('tenant-a', 'work', { owner: 'worker-c' });
  assert.equal(fifth.lease.epoch, 6);

  // Rolling event quota: batches expire individually instead of on a fixed boundary.
  let roll = 10_000;
  const rollingStream = seededStream(() => roll);
  const rolling = new ExtensionApprovalAlarmSubscriberRegistry({ now: () => roll });
  rolling.setQuota('tenant-a', { eventsPerMinute: 3 });
  rolling.declare('tenant-a', 'roll', { cursor: 0 }, 4);

  const firstPage = rolling.read('tenant-a', 'roll', 2, rollingStream);
  assert.deepEqual(
    firstPage.events.map((event) => event.seq),
    [1, 2],
  );
  rolling.ack('tenant-a', 'roll', { cursor: 2 }, 4);
  assert.equal(rolling.quotaStatus('tenant-a').usage.eventsUsed, 2);
  assert.equal(
    rolling.quotaStatus('tenant-a').usage.windowResetAt,
    10_000 + EXTENSION_ALARM_SUBSCRIBER_QUOTA_WINDOW_MS,
  );

  roll = 40_000;
  const secondPage = rolling.read('tenant-a', 'roll', 1, rollingStream);
  assert.deepEqual(
    secondPage.events.map((event) => event.seq),
    [3],
  );
  rolling.ack('tenant-a', 'roll', { cursor: 3 }, 4);
  assert.equal(rolling.quotaStatus('tenant-a').usage.eventsUsed, 3);
  assert.equal(
    rolling.quotaStatus('tenant-a').usage.windowResetAt,
    10_000 + EXTENSION_ALARM_SUBSCRIBER_QUOTA_WINDOW_MS,
  );

  // Exhausted: the oldest batch lapses in thirty seconds, so that is the wait.
  roll = 40_500;
  assert.throws(
    () => rolling.read('tenant-a', 'roll', 1, rollingStream),
    (error: unknown): boolean =>
      error instanceof NovaError &&
      error.code === 'E_QUOTA_EXCEEDED' &&
      error.context?.['scope'] === 'extensionAlarmSubscriberEvents' &&
      error.context?.['limit'] === 3 &&
      error.context?.['used'] === 3 &&
      error.context?.['retryAfterSeconds'] === 30,
  );
  assert.equal(rolling.quotaStatus('tenant-a').usage.eventsUsed, 3);
  roll = 69_999;
  assert.throws(
    () => rolling.read('tenant-a', 'roll', 1, rollingStream),
    (error: unknown): boolean =>
      error instanceof NovaError &&
      error.code === 'E_QUOTA_EXCEEDED' &&
      error.context?.['retryAfterSeconds'] === 1,
  );

  // The first batch expired while the second is still charged.
  roll = 70_000;
  assert.equal(rolling.quotaStatus('tenant-a').usage.eventsUsed, 1);
  assert.equal(
    rolling.quotaStatus('tenant-a').usage.windowResetAt,
    40_000 + EXTENSION_ALARM_SUBSCRIBER_QUOTA_WINDOW_MS,
  );
  const thirdPage = rolling.read('tenant-a', 'roll', 1, rollingStream);
  assert.deepEqual(
    thirdPage.events.map((event) => event.seq),
    [4],
  );
  assert.equal(rolling.quotaStatus('tenant-a').usage.eventsUsed, 2);
  // A repeated read at the same instant merges into the same batch.
  const repeated = rolling.read('tenant-a', 'roll', 1, rollingStream);
  assert.deepEqual(
    repeated.events.map((event) => event.seq),
    [4],
  );
  assert.equal(rolling.quotaStatus('tenant-a').usage.eventsUsed, 3);
  assert.throws(
    () => rolling.read('tenant-a', 'roll', 1, rollingStream),
    (error: unknown): boolean =>
      error instanceof NovaError &&
      error.code === 'E_QUOTA_EXCEEDED' &&
      error.context?.['retryAfterSeconds'] === 30,
  );

  roll = 99_999;
  assert.throws(
    () => rolling.read('tenant-a', 'roll', 1, rollingStream),
    (error: unknown): boolean =>
      error instanceof NovaError &&
      error.code === 'E_QUOTA_EXCEEDED' &&
      error.context?.['retryAfterSeconds'] === 1,
  );
  roll = 100_000;
  assert.equal(rolling.quotaStatus('tenant-a').usage.eventsUsed, 2);
  assert.equal(
    rolling.quotaStatus('tenant-a').usage.windowResetAt,
    70_000 + EXTENSION_ALARM_SUBSCRIBER_QUOTA_WINDOW_MS,
  );
  const fourthPage = rolling.read('tenant-a', 'roll', 1, rollingStream);
  assert.deepEqual(
    fourthPage.events.map((event) => event.seq),
    [4],
  );
  assert.equal(rolling.quotaStatus('tenant-a').usage.eventsUsed, 3);

  // Pruning keeps batches that are still inside the window.
  roll = 135_000;
  const trimmed = rolling.setQuota('tenant-a', { eventsPerMinute: 5 });
  assert.equal(trimmed.usage.eventsUsed, 1);
  assert.equal(
    trimmed.usage.windowResetAt,
    100_000 + EXTENSION_ALARM_SUBSCRIBER_QUOTA_WINDOW_MS,
  );

  // Setting a quota prunes stale batches; a page larger than the quota can never pass.
  roll = 200_000;
  const pruned = rolling.setQuota('tenant-a', { subscribers: 8, eventsPerMinute: 2 });
  assert.equal(pruned.usage.eventsUsed, 0);
  assert.equal(pruned.usage.windowResetAt, null);
  rolling.declare('tenant-a', 'big', { cursor: 0 }, 4);
  assert.throws(
    () => rolling.read('tenant-a', 'big', 5, rollingStream),
    (error: unknown): boolean =>
      error instanceof NovaError &&
      error.code === 'E_QUOTA_EXCEEDED' &&
      error.context?.['used'] === 0 &&
      error.context?.['retryAfterSeconds'] === 60,
  );
  assert.equal(rolling.quotaStatus('tenant-a').usage.eventsUsed, 0);
  const cleared = rolling.clearQuota('tenant-a');
  assert.equal(cleared.usage.eventsUsed, 0);
  assert.equal(cleared.usage.windowResetAt, null);
});

test('competing processes race for one subscriber lease and only one wins', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-subscribers-lease-processes-'));
  const modulePath = fileURLToPath(
    new URL('../src/http/extension-alarm-subscribers.ts', import.meta.url),
  );
  const runClaim = (
    file: string,
    owner: string,
  ): Promise<{ code: number; stdout: string; stderr: string }> => {
    const script = [
      `const { ExtensionApprovalAlarmSubscriberRegistry } = await import(${JSON.stringify(modulePath)});`,
      `const registry = new ExtensionApprovalAlarmSubscriberRegistry({ file: ${JSON.stringify(file)} });`,
      'try {',
      `  const claimed = registry.claim('tenant-a', 'shared', { owner: ${JSON.stringify(owner)} });`,
      '  process.stdout.write(JSON.stringify({ ok: true, epoch: claimed.lease.epoch, owner: claimed.lease.owner }));',
      '} catch (error) {',
      '  process.stdout.write(JSON.stringify({ ok: false, code: error?.code ?? "E_UNKNOWN" }));',
      '}',
    ].join('\n');
    return new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--conditions=development', '--input-type=module', '-e', script],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.on('error', reject);
      child.on('close', (code) => {
        resolve({ code: code ?? 1, stdout, stderr });
      });
    });
  };
  try {
    const shared = join(root, 'lease.json');
    const seeded = new ExtensionApprovalAlarmSubscriberRegistry({ file: shared });
    seeded.declare('tenant-a', 'shared', { cursor: 0 }, 1);

    const outcomes = await Promise.all([
      runClaim(shared, 'worker-1'),
      runClaim(shared, 'worker-2'),
      runClaim(shared, 'worker-3'),
    ]);
    const parsed = outcomes.map((outcome) => {
      assert.equal(outcome.code, 0, outcome.stderr);
      return JSON.parse(outcome.stdout) as {
        ok: boolean;
        code?: string;
        epoch?: number;
        owner?: string;
      };
    });
    const winners = parsed.filter((entry) => entry.ok);
    assert.equal(winners.length, 1);
    assert.equal(winners[0]?.epoch, 1);
    const losers = parsed.filter((entry) => !entry.ok);
    assert.equal(losers.length, 2);
    for (const loser of losers) {
      assert.equal(loser.code, 'E_EXTENSION_ALARM_SUBSCRIBER_LEASE_HELD');
    }

    const registry = new ExtensionApprovalAlarmSubscriberRegistry({ file: shared });
    const record = registry.get('tenant-a', 'shared');
    assert.equal(record?.leaseEpoch, 1);
    assert.equal(record?.lease?.owner, winners[0]?.owner);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('HTTP lease routes fence competing consumers and named SSE accepts a bound epoch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-subscribers-lease-http-'));
  const journalPath = join(root, EXTENSION_APPROVAL_ALARM_JOURNAL_FILE);
  const seed = new ExtensionApprovalAlarmStream({ journalFile: journalPath });
  seed.publish(input('alarm.enqueued', { approvalId: 'a1' }));
  seed.publish(input('alarm.failed', { approvalId: 'a1' }));
  seed.publish(input('alarm.delivered', { approvalId: 'a2' }));
  seed.dispose();
  const server = createNovaServer(
    parseUserConfig({
      dataDir: root,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
    { extensionLifecycle: surfaceSettings(root) },
  );
  const listening = await server.listen();
  const base = `http://${listening.host}:${listening.port}`;
  const prefix = '/control/extensions/lifecycle/approvals/alarms';
  try {
    const declared = await callJson(base, 'PUT', `${prefix}/subscribers/tenant-a/lease-dash`, {
      cursor: 0,
    });
    assert.equal(declared.status, 200, declared.text);

    const claim = await callJson(
      base,
      'POST',
      `${prefix}/subscribers/tenant-a/lease-dash/lease`,
      { owner: 'worker-a' },
    );
    assert.equal(claim.status, 200, claim.text);
    const claimed = claim.body['results'] as {
      subscriber: ExtensionApprovalAlarmSubscriberRecord;
      lease: { owner: string; expiresAt: number; epoch: number };
    };
    assert.equal(claimed.lease.owner, 'worker-a');
    assert.equal(claimed.lease.epoch, 1);
    assert.equal(claimed.subscriber.leaseEpoch, 1);
    assert.equal(typeof claimed.lease.expiresAt, 'number');

    for (const body of [
      {},
      { owner: '' },
      { owner: 'worker-a', ttlMs: 10 },
      { owner: 'worker-a', extra: 1 },
    ]) {
      const bad = await callJson(
        base,
        'POST',
        `${prefix}/subscribers/tenant-a/lease-dash/lease`,
        body,
      );
      assert.equal(bad.status, 400, JSON.stringify(body));
      assert.equal(bad.body['code'], 'E_VALIDATION_FAILED');
    }
    const missing = await callJson(
      base,
      'POST',
      `${prefix}/subscribers/tenant-a/missing/lease`,
      { owner: 'worker-a' },
    );
    assert.equal(missing.status, 404);
    const withQuery = await callJson(
      base,
      'POST',
      `${prefix}/subscribers/tenant-a/lease-dash/lease?extra=1`,
      { owner: 'worker-a' },
    );
    assert.equal(withQuery.status, 400);

    const competing = await callJson(
      base,
      'POST',
      `${prefix}/subscribers/tenant-a/lease-dash/lease`,
      { owner: 'worker-b' },
    );
    assert.equal(competing.status, 409, competing.text);
    assert.equal(competing.body['code'], 'E_EXTENSION_ALARM_SUBSCRIBER_LEASE_HELD');

    const noEpoch = await callJson(
      base,
      'POST',
      `${prefix}/subscribers/tenant-a/lease-dash/ack`,
      { cursor: 1 },
    );
    assert.equal(noEpoch.status, 409);
    assert.equal(noEpoch.body['code'], 'E_EXTENSION_ALARM_SUBSCRIBER_LEASE_HELD');
    const wrongEpoch = await callJson(
      base,
      'POST',
      `${prefix}/subscribers/tenant-a/lease-dash/ack`,
      { cursor: 1, epoch: 0 },
    );
    assert.equal(wrongEpoch.status, 409);
    const acked = await callJson(
      base,
      'POST',
      `${prefix}/subscribers/tenant-a/lease-dash/ack`,
      { cursor: 1, epoch: 1 },
    );
    assert.equal(acked.status, 200, acked.text);
    assert.equal(
      (acked.body['results'] as { subscriber: ExtensionApprovalAlarmSubscriberRecord }).subscriber
        .cursor,
      1,
    );

    const renewed = await callJson(
      base,
      'POST',
      `${prefix}/subscribers/tenant-a/lease-dash/lease`,
      { owner: 'worker-a', ttlMs: 600_000 },
    );
    assert.equal(renewed.status, 200, renewed.text);
    assert.equal((renewed.body['results'] as { lease: { epoch: number } }).lease.epoch, 1);

    // A named SSE without the lease epoch writes a frame, fails to commit and closes.
    const deniedResponse = await fetch(
      `${base}${prefix}/stream?tenant=tenant-a&subscriber=lease-dash&maxEvents=5&timeoutMs=5000&heartbeatMs=1000`,
    );
    const deniedFrames = await readSse(deniedResponse);
    assert.deepEqual(
      deniedFrames.map((frame) => frame.event),
      ['alarm', 'closed'],
    );
    assert.deepEqual(JSON.parse(deniedFrames[1]!.data!), { reason: 'commit_failed' });

    // Binding the lease epoch lets the named SSE resume and advance the cursor.
    const boundResponse = await fetch(
      `${base}${prefix}/stream?tenant=tenant-a&subscriber=lease-dash&epoch=1&maxEvents=2&timeoutMs=5000&heartbeatMs=1000`,
    );
    const boundFrames = await readSse(boundResponse);
    assert.deepEqual(
      boundFrames.map((frame) => ({ id: frame.id, event: frame.event })),
      [
        { id: '2', event: 'alarm' },
        { id: '3', event: 'alarm' },
        { id: null, event: 'closed' },
      ],
    );
    assert.deepEqual(JSON.parse(boundFrames[2]!.data!), { reason: 'max_events' });
    const afterStream = await callJson(
      base,
      'GET',
      `${prefix}/subscribers/tenant-a/lease-dash/events`,
    );
    assert.equal(
      (afterStream.body['results'] as { subscriber: ExtensionApprovalAlarmSubscriberRecord })
        .subscriber.cursor,
      3,
    );

    const strayEpoch = await callJson(base, 'GET', `${prefix}/stream?epoch=1`);
    assert.equal(strayEpoch.status, 400);
    const badEpoch = await callJson(
      base,
      'GET',
      `${prefix}/stream?tenant=tenant-a&subscriber=lease-dash&epoch=abc`,
    );
    assert.equal(badEpoch.status, 400);

    // Lease release requires the holder and fences the old epoch.
    const missingOwner = await callJson(
      base,
      'DELETE',
      `${prefix}/subscribers/tenant-a/lease-dash/lease`,
    );
    assert.equal(missingOwner.status, 400);
    const badOwner = await callJson(
      base,
      'DELETE',
      `${prefix}/subscribers/tenant-a/lease-dash/lease?owner=%20x`,
    );
    assert.equal(badOwner.status, 400);
    const wrongOwner = await callJson(
      base,
      'DELETE',
      `${prefix}/subscribers/tenant-a/lease-dash/lease?owner=worker-b`,
    );
    assert.equal(wrongOwner.status, 409);
    const extraQuery = await callJson(
      base,
      'DELETE',
      `${prefix}/subscribers/tenant-a/lease-dash/lease?owner=worker-a&extra=1`,
    );
    assert.equal(extraQuery.status, 400);
    const released = await callJson(
      base,
      'DELETE',
      `${prefix}/subscribers/tenant-a/lease-dash/lease?owner=worker-a`,
    );
    assert.equal(released.status, 200, released.text);
    const releasedSubscriber = (
      released.body['results'] as { subscriber: ExtensionApprovalAlarmSubscriberRecord }
    ).subscriber;
    assert.equal(releasedSubscriber.lease, null);
    assert.equal(releasedSubscriber.leaseEpoch, 2);
    const releasedAgain = await callJson(
      base,
      'DELETE',
      `${prefix}/subscribers/tenant-a/lease-dash/lease?owner=worker-a`,
    );
    assert.equal(releasedAgain.status, 200);
    assert.equal(
      (releasedAgain.body['results'] as { subscriber: ExtensionApprovalAlarmSubscriberRecord })
        .subscriber.leaseEpoch,
      2,
    );
    const staleEpoch = await callJson(
      base,
      'POST',
      `${prefix}/subscribers/tenant-a/lease-dash/ack`,
      { cursor: 3, epoch: 1 },
    );
    assert.equal(staleEpoch.status, 409);
    const unleasedAck = await callJson(
      base,
      'POST',
      `${prefix}/subscribers/tenant-a/lease-dash/ack`,
      { cursor: 3 },
    );
    assert.equal(unleasedAck.status, 200, unleasedAck.text);
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

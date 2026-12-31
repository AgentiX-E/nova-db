import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVERS,
  type WorkbenchOverviewAlertNotification,
} from '@agentix-e/novadb-extension-workbench';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  WORKBENCH_OVERVIEW_ALERT_RECEIVERS_FILE,
  WORKBENCH_OVERVIEW_ALERT_RECEIVERS_SCHEMA,
  WorkbenchOverviewAlertReceiverStore,
} from '../src/http/workbench-overview-alert-receivers.ts';
import {
  WorkbenchOverviewAlertOutbox,
  parseWorkbenchOverviewAlertNotifyOptions,
  parseWorkbenchOverviewAlertReceiver,
  type WorkbenchOverviewAlertReceiver,
} from '../src/http/workbench-overview-alert-outbox.ts';

const NOTIFICATION: WorkbenchOverviewAlertNotification = {
  event: 'firing',
  ruleId: 'errors',
  metric: 'queries.errors',
  comparator: 'gt',
  threshold: 5,
  severity: 'warning',
  value: 6,
  at: 100,
  firing: true,
};

function baseline(): readonly WorkbenchOverviewAlertReceiver[] {
  return parseWorkbenchOverviewAlertNotifyOptions({
    receivers: [
      {
        name: 'default',
        url: 'https://hooks.example.test/notify',
        token: 'bearer-secret',
        secret: 'hmac-secret',
        maxAttempts: 2,
        baseDelayMs: 50,
        retryJitterMs: 10,
        repeatIntervalMs: 60000,
      },
      { name: 'ops', url: 'http://127.0.0.1:9/alerts', format: 'slack', timeoutMs: 900 },
    ],
  }).receivers;
}

function isBadInput(error: unknown): boolean {
  return error instanceof NovaError && error.code === 'E_VIEW_BAD_INPUT' && error.status === 422;
}

function isPersistFailed(error: unknown): boolean {
  return (
    error instanceof NovaError &&
    error.code === 'E_WORKBENCH_STATE_PERSIST_FAILED' &&
    error.status === 500
  );
}

test('parseWorkbenchOverviewAlertReceiver validates receiver bodies and applies defaults', () => {
  const receiver = parseWorkbenchOverviewAlertReceiver(
    { name: 'ops', url: 'https://hooks.example.test/a' },
    'body',
  );
  assert.equal(Object.isFrozen(receiver), true);
  assert.deepEqual(receiver, {
    name: 'ops',
    url: 'https://hooks.example.test/a',
    token: null,
    secret: null,
    email: null,
    timeoutMs: 5000,
    maxAttempts: 5,
    baseDelayMs: 1000,
    retryJitterMs: 0,
    format: 'json',
    repeatIntervalMs: 0,
  });

  const rejected: unknown[] = [
    null,
    [],
    'ops',
    { name: 'ops', url: 'https://hooks.example.test/a', unknown: 1 },
    { name: 'OPS', url: 'https://hooks.example.test/a' },
    { name: 'ops', url: 'ftp://hooks.example.test/a' },
    { name: 'ops', url: 'https://user:pass@hooks.example.test/a' },
    { name: 'ops', url: 'https://hooks.example.test/a', token: '' },
    { name: 'ops', url: 'https://hooks.example.test/a', secret: 'a b' },
    { name: 'ops', url: 'https://hooks.example.test/a', timeoutMs: 0 },
    { name: 'ops', url: 'https://hooks.example.test/a', maxAttempts: 11 },
    { name: 'ops', url: 'https://hooks.example.test/a', baseDelayMs: 1 },
    { name: 'ops', url: 'https://hooks.example.test/a', retryJitterMs: -1 },
    { name: 'ops', url: 'https://hooks.example.test/a', format: 'email' },
    { name: 'ops', url: 'https://hooks.example.test/a', repeatIntervalMs: -1 },
  ];
  for (const value of rejected) {
    assert.throws(
      () => parseWorkbenchOverviewAlertReceiver(value, 'body'),
      (error: unknown) => error instanceof ConfigError && error.path.startsWith('body'),
      JSON.stringify(value),
    );
  }
});

test('WorkbenchOverviewAlertReceiverStore serves baselines and mutates receivers in memory', () => {
  const store = new WorkbenchOverviewAlertReceiverStore({ baselines: baseline() });
  assert.equal(Object.isFrozen(store.list()), true);
  assert.deepEqual(
    store.list().map((receiver) => receiver.name),
    ['default', 'ops'],
  );

  const created = store.create({
    name: 'pager',
    url: 'https://pager.example.test/hook',
    format: 'slack',
  });
  assert.equal(created.name, 'pager');
  assert.equal(created.format, 'slack');
  assert.deepEqual(
    store.list().map((receiver) => receiver.name),
    ['default', 'ops', 'pager'],
  );

  assert.throws(
    () => store.create({ name: 'pager', url: 'https://pager.example.test/other' }),
    (error: unknown) =>
      (error as { code?: string; status?: number }).code === 'E_VIEW_ALREADY_EXISTS' &&
      (error as { status?: number }).status === 409,
  );
  assert.throws(() => store.create({ name: 'BAD', url: 'https://x.test' }), (error: unknown) =>
    isBadInput(error),
  );

  assert.equal(store.replace('missing', { url: 'https://x.test' }), null);
  assert.throws(
    () => store.replace('ops', { name: 'other', url: 'https://x.test' }),
    (error: unknown) => isBadInput(error),
  );
  assert.throws(() => store.replace('ops', null), (error: unknown) => isBadInput(error));
  assert.throws(
    () => store.replace('ops', { url: 'https://x.test', timeoutMs: 1 }),
    (error: unknown) => isBadInput(error),
  );

  const replaced = store.replace('ops', {
    url: 'https://hooks.example.test/replaced?token=query',
    token: 'fresh-token',
    secret: 'fresh-secret',
    format: 'slack',
    repeatIntervalMs: 60000,
  });
  assert.equal(replaced?.name, 'ops');
  assert.equal(replaced?.token, 'fresh-token');
  assert.equal(replaced?.timeoutMs, 5000);
  assert.equal(replaced?.format, 'slack');
  assert.equal(replaced?.repeatIntervalMs, 60000);

  const renamed = store.replace('ops', {
    name: 'ops',
    url: 'http://127.0.0.1:9/alerts',
  });
  assert.equal(renamed?.token, null);
  assert.equal(renamed?.secret, null);
  assert.equal(renamed?.format, 'json');
  assert.equal(renamed?.repeatIntervalMs, 0);

  assert.equal(store.remove('missing'), false);
  assert.equal(store.remove('default'), true);
  assert.equal(store.remove('ops'), true);
  assert.equal(store.remove('pager'), true);
  assert.deepEqual(store.list(), []);
});

test('WorkbenchOverviewAlertReceiverStore enforces the receiver ceiling', () => {
  const receivers = Array.from(
    { length: MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVERS },
    (_, index) => ({
      name: `r${index}`,
      url: `https://hooks.example.test/r${index}`,
    }),
  );
  const store = new WorkbenchOverviewAlertReceiverStore({
    baselines: parseWorkbenchOverviewAlertNotifyOptions({ receivers }).receivers,
  });
  assert.equal(store.list().length, MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVERS);
  assert.throws(
    () => store.create({ name: 'overflow', url: 'https://hooks.example.test/overflow' }),
    (error: unknown) => isBadInput(error),
  );
  assert.equal(store.list().length, MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVERS);
  assert.equal(store.replace('r0', { url: 'https://hooks.example.test/next' })?.name, 'r0');
});

test('WorkbenchOverviewAlertReceiverStore persists, restores and tolerates blocked writes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-receivers-store-'));
  try {
    const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_RECEIVERS_FILE);
    const store = new WorkbenchOverviewAlertReceiverStore({
      baselines: baseline(),
      filePath,
    });
    store.create({
      name: 'pager',
      url: 'https://pager.example.test/hook?token=query-secret',
      token: 'bearer-secret',
      secret: 'hmac-secret',
    });
    store.remove('ops');

    assert.equal(existsSync(filePath), true);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
    const written = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schema: number;
      receivers: Record<string, unknown>[];
    };
    assert.equal(written.schema, WORKBENCH_OVERVIEW_ALERT_RECEIVERS_SCHEMA);
    assert.deepEqual(
      written.receivers.map((receiver) => receiver.name),
      ['default', 'pager'],
    );
    assert.equal(written.receivers[1]?.['token'], 'bearer-secret');
    assert.equal(written.receivers[1]?.['secret'], 'hmac-secret');
    assert.deepEqual(
      readdirSync(dir).sort(),
      [WORKBENCH_OVERVIEW_ALERT_RECEIVERS_FILE],
    );

    const restored = new WorkbenchOverviewAlertReceiverStore({
      baselines: baseline(),
      filePath,
    });
    assert.deepEqual(
      restored.list().map((receiver) => receiver.name),
      ['default', 'pager'],
    );
    assert.equal(restored.list()[1]?.format, 'json');
    assert.equal(restored.list()[1]?.maxAttempts, 5);

    restored.replace('pager', { url: 'https://pager.example.test/replaced' });
    const reread = new WorkbenchOverviewAlertReceiverStore({
      baselines: baseline(),
      filePath,
    });
    assert.equal(reread.list()[1]?.url, 'https://pager.example.test/replaced');
    assert.equal(reread.list()[1]?.token, null);
    assert.equal(reread.remove('pager'), true);
    const afterRemove = new WorkbenchOverviewAlertReceiverStore({
      baselines: baseline(),
      filePath,
    });
    assert.deepEqual(
      afterRemove.list().map((receiver) => receiver.name),
      ['default'],
    );

    const blockedDir = mkdtempSync(join(tmpdir(), 'novadb-alert-receivers-blocked-'));
    try {
      const blocker = join(blockedDir, 'blocker');
      writeFileSync(blocker, 'not a directory');
      const blocked = new WorkbenchOverviewAlertReceiverStore({
        baselines: baseline(),
        filePath: join(blocker, WORKBENCH_OVERVIEW_ALERT_RECEIVERS_FILE),
      });
      assert.throws(
        () => blocked.create({ name: 'pager', url: 'https://pager.example.test/hook' }),
        (error: unknown) => isPersistFailed(error),
      );
      assert.deepEqual(
        blocked.list().map((receiver) => receiver.name),
        ['default', 'ops'],
      );
      assert.throws(
        () => blocked.replace('ops', { url: 'https://pager.example.test/hook' }),
        (error: unknown) => isPersistFailed(error),
      );
      assert.equal(blocked.list()[1]?.url, 'http://127.0.0.1:9/alerts');
      assert.throws(() => blocked.remove('ops'), (error: unknown) => isPersistFailed(error));
      assert.equal(blocked.list().length, 2);

      const targetDirectory = join(dir, 'target-dir');
      mkdirSync(targetDirectory);
      const renameFails = new WorkbenchOverviewAlertReceiverStore({
        baselines: baseline(),
        filePath: targetDirectory,
      });
      assert.throws(
        () => renameFails.create({ name: 'pager', url: 'https://pager.example.test/hook' }),
        (error: unknown) => isPersistFailed(error),
      );
      assert.equal(
        readdirSync(dir).some(
          (name) => name.startsWith('target-dir.') && name.endsWith('.tmp'),
        ),
        false,
      );
      assert.deepEqual(
        renameFails.list().map((receiver) => receiver.name),
        ['default', 'ops'],
      );
    } finally {
      rmSync(blockedDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkbenchOverviewAlertReceiverStore ignores missing, malformed and invalid documents', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-receivers-corrupt-'));
  try {
    const missing = new WorkbenchOverviewAlertReceiverStore({
      baselines: baseline(),
      filePath: join(dir, 'missing', WORKBENCH_OVERVIEW_ALERT_RECEIVERS_FILE),
    });
    assert.equal(missing.list().length, 2);

    const invalid: unknown[] = [
      'not json',
      null,
      [],
      { schema: 2, receivers: [] },
      { schema: 1, receivers: [], extra: true },
      { schema: 1 },
      { schema: 1, receivers: {} },
      { schema: 1, receivers: [{ name: 'BAD', url: 'https://x.test' }] },
      {
        schema: 1,
        receivers: [
          { name: 'ops', url: 'https://x.test' },
          { name: 'ops', url: 'https://y.test' },
        ],
      },
      {
        schema: 1,
        receivers: Array.from(
          { length: MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVERS + 1 },
          (_, index) => ({ name: `r${index}`, url: `https://hooks.example.test/r${index}` }),
        ),
      },
    ];
    for (let index = 0; index < invalid.length; index += 1) {
      const filePath = join(dir, `doc-${index}.json`);
      const raw = invalid[index];
      writeFileSync(filePath, typeof raw === 'string' ? raw : JSON.stringify(raw));
      const store = new WorkbenchOverviewAlertReceiverStore({
        baselines: baseline(),
        filePath,
      });
      assert.deepEqual(
        store.list().map((receiver) => receiver.name),
        ['default', 'ops'],
        `document ${index}`,
      );
    }

    const validEmpty = join(dir, 'empty.json');
    writeFileSync(
      validEmpty,
      JSON.stringify({ schema: 1, receivers: [] }),
    );
    const empty = new WorkbenchOverviewAlertReceiverStore({
      baselines: baseline(),
      filePath: validEmpty,
    });
    assert.deepEqual(empty.list(), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkbenchOverviewAlertOutbox updateReceivers replaces the delivery receiver set', () => {
  const receivers = baseline();
  const outbox = new WorkbenchOverviewAlertOutbox({
    endpoint: parseWorkbenchOverviewAlertNotifyOptions({
      receivers: [
        { name: 'default', url: 'https://hooks.example.test/notify' },
        { name: 'ops', url: 'https://hooks.example.test/ops' },
      ],
    }),
  });
  assert.equal(outbox.enqueue(NOTIFICATION, { receiver: 'default' }).receiver, 'default');
  outbox.updateReceivers(receivers.map((receiver) => ({
    ...receiver,
    name: receiver.name === 'default' ? 'ops' : 'other',
  })));
  assert.throws(() => outbox.enqueue(NOTIFICATION, { receiver: 'default' }), (error: unknown) =>
    isBadInput(error),
  );
  assert.equal(outbox.enqueue(NOTIFICATION, { receiver: 'other' }).receiver, 'other');
  outbox.updateReceivers([]);
  assert.throws(() => outbox.enqueue(NOTIFICATION, { receiver: 'ops' }), (error: unknown) =>
    isBadInput(error),
  );
});

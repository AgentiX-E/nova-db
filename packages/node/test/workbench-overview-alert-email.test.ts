import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildWorkbenchOverviewAlertReceiverView } from '@agentix-e/novadb-extension-workbench';
import { ConfigError } from '../src/errors.ts';
import {
  WORKBENCH_OVERVIEW_ALERT_RECEIVERS_FILE,
  WorkbenchOverviewAlertReceiverStore,
} from '../src/http/workbench-overview-alert-receivers.ts';
import {
  WORKBENCH_OVERVIEW_ALERT_OUTBOX_FILE,
  WorkbenchOverviewAlertOutbox,
  parseWorkbenchOverviewAlertNotifyOptions,
  parseWorkbenchOverviewAlertReceiver,
} from '../src/http/workbench-overview-alert-outbox.ts';
import {
  MAX_WORKBENCH_OVERVIEW_ALERT_EMAIL_RECIPIENTS,
  parseWorkbenchOverviewAlertEmailReceiver,
} from '../src/http/workbench-overview-alert-email.ts';

function isConfigError(path: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof ConfigError && error.path === path;
}

test('parseWorkbenchOverviewAlertEmailReceiver applies defaults and validates every field', () => {
  const defaults = parseWorkbenchOverviewAlertEmailReceiver(
    { host: 'mail.example.test', from: 'nova@example.test', to: 'ops@example.test' },
    'email',
  );
  assert.equal(Object.isFrozen(defaults), true);
  assert.deepEqual(defaults, {
    host: 'mail.example.test',
    port: 587,
    security: 'starttls',
    from: 'nova@example.test',
    to: ['ops@example.test'],
    username: null,
    password: null,
    ca: null,
    subjectPrefix: null,
    heloDomain: 'localhost',
  });
  assert.equal(Object.isFrozen(defaults.to), true);

  const explicit = parseWorkbenchOverviewAlertEmailReceiver(
    {
      host: '10.0.0.5',
      security: 'none',
      from: 'nova@example.test',
      to: ['a@example.test', 'b@example.test'],
      username: 'mailer',
      password: 'secret',
      ca: '-----BEGIN CERTIFICATE-----',
      subjectPrefix: '[NovaDB] ',
      heloDomain: 'novadb.example.test',
    },
    'email',
  );
  assert.equal(explicit.port, 25);
  assert.equal(explicit.security, 'none');
  assert.deepEqual(explicit.to, ['a@example.test', 'b@example.test']);
  assert.equal(explicit.username, 'mailer');
  assert.equal(explicit.password, 'secret');
  assert.equal(explicit.ca, '-----BEGIN CERTIFICATE-----');
  assert.equal(explicit.subjectPrefix, '[NovaDB] ');
  assert.equal(explicit.heloDomain, 'novadb.example.test');

  const tls = parseWorkbenchOverviewAlertEmailReceiver(
    { host: 'mail.example.test', security: 'tls', from: 'nova@example.test', to: 'ops@example.test' },
    'email',
  );
  assert.equal(tls.port, 465);
  const customPort = parseWorkbenchOverviewAlertEmailReceiver(
    {
      host: 'mail.example.test',
      port: 2525,
      security: 'tls',
      from: 'nova@example.test',
      to: 'ops@example.test',
    },
    'email',
  );
  assert.equal(customPort.port, 2525);

  const rejected: [unknown, string][] = [
    [null, 'email'],
    [[], 'email'],
    [{ host: 'mail.example.test', from: 'nova@example.test', to: 'a@b.test', extra: 1 }, 'email.extra'],
    [{ host: 'bad host', from: 'nova@example.test', to: 'a@b.test' }, 'email.host'],
    [{ host: 'mail.example.test', from: 'not-an-address', to: 'a@b.test' }, 'email.from'],
    [{ host: 'mail.example.test', from: 'nova@example.test', to: '' }, 'email.to'],
    [{ host: 'mail.example.test', from: 'nova@example.test', to: [] }, 'email.to'],
    [{ host: 'mail.example.test', from: 'nova@example.test', to: 'a@b.test', security: 'TLS' }, 'email.security'],
    [{ host: 'mail.example.test', from: 'nova@example.test', to: 'a@b.test', port: 0 }, 'email.port'],
    [{ host: 'mail.example.test', from: 'nova@example.test', to: 'a@b.test', port: 65_536 }, 'email.port'],
    [{ host: 'mail.example.test', from: 'nova@example.test', to: 'a@b.test', port: 1.5 }, 'email.port'],
    [
      { host: 'mail.example.test', from: 'nova@example.test', to: ['a@b.test', 'a@b.test'] },
      'email.to',
    ],
    [
      {
        host: 'mail.example.test',
        from: 'nova@example.test',
        to: Array.from(
          { length: MAX_WORKBENCH_OVERVIEW_ALERT_EMAIL_RECIPIENTS + 1 },
          (_, index) => `r${index}@example.test`,
        ),
      },
      'email.to',
    ],
    [
      { host: 'mail.example.test', from: 'nova@example.test', to: 'a@b.test', username: 'mailer' },
      'email',
    ],
    [
      { host: 'mail.example.test', from: 'nova@example.test', to: 'a@b.test', password: 'secret' },
      'email',
    ],
    [
      {
        host: 'mail.example.test',
        from: 'nova@example.test',
        to: 'a@b.test',
        username: 'bad\nuser',
        password: 'secret',
      },
      'email.username',
    ],
    [
      { host: 'mail.example.test', from: 'nova@example.test', to: 'a@b.test', ca: '' },
      'email.ca',
    ],
    [
      { host: 'mail.example.test', from: 'nova@example.test', to: 'a@b.test', ca: 5 },
      'email.ca',
    ],
    [
      { host: 'mail.example.test', from: 'nova@example.test', to: 'a@b.test', subjectPrefix: 'a\nb' },
      'email.subjectPrefix',
    ],
    [
      { host: 'mail.example.test', from: 'nova@example.test', to: 'a@b.test', heloDomain: 'bad host' },
      'email.heloDomain',
    ],
  ];
  for (const [value, path] of rejected) {
    assert.throws(
      () => parseWorkbenchOverviewAlertEmailReceiver(value, 'email'),
      isConfigError(path),
      `${path}: ${JSON.stringify(value)}`,
    );
  }
});

test('email receivers are parsed as receivers and reject web-only fields', () => {
  const receiver = parseWorkbenchOverviewAlertReceiver(
    {
      name: 'mail',
      format: 'email',
      email: { host: 'mail.example.test', from: 'nova@example.test', to: 'ops@example.test' },
      timeoutMs: 900,
      maxAttempts: 2,
      baseDelayMs: 50,
      retryJitterMs: 10,
      repeatIntervalMs: 60000,
    },
    'body',
  );
  assert.equal(receiver.url, null);
  assert.equal(receiver.token, null);
  assert.equal(receiver.secret, null);
  assert.equal(receiver.email?.port, 587);
  assert.equal(receiver.timeoutMs, 900);
  assert.equal(receiver.maxAttempts, 2);
  assert.equal(receiver.baseDelayMs, 50);
  assert.equal(receiver.retryJitterMs, 10);
  assert.equal(receiver.repeatIntervalMs, 60_000);
  assert.equal(Object.isFrozen(receiver.email), true);

  const email = { host: 'mail.example.test', from: 'nova@example.test', to: 'ops@example.test' };
  const rejected: [unknown, string][] = [
    [{ name: 'mail', format: 'email', url: 'https://x.test', email }, 'body.url'],
    [{ name: 'mail', format: 'email', token: 'tok', email }, 'body.token'],
    [{ name: 'mail', format: 'email', secret: 'sec', email }, 'body.secret'],
    [{ name: 'mail', format: 'email' }, 'body.email'],
    [{ name: 'web', url: 'https://x.test', email }, 'body.email'],
    [{ name: 'mail', format: 'email', email: { ...email, host: 'bad host' } }, 'body.email.host'],
  ];
  for (const [value, path] of rejected) {
    assert.throws(
      () => parseWorkbenchOverviewAlertReceiver(value, 'body'),
      isConfigError(path),
      path,
    );
  }

  assert.throws(
    () => parseWorkbenchOverviewAlertNotifyOptions({ url: 'http://127.0.0.1:9/hook', format: 'email' }),
    isConfigError('overviewAlertNotify.format'),
  );
  const grouped = parseWorkbenchOverviewAlertNotifyOptions({
    receivers: [{ name: 'mail', format: 'email', email }],
  });
  assert.equal(grouped.receivers[0]?.format, 'email');
  assert.equal(grouped.receivers[0]?.url, null);
});

test('email receivers persist through the runtime store without exposing credentials', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-email-store-'));
  try {
    const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_RECEIVERS_FILE);
    const store = new WorkbenchOverviewAlertReceiverStore({ baselines: [], filePath });
    const created = store.create({
      name: 'mail',
      format: 'email',
      email: {
        host: 'mail.example.test',
        port: 2525,
        security: 'starttls',
        from: 'nova@example.test',
        to: ['ops@example.test', 'oncall@example.test'],
        username: 'mailer',
        password: 'smtp-secret',
        ca: '-----BEGIN CERTIFICATE-----',
        subjectPrefix: '[NovaDB] ',
        heloDomain: 'novadb.example.test',
      },
      maxAttempts: 3,
    });
    assert.equal(created.email?.password, 'smtp-secret');
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
    const document = JSON.parse(readFileSync(filePath, 'utf8')) as {
      receivers: Record<string, unknown>[];
    };
    assert.equal(document.receivers[0]?.['url'], undefined);
    assert.equal(document.receivers[0]?.['token'], undefined);
    assert.equal(document.receivers[0]?.['secret'], undefined);
    assert.deepEqual(
      (document.receivers[0]?.['email'] as Record<string, unknown>)['to'],
      ['ops@example.test', 'oncall@example.test'],
    );

    const restored = new WorkbenchOverviewAlertReceiverStore({ baselines: [], filePath });
    assert.deepEqual(restored.list(), [created]);

    const minimal = restored.replace('mail', {
      format: 'email',
      email: { host: 'mail.example.test', from: 'nova@example.test', to: 'ops@example.test' },
    });
    assert.equal(minimal?.email?.username, null);
    assert.equal(minimal?.email?.password, null);
    assert.equal(minimal?.email?.ca, null);
    assert.equal(minimal?.email?.subjectPrefix, null);
    assert.equal(minimal?.maxAttempts, 5);
    const rewritten = JSON.parse(readFileSync(filePath, 'utf8')) as {
      receivers: Record<string, unknown>[];
    };
    const email = rewritten.receivers[0]?.['email'] as Record<string, unknown>;
    assert.deepEqual(Object.keys(email), ['host', 'port', 'security', 'from', 'to', 'heloDomain']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('management views show email endpoints and SMTP authentication without secrets', () => {
  const withAuth = parseWorkbenchOverviewAlertReceiver(
    {
      name: 'mail',
      format: 'email',
      email: {
        host: 'mail.example.test',
        from: 'nova@example.test',
        to: 'ops@example.test',
        username: 'mailer',
        password: 'smtp-secret',
      },
    },
    'body',
  );
  assert.deepEqual(buildWorkbenchOverviewAlertReceiverView(withAuth), {
    name: 'mail',
    endpoint: 'smtp://mail.example.test:587',
    format: 'email',
    timeoutMs: 5000,
    maxAttempts: 5,
    baseDelayMs: 1000,
    retryJitterMs: 0,
    repeatIntervalMs: 0,
    authenticated: true,
    signed: false,
  });
  const anonymous = parseWorkbenchOverviewAlertReceiver(
    {
      name: 'mail',
      format: 'email',
      email: {
        host: 'mail.example.test',
        port: 2525,
        from: 'nova@example.test',
        to: 'ops@example.test',
      },
    },
    'body',
  );
  const view = buildWorkbenchOverviewAlertReceiverView(anonymous);
  assert.equal(view.endpoint, 'smtp://mail.example.test:2525');
  assert.equal(view.authenticated, false);
  assert.equal(JSON.stringify(view).includes('ops@example.test'), false);
  assert.equal(JSON.stringify(view).includes('smtp-secret'), false);

  const bare = buildWorkbenchOverviewAlertReceiverView({
    name: 'orphan',
    url: null,
    token: null,
    secret: null,
    timeoutMs: 5000,
    maxAttempts: 5,
    baseDelayMs: 1000,
    retryJitterMs: 0,
    format: 'json',
    repeatIntervalMs: 0,
  });
  assert.equal(bare.endpoint, '');
  assert.equal(bare.authenticated, false);
});

test('malformed persisted email bodies dead-letter without contacting SMTP', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-email-body-'));
  try {
    const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_OUTBOX_FILE);
    const entry = (deliveryId: string, body: string) => ({
      deliveryId,
      ruleId: 'errors',
      event: 'firing',
      state: 'pending',
      attempts: 0,
      maxAttempts: 1,
      body,
      createdAt: 1,
      nextAttemptAt: 0,
      lastAttemptAt: null,
      lastStatus: null,
      lastError: null,
      deliveredAt: null,
      receiver: 'mail',
      suppressedBy: null,
      groupKey: null,
      alertCount: 1,
    });
    writeFileSync(
      filePath,
      JSON.stringify({
        schema: 3,
        sequence: 2,
        entries: [entry('d1', 'not-json'), entry('d2', '{"subject":"only-subject"}')],
        groups: [],
      }),
    );
    const outbox = new WorkbenchOverviewAlertOutbox({
      endpoint: parseWorkbenchOverviewAlertNotifyOptions({
        receivers: [
          {
            name: 'mail',
            format: 'email',
            maxAttempts: 1,
            email: { host: '127.0.0.1', port: 9, security: 'none', from: 'a@b.test', to: 'c@d.test' },
          },
        ],
      }),
      filePath,
      now: () => 10,
    });
    await outbox.flush();
    const dead = outbox.list('dead');
    assert.equal(dead.length, 2);
    for (const item of dead) {
      assert.equal(item.lastError, 'email delivery body is malformed');
      assert.equal(item.lastStatus, null);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

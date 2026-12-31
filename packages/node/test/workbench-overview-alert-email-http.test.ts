import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createNetServer, type Socket } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import {
  WORKBENCH_OVERVIEW_ALERT_RECEIVERS_FILE,
  WORKBENCH_OVERVIEW_ALERT_RECEIVERS_SCHEMA,
} from '../src/http/workbench-overview-alert-receivers.ts';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface CapturedMail {
  readonly from: string;
  readonly to: readonly string[];
  readonly data: string;
}

interface CapturedMailView {
  readonly headers: Readonly<Record<string, string>>;
  readonly text: string;
}

function decodeMail(raw: string): CapturedMailView {
  const split = raw.indexOf('\r\n\r\n');
  assert.ok(split > 0, `missing header separator in ${JSON.stringify(raw)}`);
  const headerBlock = raw.slice(0, split);
  const body = raw.slice(split + 4).replace(/\r\n/g, '');
  const headers: Record<string, string> = {};
  for (const line of headerBlock.split('\r\n')) {
    const colon = line.indexOf(': ');
    assert.ok(colon > 0, `bad header line ${JSON.stringify(line)}`);
    headers[line.slice(0, colon).toLowerCase()] = line.slice(colon + 2);
  }
  return { headers, text: Buffer.from(body, 'base64').toString('utf8') };
}

interface SmtpTestOptions {
  readonly auth?: { readonly username: string; readonly password: string };
  readonly rcptReject?: { readonly address: string; readonly code: string };
}

interface SmtpTestServer {
  readonly port: number;
  readonly messages: readonly CapturedMail[];
  readonly logins: readonly string[];
  close(): Promise<void>;
}

function startSmtp(options: SmtpTestOptions = {}): Promise<SmtpTestServer> {
  const messages: CapturedMail[] = [];
  const logins: string[] = [];
  const sockets = new Set<Socket>();
  const server = createNetServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    let buffer = '';
    let phase: 'command' | 'data' | 'login-user' | 'login-pass' = 'command';
    let dataLines: string[] = [];
    let from = '';
    let to: string[] = [];
    let loginUser = '';
    let loginPass = '';
    const write = (line: string): void => {
      socket.write(`${line}\r\n`);
    };
    const verifyLogin = (): void => {
      const auth = options.auth;
      const ok =
        auth !== undefined &&
        loginUser === auth.username &&
        loginPass === auth.password;
      if (ok) {
        logins.push(`${loginUser}:${loginPass}`);
        write('235 ok');
      } else {
        write('535 bad credentials');
      }
      phase = 'command';
    };
    const onLine = (line: string): void => {
      if (phase === 'data') {
        if (line === '.') {
          messages.push({ from, to: [...to], data: dataLines.join('\r\n') });
          dataLines = [];
          write('250 queued');
          phase = 'command';
        } else {
          dataLines.push(line);
        }
        return;
      }
      if (phase === 'login-user') {
        loginUser = Buffer.from(line, 'base64').toString('utf8');
        phase = 'login-pass';
        write('334 UGFzc3dvcmQ6');
        return;
      }
      if (phase === 'login-pass') {
        loginPass = Buffer.from(line, 'base64').toString('utf8');
        verifyLogin();
        return;
      }
      const upper = line.toUpperCase();
      if (upper.startsWith('EHLO')) {
        const caps = ['AUTH PLAIN LOGIN'];
        const lines = ['test', ...caps, 'READY'];
        lines.forEach((text, index) => {
          write(`250${index === lines.length - 1 ? ' ' : '-'}${text}`);
        });
        return;
      }
      if (upper.startsWith('AUTH PLAIN')) {
        const parts = Buffer.from(line.slice('AUTH PLAIN'.length).trim(), 'base64')
          .toString('utf8')
          .split('\0');
        loginUser = parts[1] ?? '';
        loginPass = parts[2] ?? '';
        verifyLogin();
        return;
      }
      if (upper.startsWith('AUTH LOGIN')) {
        phase = 'login-user';
        write('334 VXNlcm5hbWU6');
        return;
      }
      if (upper.startsWith('MAIL FROM:')) {
        from = /<([^>]*)>/.exec(line)?.[1] ?? '';
        to = [];
        write('250 sender ok');
        return;
      }
      if (upper.startsWith('RCPT TO:')) {
        const address = /<([^>]*)>/.exec(line)?.[1] ?? '';
        if (options.rcptReject !== undefined && options.rcptReject.address === address) {
          write(options.rcptReject.code);
          return;
        }
        to.push(address);
        write('250 recipient ok');
        return;
      }
      if (upper === 'DATA') {
        phase = 'data';
        dataLines = [];
        write('354 go ahead');
        return;
      }
      if (upper === 'QUIT') {
        write('221 bye');
        return;
      }
      write('500 unknown command');
    };
    socket.on('data', (chunk: Buffer | string) => {
      buffer += chunk.toString();
      let index = buffer.indexOf('\r\n');
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        onLine(line);
        index = buffer.indexOf('\r\n');
      }
    });
    socket.write('220 test ESMTP\r\n');
  });
  return new Promise<SmtpTestServer>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      assert.ok(address !== null && typeof address === 'object');
      resolve({
        port: address.port,
        messages,
        logins,
        async close(): Promise<void> {
          for (const socket of sockets) socket.destroy();
          await new Promise<void>((done) => server.close(() => done()));
        },
      });
    });
  });
}

async function startServer(
  dir: string,
  options: Parameters<typeof createNovaServer>[1] = {},
): Promise<{ server: NovaServer; base: string }> {
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    workbench: { overview: { sampleIntervalMs: 0 } },
  });
  const server = createNovaServer(config, options);
  const { host, port } = await server.listen();
  return { server, base: `http://${host}:${port}` };
}

async function waitFor<T>(
  label: string,
  probe: () => Promise<T | null>,
  timeoutMs = 5000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== null) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(15);
  }
  throw new Error(
    `timed out waiting for ${label}${lastError === null ? '' : `: ${String(lastError)}`}`,
  );
}

async function jsonRequest(
  base: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: { results?: unknown; code?: string; message?: string } }> {
  const init: RequestInit = { method, headers: { accept: 'application/json' } };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  return {
    status: response.status,
    body: (await response.json()) as { results?: unknown; code?: string; message?: string },
  };
}

interface OutboxPayload {
  entries: {
    deliveryId: string;
    receiver: string;
    state: string;
    lastStatus: number | null;
    lastError: string | null;
    event: string;
    alertCount: number;
    groupKey: string | null;
    body: string;
  }[];
  counts: { pending: number; delivered: number; dead: number; suppressed: number };
}

async function readTotal(base: string): Promise<number> {
  const overview = await jsonRequest(base, 'GET', '/workbench/overview');
  assert.equal(overview.status, 200);
  return (overview.body.results as { requests: { total: number } }).requests.total;
}

test('email receivers deliver firing and resolved alerts over SMTP', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-email-http-'));
  const smtp = await startSmtp();
  let running: { base: string; server: NovaServer } | null = null;
  try {
    running = await startServer(dir, {
      overviewAlertNotify: {
        receivers: [
          {
            name: 'mail',
            format: 'email',
            timeoutMs: 900,
            email: {
              host: '127.0.0.1',
              port: smtp.port,
              security: 'none',
              from: 'nova@example.test',
              to: ['ops@example.test', 'oncall@example.test'],
              subjectPrefix: '[NovaDB] ',
            },
          },
        ],
      },
    });
    const base = running.base;
    const total = await readTotal(base);
    const threshold = total + 20;
    const put = await jsonRequest(base, 'PUT', '/workbench/overview/alerts', {
      rules: [
        {
          id: 'requests-low',
          metric: 'requests.total',
          comparator: 'lt',
          threshold,
          severity: 'critical',
        },
      ],
    });
    assert.equal(put.status, 200);
    assert.equal((await jsonRequest(base, 'GET', '/workbench/overview/alerts')).status, 200);

    const firing = await waitFor('firing email', () =>
      Promise.resolve(smtp.messages[0] ?? null),
    );
    assert.equal(firing.from, 'nova@example.test');
    assert.deepEqual(firing.to, ['ops@example.test', 'oncall@example.test']);
    const firingMail = decodeMail(firing.data);
    assert.equal(firingMail.headers['from'], 'nova@example.test');
    assert.equal(firingMail.headers['to'], 'ops@example.test, oncall@example.test');
    const firingLines = firingMail.text.split('\n');
    assert.equal(firingLines[0], 'NovaDB workbench alert');
    assert.equal(firingLines[1], 'event: firing');
    assert.equal(firingLines[2], 'rule: requests-low');
    assert.equal(firingLines[3], 'severity: critical');
    assert.equal(firingLines[4], 'metric: requests.total');
    assert.equal(firingLines[5], 'comparator: lt');
    assert.equal(firingLines[6], `threshold: ${threshold}`);
    assert.match(firingLines[7] ?? '', /^value: \d+$/);
    assert.match(firingLines[8] ?? '', /^at: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const firingValue = (firingLines[7] ?? '').slice('value: '.length);
    assert.equal(
      firingMail.headers['subject'],
      `[NovaDB] FIRING critical requests-low: requests.total lt ${threshold} (value ${firingValue})`,
    );
    assert.equal(firingMail.headers['content-type'], 'text/plain; charset=utf-8');
    assert.match(firingMail.headers['message-id'] ?? '', /^<novadb\.\d+\.\d+\.[0-9a-f-]+@localhost>$/);

    const deliveredOne = await waitFor('first delivered email entry', async () => {
      const outbox = await jsonRequest(base, 'GET', '/workbench/overview/alerts/outbox');
      const payload = outbox.body.results as OutboxPayload;
      return payload.counts.delivered === 1 ? payload : null;
    });
    assert.equal(deliveredOne.entries[0]?.lastStatus, 250);
    assert.equal(deliveredOne.entries[0]?.lastError, null);
    assert.equal(deliveredOne.entries[0]?.receiver, 'mail');
    assert.deepEqual(JSON.parse(deliveredOne.entries[0]!.body), {
      subject: firingMail.headers['subject'],
      text: firingMail.text,
    });

    await waitFor('requests to cross the threshold', async () => {
      const current = await readTotal(base);
      return current >= threshold ? true : null;
    });
    assert.equal((await jsonRequest(base, 'GET', '/workbench/overview/alerts')).status, 200);
    const resolved = await waitFor('resolved email', () =>
      Promise.resolve(smtp.messages[1] ?? null),
    );
    const resolvedMail = decodeMail(resolved.data);
    assert.match(
      resolvedMail.headers['subject'] ?? '',
      new RegExp(`^\\[NovaDB\\] RESOLVED critical requests-low: requests\\.total lt ${threshold} \\(value \\d+\\)$`),
    );
    assert.match(resolvedMail.text, /\nevent: resolved\n/);
    const deliveredBoth = await waitFor('two delivered email entries', async () => {
      const outbox = await jsonRequest(base, 'GET', '/workbench/overview/alerts/outbox');
      const payload = outbox.body.results as OutboxPayload;
      return payload.counts.delivered === 2 ? payload : null;
    });
    assert.deepEqual(deliveredBoth.entries.map((entry) => entry.event), ['firing', 'resolved']);
  } finally {
    if (running !== null) await running.server.close();
    await smtp.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runtime email receivers authenticate, batch grouped alerts and persist credentials', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-email-runtime-'));
  const smtp = await startSmtp({ auth: { username: 'mailer', password: 'smtp-secret' } });
  let running: { base: string; server: NovaServer } | null = null;
  try {
    running = await startServer(dir, {
      overviewAlertNotify: {
        receivers: [
          {
            name: 'default',
            format: 'email',
            timeoutMs: 900,
            email: {
              host: '127.0.0.1',
              port: smtp.port,
              security: 'none',
              from: 'nova@example.test',
              to: 'ops@example.test',
            },
          },
        ],
        groupBy: ['severity'],
        groupWaitMs: 0,
        groupIntervalMs: 0,
      },
    });
    const base = running.base;
    const created = await jsonRequest(base, 'POST', '/workbench/overview/alerts/receivers', {
      name: 'mail-auth',
      format: 'email',
      timeoutMs: 900,
      email: {
        host: '127.0.0.1',
        port: smtp.port,
        security: 'none',
        from: 'nova@example.test',
        to: 'pager@example.test',
        username: 'mailer',
        password: 'smtp-secret',
        ca: '-----BEGIN CERTIFICATE-----',
        subjectPrefix: '[ops] ',
      },
    });
    assert.equal(created.status, 201);
    const view = created.body.results as {
      receiver: Record<string, unknown>;
      management: { receivers: Record<string, unknown>[] };
    };
    assert.equal(view.receiver['format'], 'email');
    assert.equal(view.receiver['endpoint'], `smtp://127.0.0.1:${smtp.port}`);
    assert.equal(view.receiver['authenticated'], true);
    assert.equal(view.receiver['signed'], false);
    const serialized = JSON.stringify(view);
    assert.equal(serialized.includes('smtp-secret'), false);
    assert.equal(serialized.includes('pager@example.test'), false);
    assert.equal(serialized.includes('mailer'), false);

    for (const invalid of [
      { name: 'bad', format: 'email', url: 'https://x.test', email: { host: 'h.test', from: 'a@b.test', to: 'c@d.test' } },
      { name: 'bad', format: 'email', email: { host: 'bad host', from: 'a@b.test', to: 'c@d.test' } },
      { name: 'bad', format: 'json', email: { host: 'h.test', from: 'a@b.test', to: 'c@d.test' } },
    ]) {
      const response = await jsonRequest(base, 'POST', '/workbench/overview/alerts/receivers', invalid);
      assert.equal(response.status, 422, JSON.stringify(invalid));
      assert.equal(response.body.code, 'E_VIEW_BAD_INPUT');
    }

    const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_RECEIVERS_FILE);
    assert.equal(existsSync(filePath), true);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
    const stored = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schema: number;
      receivers: Record<string, unknown>[];
    };
    assert.equal(stored.schema, WORKBENCH_OVERVIEW_ALERT_RECEIVERS_SCHEMA);
    const storedEmail = stored.receivers.find((entry) => entry['name'] === 'mail-auth');
    assert.equal(storedEmail?.['url'], undefined);
    assert.equal(storedEmail?.['token'], undefined);
    assert.equal(storedEmail?.['secret'], undefined);
    assert.equal((storedEmail?.['email'] as Record<string, unknown>)['password'], 'smtp-secret');

    const total = await readTotal(base);
    const threshold = total + 6;
    const put = await jsonRequest(base, 'PUT', '/workbench/overview/alerts', {
      rules: [
        { id: 'errors-a', metric: 'requests.total', comparator: 'lt', threshold, severity: 'critical' },
        { id: 'errors-b', metric: 'requests.total', comparator: 'lt', threshold, severity: 'critical' },
      ],
    });
    assert.equal(put.status, 200);
    assert.equal((await jsonRequest(base, 'GET', '/workbench/overview/alerts')).status, 200);

    await waitFor('two batch emails', () =>
      Promise.resolve(smtp.messages.length >= 2 ? smtp.messages : null),
    );
    assert.deepEqual(smtp.logins, ['mailer:smtp-secret']);
    for (const message of smtp.messages) {
      const subject = decodeMail(message.data).headers['subject'] ?? '';
      assert.match(subject, /FIRING 2 alerts in group (default|mail-auth)\|severity=critical$/);
    }
    const authenticated = smtp.messages.find((message) => message.to.includes('pager@example.test'));
    assert.ok(authenticated !== undefined);
    const authenticatedMail = decodeMail(authenticated.data);
    assert.equal(authenticatedMail.headers['subject'], '[ops] FIRING 2 alerts in group mail-auth|severity=critical');
    assert.match(authenticatedMail.text, /\n- FIRING critical errors-a \| requests\.total lt /);
    assert.match(authenticatedMail.text, /\n- FIRING critical errors-b \| requests\.total lt /);
    const delivered = await waitFor('two delivered batch entries', async () => {
      const outbox = await jsonRequest(base, 'GET', '/workbench/overview/alerts/outbox');
      const payload = outbox.body.results as OutboxPayload;
      return payload.counts.delivered >= 2 ? payload : null;
    });
    assert.equal(
      delivered.entries
        .filter((entry) => entry.state === 'delivered')
        .every((entry) => entry.lastStatus === 250),
      true,
    );

    await running.server.close();
    running = await startServer(dir, {
      overviewAlertNotify: {
        receivers: [
          {
            name: 'default',
            format: 'email',
            timeoutMs: 900,
            email: {
              host: '127.0.0.1',
              port: smtp.port,
              security: 'none',
              from: 'nova@example.test',
              to: 'ops@example.test',
            },
          },
        ],
      },
    });
    const restored = await jsonRequest(running.base, 'GET', '/workbench/overview/alerts/receivers');
    assert.equal(restored.status, 200);
    const restoredPayload = restored.body.results as {
      receivers: { name: string; format: string; endpoint: string }[];
    };
    assert.deepEqual(
      restoredPayload.receivers.map((receiver) => [receiver.name, receiver.format, receiver.endpoint]),
      [
        ['default', 'email', `smtp://127.0.0.1:${smtp.port}`],
        ['mail-auth', 'email', `smtp://127.0.0.1:${smtp.port}`],
      ],
    );
    const removed = await jsonRequest(running.base, 'DELETE', '/workbench/overview/alerts/receivers/mail-auth');
    assert.equal(removed.status, 200);
  } finally {
    if (running !== null) await running.server.close();
    await smtp.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SMTP rejections dead-letter email deliveries with the server reply', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-email-failure-'));
  const smtp = await startSmtp({
    auth: { username: 'mailer', password: 'smtp-secret' },
    rcptReject: { address: 'reject@example.test', code: '550 5.1.1 mailbox unavailable' },
  });
  let running: { base: string; server: NovaServer } | null = null;
  try {
    running = await startServer(dir, {
      overviewAlertNotify: {
        receivers: [
          {
            name: 'mail',
            format: 'email',
            timeoutMs: 900,
            maxAttempts: 1,
            baseDelayMs: 10,
            email: {
              host: '127.0.0.1',
              port: smtp.port,
              security: 'none',
              from: 'nova@example.test',
              to: 'reject@example.test',
              username: 'mailer',
              password: 'smtp-secret',
            },
          },
        ],
      },
    });
    const base = running.base;
    const total = await readTotal(base);
    const threshold = total + 20;
    assert.equal(
      (
        await jsonRequest(base, 'PUT', '/workbench/overview/alerts', {
          rules: [
            { id: 'requests-low', metric: 'requests.total', comparator: 'lt', threshold, severity: 'warning' },
          ],
        })
      ).status,
      200,
    );
    assert.equal((await jsonRequest(base, 'GET', '/workbench/overview/alerts')).status, 200);
    const dead = await waitFor('dead email entry', async () => {
      const outbox = await jsonRequest(base, 'GET', '/workbench/overview/alerts/outbox');
      const payload = outbox.body.results as OutboxPayload;
      return payload.counts.dead === 1 ? payload : null;
    });
    const entry = dead.entries[0]!;
    assert.equal(entry.state, 'dead');
    assert.equal(entry.lastStatus, null);
    assert.match(entry.lastError ?? '', /SMTP RCPT TO answered 550: 5\.1\.1 mailbox unavailable/);
    assert.equal((entry.lastError ?? '').includes('smtp-secret'), false);
    assert.equal(smtp.messages.length, 0);
  } finally {
    if (running !== null) await running.server.close();
    await smtp.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

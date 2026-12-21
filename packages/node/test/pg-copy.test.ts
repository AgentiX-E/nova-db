import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import { formatCopyOutput, parseCopyStatement, type CopyOptions } from '../src/pg/copy.ts';

interface PgMessage {
  readonly type: string;
  readonly payload: Buffer;
}

function cstr(value: string): Buffer {
  return Buffer.concat([Buffer.from(value, 'utf8'), Buffer.from([0])]);
}

function int32(value: number): Buffer {
  const out = Buffer.allocUnsafe(4);
  out.writeInt32BE(value, 0);
  return out;
}

class PgClient {
  readonly socket: Socket;
  #pending: Buffer = Buffer.alloc(0);
  #closed = false;
  #waiters: (() => void)[] = [];

  constructor(port: number) {
    this.socket = connect({ host: '127.0.0.1', port });
    this.socket.on('data', (chunk: Buffer) => {
      this.#pending = this.#pending.length === 0 ? chunk : Buffer.concat([this.#pending, chunk]);
      this.#wake();
    });
    this.socket.on('close', () => {
      this.#closed = true;
      this.#wake();
    });
    this.socket.on('error', () => {
      this.#closed = true;
      this.#wake();
    });
  }

  #wake(): void {
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const waiter of waiters) waiter();
  }

  async #fill(min: number): Promise<void> {
    const deadline = Date.now() + 4000;
    while (this.#pending.length < min) {
      if (this.#closed) throw new Error('connection closed');
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`timed out waiting for ${min} bytes`);
      await new Promise<void>((resolve, reject) => {
        const onWake = (): void => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          this.#waiters = this.#waiters.filter((entry) => entry !== onWake);
          reject(new Error('timed out waiting for server data'));
        }, remaining);
        this.#waiters.push(onWake);
      });
    }
  }

  async readMessage(): Promise<PgMessage> {
    await this.#fill(5);
    const type = String.fromCharCode(this.#pending[0]!);
    const length = this.#pending.readInt32BE(1);
    await this.#fill(1 + length);
    const payload = Buffer.from(this.#pending.subarray(5, 1 + length));
    this.#pending = this.#pending.subarray(1 + length);
    return { type, payload };
  }

  async readUntilReady(): Promise<PgMessage[]> {
    const collected: PgMessage[] = [];
    for (;;) {
      const message = await this.readMessage();
      collected.push(message);
      if (message.type === 'Z') return collected;
    }
  }

  writeRaw(buffer: Buffer): void {
    this.socket.write(buffer);
  }

  sendStartup(params: Readonly<Record<string, string>>): void {
    const parts: Buffer[] = [int32(196608)];
    for (const [key, value] of Object.entries(params)) parts.push(cstr(key), cstr(value));
    parts.push(Buffer.from([0]));
    const body = Buffer.concat(parts);
    this.socket.write(Buffer.concat([int32(4 + body.length), body]));
  }

  send(type: string, payload: Buffer): void {
    this.socket.write(Buffer.concat([Buffer.from(type, 'ascii'), int32(4 + payload.length), payload]));
  }

  sendQuery(sql: string): void {
    this.send('Q', cstr(sql));
  }

  destroy(): void {
    this.socket.destroy();
  }
}

function fieldsOf(payload: Buffer): Record<string, string> {
  const fields: Record<string, string> = {};
  let offset = 0;
  while (offset < payload.length) {
    const code = String.fromCharCode(payload[offset]!);
    offset += 1;
    if (code === '\0') break;
    const end = payload.indexOf(0, offset);
    fields[code] = payload.subarray(offset, end).toString('utf8');
    offset = end + 1;
  }
  return fields;
}

interface HttpResult {
  readonly status: number;
  readonly json: Record<string, unknown> | null;
}

async function httpCall(base: string, method: string, path: string, body?: unknown): Promise<HttpResult> {
  const headers: Record<string, string> = {};
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return { status: response.status, json: text.length === 0 ? null : (JSON.parse(text) as Record<string, unknown>) };
}

interface TestEnv {
  readonly server: NovaServer;
  readonly dir: string;
  readonly pgPort: number;
  close(): Promise<void>;
}

async function startEnv(options: { readonly defaultPageSize?: number } = {}): Promise<TestEnv> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-copy-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    ...(options.defaultPageSize === undefined ? {} : { limits: { defaultPageSize: options.defaultPageSize } }),
    pg: {
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      users: [{ name: 'analyst', tenant: 'default', password: 'pencil', salt: 'W22ZaJ0SNY7soEsUEjb6gQ==', iterations: 4096 }],
      hba: ['host all all 127.0.0.1/32 trust'],
    },
  });
  const server = createNovaServer(config);
  const info = await server.listen();
  const base = `http://${info.host}:${info.port}`;
  assert.equal((await httpCall(base, 'POST', '/tables', { tableName: 'orders', key: { partitionKey: 'id' } })).status, 202);
  const items: readonly [string, Record<string, unknown>][] = [
    ['a', { name: 'ann', amount: 10, active: true, note: 'x\ty' }],
    ['b', { name: 'bob"q', amount: 5, active: false, note: 'line1\nline2' }],
    ['c', { name: 'cat', amount: 20, active: true, note: null }],
  ];
  for (const [key, value] of items) {
    assert.equal((await httpCall(base, 'PUT', `/tables/orders/items/${key}`, value)).status, 200);
  }
  assert.ok(info.pg !== undefined);
  return {
    server,
    dir,
    pgPort: info.pg.port,
    async close(): Promise<void> {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function connectTrusted(port: number): Promise<PgClient> {
  const client = new PgClient(port);
  client.sendStartup({ user: 'analyst', database: 'novadb', application_name: 'copy-test' });
  const first = await client.readMessage();
  assert.equal(first.type, 'R');
  assert.equal(first.payload.readInt32BE(0), 0);
  const startup = await client.readUntilReady();
  assert.ok(startup.some((message) => message.type === 'K'));
  return client;
}

test('COPY statement parser accepts the read-only query form and its options', () => {
  assert.equal(parseCopyStatement('SELECT * FROM orders'), null);
  const plain = parseCopyStatement('COPY (SELECT name, amount FROM orders) TO STDOUT');
  assert.deepEqual(plain, {
    query: 'SELECT name, amount FROM orders',
    options: { format: 'text', header: false, delimiter: '\t', nullString: '\\N', quote: '"', escape: '"' },
  });
  const csv = parseCopyStatement(
    'copy ( select "na)me" from orders where note = \'a)b\' ) to stdout with (format \'csv\', header, delimiter \';\', null \'NULL\', quote \'\'\'\', escape \'\\\')',
  );
  assert.deepEqual(csv, {
    query: 'select "na)me" from orders where note = \'a)b\'',
    options: { format: 'csv', header: true, delimiter: ';', nullString: 'NULL', quote: "'", escape: '\\' },
  });
  const withoutWith = parseCopyStatement('COPY (SELECT name FROM orders) TO STDOUT (FORMAT csv, HEADER false)');
  assert.deepEqual(withoutWith, {
    query: 'SELECT name FROM orders',
    options: { format: 'csv', header: false, delimiter: ',', nullString: '', quote: '"', escape: '"' },
  });
  for (const header of ['TRUE', 'ON', '1']) {
    const parsed = parseCopyStatement(`COPY (SELECT name FROM orders) TO STDOUT WITH (HEADER ${header})`);
    assert.equal(parsed?.options.header, true);
  }
  for (const header of ['FALSE', 'OFF', '0']) {
    const parsed = parseCopyStatement(`COPY (SELECT name FROM orders) TO STDOUT WITH (HEADER ${header}, FORMAT csv)`);
    assert.equal(parsed?.options.header, false);
  }
  const escaped = parseCopyStatement(
    'COPY (SELECT name, "a""b" FROM orders WHERE note = \'it\'\'s\') TO STDOUT',
  );
  assert.deepEqual(escaped, {
    query: 'SELECT name, "a""b" FROM orders WHERE note = \'it\'\'s\'',
    options: { format: 'text', header: false, delimiter: '\t', nullString: '\\N', quote: '"', escape: '"' },
  });
  const textCustom = parseCopyStatement('COPY (SELECT name FROM orders) TO STDOUT WITH (DELIMITER \',\', NULL \'\')');
  assert.deepEqual(textCustom?.options, {
    format: 'text',
    header: false,
    delimiter: ',',
    nullString: '',
    quote: '"',
    escape: '"',
  });
});

test('COPY statement parser rejects malformed syntax, writes and unsupported options by name', () => {
  const cases: readonly [string, string][] = [
    ['0A000', 'COPY orders TO STDOUT'],
    ['25006', 'COPY orders FROM STDIN'],
    ['25006', 'COPY (SELECT name FROM orders) FROM STDIN'],
    ['42601', 'COPY (SELECT name FROM orders) TO STDIN'],
    ['42601', 'COPY (SELECT name FROM orders) TO FILE'],
    ['42601', 'COPY (SELECT name FROM orders)'],
    ['42601', 'COPY () TO STDOUT'],
    ['42601', 'COPY 123 TO STDOUT'],
    ['42601', 'COPY orders'],
    ['42601', 'COPY orders TO'],
    ['42601', 'COPY orders TO FILE'],
    ['42601', 'COPY orders (id) TO STDOUT'],
    ['42601', "COPY (SELECT 'x FROM orders TO STDOUT"],
    ['42601', 'COPY (SELECT name FROM orders TO STDOUT'],
    ['42601', 'COPY (SELECT name FROM orders) TO STDOUT WITH'],
    ['42601', 'COPY (SELECT name FROM orders) TO STDOUT WITH ()'],
    ['42601', 'COPY (SELECT name FROM orders) TO STDOUT WITH (FORMAT csv,)'],
    ['42601', 'COPY (SELECT name FROM orders) TO STDOUT WITH (FORMAT csv) extra'],
    ['42601', 'COPY (SELECT name FROM orders) TO STDOUT WITH (BOGUS 1)'],
    ['42601', 'COPY (SELECT name FROM orders) TO STDOUT WITH (FORMAT csv, FORMAT csv)'],
    ['42601', 'COPY (SELECT name FROM orders) TO STDOUT WITH (FORMAT)'],
    ['42601', 'COPY (SELECT name FROM orders) TO STDOUT WITH (FORMAT foo)'],
    ['42601', 'COPY (SELECT name FROM orders) TO STDOUT WITH (FORMAT \'foo\')'],
    ['42601', 'COPY (SELECT name FROM orders) TO STDOUT (FORMAT csv'],
    ['0A000', 'COPY (SELECT name FROM orders) TO STDOUT WITH (FORMAT binary)'],
    ['0A000', "COPY (SELECT name FROM orders) TO STDOUT WITH (DELIMITER '||')"],
    ['0A000', "COPY (SELECT name FROM orders) TO STDOUT WITH (DELIMITER '')"],
    ['0A000', "COPY (SELECT name FROM orders) TO STDOUT WITH (DELIMITER '\u00e9')"],
    ['42601', 'COPY (SELECT name FROM orders) TO STDOUT WITH (DELIMITER)'],
    ['42601', 'COPY (SELECT name FROM orders) TO STDOUT WITH (NULL)'],
    ['22023', 'COPY (SELECT name FROM orders) TO STDOUT WITH (HEADER maybe)'],
    ['0A000', 'COPY (SELECT name FROM orders) TO STDOUT WITH (QUOTE \'|\')'],
    ['0A000', 'COPY (SELECT name FROM orders) TO STDOUT WITH (ESCAPE \'|\')'],
    ['42601', 'COPY (SELECT name FROM orders) TO STDOUT WITH (HEADER'],
    ['42601', "COPY (SELECT name FROM orders) TO STDOUT WITH (HEADER 'yes')"],
    ['42601', 'COPY (SELECT name FROM orders) TO STDOUT WITH (FORMAT'],
    ['42601', 'COPY (SELECT name FROM orders) TO STDOUT WITH (DELIMITER'],
    ['42601', 'COPY (SELECT name FROM orders) TO STDOUT WITH (NULL'],
    ['42601', 'COPY (SELECT name FROM orders) TO STDOUT WITH ('],
    ['42601', 'COPY (SELECT name FROM orders) BOGUS STDOUT'],
    ['0A000', 'COPY (SELECT name FROM orders) TO STDOUT WITH (FORMAT csv, DELIMITER \'"\')'],
    ['0A000', "COPY (SELECT name FROM orders) TO STDOUT WITH (FORMAT csv, NULL ',')"],
    ['0A000', "COPY (SELECT name FROM orders) TO STDOUT WITH (DELIMITER '\\N')"],
  ];
  for (const [code, text] of cases) {
    assert.throws(() => parseCopyStatement(text), (error: unknown) => {
      const fields = (error as unknown as { fields: () => Record<string, string> }).fields();
      assert.equal(fields.code, code, text);
      return true;
    });
  }
});

test('COPY output formatter escapes text and CSV cells deterministically', () => {
  const textOptions: CopyOptions = {
    format: 'text',
    header: true,
    delimiter: '\t',
    nullString: '\\N',
    quote: '"',
    escape: '"',
  };
  const textLines = formatCopyOutput(
    ['name', 'note'],
    [
      ['ann', null],
      ['a\tb\nc\rd\\e\bf\vg\fh', 'plain'],
    ],
    textOptions,
  );
  assert.deepEqual(textLines, [
    'name\tnote\n',
    'ann\t\\N\n',
    'a\\tb\\nc\\rd\\\\e\\bf\\vg\\fh\tplain\n',
  ]);
  const customText = formatCopyOutput(['a', 'b'], [[null, 'x']], {
    ...textOptions,
    header: false,
    delimiter: '|',
    nullString: '',
  });
  assert.deepEqual(customText, ['|x\n']);
  const csvOptions: CopyOptions = {
    format: 'csv',
    header: true,
    delimiter: ',',
    nullString: '',
    quote: '"',
    escape: '"',
  };
  const csvLines = formatCopyOutput(
    ['name', 'note'],
    [
      ['ann', null],
      ['bob"q', 'a,b'],
      ['', 'line1\nline2\r'],
      ['plain', ''],
    ],
    csvOptions,
  );
  assert.deepEqual(csvLines, [
    'name,note\n',
    'ann,\n',
    '"bob""q","a,b"\n',
    '"","line1\nline2\r"\n',
    'plain,""\n',
  ]);
  const singleColumn = formatCopyOutput(['only'], [[null], [''], ['NULL'], ['x']], {
    ...csvOptions,
    header: false,
    nullString: 'NULL',
    delimiter: ';',
    quote: "'",
    escape: "'",
  });
  assert.deepEqual(singleColumn, ['NULL\n', "''\n", "'NULL'\n", 'x\n']);
});

test('COPY streams text and CSV rows over the PostgreSQL wire protocol', async () => {
  const env = await startEnv();
  try {
    const client = await connectTrusted(env.pgPort);
    client.sendQuery('COPY (SELECT name, amount FROM orders) TO STDOUT');
    const messages = await client.readUntilReady();
    assert.equal(messages[0]!.type, 'H');
    const header = messages[0]!.payload;
    assert.equal(header[0], 0);
    assert.equal(header.readInt16BE(1), 2);
    assert.equal(header.readInt16BE(3), 0);
    assert.equal(header.readInt16BE(5), 0);
    const data = messages.filter((message) => message.type === 'd').map((message) => message.payload.toString('utf8'));
    assert.deepEqual(data, ['ann\t10\n', 'bob"q\t5\n', 'cat\t20\n']);
    const tail = messages.slice(messages.findIndex((message) => message.type === 'c'));
    assert.deepEqual(tail.map((message) => message.type), ['c', 'N', 'C', 'Z']);
    assert.equal(tail[2]!.payload.toString('utf8').replace(/\0$/, ''), 'COPY 3');
    assert.equal(tail[3]!.payload.toString('utf8'), 'I');

    client.sendQuery(
      "COPY (SELECT name, note FROM orders) TO STDOUT WITH (FORMAT csv, HEADER, NULL 'NULL', DELIMITER ';')",
    );
    const csv = await client.readUntilReady();
    const csvRows = csv.filter((message) => message.type === 'd').map((message) => message.payload.toString('utf8'));
    assert.deepEqual(csvRows, ['name;note\n', 'ann;x\ty\n', '"bob""q";"line1\nline2"\n', 'cat;NULL\n']);

    client.sendQuery('COPY (SELECT name, note FROM orders) TO STDOUT WITH (FORMAT csv, QUOTE \'|\', ESCAPE \'|\')');
    const custom = await client.readUntilReady();
    assert.deepEqual(
      custom.filter((message) => message.type === 'd').map((message) => message.payload.toString('utf8')),
      ['ann,x\ty\n', 'bob"q,|line1\nline2|\n', 'cat,\n'],
    );
    client.sendQuery('COPY (SELECT name, note FROM orders) TO STDOUT WITH (FORMAT csv, QUOTE \'"\', ESCAPE \'\\\')');
    const escaped = await client.readUntilReady();
    assert.deepEqual(
      escaped.filter((message) => message.type === 'd').map((message) => message.payload.toString('utf8')),
      ['ann,x\ty\n', '"bob\\"q","line1\nline2"\n', 'cat,\n'],
    );
    client.destroy();
  } finally {
    await env.close();
  }
});

test('COPY streams every result page without silent truncation', async () => {
  const env = await startEnv({ defaultPageSize: 2 });
  try {
    const client = await connectTrusted(env.pgPort);
    client.sendQuery('COPY (SELECT name FROM orders) TO STDOUT WITH (FORMAT csv)');
    const messages = await client.readUntilReady();
    assert.deepEqual(
      messages.filter((message) => message.type === 'd').map((message) => message.payload.toString('utf8')),
      ['ann\n', '"bob""q"\n', 'cat\n'],
    );
    const command = messages.find((message) => message.type === 'C');
    assert.equal(command?.payload.toString('utf8').replace(/\0$/, ''), 'COPY 3');
    client.destroy();
  } finally {
    await env.close();
  }
});

test('COPY rejects errors, write direction and extended protocol with named SQLSTATEs', async () => {
  const env = await startEnv();
  try {
    const client = await connectTrusted(env.pgPort);
    for (const [sql, code] of [
      ['COPY orders TO STDOUT', '0A000'],
      ['COPY orders FROM STDIN', '25006'],
      ['COPY (SELECT name FROM orders) FROM STDIN', '25006'],
      ['COPY (SELECT name FROM orders) TO STDOUT WITH (FORMAT binary)', '0A000'],
      ['COPY (SELECT name FROM orders) TO STDOUT WITH (BOGUS 1)', '42601'],
      ['COPY (SELECT name FROM missing_table) TO STDOUT', '42P01'],
      ['COPY (SELECT 1) TO STDOUT', '0A000'],
    ] as const) {
      client.sendQuery(sql);
      const messages = await client.readUntilReady();
      const error = messages.find((message) => message.type === 'E');
      assert.ok(error !== undefined, sql);
      assert.equal(fieldsOf(error.payload).C, code, sql);
    }
    client.sendQuery('BEGIN');
    assert.equal((await client.readUntilReady()).at(-1)?.type, 'Z');
    client.sendQuery('COPY (SELECT name FROM orders LIMIT 1) TO STDOUT');
    const inTx = await client.readUntilReady();
    assert.equal(inTx.at(-1)!.payload.toString('utf8'), 'T');
    client.sendQuery('SELECT * FROM missing_table');
    await client.readUntilReady();
    client.sendQuery('COPY (SELECT name FROM orders) TO STDOUT');
    const failed = await client.readUntilReady();
    assert.equal(fieldsOf(failed[0]!.payload).C, '25P02');
    client.sendQuery('ROLLBACK');
    await client.readUntilReady();

    const payload = Buffer.concat([cstr(''), cstr('COPY (SELECT name FROM orders) TO STDOUT'), Buffer.from([0, 0])]);
    client.send('P', payload);
    client.send('S', Buffer.alloc(0));
    const extended = await client.readUntilReady();
    assert.equal(extended[0]!.type, 'E');
    assert.equal(fieldsOf(extended[0]!.payload).C, '0A000');
    client.destroy();
  } finally {
    await env.close();
  }
});

function psqlAvailable(): boolean {
  return spawnSync('psql', ['--version'], { encoding: 'utf8' }).status === 0;
}

test('real psql \\copy reads COPY ... TO STDOUT output end to end', { skip: !psqlAvailable() }, async () => {
  const env = await startEnv();
  try {
    const run = async (command: string): Promise<{ readonly stdout: string; readonly status: number | null }> => {
      const { promisify } = await import('node:util');
      const { execFile } = await import('node:child_process');
      const result = await promisify(execFile)(
        'psql',
        ['-X', '-q', '-h', '127.0.0.1', '-p', String(env.pgPort), '-U', 'analyst', '-d', 'novadb', '-v', 'ON_ERROR_STOP=1', '-c', command],
        { encoding: 'utf8', timeout: 20000, env: { ...process.env, PGSSLMODE: 'disable' } },
      );
      return { stdout: result.stdout, status: 0 };
    };
    const csv = await run("\\copy (SELECT name, amount FROM orders) TO STDOUT WITH (FORMAT csv, HEADER)");
    assert.equal(csv.status, 0);
    assert.equal(csv.stdout, 'name,amount\nann,10\n"bob""q",5\ncat,20\n');
    const text = await run("COPY (SELECT name, amount FROM orders WHERE amount >= 10) TO STDOUT WITH (DELIMITER '|', NULL '-')");
    assert.equal(text.status, 0);
    assert.equal(text.stdout, 'ann|10\ncat|20\n');
    await assert.rejects(run('COPY (SELECT name FROM orders) TO STDOUT WITH (FORMAT binary)'));
  } finally {
    await env.close();
  }
});

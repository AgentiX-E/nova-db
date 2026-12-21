import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NovaError } from '../src/errors.ts';
import {
  CANCEL_REQUEST_CODE,
  FrameReader,
  GSSENC_REQUEST_CODE,
  MAX_MESSAGE_BYTES,
  PROTOCOL_VERSION_3,
  PgProtocolError,
  SSL_REQUEST_CODE,
  authenticationOk,
  authenticationSasl,
  authenticationSaslContinue,
  authenticationSaslFinal,
  backendKeyData,
  bindComplete,
  closeComplete,
  commandComplete,
  dataRow,
  emptyQueryResponse,
  errorResponse,
  inferColumns,
  noData,
  noticeResponse,
  parameterDescription,
  parameterStatus,
  parseComplete,
  portalSuspended,
  readCString,
  readyForQuery,
  rowDescription,
  rowTextValues,
} from '../src/pg/protocol.ts';
import { PgError, asPgError, pgError, pgErrorToProblem, problemToPgError } from '../src/pg/errors.ts';
import { matchHba, parseHbaLine } from '../src/pg/hba.ts';
import { ConfigError } from '../src/errors.ts';
import { SCRAM_MECHANISM, ScramAuthError, ScramServer, deriveScramVerifier } from '../src/pg/scram.ts';
import {
  SESSION_VARS,
  firstKeyword,
  parseSessionCommand,
  splitQueryHints,
  validateSessionVar,
} from '../src/pg/session.ts';

function frame(type: string, payload: Buffer): Buffer {
  const out = Buffer.alloc(5 + payload.length);
  out.writeUInt8(type.charCodeAt(0), 0);
  out.writeInt32BE(4 + payload.length, 1);
  payload.copy(out, 5);
  return out;
}

function cstr(value: string): Buffer {
  return Buffer.concat([Buffer.from(value, 'utf8'), Buffer.from([0])]);
}

function startup(code: number, body: Buffer): Buffer {
  const out = Buffer.alloc(8 + body.length);
  out.writeInt32BE(8 + body.length, 0);
  out.writeInt32BE(code, 4);
  body.copy(out, 8);
  return out;
}

function startupParams(params: Readonly<Record<string, string>>): Buffer {
  const parts: Buffer[] = [];
  for (const [key, value] of Object.entries(params)) {
    parts.push(cstr(key), cstr(value));
  }
  parts.push(Buffer.from([0]));
  return startup(PROTOCOL_VERSION_3, Buffer.concat(parts));
}

test('backend frame encoders produce exact wire bytes', () => {
  assert.equal(authenticationOk().toString('hex'), '520000000800000000');
  assert.equal(authenticationSasl([SCRAM_MECHANISM]).toString('hex'), '52000000170000000a534352414d2d5348412d3235360000');
  assert.equal(authenticationSaslContinue('x').toString('hex'), '52000000090000000b78');
  assert.equal(authenticationSaslFinal('v=1').toString('hex'), '520000000b0000000c763d31');
  assert.equal(parameterStatus('a', 'b').toString('hex'), '530000000861006200');
  assert.equal(backendKeyData(1, 2).toString('hex'), '4b0000000c0000000100000002');
  assert.equal(readyForQuery('I').toString('hex'), '5a0000000549');
  assert.equal(readyForQuery('T').toString('hex'), '5a0000000554');
  assert.equal(readyForQuery('E').toString('hex'), '5a0000000545');
  assert.equal(parseComplete().toString('hex'), '3100000004');
  assert.equal(bindComplete().toString('hex'), '3200000004');
  assert.equal(closeComplete().toString('hex'), '3300000004');
  assert.equal(noData().toString('hex'), '6e00000004');
  assert.equal(emptyQueryResponse().toString('hex'), '4900000004');
  assert.equal(portalSuspended().toString('hex'), '7300000004');
  assert.equal(parameterDescription([23, 25]).toString('hex'), '740000000e00020000001700000019');
  assert.equal(commandComplete('SELECT 2').toString('hex'), '430000000d53454c454354203200');
});

test('error and notice frames carry standard fields and optional detail/hint', () => {
  const full = errorResponse({
    severity: 'ERROR',
    code: '42501',
    message: 'denied',
    detail: 'why',
    hint: 'how',
  });
  assert.equal(full[0], 'E'.charCodeAt(0));
  const text = full.subarray(5).toString('utf8');
  assert.ok(text.includes('SERROR\0'));
  assert.ok(text.includes('VERROR\0'));
  assert.ok(text.includes('C42501\0'));
  assert.ok(text.includes('Mdenied\0'));
  assert.ok(text.includes('Dwhy\0'));
  assert.ok(text.includes('Hhow\0'));
  assert.equal(full[full.length - 1], 0);
  const bare = noticeResponse({ severity: 'NOTICE', code: '00000', message: 'ok' });
  assert.equal(bare[0], 'N'.charCodeAt(0));
  const bareText = bare.subarray(5).toString('utf8');
  assert.equal(bareText.includes('D'), false);
  assert.equal(bareText.includes('H'), false);
});

test('row description and data row encode deterministic text values', () => {
  const shape = inferColumns(
    [
      { id: 1, name: 'ann', active: true, ratio: 1.5, payload: { a: 1 }, missing: null },
      { id: 2, name: 'bob', active: false, ratio: 2, payload: [1], missing: 'x' },
    ],
    null,
  );
  assert.deepEqual(shape.columns, [
    { name: 'id', oid: 20, typeSize: 8 },
    { name: 'name', oid: 25, typeSize: -1 },
    { name: 'active', oid: 16, typeSize: 1 },
    { name: 'ratio', oid: 701, typeSize: 8 },
    { name: 'payload', oid: 114, typeSize: -1 },
    { name: 'missing', oid: 25, typeSize: -1 },
  ]);
  const row = dataRow(rowTextValues(shape, { id: 1, name: 'ann', active: true, ratio: 1.5, payload: { a: 1 }, missing: null }));
  assert.equal(row[0], 'D'.charCodeAt(0));
  assert.equal(row.readInt32BE(1), 4 + 2 + (4 + 1) + (4 + 3) + (4 + 1) + (4 + 3) + (4 + 7) + 4);
  assert.equal(row.readInt32BE(7), 1);
  assert.equal(row[11], '1'.charCodeAt(0));
  const second = dataRow(rowTextValues(shape, { id: 2, name: 'bob', active: false, ratio: 2, payload: [1], missing: 'x' }));
  const desc = rowDescription(shape.columns);
  assert.equal(desc[0], 'T'.charCodeAt(0));
  assert.equal(desc.readInt16BE(5), 6);
  assert.equal(second.readInt32BE(7), 1);
  assert.equal(second[11], '2'.charCodeAt(0));
  const scalarShape = inferColumns([null, 'plain'], null);
  assert.equal(scalarShape.scalar, true);
  assert.deepEqual(scalarShape.columns, [{ name: 'value', oid: 25, typeSize: -1 }]);
  assert.deepEqual(rowTextValues(scalarShape, { a: 1 }), ['{"a":1}']);
  assert.deepEqual(rowTextValues(scalarShape, null), [null]);
  assert.deepEqual(rowTextValues(scalarShape, false), ['f']);
  const allNull = inferColumns([{ a: null }], null);
  assert.equal(allNull.columns[0]!.oid, 25);
  const explicit = inferColumns([{ b: null }, { b: true }], ['b', 'c']);
  assert.deepEqual(explicit.columns, [
    { name: 'b', oid: 16, typeSize: 1 },
    { name: 'c', oid: 25, typeSize: -1 },
  ]);
  const explicitScalar = inferColumns([7], ['a']);
  assert.equal(explicitScalar.columns[0]!.oid, 25);
  assert.deepEqual(inferColumns([], null), { columns: [], scalar: false });
  const scalarNull = inferColumns([null], null);
  assert.equal(scalarNull.columns[0]!.oid, 25);
  assert.deepEqual(inferColumns([{ x: null }], null).columns[0], { name: 'x', oid: 25, typeSize: -1 });
  assert.equal(inferColumns([{ x: 1 }], ['x']).columns[0]!.oid, 20);
});

test('FrameReader parses fragmented startup packets and enforces bounds', () => {
  const reader = new FrameReader();
  reader.push(Buffer.alloc(0));
  assert.equal(reader.next(), null);
  const ssl = Buffer.alloc(8);
  ssl.writeInt32BE(8, 0);
  ssl.writeInt32BE(SSL_REQUEST_CODE, 4);
  reader.push(ssl.subarray(0, 3));
  assert.equal(reader.next(), null);
  reader.push(ssl.subarray(3));
  assert.deepEqual(reader.next(), { kind: 'ssl' });

  const gss = Buffer.alloc(8);
  gss.writeInt32BE(8, 0);
  gss.writeInt32BE(GSSENC_REQUEST_CODE, 4);
  reader.push(gss);
  assert.deepEqual(reader.next(), { kind: 'gssenc' });

  const cancel = Buffer.alloc(16);
  cancel.writeInt32BE(16, 0);
  cancel.writeInt32BE(CANCEL_REQUEST_CODE, 4);
  cancel.writeInt32BE(42, 8);
  cancel.writeInt32BE(99, 12);
  reader.push(cancel.subarray(0, 5));
  assert.equal(reader.next(), null);
  reader.push(cancel.subarray(5));
  assert.deepEqual(reader.next(), { kind: 'cancel', pid: 42, secret: 99 });

  const startupPacket = startupParams({ user: 'analyst', database: 'novadb' });
  reader.push(startupPacket.subarray(0, 4));
  assert.equal(reader.next(), null);
  reader.push(startupPacket.subarray(4));
  assert.deepEqual(reader.next(), { kind: 'startup', params: { user: 'analyst', database: 'novadb' } });

  const message = frame('Q', Buffer.concat([cstr('SELECT 1'), Buffer.alloc(0)]));
  reader.push(message.subarray(0, 2));
  assert.equal(reader.next(), null);
  reader.push(message.subarray(2, 6));
  assert.equal(reader.next(), null);
  reader.push(message.subarray(6));
  const parsed = reader.next();
  assert.ok(parsed !== null && 'type' in parsed);
  assert.equal(parsed.type, 'Q');
  assert.equal(parsed.payload.toString('utf8'), 'SELECT 1\0');
  assert.equal(reader.next(), null);
});

test('FrameReader rejects malformed and oversized frames', () => {
  const cases: readonly [Buffer, string, string][] = [
    [Buffer.from([0, 0, 0, 4]), '08P01', 'length'],
    [(() => { const b = Buffer.alloc(8); b.writeInt32BE(MAX_MESSAGE_BYTES + 1, 0); return b; })(), '08P01', 'length'],
    [(() => { const b = Buffer.alloc(9); b.writeInt32BE(9, 0); b.writeInt32BE(SSL_REQUEST_CODE, 4); return b; })(), '08P01', 'SSLRequest'],
    [(() => { const b = Buffer.alloc(9); b.writeInt32BE(9, 0); b.writeInt32BE(GSSENC_REQUEST_CODE, 4); return b; })(), '08P01', 'GSSENCRequest'],
    [(() => { const b = Buffer.alloc(12); b.writeInt32BE(12, 0); b.writeInt32BE(CANCEL_REQUEST_CODE, 4); return b; })(), '08P01', 'CancelRequest'],
    [startup(9999, Buffer.alloc(0)), '0A000', 'unsupported frontend protocol'],
    [startup(PROTOCOL_VERSION_3, Buffer.alloc(0)), '08P01', 'missing its terminator'],
    [startup(PROTOCOL_VERSION_3, Buffer.concat([cstr('user'), cstr('a'), cstr('user'), cstr('b'), Buffer.from([0])])), '08P01', 'duplicate'],
    [startup(PROTOCOL_VERSION_3, Buffer.concat([cstr('user'), cstr('a'), Buffer.from([0]), Buffer.from([1])])), '08P01', 'trailing'],
  ];
  for (const [input, sqlstate, fragment] of cases) {
    const reader = new FrameReader();
    reader.push(input);
    assert.throws(
      () => reader.next(),
      (error: unknown) => {
        assert.ok(error instanceof PgProtocolError);
        assert.equal(error.sqlstate, sqlstate);
        assert.match(error.message, new RegExp(fragment));
        return true;
      },
    );
  }
  const messageReader = new FrameReader();
  messageReader.push(startupParams({ user: 'u' }));
  messageReader.next();
  messageReader.push(Buffer.from([81, 0, 0, 0, 3]));
  assert.throws(() => messageReader.next(), (error: unknown) => {
    assert.ok(error instanceof PgProtocolError);
    assert.match(error.message, /message length 3/);
    return true;
  });
  const huge = Buffer.alloc(5);
  huge[0] = 81;
  huge.writeInt32BE(MAX_MESSAGE_BYTES + 1, 1);
  const hugeReader = new FrameReader();
  hugeReader.push(startupParams({ user: 'u' }));
  hugeReader.next();
  hugeReader.push(huge);
  assert.throws(() => hugeReader.next(), (error: unknown) => {
    assert.ok(error instanceof PgProtocolError);
    assert.match(error.message, /out of range/);
    return true;
  });
});

test('readCString rejects unterminated strings', () => {
  assert.deepEqual(readCString(Buffer.from('abc\0def\0'), 0), { value: 'abc', next: 4 });
  assert.throws(
    () => readCString(Buffer.from('abc'), 0),
    (error: unknown) => {
      assert.ok(error instanceof PgProtocolError);
      assert.equal(error.sqlstate, '08P01');
      return true;
    },
  );
});

test('problem mapping covers SQLSTATE dictionary, fallback and round trips', () => {
  const expectations: readonly [NovaError, string, boolean][] = [
    [new NovaError('WRITE_STATEMENT_REJECTED'), '25006', false],
    [new NovaError('E_SEMANTIC_UNSUPPORTED'), '0A000', false],
    [new NovaError('E_VALIDATION_FAILED'), '22023', false],
    [new NovaError('E_TABLE_NOT_FOUND'), '42P01', false],
    [new NovaError('E_MANIFEST_NOT_FOUND'), '42P01', false],
    [new NovaError('E_EPOCH_FENCED'), '40001', false],
    [new NovaError('E_STALE_RULESET'), '40001', true],
    [new NovaError('E_RATE_LIMITED'), '53300', true],
    [new NovaError('E_NO_QUORUM'), '57P01', true],
    [new NovaError('E_UNAUTHORIZED'), '42501', false],
    [new NovaError('E_TENANT_MISMATCH'), '42501', false],
    [new NovaError('E_METHOD_NOT_ALLOWED'), 'XX000', false],
    [new NovaError('E_TENANT_ALREADY_EXISTS'), '40001', false],
  ];
  for (const [error, sqlstate, retryable] of expectations) {
    const pg = problemToPgError(error);
    assert.equal(pg.sqlstate, sqlstate, error.code);
    assert.equal(pg.retryable, retryable, error.code);
    const fields = pg.fields();
    assert.equal(fields.code, sqlstate);
    assert.equal(fields.message, error.detail ?? error.title);
    if (error.retryable) assert.equal(fields.hint, 'retry with the same idempotency key');
    else assert.equal(fields.hint, undefined);
    if (error.detail === undefined) assert.equal(fields.detail, undefined);
    else assert.equal(fields.detail, `${error.code}: ${error.detail}`);
    assert.equal(pgErrorToProblem(pg).sqlstate, sqlstate);
  }
  const withDetail = problemToPgError(new NovaError('E_VALIDATION_FAILED', 'bad field'));
  assert.equal(withDetail.detail, 'E_VALIDATION_FAILED: bad field');
  assert.equal(withDetail.message, 'bad field');
  const forged = new NovaError('E_INTERNAL') as unknown as { code: string; status: number };
  forged.code = 'E_FAKE';
  forged.status = 418;
  assert.equal(problemToPgError(forged as unknown as NovaError).sqlstate, 'XX000');
  forged.status = 409;
  assert.equal(problemToPgError(forged as unknown as NovaError).sqlstate, '40001');
  const native = pgError('42601', 'syntax error', { detail: 'd', hint: 'h', severity: 'FATAL' });
  assert.equal(native.condition, 'syntax_error');
  assert.equal(native.fields().severity, 'FATAL');
  assert.equal(native.fields().detail, 'd');
  assert.equal(native.fields().hint, 'h');
  const unknown = new PgError({ sqlstate: '99999', message: 'unknown' });
  assert.equal(unknown.condition, 'internal_error');
  assert.equal(pgErrorToProblem(unknown).sqlstate, 'XX000');
  assert.equal(pgErrorToProblem(unknown).status, 500);
  assert.ok(asPgError(native) === native);
  assert.equal(asPgError(new NovaError('E_RATE_LIMITED')).sqlstate, '53300');
  assert.equal(asPgError(new Error('boom')).sqlstate, 'XX000');
});

test('pg_hba line parser validates fields and rejects malformed rules', () => {
  const rules = [
    parseHbaLine('hostssl novadb analyst 127.0.0.1/32 scram-sha-256', 0),
    parseHbaLine('  host  all   all   0.0.0.0/0   trust  ', 1),
    parseHbaLine('hostnossl novadb,other !admin ::1/128 reject', 2),
    parseHbaLine('host all all ::ffff:127.0.0.1/128 ldap', 3),
    parseHbaLine('host all all all cert', 4),
  ];
  assert.deepEqual(rules[0], {
    type: 'hostssl',
    database: 'novadb',
    user: 'analyst',
    address: '127.0.0.1/32',
    method: 'scram-sha-256',
    options: { channelBinding: 'prefer' },
  });
  assert.equal(rules[1]!.type, 'host');
  assert.equal(rules[4]!.method, 'cert');
  const withOptions = parseHbaLine(
    'hostssl novadb analyst 127.0.0.1/32 scram-sha-256 channel_binding=require',
    5,
  );
  assert.deepEqual(withOptions.options, { channelBinding: 'require' });
  const invalid = [
    '',
    '   ',
    'host all all 127.0.0.1',
    'local all all trust',
    'host all all bad-address trust',
    'host all all 127.0.0.1/33 trust',
    'host all all 127.0.0.1/01 trust',
    'host all all 127.0.0.1/x trust',
    'host all all fe80::1%eth0 trust',
    'host all all ::1/129 trust',
    'host all all 1.2.3.4/32 ?method',
    'host bad, all 127.0.0.1 trust',
    'host all ! 127.0.0.1 trust',
    'host all all ! all trust',
    'local all all 127.0.0.1/32 trust',
    'host all all 127.0.0.1/32 trust clientcert=verify-full',
    'host all all 127.0.0.1/32 trust channel_binding=always',
    'host all all 127.0.0.1/32 trust channel_binding=require channel_binding=disable',
    'host all all 127.0.0.1/32 trust broken-option',
  ];
  for (const line of invalid) {
    assert.throws(
      () => parseHbaLine(line, 7),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.match(error.message, /^pg\.hba\[7\]:/);
        return true;
      },
      line,
    );
  }
});

test('pg_hba matching applies first-match order, SSL state, lists and CIDR ranges', () => {
  const rules = [
    parseHbaLine('hostssl all all 10.0.0.0/8 scram-sha-256', 0),
    parseHbaLine('hostnossl all all 10.0.0.0/8 trust', 1),
    parseHbaLine('host novadb analyst,reporter 127.0.0.1 trust', 2),
    parseHbaLine('host all all,!banned 127.0.0.1 reject', 3),
    parseHbaLine('host all all 192.168.0.0/16,!192.168.5.0/24 scram-sha-256', 4),
    parseHbaLine('host all all ::1/128 trust', 5),
    parseHbaLine('host all all 127.0.0.0/8,!127.0.0.1/32 trust', 6),
    parseHbaLine('host all all !127.0.0.2/32 reject', 7),
  ];
  assert.equal(matchHba(rules, { ssl: true, database: 'novadb', user: 'any', address: '10.1.2.3' })?.method, 'scram-sha-256');
  assert.equal(matchHba(rules, { ssl: false, database: 'novadb', user: 'any', address: '10.1.2.3' })?.method, 'trust');
  assert.equal(matchHba(rules, { ssl: false, database: 'novadb', user: 'reporter', address: '127.0.0.1' })?.method, 'trust');
  assert.equal(matchHba(rules, { ssl: false, database: 'novadb', user: 'other', address: '127.0.0.1' })?.method, 'reject');
  assert.equal(matchHba(rules, { ssl: false, database: 'novadb', user: 'banned', address: '127.0.0.1' }), undefined);
  assert.equal(matchHba(rules, { ssl: false, database: 'other', user: 'other', address: '127.0.0.1' })?.method, 'reject');
  assert.equal(matchHba(rules, { ssl: false, database: 'other', user: 'analyst', address: '127.0.0.1' })?.method, 'reject');
  assert.equal(matchHba(rules, { ssl: false, database: 'novadb', user: 'u', address: '192.168.1.9' })?.method, 'scram-sha-256');
  assert.equal(matchHba(rules, { ssl: false, database: 'novadb', user: 'u', address: '192.168.5.9' }), undefined);
  assert.equal(matchHba(rules, { ssl: false, database: 'novadb', user: 'u', address: '::1' })?.method, 'trust');
  assert.equal(matchHba(rules, { ssl: false, database: 'novadb', user: 'u', address: 'not-an-ip' }), undefined);
  assert.equal(matchHba(rules, { ssl: false, database: 'novadb', user: 'u', address: '172.16.0.1' }), undefined);
  assert.equal(matchHba(rules, { ssl: false, database: 'novadb', user: 'u', address: '::2' }), undefined);
  const nosslOnly = [parseHbaLine('hostnossl all all 127.0.0.1/32 trust', 0)];
  assert.equal(
    matchHba(nosslOnly, { ssl: true, database: 'novadb', user: 'u', address: '127.0.0.1' }),
    undefined,
  );
  const mappedRule = [parseHbaLine('host novadb analyst 127.0.0.1 trust', 0)];
  assert.equal(matchHba(mappedRule, { ssl: false, database: 'novadb', user: 'analyst', address: '::ffff:127.0.0.1' })?.method, 'trust');
  const allRule = [parseHbaLine('host all all all trust', 0)];
  assert.equal(matchHba(allRule, { ssl: false, database: 'novadb', user: 'u', address: '203.0.113.5' })?.method, 'trust');
  const v6Rule = [parseHbaLine('host all all 2001:db8::/32 trust', 0)];
  assert.equal(matchHba(v6Rule, { ssl: false, database: 'novadb', user: 'u', address: '2001:db8::5' })?.method, 'trust');
  assert.equal(matchHba(v6Rule, { ssl: false, database: 'novadb', user: 'u', address: '2001:db9::5' }), undefined);
  assert.equal(matchHba(v6Rule, { ssl: false, database: 'novadb', user: 'u', address: '2001:db8:0:0:0:0:0:1' })?.method, 'trust');
  const negativeRule = [parseHbaLine('host all all 127.0.0.0/8,!127.0.0.1/32 trust', 0)];
  assert.equal(matchHba(negativeRule, { ssl: false, database: 'novadb', user: 'u', address: '127.0.0.1' }), undefined);
  assert.equal(matchHba(negativeRule, { ssl: false, database: 'novadb', user: 'u', address: '127.0.0.3' })?.method, 'trust');
  const allNegated = [parseHbaLine('host all all !all trust', 0)];
  assert.equal(matchHba(allNegated, { ssl: false, database: 'novadb', user: 'u', address: '203.0.113.5' }), undefined);
  const negatedAllToken = [parseHbaLine('host all all all,!all trust', 0)];
  assert.equal(matchHba(negatedAllToken, { ssl: false, database: 'novadb', user: 'u', address: '203.0.113.5' }), undefined);
});

test('SCRAM-SHA-256 matches RFC 7677 and rejects tampered exchanges', () => {
  const salt = Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64');
  const verifier = deriveScramVerifier('pencil', salt, 4096);
  assert.equal(verifier.salt, 'W22ZaJ0SNY7soEsUEjb6gQ==');
  assert.equal(verifier.iterations, 4096);
  assert.match(verifier.storedKey, /^[A-Za-z0-9+/]{43}=$/);
  assert.match(verifier.serverKey, /^[A-Za-z0-9+/]{43}=$/);
  const clientNonce = 'rOprNGfwEbeRWgbNEkqO';
  const serverNonce = '%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0';
  const server = new ScramServer('user', verifier, { serverNonce });
  const clientFirst = `n,,n=user,r=${clientNonce}`;
  const serverFirst = server.first(clientFirst);
  assert.equal(
    serverFirst,
    `r=${clientNonce}${serverNonce},s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096`,
  );
  const clientFinal =
    `c=biws,r=${clientNonce}${serverNonce},p=dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=`;
  assert.equal(server.final(clientFinal), 'v=6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=');

  const randomServer = new ScramServer('user', verifier);
  const randomFirst = randomServer.first(`y,,n=user,r=${clientNonce}`);
  assert.ok(randomFirst.startsWith(`r=${clientNonce}`));
  assert.throws(() => new ScramServer('user', verifier).final(clientFinal), ScramAuthError);

  const escaped = new ScramServer('us=er', verifier, { serverNonce: 'nonce-12345678' });
  assert.match(escaped.first('n,,n=us=3Der,r=client-nonce-1'), /r=client-nonce-1nonce-12345678/);

  const malformed: readonly string[] = [
    'n,,n=user',
    'p=tls-exporter,,n=user,r=client-nonce-1',
    'x,,n=user,r=client-nonce-1',
    'n,a=other,n=user,r=client-nonce-1',
    'n,,r=client-nonce-1',
    'n,,n=other,r=client-nonce-1',
    'n,,n=user,r=short',
    'n,,n=user,rr=client-nonce-1',
    'n,,n=user,r=client-nonce-1,bad',
  ];
  for (const input of malformed) {
    assert.throws(() => new ScramServer('user', verifier).first(input), ScramAuthError, input);
  }
  const proofServer = new ScramServer('user', verifier, { serverNonce });
  proofServer.first(clientFirst);
  const finalCases = [
    `c=biws,r=${clientNonce}${serverNonce}`,
    'p=dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=',
    `c=biws,r=wrong,p=dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=`,
    `c=AAAA,r=${clientNonce}${serverNonce},p=dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=`,
    `c=biws,r=${clientNonce}${serverNonce},p=AAAA`,
    `c=biws,r=${clientNonce}${serverNonce},p=${Buffer.alloc(32).toString('base64')}`,
    `c=biws,r=${clientNonce}${serverNonce},p=dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=,x`,
  ];
  for (const input of finalCases) {
    assert.throws(() => proofServer.final(input), ScramAuthError, input);
  }
});

test('session command, hint and variable parsing covers branches', () => {
  assert.deepEqual(parseSessionCommand("SET novadb.freshness = 'bounded_stale'"), {
    kind: 'set',
    name: 'novadb.freshness',
    value: 'bounded_stale',
  });
  assert.deepEqual(parseSessionCommand('SET novadb.max_stale_ms TO 500'), {
    kind: 'set',
    name: 'novadb.max_stale_ms',
    value: 500,
  });
  assert.deepEqual(parseSessionCommand("SET application_name = 'O''Brien'"), {
    kind: 'set',
    name: 'application_name',
    value: "O'Brien",
  });
  assert.deepEqual(parseSessionCommand('SET novadb.as_of = NULL'), {
    kind: 'set',
    name: 'novadb.as_of',
    value: null,
  });
  assert.deepEqual(parseSessionCommand('SET novadb.scope = group'), {
    kind: 'set',
    name: 'novadb.scope',
    value: 'group',
  });
  assert.deepEqual(parseSessionCommand('RESET novadb.manifest_id'), {
    kind: 'reset',
    name: 'novadb.manifest_id',
  });
  assert.deepEqual(parseSessionCommand('reset all'), { kind: 'reset', name: 'ALL' });
  assert.equal(parseSessionCommand('SELECT 1 FROM t'), null);
  const syntaxCases = [
    'SET',
    'SET x =',
    'SET x = @@@',
    'SET x = 99999999999999999999',
    'RESET',
    'RESET bad[]',
  ];
  for (const source of syntaxCases) {
    assert.throws(() => parseSessionCommand(source), (error: unknown) => {
      assert.ok(error instanceof PgError);
      assert.ok(
        ['42601', '22023'].includes((error as PgError).sqlstate),
        `${source} -> ${(error as PgError).sqlstate}`,
      );
      return true;
    });
  }
  assert.deepEqual(splitQueryHints('SELECT 1'), { hints: [], text: 'SELECT 1' });
  const parsed = splitQueryHints('  /*+ novadb.freshness=bounded_stale, novadb.max_stale_ms=500 */ SELECT 1');
  assert.deepEqual(parsed.hints, [
    { name: 'novadb.freshness', value: 'bounded_stale' },
    { name: 'novadb.max_stale_ms', value: 500 },
  ]);
  assert.equal(parsed.text, ' SELECT 1');
  assert.deepEqual(splitQueryHints('/*+ */ SELECT 1').hints, []);
  assert.deepEqual(splitQueryHints('/*+ novadb.as_of = NULL */ SELECT 1').hints, [
    { name: 'novadb.as_of', value: null },
  ]);
  assert.throws(() => splitQueryHints('/*+ broken */ SELECT 1'), (error: unknown) => {
    assert.ok(error instanceof PgError);
    assert.equal((error as PgError).sqlstate, '42601');
    return true;
  });
  assert.throws(() => splitQueryHints('/*+ novadb.api=x SELECT 1'), (error: unknown) => {
    assert.ok(error instanceof PgError);
    assert.ok(['42601', '22023'].includes((error as PgError).sqlstate));
    return true;
  });
  assert.equal(firstKeyword('select * from t'), 'SELECT');
  assert.equal(firstKeyword('-- note\nSELECT 1'), 'SELECT');
  assert.equal(firstKeyword('-- only a comment'), null);
  assert.equal(firstKeyword('/* c */ /* d */ SELECT 1'), 'SELECT');
  assert.equal(firstKeyword('123'), null);
  assert.throws(() => firstKeyword('/* open'), (error: unknown) => {
    assert.ok(error instanceof PgError);
    assert.equal((error as PgError).sqlstate, '42601');
    return true;
  });

  assert.ok(SESSION_VARS.includes('novadb.tenant'));
  assert.equal(validateSessionVar('novadb.freshness', 'strong', 'default'), 'strong');
  assert.equal(validateSessionVar('novadb.as_of', 123, 'default'), 123);
  assert.equal(validateSessionVar('novadb.as_of', 'tm-1', 'default'), 'tm-1');
  assert.equal(validateSessionVar('novadb.manifest_id', 'tm-1', 'default'), 'tm-1');
  assert.equal(validateSessionVar('novadb.max_stale_ms', 0, 'default'), 0);
  assert.equal(validateSessionVar('novadb.requested_watermark', 10, 'default'), 10);
  assert.equal(validateSessionVar('novadb.scope', 'GROUP', 'default'), 'GROUP');
  assert.equal(validateSessionVar('novadb.tenant', 'default', 'default'), 'default');
  assert.equal(validateSessionVar('novadb.table', 'orders', 'default'), 'orders');
  assert.equal(validateSessionVar('novadb.api', 'sql', 'default'), 'sql');
  assert.equal(validateSessionVar('client_encoding', 'utf-8', 'default'), 'UTF8');
  assert.equal(validateSessionVar('TimeZone', 'UTC', 'default'), 'UTC');
  assert.equal(validateSessionVar('application_name', 'psql', 'default'), 'psql');
  assert.equal(validateSessionVar('statement_timeout', 0, 'default'), 0);
  const invalidVars: readonly [string, string | number][] = [
    ['novadb.freshness', 'bogus'],
    ['novadb.freshness', 5],
    ['novadb.as_of', 0],
    ['novadb.as_of', 1.5],
    ['novadb.as_of', ''],
    ['novadb.manifest_id', ''],
    ['novadb.manifest_id', 5],
    ['novadb.max_stale_ms', -1],
    ['novadb.max_stale_ms', 1.5],
    ['novadb.max_stale_ms', '5'],
    ['novadb.scope', 'WORLD'],
    ['novadb.scope', 1],
    ['novadb.table', ''],
    ['novadb.api', 1],
    ['client_encoding', 'LATIN1'],
    ['client_encoding', 1],
    ['TimeZone', 1],
    ['application_name', 1],
    ['statement_timeout', '1'],
    ['novadb.unknown', 'x'],
  ];
  for (const [name, value] of invalidVars) {
    assert.throws(() => validateSessionVar(name, value, 'default'), (error: unknown) => {
      assert.ok(error instanceof PgError);
      assert.equal((error as PgError).sqlstate, '22023', `${name}=${String(value)}`);
      return true;
    });
  }
  assert.throws(
    () => validateSessionVar('novadb.tenant', 'other', 'default'),
    (error: unknown) => {
      assert.ok(error instanceof PgError);
      assert.equal((error as PgError).sqlstate, '42501');
      assert.match((error as PgError).detail ?? '', /E_TENANT_BOUND/);
      return true;
    },
  );
});

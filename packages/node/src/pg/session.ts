import type { Envelope, JsonValue, PgConfig, PgUserRecord } from '@agentix-e/novadb-specs';
import { chainDigest } from '@agentix-e/db-node/audit';
import { canonicalJson, envelope } from '../envelope.ts';
import type { Engine } from '../store/engine.ts';
import { sqlColumnsFor, sqlTableFor, type QueryExecution } from '../store/query.ts';
import { formatCopyBinary, formatCopyOutput, parseCopyStatement, type CopyStatement } from './copy.ts';
import { asPgError, pgError } from './errors.ts';
import { matchHba } from './hba.ts';
import {
  FrameReader,
  PgProtocolError,
  authenticationOk,
  authenticationSasl,
  authenticationSaslContinue,
  authenticationSaslFinal,
  backendKeyData,
  bindComplete,
  closeComplete,
  commandComplete,
  copyData,
  copyDone,
  copyOutResponse,
  dataRow,
  emptyQueryResponse,
  errorResponse,
  inferColumns,
  noticeResponse,
  noData,
  parameterDescription,
  parameterStatus,
  parseComplete,
  portalSuspended,
  readCString,
  readyForQuery,
  rowDescription,
  rowTextValues,
  type FrontendMessage,
  type ResultShape,
  type StartupPacket,
} from './protocol.ts';
import {
  SCRAM_MECHANISM,
  SCRAM_PLUS_MECHANISM,
  ScramServer,
  type ScramChannelBinding,
  type ScramMechanism,
} from './scram.ts';
import type { PgConnection } from './tls.ts';

export type SessionVarValue = string | number;

export interface SessionHint {
  readonly name: string;
  readonly value: SessionVarValue | null;
}

export type SessionCommand =
  | { readonly kind: 'set'; readonly name: string; readonly value: SessionVarValue | null }
  | { readonly kind: 'reset'; readonly name: string };

export interface PgSessionOptions {
  readonly engine: Engine;
  readonly pg: PgConfig;
  readonly capabilities: readonly string[];
  readonly pid: number;
  readonly secret: number;
  readonly connection: PgConnection;
  readonly register: (pid: number, secret: number, session: PgSession) => void;
  readonly unregister: (pid: number) => void;
  readonly cancel: (pid: number, secret: number) => void;
}

interface SaslContext {
  readonly bindings: readonly ScramChannelBinding[];
  readonly plusAdvertised: boolean;
  readonly requirePlus: boolean;
}

export const SESSION_VARS: readonly string[] = [
  'novadb.freshness',
  'novadb.as_of',
  'novadb.manifest_id',
  'novadb.max_stale_ms',
  'novadb.requested_watermark',
  'novadb.scope',
  'novadb.tenant',
  'novadb.table',
  'novadb.api',
  'client_encoding',
  'TimeZone',
  'statement_timeout',
  'application_name',
];

const FRESHNESS_VALUES: readonly string[] = ['strong', 'bounded_stale', 'as_of'];
const SCOPE_VALUES: readonly string[] = ['GROUP', 'ALL_GROUPS', 'FEDERATED'];
const WRITE_KEYWORDS: readonly string[] = [
  'INSERT',
  'UPDATE',
  'DELETE',
  'MERGE',
  'CREATE',
  'ALTER',
  'DROP',
  'TRUNCATE',
  'GRANT',
  'REVOKE',
  'CALL',
];
const UNSUPPORTED_KEYWORDS: readonly string[] = [
  'WITH',
  'LISTEN',
  'NOTIFY',
  'UNLISTEN',
  'EXPLAIN',
  'PREPARE',
  'EXECUTE',
  'DEALLOCATE',
  'VACUUM',
  'ANALYZE',
  'SHOW',
  'VALUES',
];

export interface TransactionStatement {
  readonly command:
    | 'begin'
    | 'commit'
    | 'rollback'
    | 'savepoint'
    | 'release'
    | 'rollback-to'
    | 'set-transaction'
    | 'set-session';
  readonly tag: 'BEGIN' | 'START TRANSACTION' | 'COMMIT' | 'ROLLBACK' | 'SAVEPOINT' | 'RELEASE' | 'SET';
  readonly name?: string;
  readonly isolationLevel?: boolean;
}

const TRANSACTION_HEADS: Readonly<
  Record<string, { readonly command: TransactionStatement['command']; readonly tag: TransactionStatement['tag']; readonly modes: boolean }>
> = {
  BEGIN: { command: 'begin', tag: 'BEGIN', modes: true },
  START: { command: 'begin', tag: 'START TRANSACTION', modes: true },
  COMMIT: { command: 'commit', tag: 'COMMIT', modes: false },
  END: { command: 'commit', tag: 'COMMIT', modes: false },
  ROLLBACK: { command: 'rollback', tag: 'ROLLBACK', modes: false },
  ABORT: { command: 'rollback', tag: 'ROLLBACK', modes: false },
};

const IDENTIFIER_PATTERN = '(?:"(?:[^"]|"")*"|[A-Za-z_][A-Za-z0-9_$]*)';
const IDENTIFIER_FULL = new RegExp(`^(${IDENTIFIER_PATTERN})$`);
const SAVEPOINT_HEAD = /^SAVEPOINT\s+([\s\S]+)$/i;
const RELEASE_HEAD = /^RELEASE\s+([\s\S]+)$/i;
const ROLLBACK_TO_HEAD = /^ROLLBACK(?:\s+(?:WORK|TRANSACTION))?\s+TO\s+([\s\S]+)$/i;
const SET_TRANSACTION_STATEMENT = /^SET\s+TRANSACTION\b([\s\S]*)$/i;
const SET_SESSION_STATEMENT = /^SET\s+SESSION\s+CHARACTERISTICS\s+AS\s+TRANSACTION\b([\s\S]*)$/i;
const FAILED_BLOCK_ALLOWED: ReadonlySet<TransactionStatement['command']> = new Set(['commit', 'rollback', 'rollback-to']);

function canRunInFailedBlock(statement: TransactionStatement): boolean {
  return FAILED_BLOCK_ALLOWED.has(statement.command);
}

function normalizeSavepointName(raw: string): string {
  if (!raw.startsWith('"')) return raw.toLowerCase();
  const name = raw.slice(1, -1).replace(/""/g, '"');
  if (name.length === 0) throw pgError('42601', 'zero-length delimited identifier');
  return name;
}

function parseSavepointName(clause: string): string {
  let rest = clause.trim();
  if (/^SAVEPOINT(\s|$)/i.test(rest)) rest = rest.slice('SAVEPOINT'.length).trim();
  const matched = IDENTIFIER_FULL.exec(rest);
  if (matched === null) syntaxErrorAt(undefined);
  return normalizeSavepointName(matched[1]!);
}

interface PreparedStatement {
  readonly text: string;
  readonly hints: readonly SessionHint[];
  readonly kind: 'empty' | 'select' | 'txn';
  readonly transaction: TransactionStatement | null;
  readonly paramCount: number;
  readonly paramOids: readonly number[];
  readonly explicitColumns: readonly string[] | null;
}

interface Portal {
  readonly statement: PreparedStatement;
  readonly outcome: QueryExecution | null;
  readonly shape: ResultShape | null;
  nextRow: number;
}

function normalizeSqlText(source: string): string {
  let text = source.trim();
  for (;;) {
    if (text.startsWith('--')) {
      const newline = text.indexOf('\n');
      if (newline === -1) break;
      text = text.slice(newline + 1).trim();
      continue;
    }
    if (text.startsWith('/*')) {
      const end = text.indexOf('*/');
      if (end === -1) throw pgError('42601', 'unterminated block comment');
      text = text.slice(end + 2).trim();
      continue;
    }
    break;
  }
  if (text.length === 0) return source.trim();
  return text.endsWith(';') ? text.slice(0, -1).trim() : text;
}

function parseValue(raw: string): SessionVarValue | null {
  const text = raw.trim();
  const quoted = /^'([\s\S]*)'$/.exec(text);
  if (quoted !== null) return quoted[1]!.replaceAll("''", "'");
  if (/^-?\d+$/.test(text)) {
    const value = Number(text);
    if (!Number.isSafeInteger(value)) throw pgError('22023', `integer value ${text} is out of range`);
    return value;
  }
  if (/^[A-Za-z_][A-Za-z0-9_./-]*$/.test(text)) {
    return text.toUpperCase() === 'NULL' ? null : text;
  }
  throw pgError('42601', `syntax error at or near "${text}"`);
}

/** Parse SET / RESET session commands; null means the statement is a query. */
export function parseSessionCommand(source: string): SessionCommand | null {
  const text = source.trim();
  const setMatch = /^SET\s+([A-Za-z_][A-Za-z0-9_.]*)\s*(?:=|\s+TO\s*)\s*([\s\S]+)$/i.exec(text);
  if (setMatch !== null) {
    return { kind: 'set', name: setMatch[1]!, value: parseValue(setMatch[2]!) };
  }
  const resetMatch = /^RESET\s+([A-Za-z_][A-Za-z0-9_.]*)$/i.exec(text);
  if (resetMatch !== null) {
    const rawName = resetMatch[1]!;
    return { kind: 'reset', name: rawName.toUpperCase() === 'ALL' ? 'ALL' : rawName };
  }
  if (/^(?:SET|RESET)\b/i.test(text)) {
    throw pgError('42601', `syntax error in ${text.split(/\s+/)[0]!.toUpperCase()} statement`);
  }
  return null;
}

function syntaxErrorAt(token: string | undefined): never {
  throw pgError('42601', token === undefined ? 'syntax error at end of input' : `syntax error at or near "${token}"`);
}

function readIsolationLevel(tokens: readonly string[], start: number): { readonly name: string; readonly next: number } {
  const first = tokens[start];
  const second = tokens[start + 1];
  if (first === 'SERIALIZABLE') return { name: 'SERIALIZABLE', next: start + 1 };
  if (first === 'READ' && (second === 'COMMITTED' || second === 'UNCOMMITTED')) {
    return { name: `READ ${second}`, next: start + 2 };
  }
  if (first === 'REPEATABLE' && second === 'READ') return { name: 'REPEATABLE READ', next: start + 2 };
  return syntaxErrorAt(first);
}

function parseTransactionModes(tokens: readonly string[], start: number): { readonly next: number; readonly isolationLevel: boolean } {
  let index = start;
  let isolationLevel = false;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token === 'READ') {
      const value = tokens[index + 1];
      if (value === 'ONLY') {
        index += 2;
        continue;
      }
      if (value === 'WRITE') throw pgError('25006', 'READ WRITE is not allowed on the read-only SQL surface');
      syntaxErrorAt(value);
    }
    if (token === 'ISOLATION') {
      if (tokens[index + 1] !== 'LEVEL') syntaxErrorAt(tokens[index + 1]);
      const level = readIsolationLevel(tokens, index + 2);
      if (level.name !== 'READ COMMITTED') {
        throw pgError('0A000', `isolation level ${level.name} is not supported on the read-only SQL surface; only READ COMMITTED is available`);
      }
      isolationLevel = true;
      index = level.next;
      continue;
    }
    if (token === 'DEFERRABLE') {
      index += 1;
      continue;
    }
    if (token === 'NOT' && tokens[index + 1] === 'DEFERRABLE') {
      index += 2;
      continue;
    }
    syntaxErrorAt(token);
  }
  return { next: index, isolationLevel };
}

function parseSetTransaction(trimmed: string): TransactionStatement | null {
  const sessionMatch = SET_SESSION_STATEMENT.exec(trimmed);
  const transactionMatch = sessionMatch === null ? SET_TRANSACTION_STATEMENT.exec(trimmed) : null;
  const matched = sessionMatch ?? transactionMatch;
  if (matched === null) return null;
  const rest = matched[1]!.trim();
  if (rest.length === 0) syntaxErrorAt(undefined);
  if (/^SNAPSHOT\b/i.test(rest)) {
    throw pgError('0A000', 'SET TRANSACTION SNAPSHOT is not supported on the read-only SQL surface');
  }
  const tokens = rest.toUpperCase().split(/[\s,]+/).filter((token) => token.length > 0);
  const modes = parseTransactionModes(tokens, 0);
  return {
    command: sessionMatch === null ? 'set-transaction' : 'set-session',
    tag: 'SET',
    isolationLevel: modes.isolationLevel,
  };
}

/** Parse read-only transaction control; null means the statement is not one. */
export function parseTransactionCommand(source: string): TransactionStatement | null {
  const trimmed = source.trim();
  const head = firstKeyword(trimmed);
  if (head === null) return null;
  if (head === 'SAVEPOINT') {
    const matched = SAVEPOINT_HEAD.exec(trimmed);
    if (matched === null) syntaxErrorAt(undefined);
    return { command: 'savepoint', tag: 'SAVEPOINT', name: parseSavepointName(matched[1]!) };
  }
  if (head === 'RELEASE') {
    const matched = RELEASE_HEAD.exec(trimmed);
    if (matched === null) syntaxErrorAt(undefined);
    return { command: 'release', tag: 'RELEASE', name: parseSavepointName(matched[1]!) };
  }
  if (head === 'ROLLBACK') {
    const matched = ROLLBACK_TO_HEAD.exec(trimmed);
    if (matched !== null) {
      return { command: 'rollback-to', tag: 'ROLLBACK', name: parseSavepointName(matched[1]!) };
    }
  }
  if (head === 'SET') {
    const setTransaction = parseSetTransaction(trimmed);
    if (setTransaction !== null) return setTransaction;
  }
  const spec = TRANSACTION_HEADS[head];
  if (spec === undefined) return null;
  const tokens = trimmed.toUpperCase().split(/[\s,]+/).filter((token) => token.length > 0);
  let index = 1;
  if (head === 'START') {
    if (tokens[index] !== 'TRANSACTION') syntaxErrorAt('START');
    index += 1;
    index = parseTransactionModes(tokens, index).next;
  } else if (spec.modes) {
    if (tokens[index] === 'WORK' || tokens[index] === 'TRANSACTION') index += 1;
    index = parseTransactionModes(tokens, index).next;
  } else if (tokens[index] === 'WORK' || tokens[index] === 'TRANSACTION') {
    index += 1;
  }
  if (index < tokens.length) syntaxErrorAt(tokens[index]);
  return { command: spec.command, tag: spec.tag };
}

/** Split a leading /*+ ... *\/ hint comment from the statement text. */
export function splitQueryHints(source: string): {
  readonly hints: readonly SessionHint[];
  readonly text: string;
} {
  const trimmed = source.trimStart();
  if (!trimmed.startsWith('/*+')) return { hints: [], text: source };
  const end = trimmed.indexOf('*/');
  if (end === -1) throw pgError('42601', 'unterminated query hint comment');
  const body = trimmed.slice(3, end).trim();
  const hints =
    body.length === 0
      ? []
      : body.split(',').map((part) => {
          const matched = /^\s*([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*([\s\S]+?)\s*$/.exec(part);
          if (matched === null) throw pgError('42601', `malformed query hint "${part.trim()}"`);
          return { name: matched[1]!, value: parseValue(matched[2]!) };
        });
  return { hints, text: trimmed.slice(end + 2) };
}

/** First SQL keyword after comments; null for comment-only text. */
export function firstKeyword(source: string): string | null {
  let text = source.trimStart();
  for (;;) {
    if (text.startsWith('--')) {
      const newline = text.indexOf('\n');
      if (newline === -1) return null;
      text = text.slice(newline + 1).trimStart();
      continue;
    }
    if (text.startsWith('/*')) {
      const end = text.indexOf('*/');
      if (end === -1) throw pgError('42601', 'unterminated block comment');
      text = text.slice(end + 2).trimStart();
      continue;
    }
    break;
  }
  const matched = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(text);
  return matched === null ? null : matched[1]!.toUpperCase();
}

function invalidValue(name: string): never {
  throw pgError('22023', `invalid value for parameter "${name}"`);
}

/** Validate a whitelisted session variable; returns the normalized value. */
export function validateSessionVar(name: string, value: SessionVarValue, tenant: string): SessionVarValue {
  switch (name) {
    case 'novadb.freshness':
      if (typeof value !== 'string' || !FRESHNESS_VALUES.includes(value)) invalidValue(name);
      return value;
    case 'novadb.as_of':
      if (typeof value === 'number') {
        if (!Number.isSafeInteger(value) || value < 1) invalidValue(name);
        return value;
      }
      if (value.length === 0) invalidValue(name);
      return value;
    case 'novadb.manifest_id':
    case 'novadb.table':
    case 'novadb.api':
      if (typeof value !== 'string' || value.length === 0) invalidValue(name);
      return value;
    case 'novadb.max_stale_ms':
    case 'novadb.requested_watermark':
    case 'statement_timeout':
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalidValue(name);
      return value;
    case 'novadb.scope':
      if (typeof value !== 'string' || !SCOPE_VALUES.includes(value)) invalidValue(name);
      return value;
    case 'novadb.tenant':
      if (typeof value !== 'string' || value !== tenant) {
        throw pgError('42501', 'tenant is bound to the connection', {
          detail: `E_TENANT_BOUND: connection is bound to tenant ${tenant}`,
        });
      }
      return value;
    case 'client_encoding':
      if (typeof value !== 'string' || value.toUpperCase().replaceAll('-', '') !== 'UTF8') invalidValue(name);
      return 'UTF8';
    case 'TimeZone':
    case 'application_name':
      if (typeof value !== 'string') invalidValue(name);
      return value;
    default:
      invalidValue(name);
  }
}

function classifyReadOnlyStatement(text: string): void {
  const keyword = firstKeyword(text);
  if (keyword === null) throw pgError('42601', 'empty or comment-only statement');
  if (keyword === 'SELECT') return;
  if (WRITE_KEYWORDS.includes(keyword)) {
    throw pgError('25006', `${keyword} is not allowed on the read-only SQL surface`);
  }
  if (UNSUPPORTED_KEYWORDS.includes(keyword)) {
    throw pgError('0A000', `statement ${keyword} is not supported on the read-only SQL surface`);
  }
  throw pgError('42601', `syntax error at or near "${keyword}"`);
}

function analyzePlaceholders(text: string): number {
  let max = 0;
  for (const match of text.matchAll(/\$([A-Za-z0-9_]+)/g)) {
    const reference = match[1]!;
    if (!/^[1-9][0-9]*$/.test(reference)) {
      throw pgError('42601', `parameter reference $${reference} must be positional ($1, $2, ...)`);
    }
    const index = Number(reference);
    if (index > max) max = index;
  }
  if (max > 65535) throw pgError('22023', 'statement uses more than 65535 parameters');
  return max;
}

function parseParamValue(bytes: Buffer): JsonValue {
  const text = bytes.toString('utf8');
  if (/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/.test(text)) {
    const value = Number(text);
    if (Number.isFinite(value)) return value;
  }
  if (text === 'true') return true;
  if (text === 'false') return false;
  return text;
}

class PayloadReader {
  #offset = 0;
  readonly #buffer: Buffer;

  constructor(buffer: Buffer) {
    this.#buffer = buffer;
  }

  #need(length: number): void {
    if (this.#offset + length > this.#buffer.length) {
      throw new PgProtocolError('08P01', 'truncated protocol message');
    }
  }

  int16(): number {
    this.#need(2);
    const value = this.#buffer.readInt16BE(this.#offset);
    this.#offset += 2;
    return value;
  }

  int32(): number {
    this.#need(4);
    const value = this.#buffer.readInt32BE(this.#offset);
    this.#offset += 4;
    return value;
  }

  cstring(): string {
    const parsed = readCString(this.#buffer, this.#offset);
    this.#offset = parsed.next;
    return parsed.value;
  }

  bytes(length: number): Buffer {
    this.#need(length);
    const out = this.#buffer.subarray(this.#offset, this.#offset + length);
    this.#offset += length;
    return out;
  }

  end(): void {
    if (this.#offset !== this.#buffer.length) {
      throw new PgProtocolError('08P01', 'trailing bytes in protocol message');
    }
  }
}

function readFormatCodes(reader: PayloadReader): number[] {
  const count = reader.int16();
  if (count < 0) throw new PgProtocolError('08P01', 'negative format code count');
  const codes: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const code = reader.int16();
    if (code !== 0 && code !== 1) {
      throw pgError('22023', `unsupported format code ${code}`);
    }
    codes.push(code);
  }
  return codes;
}

function normalizeFormats(codes: readonly number[], count: number): number[] {
  if (codes.length === 0) return Array<number>(count).fill(0);
  if (codes.length === 1) return Array<number>(count).fill(codes[0]!);
  if (codes.length !== count) {
    throw pgError('22023', `format code count ${codes.length} does not match parameter count ${count}`);
  }
  return [...codes];
}

/** Per-connection PG wire session. Session-local state never touches the WAL. */
export class PgSession {
  readonly #engine: Engine;
  readonly #pg: PgConfig;
  readonly #capabilities: readonly string[];
  readonly #pid: number;
  readonly #secret: number;
  readonly #connection: PgConnection;
  readonly #register: (pid: number, secret: number, session: PgSession) => void;
  readonly #unregister: (pid: number) => void;
  readonly #cancel: (pid: number, secret: number) => void;
  readonly #reader = new FrameReader();
  #state: 'startup' | 'sasl-first' | 'sasl-final' | 'ready' | 'closed' = 'startup';
  #user: PgUserRecord | null = null;
  #scram: ScramServer | null = null;
  #sasl: SaslContext | null = null;
  #applicationName = '';
  readonly #vars = new Map<string, SessionVarValue>();
  readonly #statements = new Map<string, PreparedStatement>();
  readonly #portals = new Map<string, Portal>();
  #ignoreUntilSync = false;
  #cancelRequested = false;
  #closed = false;
  #txState: 'idle' | 'active' | 'failed' = 'idle';
  #savepoints: string[] = [];
  #querySeen = false;

  constructor(options: PgSessionOptions) {
    this.#engine = options.engine;
    this.#pg = options.pg;
    this.#capabilities = options.capabilities;
    this.#pid = options.pid;
    this.#secret = options.secret;
    this.#connection = options.connection;
    this.#register = options.register;
    this.#unregister = options.unregister;
    this.#cancel = options.cancel;
  }

  handleData(chunk: Buffer): void {
    this.#reader.push(chunk);
    this.#pump();
  }

  requestCancel(): void {
    this.#cancelRequested = true;
  }

  close(): void {
    this.#finish();
  }

  #send(buffer: Buffer): void {
    this.#connection.write(buffer);
  }

  #finish(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#state = 'closed';
    this.#unregister(this.#pid);
    this.#connection.end();
  }

  #sendFatal(error: unknown): void {
    if (this.#closed) return;
    const pg = asPgError(error);
    this.#send(errorResponse({ ...pg.fields(), severity: 'FATAL' }));
    this.#finish();
  }

  #sendError(error: unknown): void {
    this.#send(errorResponse(asPgError(error).fields()));
  }

  #notice(code: string, message: string): void {
    this.#send(noticeResponse({ severity: 'WARNING', code, message }));
  }

  #readyStatus(): 'I' | 'T' | 'E' {
    if (this.#txState === 'active') return 'T';
    if (this.#txState === 'failed') return 'E';
    return 'I';
  }

  #endTransaction(): void {
    this.#txState = 'idle';
    this.#savepoints.length = 0;
    this.#querySeen = false;
  }

  #findSavepoint(name: string): number {
    const index = this.#savepoints.lastIndexOf(name);
    if (index === -1) throw pgError('3B001', `savepoint "${name}" does not exist`);
    return index;
  }

  #applyTransaction(statement: TransactionStatement): void {
    if (this.#txState === 'failed' && !canRunInFailedBlock(statement)) {
      throw pgError('25P02', 'current transaction is aborted, commands ignored until end of transaction block');
    }
    switch (statement.command) {
      case 'begin': {
        if (this.#txState === 'active') {
          this.#notice('25001', 'there is already a transaction in progress');
        } else {
          this.#txState = 'active';
          this.#savepoints.length = 0;
          this.#querySeen = false;
        }
        this.#send(commandComplete(statement.tag));
        return;
      }
      case 'savepoint': {
        if (this.#txState === 'idle') throw pgError('25P01', 'SAVEPOINT can only be used in transaction blocks');
        this.#savepoints.push(statement.name!);
        this.#send(commandComplete(statement.tag));
        return;
      }
      case 'release': {
        if (this.#txState === 'idle') throw pgError('25P01', 'RELEASE SAVEPOINT can only be used in transaction blocks');
        this.#savepoints.length = this.#findSavepoint(statement.name!);
        this.#send(commandComplete(statement.tag));
        return;
      }
      case 'rollback-to': {
        if (this.#txState === 'idle') throw pgError('25P01', 'ROLLBACK TO SAVEPOINT can only be used in transaction blocks');
        this.#savepoints.length = this.#findSavepoint(statement.name!) + 1;
        this.#txState = 'active';
        this.#send(commandComplete(statement.tag));
        return;
      }
      case 'set-transaction': {
        if (this.#txState === 'idle') {
          this.#notice('25001', 'SET TRANSACTION can only be used in transaction blocks');
          this.#send(commandComplete(statement.tag));
          return;
        }
        if (statement.isolationLevel === true && this.#querySeen) {
          throw pgError('25001', 'SET TRANSACTION ISOLATION LEVEL must be called before any query');
        }
        this.#send(commandComplete(statement.tag));
        return;
      }
      case 'set-session': {
        this.#send(commandComplete(statement.tag));
        return;
      }
      case 'commit':
      case 'rollback': {
        if (this.#txState === 'failed') {
          this.#endTransaction();
          this.#send(commandComplete('ROLLBACK'));
          return;
        }
        if (this.#txState === 'active') {
          this.#endTransaction();
          this.#send(commandComplete(statement.tag));
          return;
        }
        this.#notice('25P01', 'there is no transaction in progress');
        this.#send(commandComplete(statement.tag));
        return;
      }
    }
  }

  #pump(): void {
    for (;;) {
      if (this.#closed) return;
      try {
        const frame = this.#reader.next();
        if (frame === null) return;
        if (this.#state === 'startup') {
          this.#handleStartup(frame as StartupPacket);
        } else if (this.#state === 'sasl-first' || this.#state === 'sasl-final') {
          const message = frame as FrontendMessage;
          if (message.type !== 'p') {
            throw new PgProtocolError('08P01', `expected SASL response, received ${message.type}`);
          }
          this.#handleSasl(message.payload);
        } else {
          this.#handleReady(frame as FrontendMessage);
        }
      } catch (error) {
        this.#sendFatal(error);
        return;
      }
      if (this.#closed) return;
    }
  }

  #handleStartup(packet: StartupPacket): void {
    switch (packet.kind) {
      case 'ssl':
        this.#requestTls();
        return;
      case 'gssenc':
        this.#send(Buffer.from('N'));
        return;
      case 'cancel':
        this.#cancel(packet.pid, packet.secret);
        this.#finish();
        return;
      case 'startup':
        this.#startSession(packet.params);
        return;
    }
  }

  #requestTls(): void {
    const upgrade = this.#connection.upgradeTls;
    if (this.#connection.tlsInfo() !== null || upgrade === null) {
      this.#send(Buffer.from('N'));
      return;
    }
    if (this.#reader.pending() > 0) {
      throw new PgProtocolError('08P01', 'unexpected data after SSLRequest');
    }
    this.#send(Buffer.from('S'));
    upgrade();
  }

  #startSession(params: Readonly<Record<string, string>>): void {
    const tlsInfo = this.#connection.tlsInfo();
    if (this.#pg.requireTls && tlsInfo === null) {
      throw pgError('42501', 'TLS is required for this connection');
    }
    if (tlsInfo !== null && tlsInfo.peer !== null && !tlsInfo.peer.authorized) {
      throw pgError('42501', 'client certificate is not trusted');
    }
    const user = params.user;
    if (typeof user !== 'string' || user.length === 0) {
      throw pgError('42501', 'no PostgreSQL user name specified in startup packet');
    }
    const database = params.database ?? user;
    if (database !== 'novadb') {
      throw pgError('3D000', `database "${database}" does not exist`);
    }
    this.#applicationName = params.application_name ?? '';
    const rule = matchHba(this.#pg.hba, {
      ssl: tlsInfo !== null,
      database,
      user,
      address: this.#connection.remoteAddress,
    });
    if (rule === undefined) {
      throw pgError('42501', `no pg_hba.conf entry for host "${this.#connection.remoteAddress}", user "${user}", database "${database}"`);
    }
    if (rule.method === 'reject') {
      throw pgError('42501', `pg_hba.conf rejects connection for host "${this.#connection.remoteAddress}", user "${user}", database "${database}"`);
    }
    if (rule.method === 'trust') {
      this.#completeAuth(this.#userRecord(user));
      return;
    }
    if (rule.method === 'cert') {
      if (tlsInfo === null || tlsInfo.peer === null) {
        throw pgError('42501', 'client certificate is required for cert authentication');
      }
      if (tlsInfo.peer.subject !== user) {
        throw pgError('42501', 'client certificate subject does not match the startup user');
      }
      this.#completeAuth(this.#userRecord(user));
      return;
    }
    if (rule.method !== 'scram-sha-256') {
      throw pgError('42501', `authentication method ${rule.method} is not enabled`);
    }
    const bindings = tlsInfo === null ? [] : tlsInfo.bindings;
    const plusAdvertised = tlsInfo !== null && rule.options.channelBinding !== 'disable';
    if (rule.options.channelBinding === 'require' && !plusAdvertised) {
      throw pgError('42501', 'channel binding is required for this connection');
    }
    const record = this.#userRecord(user);
    this.#user = record;
    this.#sasl = {
      bindings,
      plusAdvertised,
      requirePlus: rule.options.channelBinding === 'require',
    };
    this.#state = 'sasl-first';
    this.#send(
      authenticationSasl(
        plusAdvertised ? [SCRAM_PLUS_MECHANISM, SCRAM_MECHANISM] : [SCRAM_MECHANISM],
      ),
    );
  }

  #userRecord(name: string): PgUserRecord {
    const found = this.#pg.users.find((user) => user.name === name);
    if (found === undefined) {
      throw pgError('42501', `authentication failed for user "${name}"`);
    }
    return found;
  }

  #handleSasl(payload: Buffer): void {
    if (this.#state === 'sasl-first') {
      const context = this.#sasl!;
      const mechanism = readCString(payload, 0);
      if (mechanism.value !== SCRAM_MECHANISM && mechanism.value !== SCRAM_PLUS_MECHANISM) {
        throw pgError('42501', `SASL authentication mechanism ${mechanism.value} is not supported`);
      }
      const selected = mechanism.value as ScramMechanism;
      if (selected === SCRAM_PLUS_MECHANISM && !context.plusAdvertised) {
        throw pgError('42501', 'SASL authentication mechanism SCRAM-SHA-256-PLUS is not supported');
      }
      if (selected === SCRAM_MECHANISM && context.requirePlus) {
        throw pgError('42501', 'channel binding is required for this connection');
      }
      if (payload.length < mechanism.next + 4) {
        throw new PgProtocolError('08P01', 'truncated SASLInitialResponse');
      }
      const length = payload.readInt32BE(mechanism.next);
      const dataStart = mechanism.next + 4;
      if (length < 0 || dataStart + length !== payload.length) {
        throw new PgProtocolError('08P01', 'malformed SASLInitialResponse length');
      }
      const clientFirst = payload.subarray(dataStart).toString('utf8');
      const scram = new ScramServer(this.#user!.name, this.#user!.scram, {
        mechanism: selected,
        channelBindings: context.bindings,
        plusAdvertised: context.plusAdvertised,
      });
      let serverFirst: string;
      try {
        serverFirst = scram.first(clientFirst);
      } catch (error) {
        throw pgError('42501', 'authentication failed', { detail: (error as Error).message });
      }
      this.#scram = scram;
      this.#state = 'sasl-final';
      this.#send(authenticationSaslContinue(serverFirst));
      return;
    }
    const clientFinal = payload.toString('utf8');
    let serverFinal: string;
    try {
      serverFinal = this.#scram!.final(clientFinal);
    } catch (error) {
      throw pgError('42501', 'authentication failed', { detail: (error as Error).message });
    }
    this.#send(authenticationSaslFinal(serverFinal));
    this.#completeAuth(this.#user!);
  }

  #completeAuth(user: PgUserRecord): void {
    this.#user = user;
    this.#state = 'ready';
    this.#register(this.#pid, this.#secret, this);
    const frames: Buffer[] = [authenticationOk()];
    const parameters: readonly (readonly [string, string])[] = [
      ['server_version', '18.0'],
      ['server_encoding', 'UTF8'],
      ['client_encoding', 'UTF8'],
      ['standard_conforming_strings', 'on'],
      ['integer_datetimes', 'on'],
      ['DateStyle', 'ISO, MDY'],
      ['TimeZone', 'UTC'],
      ['application_name', this.#applicationName],
      ['session_authorization', user.name],
    ];
    for (const [name, value] of parameters) {
      frames.push(parameterStatus(name, value));
    }
    frames.push(backendKeyData(this.#pid, this.#secret), readyForQuery('I'));
    this.#send(Buffer.concat(frames));
  }

  #tenant(): string {
    return this.#user!.tenant;
  }

  #handleReady(frame: FrontendMessage): void {
    if (this.#ignoreUntilSync && frame.type !== 'S' && frame.type !== 'X') return;
    try {
      switch (frame.type) {
        case 'Q':
          this.#handleSimple(frame.payload);
          return;
        case 'X':
          this.#finish();
          return;
        case 'S':
          this.#ignoreUntilSync = false;
          this.#send(readyForQuery(this.#readyStatus()));
          return;
        case 'H':
          return;
        case 'P':
          this.#handleParse(frame.payload);
          return;
        case 'B':
          this.#handleBind(frame.payload);
          return;
        case 'D':
          this.#handleDescribe(frame.payload);
          return;
        case 'E':
          this.#handleExecute(frame.payload);
          return;
        case 'C':
          this.#handleClose(frame.payload);
          return;
        default:
          throw new PgProtocolError('08P01', `unsupported message type ${frame.type}`);
      }
    } catch (error) {
      if (error instanceof PgProtocolError) throw error;
      this.#sendError(error);
      if (this.#txState === 'active') this.#txState = 'failed';
      if (frame.type === 'Q') {
        this.#send(readyForQuery(this.#readyStatus()));
        return;
      }
      this.#ignoreUntilSync = true;
    }
  }

  #handleSimple(payload: Buffer): void {
    const query = readCString(payload, 0);
    if (query.next !== payload.length) {
      throw new PgProtocolError('08P01', 'simple query message has trailing bytes');
    }
    if (this.#cancelRequested) {
      this.#cancelRequested = false;
      throw pgError('57014', 'canceling statement due to user request');
    }
    const { hints, text } = splitQueryHints(query.value);
    const normalized = normalizeSqlText(text);
    if (normalized.length === 0) {
      this.#send(Buffer.concat([emptyQueryResponse(), readyForQuery(this.#readyStatus())]));
      return;
    }
    const transaction = parseTransactionCommand(normalized);
    if (this.#txState === 'failed' && transaction === null) {
      throw pgError('25P02', 'current transaction is aborted, commands ignored until end of transaction block');
    }
    if (transaction !== null) {
      this.#applyTransaction(transaction);
      this.#send(readyForQuery(this.#readyStatus()));
      return;
    }
    const command = parseSessionCommand(normalized);
    if (command !== null) {
      this.#applySessionCommand(command);
      this.#send(readyForQuery(this.#readyStatus()));
      return;
    }
    const copy = parseCopyStatement(normalized);
    if (copy !== null) {
      this.#executeCopy(copy, hints);
      this.#send(readyForQuery(this.#readyStatus()));
      return;
    }
    classifyReadOnlyStatement(normalized);
    const vars = this.#varsWithHints(hints);
    if (this.#txState === 'active') this.#querySeen = true;
    const outcome = this.#runQuery(normalized, vars, undefined);
    this.#sendSelectResult(outcome, normalized);
    this.#send(readyForQuery(this.#readyStatus()));
  }

  #applySessionCommand(command: SessionCommand): void {
    if (command.kind === 'reset') {
      if (command.name === 'ALL') this.#vars.clear();
      else this.#vars.delete(command.name);
      this.#send(commandComplete('RESET'));
      return;
    }
    if (!SESSION_VARS.includes(command.name)) {
      this.#notice('0A000', `parameter "${command.name}" is not recognized and is ignored`);
      this.#send(commandComplete('SET'));
      return;
    }
    if (command.value === null) {
      this.#vars.delete(command.name);
    } else {
      this.#vars.set(command.name, validateSessionVar(command.name, command.value, this.#tenant()));
    }
    this.#send(commandComplete('SET'));
  }

  #varsWithHints(hints: readonly SessionHint[]): Map<string, SessionVarValue> {
    const vars = new Map(this.#vars);
    for (const hint of hints) {
      if (!SESSION_VARS.includes(hint.name)) {
        this.#notice('0A000', `parameter "${hint.name}" is not recognized and is ignored`);
        continue;
      }
      if (hint.value === null) {
        vars.delete(hint.name);
        continue;
      }
      vars.set(hint.name, validateSessionVar(hint.name, hint.value, this.#tenant()));
    }
    return vars;
  }

  #buildQueryBody(
    text: string,
    vars: ReadonlyMap<string, SessionVarValue>,
    params: Record<string, JsonValue> | undefined,
    cursor?: string,
  ): Record<string, unknown> {
    const table = sqlTableFor(text);
    if (table === null) throw pgError('0A000', 'statement must be SELECT ... FROM <table>');
    const body: Record<string, unknown> = { lang: 'sql', text, tables: [table] };
    if (cursor !== undefined) body.cursor = cursor;
    const freshness = vars.get('novadb.freshness');
    const manifestVar = vars.get('novadb.manifest_id');
    const asOf = vars.get('novadb.as_of');
    if (manifestVar !== undefined && asOf !== undefined) {
      throw pgError('22023', 'novadb.manifest_id and novadb.as_of are mutually exclusive');
    }
    let manifestId: string | undefined;
    if (manifestVar !== undefined) {
      manifestId = String(manifestVar);
    } else if (asOf !== undefined) {
      if (typeof asOf === 'number' || /^\d+$/.test(asOf)) {
        throw pgError('0A000', 'numeric as_of is not supported on the read-only SQL surface; use novadb.manifest_id');
      }
      manifestId = asOf;
    }
    if (freshness === 'as_of' && manifestId === undefined) {
      throw pgError('22023', 'novadb.freshness=as_of requires novadb.as_of or novadb.manifest_id');
    }
    if (manifestId !== undefined) body.manifestId = manifestId;
    const scope = vars.get('novadb.scope');
    if (scope !== undefined) {
      if (scope === 'FEDERATED') {
        throw pgError('0A000', 'federated scope is not available on a single-node deployment');
      }
      body.scope = scope;
    }
    const watermark = vars.get('novadb.requested_watermark');
    if (watermark !== undefined && Number(watermark) > this.#engine.lsn) {
      throw pgError('40001', `requested watermark ${watermark} is not yet applied (applied lsn ${this.#engine.lsn})`, {
        hint: 'retry with the same idempotency key after the watermark advances',
      });
    }
    if (params !== undefined && Object.keys(params).length > 0) body.params = params;
    return body;
  }

  #runQuery(
    text: string,
    vars: ReadonlyMap<string, SessionVarValue>,
    params: Record<string, JsonValue> | undefined,
    cursor?: string,
  ): QueryExecution {
    const user = this.#user!;
    const body = this.#buildQueryBody(text, vars, params, cursor);
    this.#engine.authorizeDataPlane(user.tenant, user.name, 'novadb.query:execute');
    return this.#engine.query(body, user.tenant);
  }

  #envelopeFor(outcome: QueryExecution): Envelope {
    const results = outcome.results;
    return envelope(results, {
      applied: outcome.applied,
      degraded: results.degraded,
      capabilities: this.#capabilities,
      readBarrier: 'READ_INDEX',
      via: 'pgwire',
      extraChecks: {
        snapshot: results.snapshot,
        perGroupWatermark: results.perGroupWatermark,
        resultDigest: `sha256:${chainDigest(canonicalJson(results.rows))}`,
      },
    });
  }

  #envelopeNotice(outcome: QueryExecution): Buffer {
    return noticeResponse({
      severity: 'NOTICE',
      code: '00000',
      message: 'novadb.envelope',
      detail: JSON.stringify(this.#envelopeFor(outcome)),
    });
  }

  #executeCopy(copy: CopyStatement, hints: readonly SessionHint[]): void {
    const vars = this.#varsWithHints(hints);
    if (this.#txState === 'active') this.#querySeen = true;
    let outcome = this.#runQuery(copy.query, vars, undefined);
    const rows: JsonValue[] = [...(outcome.results.rows as readonly JsonValue[])];
    let cursor = outcome.results.nextCursor;
    while (cursor !== null) {
      outcome = this.#runQuery(copy.query, vars, undefined, cursor);
      rows.push(...(outcome.results.rows as readonly JsonValue[]));
      cursor = outcome.results.nextCursor;
    }
    const shape = inferColumns(rows, sqlColumnsFor(copy.query));
    let frames: Buffer[];
    if (copy.options.format === 'binary') {
      const binary = formatCopyBinary(shape, rows);
      frames = [
        copyOutResponse(binary.columns.map(() => 1), 1),
        ...binary.chunks.map((chunk) => copyData(chunk)),
      ];
    } else {
      const lines = formatCopyOutput(
        shape.columns.map((column) => column.name),
        rows.map((row) => rowTextValues(shape, row)),
        copy.options,
      );
      frames = [copyOutResponse(shape.columns.map(() => 0)), ...lines.map((line) => copyData(line))];
    }
    frames.push(copyDone(), this.#envelopeNotice(outcome), commandComplete(`COPY ${rows.length}`));
    this.#send(Buffer.concat(frames));
  }

  #sendSelectResult(outcome: QueryExecution, text: string): void {
    const rows = outcome.results.rows as readonly JsonValue[];
    const shape = inferColumns(rows, sqlColumnsFor(text));
    const frames: Buffer[] = [rowDescription(shape.columns)];
    for (const row of rows) {
      frames.push(dataRow(rowTextValues(shape, row)));
    }
    frames.push(this.#envelopeNotice(outcome), commandComplete(`SELECT ${rows.length}`));
    this.#send(Buffer.concat(frames));
  }

  #handleParse(payload: Buffer): void {
    const reader = new PayloadReader(payload);
    const name = reader.cstring();
    const query = reader.cstring();
    const oidCount = reader.int16();
    if (oidCount < 0) throw new PgProtocolError('08P01', 'negative parameter type count');
    const supplied: number[] = [];
    for (let i = 0; i < oidCount; i += 1) {
      const oid = reader.int32();
      if (oid < 0) throw new PgProtocolError('08P01', 'negative parameter type OID');
      supplied.push(oid);
    }
    reader.end();
    const { hints, text } = splitQueryHints(query);
    const normalized = normalizeSqlText(text);
    if (normalized.length === 0) {
      this.#statements.set(name, {
        text: '',
        hints: [],
        kind: 'empty',
        transaction: null,
        paramCount: 0,
        paramOids: [],
        explicitColumns: null,
      });
      this.#send(parseComplete());
      return;
    }
    const transaction = parseTransactionCommand(normalized);
    if (transaction !== null) {
      if (this.#txState === 'failed' && !canRunInFailedBlock(transaction)) {
        throw pgError('25P02', 'current transaction is aborted, commands ignored until end of transaction block');
      }
      this.#statements.set(name, {
        text: normalized,
        hints: [],
        kind: 'txn',
        transaction,
        paramCount: 0,
        paramOids: [],
        explicitColumns: null,
      });
      this.#send(parseComplete());
      return;
    }
    if (this.#txState === 'failed') {
      throw pgError('25P02', 'current transaction is aborted, commands ignored until end of transaction block');
    }
    if (parseSessionCommand(normalized) !== null) {
      throw pgError('0A000', 'session commands are only accepted in the simple query protocol');
    }
    if (parseCopyStatement(normalized) !== null) {
      throw pgError('0A000', 'COPY is only accepted in the simple query protocol');
    }
    classifyReadOnlyStatement(normalized);
    if (sqlTableFor(normalized) === null) {
      throw pgError('0A000', 'statement must be SELECT ... FROM <table>');
    }
    const paramCount = analyzePlaceholders(normalized);
    if (supplied.length > paramCount) {
      throw pgError('22023', `Parse supplies ${supplied.length} parameter types but the statement uses ${paramCount}`);
    }
    const paramOids = Array.from({ length: paramCount }, (_, index) => {
      const oid = supplied[index];
      return oid === undefined || oid === 0 ? 25 : oid;
    });
    this.#statements.set(name, {
      text: normalized,
      hints,
      kind: 'select',
      transaction: null,
      paramCount,
      paramOids,
      explicitColumns: sqlColumnsFor(normalized),
    });
    this.#send(parseComplete());
  }

  #handleBind(payload: Buffer): void {
    const reader = new PayloadReader(payload);
    const portalName = reader.cstring();
    const statementName = reader.cstring();
    const statement = this.#statements.get(statementName);
    if (statement === undefined) {
      throw pgError('26000', `prepared statement "${statementName}" does not exist`);
    }
    if (this.#txState === 'failed' && (statement.transaction === null || !canRunInFailedBlock(statement.transaction))) {
      throw pgError('25P02', 'current transaction is aborted, commands ignored until end of transaction block');
    }
    const rawParamFormats = readFormatCodes(reader);
    const paramFormats = normalizeFormats(rawParamFormats, statement.paramCount);
    const paramCount = reader.int16();
    if (paramCount !== statement.paramCount) {
      throw pgError('22023', `Bind supplies ${paramCount} parameters but the prepared statement requires ${statement.paramCount}`);
    }
    const params: Record<string, JsonValue> = {};
    for (let index = 0; index < paramCount; index += 1) {
      const length = reader.int32();
      if (length === -1) {
        params[String(index + 1)] = null;
        continue;
      }
      if (length < 0) throw new PgProtocolError('08P01', 'invalid parameter length');
      params[String(index + 1)] = parseParamValue(reader.bytes(length));
    }
    const resultFormats = readFormatCodes(reader);
    reader.end();
    const binaryRequested = rawParamFormats.includes(1) || resultFormats.includes(1);
    if (binaryRequested) {
      this.#notice('0A000', 'binary format is not supported; using text format');
    }
    let outcome: QueryExecution | null = null;
    let shape: ResultShape | null = null;
    if (statement.kind === 'select') {
      if (this.#cancelRequested) {
        this.#cancelRequested = false;
        throw pgError('57014', 'canceling statement due to user request');
      }
      if (this.#txState === 'active') this.#querySeen = true;
      outcome = this.#runQuery(statement.text, this.#varsWithHints(statement.hints), params);
      shape = inferColumns(outcome.results.rows as readonly JsonValue[], statement.explicitColumns);
    }
    this.#portals.set(portalName, { statement, outcome, shape, nextRow: 0 });
    this.#send(bindComplete());
  }

  #handleDescribe(payload: Buffer): void {
    const reader = new PayloadReader(payload);
    const kind = String.fromCharCode(reader.bytes(1)[0]!);
    const name = reader.cstring();
    reader.end();
    if (kind === 'S') {
      const statement = this.#statements.get(name);
      if (statement === undefined) {
        throw pgError('26000', `prepared statement "${name}" does not exist`);
      }
      const frames: Buffer[] = [parameterDescription(statement.paramOids)];
      if (statement.kind !== 'select') {
        frames.push(noData());
      } else if (statement.explicitColumns !== null) {
        frames.push(rowDescription(inferColumns([], statement.explicitColumns).columns));
      } else if (statement.paramCount === 0) {
        const outcome = this.#runQuery(statement.text, this.#varsWithHints(statement.hints), undefined);
        frames.push(rowDescription(inferColumns(outcome.results.rows as readonly JsonValue[], null).columns));
      } else {
        frames.push(noData());
      }
      this.#send(Buffer.concat(frames));
      return;
    }
    if (kind === 'P') {
      const portal = this.#portals.get(name);
      if (portal === undefined) {
        throw pgError('34000', `portal "${name}" does not exist`);
      }
      if (portal.shape === null) {
        this.#send(noData());
      } else {
        this.#send(rowDescription(portal.shape.columns));
      }
      return;
    }
    throw new PgProtocolError('08P01', `invalid Describe target ${kind}`);
  }

  #handleExecute(payload: Buffer): void {
    const reader = new PayloadReader(payload);
    const name = reader.cstring();
    const maxRows = reader.int32();
    reader.end();
    if (maxRows < 0) throw new PgProtocolError('08P01', 'Execute maxRows must not be negative');
    const portal = this.#portals.get(name);
    if (portal === undefined) {
      throw pgError('34000', `portal "${name}" does not exist`);
    }
    if (portal.statement.kind === 'empty') {
      this.#send(emptyQueryResponse());
      return;
    }
    if (portal.statement.kind === 'txn') {
      this.#applyTransaction(portal.statement.transaction!);
      return;
    }
    if (this.#cancelRequested) {
      this.#cancelRequested = false;
      throw pgError('57014', 'canceling statement due to user request');
    }
    const outcome = portal.outcome!;
    const shape = portal.shape!;
    const rows = outcome.results.rows as readonly JsonValue[];
    const start = portal.nextRow;
    const end = maxRows === 0 ? rows.length : Math.min(rows.length, start + maxRows);
    const frames: Buffer[] = [];
    for (let index = start; index < end; index += 1) {
      frames.push(dataRow(rowTextValues(shape, rows[index]!)));
    }
    portal.nextRow = end;
    if (end < rows.length) {
      frames.push(portalSuspended());
    } else {
      frames.push(this.#envelopeNotice(outcome), commandComplete(`SELECT ${end - start}`));
    }
    this.#send(Buffer.concat(frames));
  }

  #handleClose(payload: Buffer): void {
    const reader = new PayloadReader(payload);
    const kind = String.fromCharCode(reader.bytes(1)[0]!);
    const name = reader.cstring();
    reader.end();
    if (kind === 'S') {
      this.#statements.delete(name);
    } else if (kind === 'P') {
      this.#portals.delete(name);
    } else {
      throw new PgProtocolError('08P01', `invalid Close target ${kind}`);
    }
    this.#send(closeComplete());
  }
}

import type { JsonValue } from '@agentix-e/novadb-specs';
import { pgError } from './errors.ts';
import type { ColumnSpec, ResultShape } from './protocol.ts';

export type CopyFormat = 'text' | 'csv' | 'binary';

export interface CopyOptions {
  readonly format: CopyFormat;
  readonly header: boolean;
  readonly delimiter: string;
  readonly nullString: string;
  readonly quote: string;
  readonly escape: string;
}

export interface CopyStatement {
  readonly query: string;
  readonly options: CopyOptions;
}

interface PartialCopyOptions {
  format: CopyFormat | null;
  header: boolean | null;
  delimiter: string | null;
  nullString: string | null;
  quote: string | null;
  escape: string | null;
}

/** Wire signature opening every binary COPY stream (PGCOPY\\n\\377\\r\\n\\0). */
export const COPY_BINARY_SIGNATURE = Buffer.from([
  0x50, 0x47, 0x43, 0x4f, 0x50, 0x59, 0x0a, 0xff, 0x0d, 0x0a, 0x00,
]);

/** Chunks of one binary COPY stream plus the column types announced to the client. */
export interface BinaryCopyOutput {
  readonly columns: readonly ColumnSpec[];
  /** CopyData payloads in wire order: header, one per row, then the trailer. */
  readonly chunks: readonly Buffer[];
}

const COPY_HEAD = /^COPY(?=\s)/i;
const IDENTIFIER = /^(?:"(?:[^"]|"")*"|[A-Za-z_][A-Za-z0-9_$]*)(?:\s*\.\s*(?:"(?:[^"]|"")*"|[A-Za-z_][A-Za-z0-9_$]*))?/;
const TABLE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const COLUMN_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const SINGLE_QUOTED = /^'(?:[^']|'')*'/;
const BARE_WORD = /^[A-Za-z_][A-Za-z0-9_$]*/;
const BARE_VALUE = /^[A-Za-z0-9_]+/;

function copySyntax(near: string): never {
  throw pgError('42601', `syntax error at or near "${near}"`);
}

function unquoteSingle(raw: string): string {
  return raw.slice(1, -1).replaceAll("''", "'");
}

class CopyScanner {
  readonly #text: string;
  #index: number;

  constructor(text: string, index: number) {
    this.#text = text;
    this.#index = index;
  }

  rest(): string {
    return this.#text.slice(this.#index);
  }

  position(): number {
    return this.#index;
  }

  skipSpace(): void {
    this.#index += /^\s*/.exec(this.rest())![0].length;
  }

  done(): boolean {
    this.skipSpace();
    return this.#index >= this.#text.length;
  }

  take(pattern: RegExp): string | null {
    const matched = pattern.exec(this.rest());
    if (matched === null) return null;
    this.#index += matched[0].length;
    return matched[0];
  }

  word(): string | null {
    this.skipSpace();
    return this.take(BARE_WORD);
  }

  expectPunct(char: string): void {
    this.skipSpace();
    if (this.take(new RegExp(`^\\${char}`)) === null) {
      const rest = this.rest().trimStart();
      copySyntax(rest.length === 0 ? 'end of input' : rest.slice(0, 1));
    }
  }
}

function extractCopyQuery(text: string, start: number): { readonly query: string; readonly next: number } {
  let depth = 0;
  let index = start;
  while (index < text.length) {
    const ch = text[index]!;
    if (ch === "'" || ch === '"') {
      index += 1;
      for (;;) {
        if (index >= text.length) throw pgError('42601', 'unterminated quoted string in COPY query');
        if (text[index] === ch) {
          if (text[index + 1] === ch) {
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }
    if (ch === '(') depth += 1;
    if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        return { query: text.slice(start + 1, index).trim(), next: index + 1 };
      }
    }
    index += 1;
  }
  throw pgError('42601', 'unterminated COPY query');
}

function parseFormat(scanner: CopyScanner): CopyFormat {
  scanner.skipSpace();
  const quoted = scanner.take(SINGLE_QUOTED);
  const raw = quoted === null ? scanner.take(BARE_WORD) : unquoteSingle(quoted);
  if (raw === null) {
    const rest = scanner.rest().trimStart();
    copySyntax(rest.length === 0 ? 'end of input' : rest.slice(0, 1));
  }
  const normalized = raw.toLowerCase();
  if (normalized === 'binary') return 'binary';
  if (normalized === 'text') return 'text';
  if (normalized === 'csv') return 'csv';
  copySyntax(raw);
}

function parseCharacterOption(scanner: CopyScanner, message: string): string {
  scanner.skipSpace();
  const quoted = scanner.take(SINGLE_QUOTED);
  const raw = quoted === null ? scanner.take(BARE_WORD) : unquoteSingle(quoted);
  if (raw === null) {
    const rest = scanner.rest().trimStart();
    copySyntax(rest.length === 0 ? 'end of input' : rest.slice(0, 1));
  }
  if ([...raw].length !== 1 || Buffer.byteLength(raw, 'utf8') !== 1) throw pgError('0A000', message);
  return raw;
}

function parseHeader(scanner: CopyScanner): boolean {
  scanner.skipSpace();
  const peek = scanner.rest()[0];
  if (peek === undefined || peek === ',' || peek === ')') return true;
  const raw = scanner.take(BARE_VALUE);
  if (raw === null) copySyntax(scanner.rest().slice(0, 1));
  const upper = raw.toUpperCase();
  if (upper === 'TRUE' || upper === 'ON' || upper === '1') return true;
  if (upper === 'FALSE' || upper === 'OFF' || upper === '0') return false;
  throw pgError('22023', 'HEADER requires a Boolean value');
}

function parseNullString(scanner: CopyScanner): string {
  scanner.skipSpace();
  const quoted = scanner.take(SINGLE_QUOTED);
  if (quoted === null) {
    const rest = scanner.rest().trimStart();
    copySyntax(rest.length === 0 ? 'end of input' : rest.slice(0, 1));
  }
  return unquoteSingle(quoted);
}

function resolveCopyOptions(partial: PartialCopyOptions): CopyOptions {
  const format = partial.format ?? 'text';
  if (format === 'binary') {
    if (partial.header === true) {
      throw pgError('0A000', 'cannot specify HEADER in BINARY mode');
    }
    if (partial.delimiter !== null) {
      throw pgError('0A000', 'COPY delimiter cannot be applied to a binary COPY');
    }
    if (partial.nullString !== null) {
      throw pgError('0A000', 'COPY null representation cannot be applied to a binary COPY');
    }
    if (partial.quote !== null) {
      throw pgError('0A000', 'COPY quote cannot be applied to a binary COPY');
    }
    if (partial.escape !== null) {
      throw pgError('0A000', 'COPY escape cannot be applied to a binary COPY');
    }
    return { format, header: false, delimiter: '', nullString: '', quote: '', escape: '' };
  }
  const quote = partial.quote ?? '"';
  if (format === 'text' && partial.quote !== null) {
    throw pgError('0A000', 'COPY quote available only in CSV mode');
  }
  if (format === 'text' && partial.escape !== null) {
    throw pgError('0A000', 'COPY escape available only in CSV mode');
  }
  const options: CopyOptions = {
    format,
    header: partial.header ?? false,
    delimiter: partial.delimiter ?? (format === 'csv' ? ',' : '\t'),
    nullString: partial.nullString ?? (format === 'csv' ? '' : '\\N'),
    quote,
    escape: partial.escape ?? quote,
  };
  if (options.delimiter === options.nullString) {
    throw pgError('0A000', 'COPY delimiter and null string cannot be the same');
  }
  if (format === 'csv' && options.delimiter === options.quote) {
    throw pgError('0A000', 'COPY delimiter and quote must be different');
  }
  return options;
}

function defaultPartial(): PartialCopyOptions {
  return {
    format: null,
    header: null,
    delimiter: null,
    nullString: null,
    quote: null,
    escape: null,
  };
}

function parseCopyOptions(scanner: CopyScanner): CopyOptions {
  const partial = defaultPartial();
  const seen = new Set<string>();
  for (;;) {
    const name = scanner.word();
    if (name === null) {
      const rest = scanner.rest().trimStart();
      copySyntax(rest.length === 0 ? 'end of input' : rest.slice(0, 1));
    }
    const key = name.toUpperCase();
    if (seen.has(key)) throw pgError('42601', `conflicting or redundant options: ${key}`);
    seen.add(key);
    switch (key) {
      case 'FORMAT':
        partial.format = parseFormat(scanner);
        break;
      case 'HEADER':
        partial.header = parseHeader(scanner);
        break;
      case 'DELIMITER':
        partial.delimiter = parseCharacterOption(scanner, 'COPY delimiter must be a single one-byte character');
        break;
      case 'NULL':
        partial.nullString = parseNullString(scanner);
        break;
      case 'QUOTE':
        partial.quote = parseCharacterOption(scanner, 'COPY quote must be a single one-byte character');
        break;
      case 'ESCAPE':
        partial.escape = parseCharacterOption(scanner, 'COPY escape must be a single one-byte character');
        break;
      default:
        throw pgError('42601', `option "${name}" not recognized`);
    }
    if (scanner.take(/^,/) !== null) continue;
    scanner.expectPunct(')');
    break;
  }
  return resolveCopyOptions(partial);
}

function parseCopyTableColumns(
  text: string,
  start: number,
): { readonly columns: readonly string[] | null; readonly next: number } {
  const scanner = new CopyScanner(text, start);
  scanner.skipSpace();
  if (!scanner.rest().startsWith('(')) {
    return { columns: null, next: scanner.position() };
  }
  scanner.expectPunct('(');
  const columns: string[] = [];
  for (;;) {
    scanner.skipSpace();
    const rest = scanner.rest();
    if (rest.startsWith('"')) {
      throw pgError('0A000', 'quoted column names are not supported on the read-only SQL surface');
    }
    if (rest.length === 0 || rest.startsWith(')')) {
      copySyntax(rest.length === 0 ? 'end of input' : ')');
    }
    const word = scanner.take(BARE_WORD);
    if (word === null) copySyntax(rest.slice(0, 1));
    if (!COLUMN_NAME.test(word)) {
      throw pgError('0A000', `COPY column ${word} is not supported on the read-only SQL surface`);
    }
    columns.push(word);
    scanner.skipSpace();
    if (scanner.take(/^,/) !== null) continue;
    scanner.expectPunct(')');
    return { columns, next: scanner.position() };
  }
}

/**
 * Parse the read-only COPY subset:
 * `COPY (query) TO STDOUT` and `COPY table [(column, ...)] TO STDOUT`,
 * each with optional `[WITH] (option, ...)` in text, CSV or binary format.
 * Returns null when the statement is not a COPY statement.
 */
export function parseCopyStatement(source: string): CopyStatement | null {
  const text = source.trim();
  if (!COPY_HEAD.test(text)) return null;
  let index = 'COPY'.length;
  const targetRest = text.slice(index).trimStart();
  const targetOffset = text.length - targetRest.length;
  let query: string;
  if (targetRest.startsWith('(')) {
    const extracted = extractCopyQuery(text, targetOffset);
    query = extracted.query;
    index = extracted.next;
  } else {
    const matched = IDENTIFIER.exec(targetRest);
    if (matched === null) copySyntax(targetRest.slice(0, 1));
    const table = matched[0];
    if (!TABLE_NAME.test(table)) {
      throw pgError('0A000', `COPY table ${table} is not supported on the read-only SQL surface`);
    }
    const parsed = parseCopyTableColumns(text, targetOffset + table.length);
    index = parsed.next;
    query =
      parsed.columns === null
        ? `SELECT * FROM ${table}`
        : `SELECT ${parsed.columns.join(', ')} FROM ${table}`;
  }
  const scanner = new CopyScanner(text, index);
  const direction = scanner.word();
  if (direction === null) copySyntax(scanner.rest().trimStart()[0] ?? 'end of input');
  const upperDirection = direction.toUpperCase();
  if (upperDirection === 'FROM') {
    throw pgError('25006', 'COPY FROM is not allowed on the read-only SQL surface');
  }
  if (upperDirection !== 'TO') copySyntax(direction);
  const destination = scanner.word();
  if (destination === null) copySyntax(scanner.rest().trimStart()[0] ?? 'end of input');
  const upperDestination = destination.toUpperCase();
  if (upperDestination === 'STDIN') copySyntax(destination);
  if (upperDestination !== 'STDOUT') copySyntax(destination);
  if (query.length === 0) copySyntax(')');
  scanner.skipSpace();
  if (scanner.done()) return { query, options: resolveCopyOptions(defaultPartial()) };
  scanner.take(/^WITH(?=\s|\()/i);
  scanner.expectPunct('(');
  const options = parseCopyOptions(scanner);
  if (!scanner.done()) copySyntax(scanner.rest().trimStart().split(/\s/)[0]!);
  return { query, options };
}

function escapeCopyText(value: string): string {
  let out = '';
  for (const ch of value) {
    if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\f') out += '\\f';
    else if (ch === '\v') out += '\\v';
    else out += ch;
  }
  return out;
}

function formatTextRow(cells: readonly (string | null)[], options: CopyOptions): string {
  const parts = cells.map((cell) => (cell === null ? options.nullString : escapeCopyText(cell)));
  return `${parts.join(options.delimiter)}\n`;
}

function formatCsvRow(cells: readonly (string | null)[], options: CopyOptions, singleColumn: boolean): string {
  const parts = cells.map((cell) => {
    if (cell === null) return options.nullString;
    const needsQuote =
      cell === options.nullString ||
      (cell.length === 0 && singleColumn) ||
      cell.includes(options.delimiter) ||
      cell.includes(options.quote) ||
      cell.includes('\n') ||
      cell.includes('\r');
    if (!needsQuote) return cell;
    return `${options.quote}${cell.replaceAll(options.quote, `${options.escape}${options.quote}`)}${options.quote}`;
  });
  return `${parts.join(options.delimiter)}\n`;
}

/** Render one CopyData payload per row, including the header row when requested. */
export function formatCopyOutput(
  columns: readonly string[],
  rows: readonly (readonly (string | null)[])[],
  options: CopyOptions,
): string[] {
  const lines: string[] = [];
  if (options.format === 'csv') {
    const singleColumn = columns.length === 1;
    if (options.header) lines.push(formatCsvRow(columns, options, singleColumn));
    for (const row of rows) lines.push(formatCsvRow(row, options, singleColumn));
    return lines;
  }
  if (options.header) lines.push(formatTextRow(columns, options));
  for (const row of rows) lines.push(formatTextRow(row, options));
  return lines;
}

function fieldValue(row: JsonValue, shape: ResultShape, index: number): JsonValue | undefined {
  if (shape.scalar) return row;
  return (row as Readonly<Record<string, JsonValue>>)[shape.columns[index]!.name];
}

function binaryOid(values: readonly (JsonValue | undefined)[], fallback: number): number {
  const present = values.filter((value) => value !== undefined && value !== null);
  if (present.length === 0) return fallback;
  if (present.every((value) => typeof value === 'boolean')) return 16;
  if (present.every((value) => typeof value === 'number')) {
    return present.every((value) => Number.isSafeInteger(value as number)) ? 20 : 701;
  }
  if (present.every((value) => typeof value === 'string')) return 25;
  if (present.every((value) => typeof value === 'object')) return 114;
  return 25;
}

function binaryTypeSize(oid: number): number {
  if (oid === 16) return 1;
  if (oid === 20 || oid === 701) return 8;
  return -1;
}

function binaryText(value: JsonValue): string {
  if (typeof value === 'boolean') return value ? 't' : 'f';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return JSON.stringify(value);
}

function binaryFieldValue(oid: number, value: JsonValue): Buffer {
  if (oid === 16) return Buffer.from([value === true ? 1 : 0]);
  if (oid === 20) {
    const out = Buffer.allocUnsafe(8);
    out.writeBigInt64BE(BigInt(value as number), 0);
    return out;
  }
  if (oid === 701) {
    const out = Buffer.allocUnsafe(8);
    out.writeDoubleBE(value as number, 0);
    return out;
  }
  if (oid === 114) return Buffer.from(JSON.stringify(value), 'utf8');
  return Buffer.from(binaryText(value), 'utf8');
}

/**
 * Render a PostgreSQL binary COPY stream. The announced column types follow
 * the actual values of every row (all booleans, safe integers, numbers,
 * strings, JSON values, or text for mixed columns), so heterogeneous JSON rows
 * stay decodable by a binary COPY reader.
 */
export function formatCopyBinary(shape: ResultShape, rows: readonly JsonValue[]): BinaryCopyOutput {
  const valuesByColumn = shape.columns.map((_, index) => rows.map((row) => fieldValue(row, shape, index)));
  const columns: ColumnSpec[] = shape.columns.map((column, index) => {
    const oid = binaryOid(valuesByColumn[index]!, column.oid);
    return { name: column.name, oid, typeSize: binaryTypeSize(oid) };
  });
  const header = Buffer.allocUnsafe(19);
  COPY_BINARY_SIGNATURE.copy(header, 0);
  header.writeInt32BE(0, 11);
  header.writeInt32BE(0, 15);
  const chunks: Buffer[] = [header];
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex]!;
    const parts: Buffer[] = [];
    const count = Buffer.allocUnsafe(2);
    count.writeInt16BE(columns.length, 0);
    parts.push(count);
    for (let index = 0; index < columns.length; index += 1) {
      const value = valuesByColumn[index]![rowIndex];
      const length = Buffer.allocUnsafe(4);
      if (value === undefined || value === null) {
        length.writeInt32BE(-1, 0);
        parts.push(length);
        continue;
      }
      const encoded = binaryFieldValue(columns[index]!.oid, value);
      length.writeInt32BE(encoded.length, 0);
      parts.push(length, encoded);
    }
    chunks.push(Buffer.concat(parts));
  }
  const trailer = Buffer.allocUnsafe(2);
  trailer.writeInt16BE(-1, 0);
  chunks.push(trailer);
  return { columns, chunks };
}

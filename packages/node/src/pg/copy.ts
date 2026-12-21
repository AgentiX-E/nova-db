import { pgError } from './errors.ts';

export interface CopyOptions {
  readonly format: 'text' | 'csv';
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
  format: 'text' | 'csv' | null;
  header: boolean | null;
  delimiter: string | null;
  nullString: string | null;
  quote: string | null;
  escape: string | null;
}

const COPY_HEAD = /^COPY(?=\s)/i;
const IDENTIFIER = /^(?:"(?:[^"]|"")*"|[A-Za-z_][A-Za-z0-9_$]*)(?:\s*\.\s*(?:"(?:[^"]|"")*"|[A-Za-z_][A-Za-z0-9_$]*))?/;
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

function parseFormat(scanner: CopyScanner): 'text' | 'csv' {
  scanner.skipSpace();
  const quoted = scanner.take(SINGLE_QUOTED);
  const raw = quoted === null ? scanner.take(BARE_WORD) : unquoteSingle(quoted);
  if (raw === null) {
    const rest = scanner.rest().trimStart();
    copySyntax(rest.length === 0 ? 'end of input' : rest.slice(0, 1));
  }
  const normalized = raw.toLowerCase();
  if (normalized === 'binary') {
    throw pgError('0A000', 'COPY format binary is not supported on the read-only SQL surface');
  }
  if (normalized !== 'text' && normalized !== 'csv') copySyntax(raw);
  return normalized;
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

/**
 * Parse the read-only COPY subset: `COPY (query) TO STDOUT [WITH] (option, ...)`.
 * Returns null when the statement is not a COPY statement.
 */
export function parseCopyStatement(source: string): CopyStatement | null {
  const text = source.trim();
  if (!COPY_HEAD.test(text)) return null;
  let index = 'COPY'.length;
  let query: string | null = null;
  const targetRest = text.slice(index).trimStart();
  const targetOffset = text.length - targetRest.length;
  if (targetRest.startsWith('(')) {
    const extracted = extractCopyQuery(text, targetOffset);
    query = extracted.query;
    index = extracted.next;
  } else {
    const matched = IDENTIFIER.exec(targetRest);
    if (matched === null) copySyntax(targetRest.slice(0, 1));
    index = targetOffset + matched[0].length;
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
  if (query === null) {
    throw pgError('0A000', 'COPY <table> TO STDOUT is not supported; use COPY (query) TO STDOUT');
  }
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

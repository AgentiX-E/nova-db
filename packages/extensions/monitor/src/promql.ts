import { NovaError } from './errors.ts';

/** Maximum PromQL query text length accepted by the parser. */
export const PROMQL_MAX_QUERY_LENGTH = 8192;

/** Instant vector lookback window in milliseconds (the Prometheus default). */
export const PROMQL_LOOKBACK_MS = 300_000;

/** Maximum number of evaluation steps a range query may request. */
export const PROMQL_MAX_RANGE_POINTS = 11_000;

/** Maximum label matcher regex length accepted by the parser. */
export const PROMQL_MAX_REGEX_LENGTH = 256;

export const PROMQL_RANGE_FUNCTIONS = [
  'rate',
  'increase',
  'delta',
  'sum_over_time',
  'avg_over_time',
  'min_over_time',
  'max_over_time',
  'count_over_time',
  'last_over_time',
  'changes',
  'resets',
  'irate',
  'idelta',
  'present_over_time',
  'absent_over_time',
  'stddev_over_time',
  'stdvar_over_time',
  'quantile_over_time',
  'deriv',
  'predict_linear',
] as const;

export type PromqlRangeFunction = (typeof PROMQL_RANGE_FUNCTIONS)[number];

export const PROMQL_DATE_FUNCTIONS = [
  'days_in_month',
  'day_of_month',
  'day_of_week',
  'day_of_year',
  'hour',
  'minute',
  'month',
  'year',
] as const;

export type PromqlDateFunction = (typeof PROMQL_DATE_FUNCTIONS)[number];

export const PROMQL_MATH_FUNCTIONS = [
  'abs',
  'ceil',
  'floor',
  'exp',
  'ln',
  'log2',
  'log10',
  'sqrt',
  'sgn',
  'deg',
  'rad',
  'sin',
  'cos',
  'tan',
  'asin',
  'acos',
  'atan',
  'sinh',
  'cosh',
  'tanh',
  'asinh',
  'acosh',
  'atanh',
] as const;

export type PromqlMathFunction = (typeof PROMQL_MATH_FUNCTIONS)[number];

export const PROMQL_SORT_FUNCTIONS = ['sort', 'sort_desc'] as const;

export type PromqlSortFunction = (typeof PROMQL_SORT_FUNCTIONS)[number];

export const PROMQL_TIME_FUNCTIONS = ['pi', 'time'] as const;

export type PromqlTimeFunction = (typeof PROMQL_TIME_FUNCTIONS)[number];

export const PROMQL_ARGUMENT_FUNCTIONS = [
  'round',
  'clamp',
  'clamp_min',
  'clamp_max',
  'scalar',
  'vector',
  'absent',
  'timestamp',
] as const;

export type PromqlArgumentFunction = (typeof PROMQL_ARGUMENT_FUNCTIONS)[number];

export const PROMQL_FUNCTIONS = [
  ...PROMQL_RANGE_FUNCTIONS,
  ...PROMQL_MATH_FUNCTIONS,
  ...PROMQL_SORT_FUNCTIONS,
  ...PROMQL_TIME_FUNCTIONS,
  ...PROMQL_ARGUMENT_FUNCTIONS,
  ...PROMQL_DATE_FUNCTIONS,
  'histogram_quantile',
] as const;

export type PromqlFunction = (typeof PROMQL_FUNCTIONS)[number];

export const PROMQL_AGGREGATIONS = [
  'sum',
  'avg',
  'min',
  'max',
  'count',
  'stddev',
  'stdvar',
  'topk',
  'bottomk',
  'quantile',
  'count_values',
  'group',
] as const;

export type PromqlAggregateOp = (typeof PROMQL_AGGREGATIONS)[number];

export const PROMQL_LABEL_FUNCTIONS = ['label_replace', 'label_join'] as const;

export type PromqlLabelFunction = (typeof PROMQL_LABEL_FUNCTIONS)[number];

/** Default subquery resolution when the `[range:step]` step is omitted. */
export const PROMQL_DEFAULT_SUBQUERY_STEP_MS = 60_000;

export type PromqlMatchOp = '=' | '!=' | '=~' | '!~';

export type PromqlMatcher =
  | { readonly name: string; readonly op: '=' | '!='; readonly value: string }
  | { readonly name: string; readonly op: '=~' | '!~'; readonly value: string; readonly regex: RegExp };

export interface PromqlGrouping {
  readonly mode: 'by' | 'without';
  readonly labels: readonly string[];
}

export interface PromqlNumberExpr {
  readonly kind: 'number';
  readonly value: number;
}

export type PromqlSetOp = 'and' | 'or' | 'unless';

export type PromqlMatchingMode = 'on' | 'ignoring';

export type PromqlGroupModifier = 'left' | 'right';

export interface PromqlVectorMatching {
  readonly mode: PromqlMatchingMode;
  readonly labels: readonly string[];
  readonly group: PromqlGroupModifier | null;
  readonly include: readonly string[];
}

export interface PromqlSetMatching {
  readonly mode: PromqlMatchingMode;
  readonly labels: readonly string[];
}

export type PromqlAtModifier =
  | { readonly kind: 'timestamp'; readonly timestampMs: number }
  | { readonly kind: 'start' }
  | { readonly kind: 'end' };

export interface PromqlSelectorExpr {
  readonly kind: 'selector';
  readonly matchers: readonly PromqlMatcher[];
  readonly rangeMs: number | null;
  readonly offsetMs: number;
  readonly at: PromqlAtModifier | null;
}

export interface PromqlUnaryExpr {
  readonly kind: 'unary';
  readonly op: '-' | '+';
  readonly operand: PromqlExpr;
}

export type PromqlArithmeticOp = '+' | '-' | '*' | '/' | '%' | '^';

export type PromqlComparisonOp = '==' | '!=' | '<' | '<=' | '>' | '>=';

export type PromqlBinaryOp = PromqlArithmeticOp | PromqlComparisonOp;

export interface PromqlBinaryExpr {
  readonly kind: 'binary';
  readonly op: PromqlBinaryOp;
  readonly lhs: PromqlExpr;
  readonly rhs: PromqlExpr;
  readonly bool: boolean;
  readonly matching: PromqlVectorMatching | null;
}

export interface PromqlSetExpr {
  readonly kind: 'set';
  readonly op: PromqlSetOp;
  readonly lhs: PromqlExpr;
  readonly rhs: PromqlExpr;
  readonly matching: PromqlSetMatching | null;
}

export interface PromqlCallExpr {
  readonly kind: 'call';
  readonly func: PromqlFunction;
  readonly args: readonly PromqlExpr[];
}

export interface PromqlAggregateExpr {
  readonly kind: 'aggregate';
  readonly op: PromqlAggregateOp;
  readonly param: PromqlAggregateParam | null;
  readonly arg: PromqlExpr;
  readonly grouping: PromqlGrouping | null;
}

/** Parameter of an aggregation operator: a scalar expression or a string label name. */
export type PromqlAggregateParam =
  | { readonly kind: 'scalar'; readonly expr: PromqlExpr }
  | { readonly kind: 'string'; readonly value: string };

export interface PromqlSubqueryExpr {
  readonly kind: 'subquery';
  readonly expr: PromqlExpr;
  readonly rangeMs: number;
  readonly stepMs: number;
  readonly offsetMs: number;
  readonly at: PromqlAtModifier | null;
}

export interface PromqlLabelReplaceExpr {
  readonly kind: 'label_replace';
  readonly metric: PromqlExpr;
  readonly dst: string;
  readonly replacement: string;
  readonly src: string;
  readonly regex: RegExp;
}

export interface PromqlLabelJoinExpr {
  readonly kind: 'label_join';
  readonly metric: PromqlExpr;
  readonly dst: string;
  readonly separator: string;
  readonly srcLabels: readonly string[];
}

export type PromqlExpr =
  | PromqlNumberExpr
  | PromqlSelectorExpr
  | PromqlUnaryExpr
  | PromqlBinaryExpr
  | PromqlSetExpr
  | PromqlCallExpr
  | PromqlAggregateExpr
  | PromqlSubqueryExpr
  | PromqlLabelReplaceExpr
  | PromqlLabelJoinExpr;

const AGGREGATION_PARAM_OPS = new Set<PromqlAggregateOp>([
  'topk',
  'bottomk',
  'quantile',
  'count_values',
]);

type AggregateArgument =
  | { readonly kind: 'expr'; readonly expr: PromqlExpr; readonly typeName: PromqlStaticType }
  | { readonly kind: 'string'; readonly value: string };

function aggregateArgumentTypeName(arg: AggregateArgument): string {
  return arg.kind === 'string' ? 'string' : arg.typeName;
}

/** Largest millisecond timestamp representable as a signed 64-bit integer. */
const PROMQL_MAX_TIMESTAMP_MS = 9_223_372_036_854_775_807;

export function badPromql(detail: string): NovaError {
  return new NovaError('E_MONITOR_BAD_PROMQL', detail);
}

const DURATION_UNITS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
  y: 31_536_000_000,
};

/** Parse a Prometheus duration such as `5m`, `1h30m` or `500ms` into milliseconds. */
export function parsePromqlDuration(raw: string): number {
  if (raw.length === 0) throw badPromql('duration must not be empty');
  const pattern = new RegExp('(\\d+)(ms|s|m|h|d|w|y)', 'y');
  let cursor = 0;
  let total = 0;
  while (cursor < raw.length) {
    pattern.lastIndex = cursor;
    const match = pattern.exec(raw);
    if (match === null) throw badPromql(`duration "${raw}" is malformed`);
    const amount = Number(match[1]);
    const unit = DURATION_UNITS[match[2]!]!;
    total += amount * unit;
    if (!Number.isSafeInteger(total)) throw badPromql(`duration "${raw}" is too large`);
    cursor = pattern.lastIndex;
  }
  return total;
}

function compileMatcher(name: string, op: PromqlMatchOp, value: string): PromqlMatcher {
  if (op === '=' || op === '!=') return { name, op, value };
  if (value.length > PROMQL_MAX_REGEX_LENGTH) {
    throw badPromql(`regex matcher for ${name} exceeds ${PROMQL_MAX_REGEX_LENGTH} characters`);
  }
  let regex: RegExp;
  try {
    regex = new RegExp(`^(?:${value})$`);
  } catch {
    throw badPromql(`regex matcher "${value}" for ${name} is invalid`);
  }
  return { name, op, value, regex };
}

/** True when the matcher accepts the empty string (Prometheus non-empty matcher rule). */
export function matcherMatchesEmpty(matcher: PromqlMatcher): boolean {
  if (!('regex' in matcher)) return matcher.op === '=' ? matcher.value === '' : matcher.value !== '';
  return matcher.op === '=~' ? matcher.regex.test('') : !matcher.regex.test('');
}

export function matcherAccepts(matcher: PromqlMatcher, actual: string): boolean {
  if (!('regex' in matcher)) {
    return matcher.op === '=' ? actual === matcher.value : actual !== matcher.value;
  }
  return matcher.op === '=~' ? matcher.regex.test(actual) : !matcher.regex.test(actual);
}

/** True when every matcher of the selector accepts the label set. */
export function selectorMatches(
  selector: PromqlSelectorExpr,
  labels: Readonly<Record<string, string>>,
): boolean {
  for (const matcher of selector.matchers) {
    const actual = labels[matcher.name] ?? '';
    if (!matcherAccepts(matcher, actual)) return false;
  }
  return true;
}

const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const TWO_CHAR_OPS = new Set(['==', '!=', '<=', '>=', '=~', '!~']);
const ONE_CHAR_OPS = new Set([
  '+',
  '-',
  '*',
  '/',
  '%',
  '^',
  '=',
  '<',
  '>',
  '(',
  ')',
  '{',
  '}',
  '[',
  ']',
  ',',
  '@',
  ':',
]);
const COMPARISON_OPS = new Set<string>(['==', '!=', '<', '<=', '>', '>=']);
const SET_OPERATORS = new Set<string>(['and', 'or', 'unless']);
const MATCH_OPS = new Set<string>(['=', '!=', '=~', '!~']);

type LabelArgument =
  | { readonly kind: 'string'; readonly value: string; readonly pos: number }
  | { readonly kind: 'expr'; readonly expr: PromqlExpr };

type PromqlStaticType = 'scalar' | 'instant vector' | 'range vector' | 'string';

type PromqlParameterType = Exclude<PromqlStaticType, 'string'>;

interface PromqlFunctionSignature {
  readonly params: readonly PromqlParameterType[];
  readonly minArgs: number;
}

function isScalarReturningFunction(func: PromqlFunction): boolean {
  return func === 'pi' || func === 'time' || func === 'scalar';
}

function staticType(expr: PromqlExpr): PromqlStaticType {
  switch (expr.kind) {
    case 'number':
      return 'scalar';
    case 'selector':
      return expr.rangeMs === null ? 'instant vector' : 'range vector';
    case 'subquery':
      return 'range vector';
    case 'unary':
      return staticType(expr.operand);
    case 'binary':
      return staticType(expr.lhs) === 'scalar' && staticType(expr.rhs) === 'scalar'
        ? 'scalar'
        : 'instant vector';
    case 'set':
    case 'aggregate':
    case 'label_replace':
    case 'label_join':
      return 'instant vector';
    case 'call':
      return isScalarReturningFunction(expr.func) ? 'scalar' : 'instant vector';
  }
}

function functionSignature(func: PromqlFunction): PromqlFunctionSignature {
  if (func === 'quantile_over_time') {
    return { params: ['scalar', 'range vector'], minArgs: 2 };
  }
  if (func === 'predict_linear') {
    return { params: ['range vector', 'scalar'], minArgs: 2 };
  }
  if (func === 'histogram_quantile') {
    return { params: ['scalar', 'instant vector'], minArgs: 2 };
  }
  if ((PROMQL_RANGE_FUNCTIONS as readonly string[]).includes(func)) {
    return { params: ['range vector'], minArgs: 1 };
  }
  if ((PROMQL_TIME_FUNCTIONS as readonly string[]).includes(func)) {
    return { params: [], minArgs: 0 };
  }
  if ((PROMQL_DATE_FUNCTIONS as readonly string[]).includes(func)) {
    return { params: ['instant vector'], minArgs: 0 };
  }
  if (func === 'round') return { params: ['instant vector', 'scalar'], minArgs: 1 };
  if (func === 'clamp') return { params: ['instant vector', 'scalar', 'scalar'], minArgs: 3 };
  if (func === 'clamp_min' || func === 'clamp_max') {
    return { params: ['instant vector', 'scalar'], minArgs: 2 };
  }
  if (func === 'vector') return { params: ['scalar'], minArgs: 1 };
  return { params: ['instant vector'], minArgs: 1 };
}

function describeLabelArgumentType(arg: LabelArgument): string {
  if (arg.kind === 'string') return 'string';
  return staticType(arg.expr);
}

function compileLabelRegex(pattern: string): RegExp {
  if (pattern.length > PROMQL_MAX_REGEX_LENGTH) {
    throw badPromql(
      `regular expression in label_replace() exceeds ${PROMQL_MAX_REGEX_LENGTH} characters`,
    );
  }
  const translated = pattern.replaceAll('(?P<', '(?<');
  try {
    return new RegExp(`^(?:${translated})$`, 's');
  } catch {
    throw badPromql(`invalid regular expression in label_replace(): ${pattern}`);
  }
}

type TokenKind = 'number' | 'duration' | 'ident' | 'string' | 'op' | 'eof';

interface Token {
  readonly kind: TokenKind;
  readonly text: string;
  readonly pos: number;
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function isIdentStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === ':';
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || isDigit(ch);
}

function lexString(input: string, start: number): { readonly value: string; readonly next: number } {
  const quote = input[start]!;
  if (quote === '`') {
    const end = input.indexOf('`', start + 1);
    if (end < 0) throw badPromql(`unterminated string at position ${start}`);
    return { value: input.slice(start + 1, end), next: end + 1 };
  }
  let cursor = start + 1;
  let value = '';
  while (cursor < input.length) {
    const ch = input[cursor]!;
    cursor += 1;
    if (ch === quote) return { value, next: cursor };
    if (ch === '\n') throw badPromql(`unterminated string at position ${start}`);
    if (ch === '\\') {
      const escaped = input[cursor];
      if (escaped === '\\' || escaped === quote) value += escaped;
      else if (escaped === 'n') value += '\n';
      else if (escaped === 't') value += '\t';
      else if (escaped === 'r') value += '\r';
      else throw badPromql(`unsupported escape sequence at position ${cursor - 1}`);
      cursor += 1;
      continue;
    }
    value += ch;
  }
  throw badPromql(`unterminated string at position ${start}`);
}

function scanNumber(input: string, start: number): { readonly text: string; readonly end: number } {
  let cursor = start;
  while (cursor < input.length && isDigit(input[cursor]!)) cursor += 1;
  if (input[cursor] === '.') {
    cursor += 1;
    while (cursor < input.length && isDigit(input[cursor]!)) cursor += 1;
  }
  const exponent = input[cursor];
  if (exponent === 'e' || exponent === 'E') {
    cursor += 1;
    const sign = input[cursor];
    if (sign === '+' || sign === '-') cursor += 1;
    const digitsStart = cursor;
    while (cursor < input.length && isDigit(input[cursor]!)) cursor += 1;
    if (cursor === digitsStart) throw badPromql(`malformed number at position ${start}`);
  }
  return { text: input.slice(start, cursor), end: cursor };
}

function scanDuration(input: string, start: number): { readonly text: string; readonly end: number } | null {
  const pattern = new RegExp('(\\d+)(ms|s|m|h|d|w|y)', 'y');
  let cursor = start;
  while (cursor < input.length) {
    pattern.lastIndex = cursor;
    if (pattern.exec(input) === null) break;
    cursor = pattern.lastIndex;
  }
  if (cursor === start) return null;
  return { text: input.slice(start, cursor), end: cursor };
}

function tokenize(input: string): readonly Token[] {
  const tokens: Token[] = [];
  let pos = 0;
  while (pos < input.length) {
    const ch = input[pos]!;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      pos += 1;
      continue;
    }
    if (ch === '#') {
      while (pos < input.length && input[pos] !== '\n') pos += 1;
      continue;
    }
    if (isDigit(ch)) {
      const duration = scanDuration(input, pos);
      if (duration !== null) {
        tokens.push({ kind: 'duration', text: duration.text, pos });
        pos = duration.end;
        continue;
      }
      const number = scanNumber(input, pos);
      tokens.push({ kind: 'number', text: number.text, pos });
      pos = number.end;
      continue;
    }
    if (ch === '.' && isDigit(input[pos + 1] ?? '')) {
      const number = scanNumber(input, pos);
      tokens.push({ kind: 'number', text: number.text, pos });
      pos = number.end;
      continue;
    }
    if (ch === ':') {
      const previous = tokens[tokens.length - 1];
      if (previous !== undefined && (previous.kind === 'duration' || previous.kind === 'number')) {
        tokens.push({ kind: 'op', text: ':', pos });
        pos += 1;
        continue;
      }
    }
    if (isIdentStart(ch)) {
      let end = pos + 1;
      while (end < input.length && isIdentPart(input[end]!)) end += 1;
      tokens.push({ kind: 'ident', text: input.slice(pos, end), pos });
      pos = end;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const literal = lexString(input, pos);
      tokens.push({ kind: 'string', text: literal.value, pos });
      pos = literal.next;
      continue;
    }
    const two = input.slice(pos, pos + 2);
    if (TWO_CHAR_OPS.has(two)) {
      tokens.push({ kind: 'op', text: two, pos });
      pos += 2;
      continue;
    }
    if (ONE_CHAR_OPS.has(ch)) {
      tokens.push({ kind: 'op', text: ch, pos });
      pos += 1;
      continue;
    }
    throw badPromql(`unexpected character "${ch}" at position ${pos}`);
  }
  tokens.push({ kind: 'eof', text: '', pos: input.length });
  return tokens;
}

function describeToken(token: Token): string {
  if (token.kind === 'eof') return 'end of input';
  return `"${token.text}"`;
}

class Parser {
  readonly #tokens: readonly Token[];
  #index = 0;

  constructor(tokens: readonly Token[]) {
    this.#tokens = tokens;
  }

  #peek(offset = 0): Token {
    const index = Math.min(this.#index + offset, this.#tokens.length - 1);
    return this.#tokens[index]!;
  }

  #next(): Token {
    const token = this.#peek();
    if (token.kind !== 'eof') this.#index += 1;
    return token;
  }

  #expectOp(op: string): void {
    const token = this.#next();
    if (token.kind !== 'op' || token.text !== op) {
      throw badPromql(`expected "${op}" but found ${describeToken(token)} at position ${token.pos}`);
    }
  }

  #isIdent(text: string): boolean {
    const token = this.#peek();
    return token.kind === 'ident' && token.text === text;
  }

  #isOp(text: string): boolean {
    const token = this.#peek();
    return token.kind === 'op' && token.text === text;
  }

  #parseBoolModifier(allow: boolean): boolean {
    if (!this.#isIdent('bool')) return false;
    if (!allow) throw badPromql("'bool' modifier is only valid on comparison operators");
    this.#next();
    return true;
  }

  #parseBinaryModifiers(): PromqlVectorMatching | null {
    this.#parseBoolModifier(false);
    return this.#parseVectorMatching(null);
  }

  #parseVectorMatching(setOp: PromqlSetOp | null): PromqlVectorMatching | null {
    const token = this.#peek();
    if (token.kind === 'ident' && (token.text === 'group_left' || token.text === 'group_right')) {
      if (setOp !== null) throw badPromql(`grouping is not allowed for "${setOp}" operator`);
      throw badPromql(`vector matching modifier "${token.text}" requires "on" or "ignoring"`);
    }
    if (token.kind !== 'ident' || (token.text !== 'on' && token.text !== 'ignoring')) return null;
    this.#next();
    const mode = token.text as PromqlMatchingMode;
    const labels = this.#parseMatchingLabels(mode);
    const groupToken = this.#peek();
    if (
      groupToken.kind === 'ident' &&
      (groupToken.text === 'group_left' || groupToken.text === 'group_right')
    ) {
      if (setOp !== null) throw badPromql(`grouping is not allowed for "${setOp}" operator`);
      this.#next();
      const group: PromqlGroupModifier = groupToken.text === 'group_left' ? 'left' : 'right';
      const include = this.#isOp('(') ? this.#parseMatchingLabels(groupToken.text) : [];
      if (mode === 'on') {
        for (const name of include) {
          if (labels.includes(name)) {
            throw badPromql(`label "${name}" must not occur in on and group clauses at once`);
          }
        }
      }
      return { mode, labels, group, include };
    }
    return { mode, labels, group: null, include: [] };
  }

  #parseMatchingLabels(clause: string): readonly string[] {
    this.#expectOp('(');
    const labels: string[] = [];
    for (;;) {
      if (this.#isOp(')')) break;
      const token = this.#next();
      if (token.kind !== 'ident' || !LABEL_NAME.test(token.text)) {
        throw badPromql(`invalid label ${describeToken(token)} in ${clause} clause at position ${token.pos}`);
      }
      if (!labels.includes(token.text)) labels.push(token.text);
      if (this.#isOp(',')) {
        this.#next();
        continue;
      }
      break;
    }
    this.#expectOp(')');
    return labels;
  }

  #parseSetModifiers(op: PromqlSetOp): PromqlSetMatching | null {
    if (this.#isIdent('bool')) throw badPromql("'bool' modifier is only valid on comparison operators");
    const matching = this.#parseVectorMatching(op);
    if (matching === null) return null;
    return { mode: matching.mode, labels: matching.labels };
  }

  parse(): PromqlExpr {
    return this.#parseOr();
  }

  trailing(): Token {
    return this.#peek();
  }

  #parseOr(): PromqlExpr {
    let left = this.#parseAnd();
    while (this.#isIdent('or')) {
      this.#next();
      const matching = this.#parseSetModifiers('or');
      const right = this.#parseAnd();
      left = { kind: 'set', op: 'or', lhs: left, rhs: right, matching };
    }
    return left;
  }

  #parseAnd(): PromqlExpr {
    let left = this.#parseComparison();
    for (;;) {
      const token = this.#peek();
      if (token.kind !== 'ident' || (token.text !== 'and' && token.text !== 'unless')) return left;
      this.#next();
      const matching = this.#parseSetModifiers(token.text as PromqlSetOp);
      const right = this.#parseComparison();
      left = { kind: 'set', op: token.text as PromqlSetOp, lhs: left, rhs: right, matching };
    }
  }

  #parseComparison(): PromqlExpr {
    let left = this.#parseAdditive();
    for (;;) {
      const token = this.#peek();
      if (token.kind === 'op' && COMPARISON_OPS.has(token.text)) {
        this.#next();
        const bool = this.#parseBoolModifier(true);
        const matching = this.#parseVectorMatching(null);
        const right = this.#parseAdditive();
        left = {
          kind: 'binary',
          op: token.text as PromqlComparisonOp,
          lhs: left,
          rhs: right,
          bool,
          matching,
        };
        continue;
      }
      return left;
    }
  }

  #parseAdditive(): PromqlExpr {
    let left = this.#parseMultiplicative();
    for (;;) {
      const token = this.#peek();
      if (token.kind !== 'op' || (token.text !== '+' && token.text !== '-')) return left;
      this.#next();
      const matching = this.#parseBinaryModifiers();
      const right = this.#parseMultiplicative();
      left = { kind: 'binary', op: token.text, lhs: left, rhs: right, bool: false, matching };
    }
  }

  #parseMultiplicative(): PromqlExpr {
    let left = this.#parseUnary();
    for (;;) {
      const token = this.#peek();
      if (token.kind !== 'op' || (token.text !== '*' && token.text !== '/' && token.text !== '%')) {
        return left;
      }
      this.#next();
      const matching = this.#parseBinaryModifiers();
      const right = this.#parseUnary();
      left = { kind: 'binary', op: token.text, lhs: left, rhs: right, bool: false, matching };
    }
  }

  #parseUnary(): PromqlExpr {
    const token = this.#peek();
    if (token.kind === 'op' && (token.text === '+' || token.text === '-')) {
      this.#next();
      return { kind: 'unary', op: token.text, operand: this.#parseUnary() };
    }
    return this.#parsePow();
  }

  #parsePow(): PromqlExpr {
    const base = this.#parsePostfix();
    const token = this.#peek();
    if (token.kind !== 'op' || token.text !== '^') return base;
    this.#next();
    const matching = this.#parseBinaryModifiers();
    const exponent = this.#parseUnary();
    return { kind: 'binary', op: '^', lhs: base, rhs: exponent, bool: false, matching };
  }

  #parsePostfix(): PromqlExpr {
    let expr = this.#parsePrimary();
    while (this.#isOp('[')) {
      const afterDuration = this.#peek(2);
      if (!(afterDuration.kind === 'op' && afterDuration.text === ':')) {
        if (expr.kind === 'selector') {
          if (expr.at !== null) throw badPromql('no @ modifiers allowed before range');
          if (expr.offsetMs !== 0) throw badPromql('no offset modifiers allowed before range');
        }
        throw badPromql('ranges only allowed for vector selectors');
      }
      expr = this.#parseSubquery(expr);
    }
    return expr;
  }

  #parseSubquery(inner: PromqlExpr): PromqlSubqueryExpr {
    this.#expectOp('[');
    const rangeToken = this.#next();
    if (rangeToken.kind !== 'duration') {
      throw badPromql(`subquery range requires a duration at position ${rangeToken.pos}`);
    }
    const rangeMs = parsePromqlDuration(rangeToken.text);
    if (rangeMs <= 0) throw badPromql('subquery range must be greater than zero');
    this.#expectOp(':');
    let stepMs = PROMQL_DEFAULT_SUBQUERY_STEP_MS;
    if (!this.#isOp(']')) {
      const stepToken = this.#next();
      if (stepToken.kind !== 'duration') {
        throw badPromql(`subquery step requires a duration at position ${stepToken.pos}`);
      }
      stepMs = parsePromqlDuration(stepToken.text);
      if (stepMs <= 0) throw badPromql('subquery step must be greater than zero');
    }
    this.#expectOp(']');
    let offsetMs = 0;
    let offsetSet = false;
    let at: PromqlAtModifier | null = null;
    for (;;) {
      if (this.#isIdent('offset')) {
        if (offsetSet) throw badPromql('offset modifier may not be set multiple times');
        this.#next();
        if (this.#isOp('-')) throw badPromql('negative offsets are not supported');
        const duration = this.#next();
        if (duration.kind !== 'duration') {
          throw badPromql(`offset requires a duration at position ${duration.pos}`);
        }
        offsetMs = parsePromqlDuration(duration.text);
        offsetSet = true;
        continue;
      }
      if (this.#isOp('@')) {
        if (at !== null) throw badPromql('@ modifier may not be set multiple times');
        this.#next();
        at = this.#parseAtModifier();
        continue;
      }
      break;
    }
    return { kind: 'subquery', expr: inner, rangeMs, stepMs, offsetMs, at };
  }

  #parsePrimary(): PromqlExpr {
    const token = this.#peek();
    if (token.kind === 'number') {
      this.#next();
      const value = Number(token.text);
      if (!Number.isFinite(value)) {
        throw badPromql(`number literal "${token.text}" is out of range at position ${token.pos}`);
      }
      return { kind: 'number', value };
    }
    if (token.kind === 'string') {
      throw badPromql('string literals are not supported in this PromQL subset');
    }
    if (token.kind === 'op' && token.text === '(') {
      this.#next();
      const inner = this.#parseOr();
      this.#expectOp(')');
      return inner;
    }
    if (token.kind === 'op' && token.text === '{') return this.#parseSelector(null);
    if (token.kind === 'ident') {
      const lower = token.text.toLowerCase();
      if (lower === 'inf' || lower === 'nan') {
        this.#next();
        return { kind: 'number', value: lower === 'inf' ? Infinity : NaN };
      }
      const next = this.#peek(1);
      if (next.kind === 'op' && next.text === '(') return this.#parseCallOrAggregate();
      if (
        next.kind === 'ident' &&
        (next.text === 'by' || next.text === 'without') &&
        (PROMQL_AGGREGATIONS as readonly string[]).includes(token.text)
      ) {
        this.#next();
        return this.#parseAggregate(token.text as PromqlAggregateOp);
      }
      this.#next();
      return this.#parseSelector(token.text);
    }
    throw badPromql(`unexpected token ${describeToken(token)} at position ${token.pos}`);
  }

  #parseCallOrAggregate(): PromqlExpr {
    const nameToken = this.#next();
    const name = nameToken.text;
    if ((PROMQL_AGGREGATIONS as readonly string[]).includes(name)) {
      return this.#parseAggregate(name as PromqlAggregateOp);
    }
    if ((PROMQL_LABEL_FUNCTIONS as readonly string[]).includes(name)) {
      return this.#parseLabelFunction(name as PromqlLabelFunction);
    }
    if (!(PROMQL_FUNCTIONS as readonly string[]).includes(name)) {
      throw badPromql(`function "${name}" is not supported`);
    }
    return this.#parseFunction(name as PromqlFunction);
  }

  #parseFunction(name: PromqlFunction): PromqlExpr {
    this.#expectOp('(');
    const args: PromqlExpr[] = [];
    if (!this.#isOp(')')) {
      for (;;) {
        args.push(this.#parseOr());
        if (!this.#isOp(',')) break;
        this.#next();
        if (this.#isOp(')')) throw badPromql('trailing commas not allowed in function call args');
      }
    }
    this.#expectOp(')');
    this.#validateFunctionCall(name, args);
    return { kind: 'call', func: name, args };
  }

  #validateFunctionCall(name: PromqlFunction, args: readonly PromqlExpr[]): void {
    const signature = functionSignature(name);
    const maxArgs = signature.params.length;
    if (args.length < signature.minArgs || args.length > maxArgs) {
      const expected =
        signature.minArgs === maxArgs
          ? `${signature.minArgs} argument(s)`
          : args.length < signature.minArgs
            ? `at least ${signature.minArgs} argument(s)`
            : `at most ${maxArgs} argument(s)`;
      throw badPromql(`expected ${expected} in call to "${name}", got ${args.length}`);
    }
    for (let index = 0; index < args.length; index += 1) {
      const expected = signature.params[index]!;
      const actual = staticType(args[index]!);
      if (actual !== expected) {
        throw badPromql(`expected type ${expected} in call to function "${name}", got ${actual}`);
      }
    }
  }

  #parseLabelFunction(name: PromqlLabelFunction): PromqlExpr {
    this.#expectOp('(');
    const args: LabelArgument[] = [];
    const isClosing = (): boolean => this.#peek().kind === 'op' && this.#peek().text === ')';
    if (!isClosing()) {
      for (;;) {
        const token = this.#peek();
        if (token.kind === 'string') {
          this.#next();
          args.push({ kind: 'string', value: token.text, pos: token.pos });
        } else {
          args.push({ kind: 'expr', expr: this.#parseOr() });
        }
        if (this.#isOp(',')) {
          this.#next();
          if (this.#isOp(')')) throw badPromql('trailing commas not allowed in function call args');
          continue;
        }
        break;
      }
    }
    this.#expectOp(')');
    if (name === 'label_replace') {
      if (args.length !== 5) {
        throw badPromql(`expected 5 argument(s) in call to "label_replace", got ${args.length}`);
      }
      const metric = this.#labelMetricArgument(args[0]!, name);
      const dst = this.#stringArgument(args[1]!, name);
      const replacement = this.#stringArgument(args[2]!, name);
      const src = this.#stringArgument(args[3]!, name);
      const pattern = this.#stringArgument(args[4]!, name);
      if (!LABEL_NAME.test(dst)) {
        throw badPromql(`invalid destination label name in label_replace(): ${dst}`);
      }
      return {
        kind: 'label_replace',
        metric,
        dst,
        replacement,
        src,
        regex: compileLabelRegex(pattern),
      };
    }
    if (args.length < 3) {
      throw badPromql(`expected at least 3 argument(s) in call to "label_join", got ${args.length}`);
    }
    const metric = this.#labelMetricArgument(args[0]!, name);
    const dst = this.#stringArgument(args[1]!, name);
    const separator = this.#stringArgument(args[2]!, name);
    if (!LABEL_NAME.test(dst)) {
      throw badPromql(`invalid destination label name in label_join(): ${dst}`);
    }
    const srcLabels: string[] = [];
    for (let index = 3; index < args.length; index += 1) {
      const label = this.#stringArgument(args[index]!, name);
      if (!LABEL_NAME.test(label)) {
        throw badPromql(`invalid source label name in label_join(): ${label}`);
      }
      srcLabels.push(label);
    }
    return { kind: 'label_join', metric, dst, separator, srcLabels };
  }

  #labelMetricArgument(arg: LabelArgument, name: PromqlLabelFunction): PromqlExpr {
    if (arg.kind !== 'expr') {
      throw badPromql(
        `expected type instant vector in call to function "${name}", got ${describeLabelArgumentType(arg)}`,
      );
    }
    const typeName = describeLabelArgumentType(arg);
    if (typeName !== 'instant vector') {
      throw badPromql(`expected type instant vector in call to function "${name}", got ${typeName}`);
    }
    return arg.expr;
  }

  #stringArgument(arg: LabelArgument, name: PromqlLabelFunction): string {
    if (arg.kind === 'string') return arg.value;
    throw badPromql(
      `expected type string in call to function "${name}", got ${describeLabelArgumentType(arg)}`,
    );
  }

  #parseAggregate(op: PromqlAggregateOp): PromqlExpr {
    let grouping: PromqlGrouping | null = null;
    let prefixGrouping = false;
    const leading = this.#peek();
    if (leading.kind === 'ident' && (leading.text === 'by' || leading.text === 'without')) {
      grouping = this.#parseGrouping();
      prefixGrouping = true;
    }
    this.#expectOp('(');
    if (this.#isOp(')')) {
      throw badPromql('no arguments for aggregate expression provided');
    }
    const args: AggregateArgument[] = [];
    for (;;) {
      args.push(this.#parseAggregateArgument());
      if (!this.#isOp(',')) break;
      this.#next();
      if (this.#isOp(')')) throw badPromql('trailing commas not allowed in function call args');
    }
    this.#expectOp(')');
    const withParam = AGGREGATION_PARAM_OPS.has(op);
    const expectedArgs = withParam ? 2 : 1;
    if (args.length !== expectedArgs) {
      throw badPromql(
        `wrong number of arguments for aggregate expression provided, expected ${expectedArgs}, got ${args.length}`,
      );
    }
    let param: PromqlAggregateParam | null = null;
    let arg: PromqlExpr;
    if (withParam) {
      const paramArg = args[0]!;
      arg = this.#aggregateVectorArgument(args[1]!);
      if (op === 'count_values') {
        if (paramArg.kind !== 'string') {
          throw badPromql(`expected type string in aggregation parameter, got ${paramArg.typeName}`);
        }
        param = { kind: 'string', value: paramArg.value };
      } else {
        if (paramArg.kind !== 'expr' || paramArg.typeName !== 'scalar') {
          throw badPromql(
            `expected type scalar in aggregation parameter, got ${aggregateArgumentTypeName(paramArg)}`,
          );
        }
        param = { kind: 'scalar', expr: paramArg.expr };
      }
    } else {
      arg = this.#aggregateVectorArgument(args[0]!);
    }
    const trailing = this.#peek();
    if (trailing.kind === 'ident' && (trailing.text === 'by' || trailing.text === 'without')) {
      if (prefixGrouping) throw badPromql(`aggregation "${op}" has more than one grouping clause`);
      grouping = this.#parseGrouping();
    }
    return { kind: 'aggregate', op, param, arg, grouping };
  }

  #parseAggregateArgument(): AggregateArgument {
    const token = this.#peek();
    if (token.kind === 'string') {
      this.#next();
      return { kind: 'string', value: token.text };
    }
    const expr = this.#parseOr();
    return { kind: 'expr', expr, typeName: staticType(expr) };
  }

  #aggregateVectorArgument(arg: AggregateArgument): PromqlExpr {
    if (arg.kind === 'string') {
      throw badPromql('expected type instant vector in aggregation expression, got string');
    }
    if (arg.typeName !== 'instant vector') {
      throw badPromql(`expected type instant vector in aggregation expression, got ${arg.typeName}`);
    }
    return arg.expr;
  }

  #parseGrouping(): PromqlGrouping {
    const modeToken = this.#next();
    const mode = modeToken.text as 'by' | 'without';
    this.#expectOp('(');
    const labels: string[] = [];
    if (!(this.#peek().kind === 'op' && this.#peek().text === ')')) {
      for (;;) {
        const token = this.#next();
        if (token.kind !== 'ident' || !LABEL_NAME.test(token.text)) {
          throw badPromql(`invalid grouping label ${describeToken(token)} at position ${token.pos}`);
        }
        if (labels.includes(token.text)) {
          throw badPromql(`duplicate grouping label "${token.text}"`);
        }
        labels.push(token.text);
        const separator = this.#peek();
        if (separator.kind === 'op' && separator.text === ',') {
          this.#next();
          continue;
        }
        break;
      }
    }
    this.#expectOp(')');
    return { mode, labels };
  }

  #parseMatchers(): readonly PromqlMatcher[] {
    this.#expectOp('{');
    const matchers: PromqlMatcher[] = [];
    if (this.#peek().kind === 'op' && this.#peek().text === '}') {
      this.#next();
      return matchers;
    }
    for (;;) {
      const nameToken = this.#next();
      if (nameToken.kind !== 'ident' || !LABEL_NAME.test(nameToken.text)) {
        throw badPromql(`invalid label name ${describeToken(nameToken)} at position ${nameToken.pos}`);
      }
      const opToken = this.#next();
      if (opToken.kind !== 'op' || !MATCH_OPS.has(opToken.text)) {
        throw badPromql(`label "${nameToken.text}" requires a matcher operator`);
      }
      const valueToken = this.#next();
      if (valueToken.kind !== 'string') {
        throw badPromql(`matcher for label "${nameToken.text}" requires a quoted string value`);
      }
      matchers.push(compileMatcher(nameToken.text, opToken.text as PromqlMatchOp, valueToken.text));
      const separator = this.#next();
      if (separator.kind === 'op' && separator.text === ',') {
        if (this.#peek().kind === 'op' && this.#peek().text === '}') {
          throw badPromql('trailing comma in label matchers is not supported');
        }
        continue;
      }
      if (separator.kind === 'op' && separator.text === '}') return matchers;
      throw badPromql(`expected "," or "}" after label matcher at position ${separator.pos}`);
    }
  }

  #parseSelector(metricName: string | null): PromqlExpr {
    const matchers: PromqlMatcher[] = [];
    if (metricName !== null) matchers.push({ name: '__name__', op: '=', value: metricName });
    if (this.#peek().kind === 'op' && this.#peek().text === '{') matchers.push(...this.#parseMatchers());
    if (matchers.length === 0 || matchers.every((matcher) => matcherMatchesEmpty(matcher))) {
      throw badPromql('vector selector must contain at least one non-empty matcher');
    }
    let rangeMs: number | null = null;
    const afterOpen = this.#peek(2);
    const startsSubquery = afterOpen.kind === 'op' && afterOpen.text === ':';
    if (this.#isOp('[') && !startsSubquery) {
      this.#next();
      const duration = this.#next();
      if (duration.kind !== 'duration') {
        throw badPromql(`range selector requires a duration at position ${duration.pos}`);
      }
      rangeMs = parsePromqlDuration(duration.text);
      if (rangeMs <= 0) throw badPromql('range duration must be greater than zero');
      this.#expectOp(']');
    }
    let offsetMs = 0;
    let offsetSet = false;
    let at: PromqlAtModifier | null = null;
    for (;;) {
      if (this.#isIdent('offset')) {
        if (offsetSet) throw badPromql('offset modifier may not be set multiple times');
        this.#next();
        if (this.#isOp('-')) throw badPromql('negative offsets are not supported');
        const duration = this.#next();
        if (duration.kind !== 'duration') {
          throw badPromql(`offset requires a duration at position ${duration.pos}`);
        }
        offsetMs = parsePromqlDuration(duration.text);
        offsetSet = true;
        continue;
      }
      if (this.#isOp('@')) {
        if (at !== null) throw badPromql('@ modifier may not be set multiple times');
        this.#next();
        at = this.#parseAtModifier();
        continue;
      }
      break;
    }
    return { kind: 'selector', matchers, rangeMs, offsetMs, at };
  }

  #parseAtModifier(): PromqlAtModifier {
    let negative = false;
    if (this.#isOp('-')) {
      this.#next();
      negative = true;
    }
    const token = this.#peek();
    if (token.kind === 'number') {
      this.#next();
      const sign = negative ? -1 : 1;
      const seconds = Number(token.text) * sign;
      const ms = Math.round(seconds * 1_000);
      if (!Number.isFinite(ms) || Math.abs(ms) > PROMQL_MAX_TIMESTAMP_MS) {
        throw badPromql(`timestamp out of bounds for @ modifier: ${negative ? '-' : ''}${token.text}`);
      }
      return { kind: 'timestamp', timestampMs: ms };
    }
    if (token.kind === 'ident') {
      const lower = token.text.toLowerCase();
      if (lower === 'inf' || lower === 'nan') {
        throw badPromql(`timestamp out of bounds for @ modifier: ${negative ? '-' : ''}${token.text}`);
      }
      if (!negative && (token.text === 'start' || token.text === 'end')) {
        this.#next();
        if (!this.#isOp('(')) throw badPromql('@ modifier requires "start()" or "end()"');
        this.#next();
        this.#expectOp(')');
        const kind: 'start' | 'end' = token.text === 'start' ? 'start' : 'end';
        return { kind };
      }
    }
    throw badPromql('@ modifier requires a timestamp, "start()" or "end()"');
  }
}

/** Parse a PromQL expression restricted to the documented NovaDB subset. */
export function parsePromql(input: string): PromqlExpr {
  if (input.length === 0) throw badPromql('query must not be empty');
  if (input.length > PROMQL_MAX_QUERY_LENGTH) {
    throw badPromql(`query exceeds ${PROMQL_MAX_QUERY_LENGTH} characters`);
  }
  const parser = new Parser(tokenize(input));
  const expr = parser.parse();
  const trailing = parser.trailing();
  if (trailing.kind !== 'eof') {
    throw badPromql(`unexpected token ${describeToken(trailing)} at position ${trailing.pos}`);
  }
  return expr;
}
